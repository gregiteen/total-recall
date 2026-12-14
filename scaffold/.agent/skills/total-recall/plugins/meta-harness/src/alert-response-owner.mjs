/** Read-only Operator Alerts reservation verification; never an execution authorization. */
import { createHash } from 'node:crypto';
import path from 'node:path';
import fs from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { validateDispatchRequest } from './dispatch-request.mjs';
import { configDir } from './paths.mjs';
import { hostModule } from './executor.mjs';
import { manualOrchestrationRefusal } from './configuration.mjs';

export async function inspectAlertResponseOwner(identity, {
  manualRefusal = manualOrchestrationRefusal,
  loadOwner = async () => {
    const { loadPluginModule } = await hostModule('plugin-runtime');
    return loadPluginModule('operator-alerts', 'response-owner', { activeRequired: true });
  },
} = {}) {
  const refusal = await manualRefusal();
  if (refusal) return refusal;
  if (process.env.TR_META_HARNESS_RUN) return { ok: false, failureKind: 'worker-submission', launchPrevented: true };
  const rejected = { ok: false, failureKind: 'alert-owner-unavailable', launchPrevented: true,
    error: 'No exact local Operator Alerts reservation could be verified.' };
  if (!identity || Object.keys(identity).sort().join(',') !== 'agent,attemptId,conditionKey' ||
      !/^[a-f0-9]{64}$/.test(identity.conditionKey || '') ||
      !/^[a-f0-9]{32}$/.test(identity.attemptId || '') ||
      !/^[a-z][a-z0-9-]{0,63}$/.test(identity.agent || '')) return rejected;
  try {
    const owner = await loadOwner();
    const reservation = await owner.readReservedAlertResponse(identity);
    if (!reservation || reservation.conditionKey !== identity.conditionKey || reservation.attemptId !== identity.attemptId ||
        reservation.agent !== identity.agent || reservation.priority !== 'critical' ||
        reservation.permissions?.read !== true || reservation.permissions?.send !== false ||
        reservation.permissions?.destructive !== false ||
        (reservation.pressure && reservation.permissions?.write !== false)) return rejected;
    return { ok: true, inspectionOnly: true, reservation };
  } catch { return rejected; }
}


/** Durable binding only. A matching binding is evidence to observe, never permission to launch. */
export async function bindAlertResponseReservation(identity, dependencies = {}) {
  const inspected = await inspectAlertResponseOwner(identity, dependencies);
  if (!inspected.ok) return inspected;
  return persistAlertReservation(identity, inspected.reservation, dependencies);
}

/** Claim one verified request for intake. This does not grant execution authority. */
export async function claimAlertResponseIntake(identity, request, dependencies = {}) {
  const inspected = await inspectAlertResponseOwner(identity, dependencies);
  if (!inspected.ok) return inspected;
  const verified = verifyAlertRequest(identity, request, inspected.reservation);
  if (!verified.ok) return verified;
  return persistAlertReservation(identity, inspected.reservation, dependencies, true);
}

function reservationFingerprint(identity, r) {
  const key = createHash('sha256').update(identity.attemptId + ':' + identity.agent).digest('hex').slice(0, 32);
  const job = 'request-' + key;
  if (r.backgroundKey !== key || r.job !== job ||
      typeof r.workspace !== 'string' || !path.isAbsolute(r.workspace) ||
      typeof r.ownerProject !== 'string' || !r.ownerProject.trim() ||
      typeof r.model !== 'string' || !r.model.trim() ||
      !/^[a-f0-9]{64}$/.test(r.taskDigest || '') ||
      !Number.isSafeInteger(r.maxTurns) || r.maxTurns < 1 ||
      typeof r.permissions.write !== 'boolean' ||
      typeof r.decisionReply !== 'boolean' || typeof r.pressure !== 'boolean' ||
      (r.pressure && r.role !== 'repair') ||
      (r.maxBudgetUsd != null && (!Number.isFinite(r.maxBudgetUsd) || r.maxBudgetUsd <= 0)) ||
      (r.decisionReply && (r.maxTurns > 8 || !Number.isSafeInteger(r.maxTokens) ||
        r.maxTokens < 1 || r.maxTokens > 96000)) ||
      (!r.decisionReply && r.maxTokens != null)) return null;
  // Explicit field order makes the fingerprint independent of JSON object property order.
  const digest = createHash('sha256').update(JSON.stringify([
    r.conditionKey, r.attemptId, r.agent, r.model, r.taskDigest, job, r.workspace,
    r.ownerProject, r.ownerProjectId ?? null, r.priority, r.role ?? null,
    r.permissions.read, r.permissions.write, r.permissions.send, r.permissions.destructive,
    r.maxTurns, r.maxBudgetUsd ?? null, r.maxTokens ?? null, r.decisionReply, r.pressure,
  ])).digest('hex');
  return { job, digest };
}


