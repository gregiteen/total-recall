/**
 * Detached runner for one alert response: asks Metaharness to choose a harness and start the
 * agent and records the exact job for the scheduled reconciler.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { pressureEvent, pressureWorkspace } from './pressure-response.mjs';
import { nativeHostRoot, PluginStateStore } from './ssss-store.mjs';
import { buildTask, saveResponse, recordStore, readResponderConfig, DISPATCH_LEASE_MS } from './responder.mjs';
import { parseSourceContext, safeAlertText, verifyLocalOwner } from './source-context.mjs';

const STEP_TIMEOUT_MS = 120_000;
const SETTLE_MS = 45_000;
const SETTLE_STEP_MS = 5_000;
const MAX_HARNESSES = 3;
const TERMINAL = new Set(['failed', 'cancelled', 'completed', 'succeeded', 'done', 'finished', 'interrupted']);
const OWNER_POLICY_REFUSALS = new Set(['submission-bypass', 'manual-orchestration-only', 'worker-submission',
  'alert-owner-unavailable', 'alert-owner-remote-unavailable', 'alert-request-mismatch',
  'alert-reservation-conflict', 'alert-intake-unavailable']);

/** An explicit authority refusal applies to the submission, not the selected harness. */
export function ownerPolicyRefusal(outcome) {
  return outcome?.launchPrevented === true && OWNER_POLICY_REFUSALS.has(outcome.failureKind);
}
const RESOLUTION_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['resolution', 'summary', 'evidence'],
  properties: {
    resolution: { type: 'string', enum: ['resolved', 'blocked', 'retry'] },
    summary: { type: 'string', minLength: 1, maxLength: 500 },
    evidence: { type: 'array', maxItems: 8, items: { type: 'string', minLength: 1, maxLength: 500 } },
  },
};

/** System Monitor alerts are repair jobs: Metaharness runs them only on Claude Opus or Codex gpt-6.2-sol. */
export const isRepairAlert = record => record?.source === 'system-monitor';

/** Metaharness owns the choice of harness and the run. The task goes in on stdin, never on a command line. */
export function dispatchRequest(record, agent, model, backgroundKey) {
  return {
    agent, cwd: record.workspace, prompt: record.task,
    ...(isRepairAlert(record) ? { role: 'repair' } : {}),
    // Metaharness drains critical alerts immediately after mission work.
    priority: 'critical',
    permissions: { read: true, write: !record.pressure && record.verified_owner === true && record.allow_verified_deploys === true }, maxTurns: record.max_turns,
    ...(model ? { model } : {}),
    ...(backgroundKey ? { backgroundKey } : {}),
    ...(!record.decision_reply ? { resultSchema: RESOLUTION_SCHEMA } : {}),
    ...(record.max_tokens ? { maxTokens: record.max_tokens } : {}),
    ...(record.max_budget_usd ? { maxBudgetUsd: record.max_budget_usd } : {}),
  };
}

/**
 * Read-only owner contract for a local pending response. The persisted incident and
 * current registry/configuration, not caller-supplied workspace or task, bind the
 * reservation. This function never starts a worker or grants submission authority.
 */
export async function readReservedAlertResponse(identity, {
  readRecord = key => recordStore(key).read(null), readConfig = readResponderConfig,
  resolveOwner = verifyLocalOwner, resolvePressureWorkspace = pressureWorkspace,
  now = Date.now,
} = {}) {
  const fail = () => null;
  if (!identity || Object.keys(identity).sort().join(',') !== 'agent,attemptId,conditionKey' ||
      !/^[a-f0-9]{64}$/.test(identity.conditionKey || '') ||
      !/^[a-f0-9]{32}$/.test(identity.attemptId || '') ||
      !/^[a-z][a-z0-9-]{0,63}$/.test(identity.agent || '')) return fail();
  const record = await readRecord(identity.conditionKey);
  if (!record || record.key !== identity.conditionKey || record.attempt_id !== identity.attemptId ||
      record.agent !== identity.agent || record.status !== 'dispatching' ||
      record.execution_node || record.verified_owner !== true || !record.incident) return fail();
  const age = now() - Date.parse(record.at);
  if (!Number.isFinite(age) || age < 0 || age >= DISPATCH_LEASE_MS) return fail();
  const backgroundKey = createHash('sha256').update(identity.attemptId + ':' + identity.agent).digest('hex').slice(0, 32);
  if (record.job !== 'request-' + backgroundKey) return fail();
  const config = await readConfig();
  if (config?.enabled !== true || !Number.isSafeInteger(record.max_turns) ||
      record.max_turns < 1 || record.max_turns > config.max_turns ||
      record.source !== record.incident.source || record.event_id !== record.incident.eventId) return fail();
  if (record.max_budget_usd != null && (!Number.isFinite(record.max_budget_usd) || record.max_budget_usd <= 0 ||
      (config.max_budget_usd != null && record.max_budget_usd > config.max_budget_usd))) return fail();
  if (config.max_budget_usd != null && record.max_budget_usd == null) return fail();
  const decisionReply = Boolean(record.incident.operatorReply);
  if (decisionReply !== (record.decision_reply === true) ||
      (decisionReply && (record.max_turns > 8 || !Number.isSafeInteger(record.max_tokens) ||
        record.max_tokens < 1 || record.max_tokens > 96000)) ||
      (!decisionReply && record.max_tokens != null)) return fail();
  const isPressure = pressureEvent(record.incident);
  let owner;
  if (isPressure) {
    if (!record.pressure || record.pressure.eventId !== record.incident.eventId ||
        record.allow_verified_deploys !== false) return fail();
    const workspace = await resolvePressureWorkspace(config.system_monitor_workspace);
    if (!workspace || workspace !== record.workspace) return fail();
    owner = { workspace, name: 'system-monitor' };
  } else {
    const origin = record.incident.sourceContext?.origin;
    if (origin?.verified !== true || origin.source !== record.incident.source || record.pressure) return fail();
    owner = await resolveOwner(record.incident);
    if (!owner || owner.workspace !== record.workspace || owner.name !== record.owner_project ||
        owner.projectId !== record.owner_project_id || owner.node) return fail();
  }
  const write = !isPressure && record.allow_verified_deploys === true && config.allow_verified_deploys === true;
  return { conditionKey: identity.conditionKey, attemptId: identity.attemptId, agent: identity.agent,
    job: record.job, backgroundKey, workspace: owner.workspace, ownerProject: owner.name,
    ...(owner.projectId ? { ownerProjectId: owner.projectId } : {}),
    priority: 'critical', ...(isRepairAlert(record) ? { role: 'repair' } : {}),
    permissions: { read: true, write, send: false, destructive: false },
    maxTurns: record.max_turns, ...(record.max_budget_usd == null ? {} : { maxBudgetUsd: record.max_budget_usd }),
    decisionReply, ...(decisionReply ? { maxTokens: record.max_tokens } : {}), pressure: isPressure,
    model: typeof record.model === 'string' && record.model.trim() ? record.model : null,
    taskDigest: typeof record.task === 'string' && record.task.trim()
      ? createHash('sha256').update(record.task).digest('hex') : null };
}

/** Build an exact local request from one persisted owner snapshot; never starts a job. */
export async function buildReservedAlertRequest(identity, dependencies = {}) {
  try {
    const readRecord = dependencies.readRecord ?? (key => recordStore(key).read(null));
    if (!identity || !/^[a-f0-9]{64}$/.test(identity.conditionKey || '')) return null;
    const record = await readRecord(identity.conditionKey);
    const reservation = await readReservedAlertResponse(identity, {
      ...dependencies, readRecord: () => record,
    });
    if (!reservation || !reservation.model || typeof record.task !== 'string' ||
        !record.task.trim() || Buffer.byteLength(record.task) > 65536 ||
        createHash('sha256').update(record.task).digest('hex') !== reservation.taskDigest) return null;
    return {
      ...dispatchRequest(record, reservation.agent, reservation.model, reservation.backgroundKey),
      cwd: reservation.workspace,
      permissions: { ...reservation.permissions },
      ...(reservation.decisionReply ? { maxTokens: reservation.maxTokens } : {}),
    };
  } catch { return null; }
}

function lastJson(text) {
  for (const line of String(text || '').trim().split('\n').reverse()) {
    try { const value = JSON.parse(line); if (value && typeof value === 'object') return value; } catch { /* not the result line */ }
  }
  return null;
}

// Fixed or owner-reported reasons only: raw command output can carry private data.
function reason(step, result, reply) {
  if (result.error?.code === 'ETIMEDOUT') return `Metaharness ${step} did not answer in time`;
  if (typeof reply?.error === 'string') return safeAlertText(reply.error, 300);
  if (typeof reply?.status?.result?.error === 'string') return safeAlertText(reply.status.result.error, 300);
  return `Metaharness ${step} exited ${result.status ?? 'without a status'}`;
}