async function alertReservationStore(job) {
  const { PluginStateStore } = await import('./ssss-store.mjs');
  return new PluginStateStore(path.join(configDir(), 'alert-reservations', job + '.json'), 'meta-harness');
}

async function persistAlertReservation(identity, r, dependencies, claim = false) {
  const refuse = error => ({ ok: false, failureKind: 'alert-reservation-conflict', launchPrevented: true, error });
  const fingerprint = reservationFingerprint(identity, r);
  if (!fingerprint) return refuse('Incomplete or inconsistent alert reservation identity.');
  const { job, digest } = fingerprint;
  const storeFactory = dependencies.storeFactory ?? (() => alertReservationStore(job));
  const exists = dependencies.jobExists ?? (() => fs.existsSync(path.join(configDir(), 'jobs', job + '.log')));
  for (let i = 0; i < 8; i++) {
    try {
      if (claim) {
        const hold = await (dependencies.manualRefusal ?? manualOrchestrationRefusal)();
        if (hold) return hold;
        if (process.env.TR_META_HARNESS_RUN) return { ok: false, failureKind: 'worker-submission', launchPrevented: true };
      }
      const store = await storeFactory();
      const previous = store.read(null);
      if (previous !== null) {
        if (previous.schemaVersion !== 2 || previous.job !== job || previous.digest !== digest ||
            (Object.hasOwn(previous, 'claimedAt') &&
              (typeof previous.claimedAt !== 'string' || !Number.isFinite(Date.parse(previous.claimedAt))))) {
          return refuse('Job key already binds different or invalid reservation evidence.');
        }
        if (!claim) return { ok: true, inspectionOnly: true, job, reused: true, digest };
        if (previous.claimedAt) return { ok: true, inspectionOnly: true, job, digest, claimed: false, reused: true };
      }
      if (exists()) return refuse('Existing job has no verified alert intake claim.');
      const at = new Date().toISOString();
      // Native state store writes compare the version read above. Never overwrite a competing binding.
      // The optional claim can advance the same binding exactly once, without recording the task.
      store.write({ ...(previous ?? { schemaVersion: 2, job, digest, recordedAt: at }),
        ...(claim ? { claimedAt: at } : {}) });
      return { ok: true, inspectionOnly: true, job, reused: false, digest, ...(claim ? { claimed: true } : {}) };
    } catch (error) {
      if (!String(error.message).includes('version conflict')) return refuse('Alert reservation evidence could not be persisted.');
    }
  }
  return refuse('Concurrent alert reservation evidence could not be reconciled.');
}


// The response contract is deliberately fixed, not a caller-supplied schema or filename.
const ALERT_RESULT_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['resolution', 'summary', 'evidence'],
  properties: {
    resolution: { type: 'string', enum: ['resolved', 'blocked', 'retry'] },
    summary: { type: 'string', minLength: 1, maxLength: 500 },
    evidence: { type: 'array', maxItems: 8, items: { type: 'string', minLength: 1, maxLength: 500 } },
  },
};

/** Verify the proposed exact local request without exposing its prompt or granting execution authority. */
export async function inspectAlertResponseRequest(identity, request, dependencies = {}) {
  const inspected = await inspectAlertResponseOwner(identity, dependencies);
  if (!inspected.ok) return inspected;
  return verifyAlertRequest(identity, request, inspected.reservation);
}