function harnessRunner(run, env, timeout = STEP_TIMEOUT_MS) {
  const binary = env.TOTAL_RECALL_BIN || 'total-recall';
  const script = binary.endsWith('.mjs');
  return (args, input) => {
    const result = run(script ? process.execPath : binary, [...(script ? [binary] : []), 'meta-harness', ...args], {
      env, input, encoding: 'utf8', timeout, maxBuffer: 16 * 1024 * 1024, stdio: ['pipe', 'pipe', 'pipe'],
    });
    return { result, reply: lastJson(result.stdout), ok: !result.error && result.status === 0 };
  };
}

const shellWord = value => "'" + value.replaceAll("'", "'\\''") + "'";

async function loadMesh() {
  const { loadPluginModule } = await import(pathToFileURL(path.join(nativeHostRoot, 'src/core/plugin-runtime.mjs')).href);
  return loadPluginModule('mesh', 'mesh');
}

async function meshRunner(node, args, input, timeoutMs = STEP_TIMEOUT_MS) {
  try {
    const mesh = await loadMesh();
    const reply = await mesh.execMeshCommand(node, ['exec', 'total-recall', ...args.map(shellWord)].join(' '), { input, timeoutMs });
    return { ok: reply.success, result: { status: reply.success ? 0 : reply.exitCode }, reply: lastJson(reply.stdout) };
  } catch { return { ok: false, result: { error: { code: 'MESH_UNAVAILABLE' } }, reply: null }; }
}

export function ownerRequest(alert) {
  return { source: safeAlertText(alert.source, 64), title: safeAlertText(alert.title, 500),
    eventId: safeAlertText(alert.eventId, 256), sourceContext: parseSourceContext(alert.sourceContext) };
}

async function findOwner(alert, preferredNode) {
  if (!preferredNode) {
    const local = verifyLocalOwner(alert);
    if (local) return local;
  }
  const mesh = await loadMesh();
  if (!await mesh.ensureMeshStatus()) return null;
  if (preferredNode && mesh.findMeshNode(preferredNode)?.self) return verifyLocalOwner(alert);
  const peers = mesh.listEnrichedMeshNodes().filter(node => !node.self && node.online && node.access?.ssh_user);
  const target = preferredNode ? mesh.findMeshNode(preferredNode)?.hostname : null;
  const candidates = preferredNode ? peers.filter(node => node.hostname === target) : peers;
  const input = JSON.stringify(ownerRequest(alert));
  const checked = await Promise.all(candidates.map(async node => {
    const { ok, reply } = await meshRunner(node.hostname, ['alerts', 'responder-owner', '--json'], input, 12_000);
    return ok && reply?.ok && typeof reply.owner?.workspace === 'string' && path.isAbsolute(reply.owner.workspace)
      ? { ...reply.owner, node: node.hostname } : null;
  }));
  const matches = checked.filter(Boolean);
  return matches.length === 1 ? matches[0] : null;
}

function jobRunner(node, run, env, timeout = STEP_TIMEOUT_MS) {
  return node ? (args, input) => meshRunner(node, ['meta-harness', ...args], input, timeout) : harnessRunner(run, env, timeout);
}

export async function observeResponseJob(job, { run = spawnSync, env = process.env, result = true, node } = {}) {
  const observed = await jobRunner(node, run, env, 5_000)(result
    ? ['watch', '--result', job, '--tail', '1', '--json']
    : ['watch', job, '--tail', '1']);
  const reply = observed.reply;
  if (reply?.ok === false && reply.error === `No job log matches ${job}`) return { state: 'missing' };
  if (!reply?.status?.state) return { state: 'unknown' };
  const state = reply.status.state;
  const terminal = TERMINAL.has(state) || reply.job?.finished === true;
  if (!terminal && state === 'stalled' && reply.job?.id === job && Array.isArray(reply.waiting)) {
    return { state, lastEventAt: reply.status.last_event_at, waiting: reply.waiting.length };
  }
  if (!terminal) return { state };
  const outcome = reply.outcome ?? reply.status.result;
  return { state, terminal, ok: outcome?.ok ?? reply.job?.ok, structured: outcome?.structured,
    failureKind: outcome?.failureKind, launchPrevented: outcome?.launchPrevented === true, error: typeof outcome?.error === 'string' ? safeAlertText(outcome.error, 300)
      : reason('job', observed.result, reply) };
}

export async function stopResponseJob(job, { run = spawnSync, env = process.env, node } = {}) {
  if (!/^[a-z0-9-]{1,120}$/.test(job)) return false;
  const { ok, reply } = await jobRunner(node, run, env, 15_000)(['cancel', job, '--json']);
  return ok && reply?.ok === true;
}

async function submitReservedAlertResponse(identity) {
  let service;
  try {
    const { loadPluginModule } = await import(pathToFileURL(path.join(nativeHostRoot, 'src/core/plugin-runtime.mjs')).href);
    service = await loadPluginModule('meta-harness', 'jobs-service', { activeRequired: true });
  } catch { /* Older or inactive installs cannot submit. */ }
  if (typeof service?.submitAlertResponse !== 'function') return { ok: false, launchPrevented: true,
    failureKind: 'alert-owner-unavailable', error: 'The installed MetaHarness native alert intake is unavailable.' };
  return service.submitAlertResponse(identity);
}

/** Reserve the exact job before launch so a dead runner can never hide a live job. */
async function start(record, { run, env, settleMs, checkpoint, submit }) {
  if (record.execution_node) return { blocked: true, failureKind: 'alert-owner-remote-unavailable',
    error: 'Remote alert intake requires a verified destination owner contract.' };
  if (!/^[a-f0-9]{64}$/.test(record.key || '') || !/^[a-f0-9]{32}$/.test(record.attempt_id || '')) {
    return { blocked: true, failureKind: 'alert-owner-unavailable', error: 'No exact alert attempt identity is available.' };
  }
  const harness = jobRunner(null, run, env);
  const route = await harness(['route', 'Investigate and repair the recorded operator alert', '--cwd', record.workspace,
    ...(isRepairAlert(record) ? ['--role', 'repair'] : []), '--json']);
  if (ownerPolicyRefusal(route.reply)) {
    return { blocked: true, failureKind: route.reply.failureKind, error: reason('route', route.result, route.reply) };
  }
  const ranked = [{ harness: route.reply?.selected, model: route.reply?.model },
    ...(Array.isArray(route.reply?.candidates) ? route.reply.candidates : [])];
  const choices = new Map();
  for (const candidate of ranked) {
    if (/^[a-z][a-z0-9-]{0,63}$/.test(candidate?.harness || '') &&
        typeof candidate.model === 'string' && candidate.model.trim() && !choices.has(candidate.harness)) {
      choices.set(candidate.harness, candidate);
    }
  }
  const agents = [...choices.values()];
  const previous = record.previous_agents ?? [];
  agents.sort((a, b) => Number(previous.includes(a.harness)) - Number(previous.includes(b.harness)));
  if (!route.ok || route.reply?.ok === false || !agents.length) return { error: route.ok && route.reply?.ok !== false
    ? 'Metaharness selected no exact harness and model for this alert' : reason('route', route.result, route.reply) };
  const tried = [];
  let last;
  for (const { harness: agent, model } of agents.slice(0, MAX_HARNESSES)) {
    const backgroundKey = createHash('sha256').update(record.attempt_id + ':' + agent).digest('hex').slice(0, 32);
    const reserved = 'request-' + backgroundKey;
    await checkpoint({ agent, model, job: reserved, intake_version: 2 });
    let reply;
    try { reply = await submit({ conditionKey: record.key, attemptId: record.attempt_id, agent }); }
    catch { /* An uncertain native submission must never be repeated. */ }
    if (!reply || reply.unconfirmed || (reply.job != null && reply.job !== reserved)) {
      return { agent, job: reserved, state: 'unconfirmed' };
    }
    const error = typeof reply.error === 'string' ? safeAlertText(reply.error, 300) : 'Native alert intake failed.';
    if (ownerPolicyRefusal(reply)) {
      return { blocked: true, agent, job: null, refused_job: reserved, failureKind: reply.failureKind, error };
    }
    // A local alert intake does not authorize queueing or forwarding to another node.
    if (reply.queued || reply.held) return { agent, job: reserved, state: 'unconfirmed' };
    if (reply.ok !== true || reply.job !== reserved) {
      if (reply.launchPrevented !== true) return { agent, job: reserved, state: 'unconfirmed' };
      last = { agent, error };
    } else {
      const found = { agent, job: reserved, log: reply.log || null };
      await checkpoint(found);
      let watch;
      for (let waited = 0; ; waited += SETTLE_STEP_MS) {
        watch = await observeResponseJob(found.job, { run, env, result: false });
        if (watch.terminal || waited >= settleMs) break;
        await delay(Math.min(SETTLE_STEP_MS, settleMs - waited));
      }
      if (!watch.terminal || watch.ok === true) return { ...found, state: watch.state, ...(tried.length ? { tried } : {}) };
      if (ownerPolicyRefusal(watch) || watch.launchPrevented !== true) {
        return { ...found, blocked: true, failureKind: watch.failureKind, error: watch.error || 'Previous execution requires review.' };
      }
      last = { ...found, error: watch.error };
    }
    tried.push({ agent: last.agent, error: last.error });
  }
  return { ...last, tried };
}