function verifyAlertRequest(identity, request, r) {
  const refuse = () => ({ ok: false, failureKind: 'alert-request-mismatch', launchPrevented: true,
    error: 'Proposed alert request does not match the verified local reservation.' });
  try {
    if (!request || typeof request !== 'object' || Array.isArray(request) ||
        typeof request.prompt !== 'string' || !request.prompt.trim() ||
        Buffer.byteLength(request.prompt) > 65536 ||
        createHash('sha256').update(request.prompt).digest('hex') !== r.taskDigest ||
        typeof r.model !== 'string' || !r.model.trim() ||
        typeof r.decisionReply !== 'boolean' || typeof r.pressure !== 'boolean' ||
        typeof r.permissions.write !== 'boolean' ||
        (r.pressure && r.role !== 'repair') ||
        !Number.isSafeInteger(r.maxTurns) || r.maxTurns < 1 ||
        (r.maxBudgetUsd != null && (!Number.isFinite(r.maxBudgetUsd) || r.maxBudgetUsd <= 0)) ||
        (r.decisionReply && (r.maxTurns > 8 || !Number.isSafeInteger(r.maxTokens) ||
          r.maxTokens < 1 || r.maxTokens > 96000)) ||
        (!r.decisionReply && r.maxTokens != null)) return refuse();
    const key = createHash('sha256').update(identity.attemptId + ':' + identity.agent).digest('hex').slice(0, 32);
    if (r.backgroundKey !== key || r.job !== 'request-' + key) return refuse();
    const expected = {
      agent: r.agent, cwd: r.workspace, prompt: request.prompt, model: r.model,
      backgroundKey: key, priority: 'critical',
      permissions: { read: true, write: r.permissions.write, send: false, destructive: false },
      maxTurns: r.maxTurns, ...(r.role == null ? {} : { role: r.role }),
      ...(r.maxBudgetUsd == null ? {} : { maxBudgetUsd: r.maxBudgetUsd }),
      ...(r.decisionReply ? { maxTokens: r.maxTokens } : { resultSchema: ALERT_RESULT_SCHEMA }),
    };
    if (!isDeepStrictEqual(request, expected)) return refuse();
    // A caller-provided schema path never reaches this validator.
    validateDispatchRequest(expected, { background: true });
    return { ok: true, inspectionOnly: true, job: r.job, taskDigest: r.taskDigest };
  } catch { return refuse(); }
}


// Receipts are process-local observations, not caller-provided authority. The worker must first
// verify the inherited detached parent envelope; this helper cannot create an orchestrator scope.
const consumedAlertIntakes = new WeakMap();

export function takeConsumedAlertIntake(receipt, job, selection, request) {
  const consumed = receipt && consumedAlertIntakes.get(receipt);
  if (!consumed || consumed.job !== job ||
      !isDeepStrictEqual(consumed.selection, selection) ||
      !isDeepStrictEqual(consumed.request, request)) return false;
  consumedAlertIntakes.delete(receipt);
  return true;
}

/** Verify and consume the exact local claim carried in a verified detached payload. */
export async function consumeDetachedAlertIntake(payload, job, dependencies = {}) {
  const refuse = () => ({ ok: false, failureKind: 'alert-intake-unavailable', launchPrevented: true,
    error: 'The exact local alert intake claim could not be consumed.' });
  try {
    const { request, controls, model, selection } = payload ?? {};
    const handoff = selection?.alertResponse;
    if (!handoff || Object.keys(handoff).sort().join(',') !== 'digest,identity' ||
        !/^[a-f0-9]{64}$/.test(handoff.digest || '') ||
        !isDeepStrictEqual(controls, {}) || model !== undefined ||
        !isDeepStrictEqual(selection, { cwd: request?.cwd, exactModel: request?.model, alertResponse: handoff })) return refuse();
    const inspected = await inspectAlertResponseOwner(handoff.identity, dependencies);
    if (!inspected.ok) return inspected;
    const verified = verifyAlertRequest(handoff.identity, request, inspected.reservation);
    if (!verified.ok) return verified;
    const fingerprint = reservationFingerprint(handoff.identity, inspected.reservation);
    if (!fingerprint || fingerprint.job !== job || fingerprint.digest !== handoff.digest) return refuse();
    const dispatch = validateDispatchRequest({ ...request, includedPlanOnly: true, queueIfExhausted: false }, { background: true });
    const factory = dependencies.storeFactory ?? (() => alertReservationStore(job));
    for (let i = 0; i < 8; i++) {
      const hold = await (dependencies.manualRefusal ?? manualOrchestrationRefusal)();
      if (hold) return hold;
      if (process.env.TR_META_HARNESS_RUN) return refuse();
      const store = await factory();
      const prior = store.read(null);
      if (!prior || prior.schemaVersion !== 2 || prior.job !== job || prior.digest !== fingerprint.digest ||
          typeof prior.claimedAt !== 'string' || !Number.isFinite(Date.parse(prior.claimedAt)) ||
          Object.hasOwn(prior, 'consumedAt')) return refuse();
      try {
        store.write({ ...prior, consumedAt: new Date().toISOString() });
      } catch (error) {
        if (String(error.message).includes('version conflict')) continue;
        return refuse();
      }
      const receipt = { ok: true, job };
      consumedAlertIntakes.set(receipt, { job, selection: structuredClone(selection), request: structuredClone(dispatch) });
      return { ...receipt, dispatch, receipt };
    }
  } catch { /* fail closed, never return private task or store diagnostics */ }
  return refuse();
}