/**
 * @returns {Promise<object>} the updated record
 */
export async function runResponse(recordPath, { run = spawnSync, env = process.env, settleMs = SETTLE_MS,
  now = Date.now, resolveOwner = findOwner, resolvePressureWorkspace = pressureWorkspace, submit = submitReservedAlertResponse } = {}) {
  const file = new PluginStateStore(recordPath, 'operator-alerts');
  const pending = file.read(null);
  if (!pending || pending.status !== 'dispatching' || (!pending.incident && typeof pending.task !== 'string')) {
    throw new Error('No pending alert response in this record');
  }
  let record;
  if (pending.incident && pressureEvent(pending.incident)) {
    const workspace = pending.pressure && await resolvePressureWorkspace(pending.workspace);
    if (!workspace) {
      return saveResponse(file, { ...pending, workspace: null, verified_owner: false, status: 'blocked',
        finished_at: new Date(now()).toISOString(), error: 'No registered System Monitor source checkout was verified for this episode' });
    }
    record = { ...pending, workspace, verified_owner: true, allow_verified_deploys: false,
      task: [
        'Diagnose the verified System Monitor pressure episode in the registered System Monitor workspace.',
        'Perform read-only diagnosis with the Total Recall CLI. Read current telemetry and historical samples for the affected node, identify the responsible service if possible, and verify whether pressure has cleared.',
        'The episode identifies an affected machine. It does not authorize code, data, service, or deployment changes.',
        JSON.stringify({ pressure: pending.pressure, incident_id: pending.incident.incidentId,
          source_context: pending.incident.sourceContext }),
        'Return the required structured result with observed evidence. Use resolved only when live telemetry confirms recovery. Use blocked to identify the service and authorization needed for an unresolved condition, or retry for transient missing evidence.',
      ].join('\n\n') };
  } else {
    const origin = pending.incident?.sourceContext?.origin;
    const verifiedOrigin = origin?.verified === true && origin.source === pending.incident.source;
    let owner;
    try { owner = verifiedOrigin && await resolveOwner(pending.incident, pending.repair_node); }
    catch { /* An unavailable registry cannot grant an owner. */ }
    if (!owner) {
      return saveResponse(file, { ...pending, workspace: null, verified_owner: false, status: 'blocked',
        finished_at: new Date(now()).toISOString(), error: verifiedOrigin
          ? 'No unique registered owner checkout was verified on an enrolled node.'
          : 'The alert origin could not be bound to the claimed repair source.' });
    }
    record = { ...pending, workspace: owner.workspace, execution_node: owner.node || null, owner_project: owner.name,
      owner_project_id: owner.projectId, verified_owner: true,
      task: buildTask(pending.incident, { owner: { ...owner, verified: true }, allowVerifiedDeploys: pending.allow_verified_deploys }) };
  }
  if (pending.previous_job) record.task += `\n\nPrevious response job: ${pending.previous_job}. Read its exact receipt and verify any prior effects before repeating work.`;
  const started = await start(record, { run, env, settleMs, submit, checkpoint: async change => {
    record = { ...record, ...change };
    await file.writeInProcess(record);
  } });
  const at = new Date(now()).toISOString();
  const { blocked, ...receipt } = started;
  const outcome = blocked
    ? { ...record, ...receipt, job: receipt.job ?? null, status: 'blocked', finished_at: at }
    : receipt.error
      ? { ...record, ...receipt, job: receipt.job ?? null, status: 'failed', failed_at: at }
      : { ...record, ...receipt, status: 'dispatched', dispatched_at: at };
  return saveResponse(file, outcome);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runResponse(process.argv[2]).then((r) => { process.exitCode = r.status === 'dispatched' ? 0 : 1; })
    .catch((error) => { console.error(error.message); process.exitCode = 1; });
}
