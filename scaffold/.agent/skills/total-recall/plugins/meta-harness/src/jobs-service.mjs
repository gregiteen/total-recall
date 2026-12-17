import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { launchBackgroundDispatch, launchDetachedJob } from './background-dispatch.mjs';
import { appendCommand, jobPaths, waitingRequests } from './control.mjs';
import { allowsIncludedDispatch } from './dispatch.mjs';
import { validateDispatchRequest } from './dispatch-request.mjs';
import { hostModule } from './executor.mjs';
import { readIncludedPolicy } from './included-usage.mjs';
import { cancelJob, exactJob, jobDisplay, jobPage, validJobId, observeRecoveryAttempt, missingRecoveryReceipt } from './jobs.mjs';
import { readProgressStatus } from './worker.mjs';
import { cancelIncludedJob, hostAdmissionJob, hostAdmissionResult, includedJobDisplay, includedJob, orchestrationJob, orchestrationResult, assertWorkspaceAllowed, assertBoundedDiscreteTask } from './usage-queue.mjs';
import { headCommit, isDirty, isGitRepo } from './worktree.mjs';
import { heldForCapacity, readCapacityStatus, canReserveCapacity } from './capacity.mjs';
import { meshCheckoutPath, meshCheckoutDiskPath, validPlacementRepository } from './mesh-checkout.mjs';
import { manualOrchestrationRefusal } from './configuration.mjs';
import { reservedGateRepair } from './gate-repair-owner.mjs';
import { claimAlertResponseIntake } from './alert-response-owner.mjs';
import { isOrchestratorContext, runInOrchestratorContext, SUBMISSION } from './submission-guard.mjs';
import { verifyPeerJobAdmission, peerJobActionRequiresAdmission } from './peer-admission.mjs';

export function jobError(status, message) {
  return Object.assign(new Error(message), { status });
}

export function jobBody(body, fields) {
  if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some(key => !fields.includes(key))) {
    throw jobError(400, 'Invalid job request fields.');
  }
  return body;
}

export function jobText(value, field, max = 65536) {
  if (typeof value !== 'string' || !value.trim() || value.includes('\0') || Buffer.byteLength(value) > max) {
    throw jobError(400, `Invalid ${field}.`);
  }
  return value;
}

function workspace(cwd) {
  if (!path.isAbsolute(cwd)) throw jobError(400, 'An absolute workspace is required.');
  try {
    const real = fs.realpathSync(cwd);
    if (fs.statSync(real).isDirectory()) return real;
  } catch (error) {
    if (!['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes(error.code)) throw error;
  }
  throw jobError(404, 'The selected workspace is unavailable.');
}

async function resolveSelection(brain, cwd, { exactProject = false } = {}) {
  if (brain === undefined) return { cwd: workspace(cwd ?? process.cwd()) };
  const registry = await hostModule('brain-registry');
  const globalDir = registry.globalBrainDirFor();
  if (brain === 'global') {
    if (!registry.isBrainEnabled(globalDir)) throw jobError(409, 'The selected brain is switched off.');
    return { cwd: workspace(cwd ?? os.homedir()), layer: 'global' };
  }
  const projectId = brain.replace(/^project:/, '');
  const matches = registry.readRegisteredProjects().filter(row => row.project_id === projectId || !exactProject && row.name === projectId);
  if (exactProject && matches.length > 1) throw jobError(409, 'The selected project registration is ambiguous.');
  const project = matches.length === 1 ? matches[0] : null;
  if (project?.brainDir && !registry.isBrainEnabled(project.brainDir)) throw jobError(409, 'The selected brain is switched off.');
  if (!project?.path || !project.brainDir || !fs.existsSync(path.join(project.brainDir, 'memory-vault'))) {
    throw jobError(404, 'The selected brain has no registered dispatch workspace.');
  }
  return { cwd: workspace(project.path) };
}

export async function verifyPlacementWorkspace({ projectId, revision }) {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(jobText(projectId, 'project ID', 36)) ||
      !/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(jobText(revision, 'source revision', 64))) {
    throw jobError(400, 'An exact project ID and source revision are required.');
  }
  const { cwd } = await resolveSelection(`project:${projectId}`, undefined, { exactProject: true });
  if (!isGitRepo(cwd) || headCommit(cwd) !== revision || isDirty(cwd)) {
    throw Object.assign(jobError(409, 'The registered peer checkout is dirty or differs from the source revision.'),
      { canProvision: true });
  }
  return { cwd, revision };
}

async function planPlacementWorkspace({ projectId, revision, repository, key }) {
  if (repository !== undefined && (!validPlacementRepository(repository) || !/^[a-f0-9]{32}$/.test(key || ''))) {
    throw jobError(400, 'A supported credential-free Git origin and job key are required.');
  }
  try { return await verifyPlacementWorkspace({ projectId, revision }); }
  catch (error) {
    if (repository === undefined || error.status !== 404 && !error.canProvision) throw error;
    return { cwd: meshCheckoutPath(`request-${key}`), revision, provision: true };
  }
}

async function createPlacedOrchestration(body) {
  const refusal = await manualOrchestrationRefusal();
  if (refusal) throw jobError(403, refusal.error);
  if (process.env.TR_META_HARNESS_RUN) throw jobError(403, 'A managed worker cannot submit Metaharness jobs.');
  const { args, key, projectId, revision, repository, workspace: expected } =
    jobBody(body, ['args', 'key', 'projectId', 'revision', 'repository', 'workspace']);
  if (!/^[a-f0-9]{32}$/.test(jobText(key, 'job key', 32)) || !Array.isArray(args) ||
      args.some(arg => typeof arg !== 'string' || arg.includes('\0')) || Buffer.byteLength(JSON.stringify(args)) > 65536) {
    throw jobError(400, 'Invalid orchestration request.');
  }
  const { portableOrchestration, replayArguments } = await import('../cli.mjs');
  if (!portableOrchestration(args)) throw jobError(403, 'This orchestration requires its origin node.');
  const { cwd, provision } = await planPlacementWorkspace({ projectId, revision, repository, key });
  if (expected !== undefined && expected !== cwd) throw jobError(409, 'The destination checkout changed after placement.');
  const id = 'request-' + key;
  // Existing idempotent requests remain observable even after capacity changes.
  if (!exactJob(id)) {
    const capacity = await readCapacityStatus({ cwd: provision ? meshCheckoutDiskPath(id, cwd) : cwd });
    if (!canReserveCapacity(capacity)) throw jobError(409, 'Destination capacity is unavailable before submission.');
  }
  const identity = { projectId, revision, ...(provision ? { repository } : {}) };
  const argv = ['node', 'total-recall', 'meta-harness', ...replayArguments(args, cwd), '--node', 'local'];
  const entry = new URL('../cli.mjs', import.meta.url).href;
  const child = new URL('./detached-admission.mjs', import.meta.url).href;
  return runInOrchestratorContext(() => launchDetachedJob(id => ['--input-type=module', '-e',
    `Promise.all([import(${JSON.stringify(entry)}),import(${JSON.stringify(child)})]).then(([m,a])=>a.runDetachedCommand(${JSON.stringify(argv)},${JSON.stringify(id)},${JSON.stringify(identity)},m.run)).catch(e=>{console.error(e.message);process.exitCode=1})`],
  { key, admission: { purpose: 'placement', request: [argv, identity] } }));
}

function recoveryReason(recovery) {
  if (recovery?.needsReview && recovery?.canRetry === false) return 'The original job requires an owner review before it can resume.';
  if (['quota', 'included-usage-exhausted'].includes(recovery?.failureKind)) return 'The original job is waiting for included provider usage.';
  if (recovery?.failureKind === 'billing-policy') return 'The original job is waiting for an eligible billing policy.';
  if (recovery?.failureKind === 'auth') return 'The original job is waiting for provider authentication.';
  if (recovery?.failureKind !== 'host-capacity') return recovery?.queued ? 'The original job is retained in the recovery queue.' : null;
  const reasons = recovery.capacity?.reasons ?? [];
  const descriptions = [];
  if (reasons.includes('load-per-core-limit')) descriptions.push('The selected node is under heavy load.');
  if (reasons.includes('managed-job-limit')) descriptions.push('The selected node is already running its maximum number of jobs.');
  if (reasons.some(reason => reason.endsWith('-unavailable'))) descriptions.push('The selected node’s capacity could not be measured.');
  return descriptions.length ? descriptions.join(' ') : 'The selected node has reached its capacity limit.';
}

export async function createDispatchJob(body, { launch = launchBackgroundDispatch, resolve = resolveSelection, usagePolicy = readIncludedPolicy, capacityStatus = readCapacityStatus } = {}) {
  const refusal = await manualOrchestrationRefusal();
  if (refusal) throw jobError(403, refusal.error);
  if (process.env.TR_META_HARNESS_RUN) throw jobError(403, 'A managed worker cannot submit Metaharness jobs.');
  // A held dispatch offloaded from a saturated origin keeps its structured result contract and model role.
  const { prompt, brain, agent = 'codex', model, cwd, role, offloaded, ...controls } =
    jobBody(body, ['prompt', 'brain', 'agent', 'model', 'cwd', 'role', 'offloaded', 'resultSchema', 'goal',
      'internalReasoning', 'maxTurns', 'maxTokens', 'maxBudgetUsd', 'timeoutMs', 'approvalPolicy', 'questionTimeoutMs']);
  const { resultSchema } = controls;
  if (resultSchema !== undefined && typeof resultSchema !== 'boolean' &&
      (!resultSchema || typeof resultSchema !== 'object' || Array.isArray(resultSchema))) {
    throw jobError(400, 'Invalid result schema.');
  }
  jobText(prompt, 'prompt');
  if (!/^[a-z][a-z0-9-]{0,63}$/.test(jobText(agent, 'agent', 64))) throw jobError(400, 'Invalid agent.');
  if (model !== undefined) jobText(model, 'model', 256);
  if (brain !== undefined) jobText(brain, 'brain', 256);
  if (cwd !== undefined) jobText(cwd, 'cwd', 4096);
  const policy = await usagePolicy();
  if (Array.isArray(policy?.disabledHarnesses) && policy.disabledHarnesses.includes(agent)) {
    throw jobError(403, `Harness "${agent}" is disabled by operator.`);
  }
  if (!allowsIncludedDispatch(agent, policy)) {
    throw jobError(403, 'This job requires included usage on its execution node.');
  }
  const selection = await resolve(brain, cwd);
  const targetCwd = cwd === undefined ? selection.cwd : workspace(cwd);
  try {
    assertWorkspaceAllowed(targetCwd);
    assertBoundedDiscreteTask(prompt);
  } catch (error) {
    throw jobError(403, error.message);
  }
  let request;
  try {
    request = validateDispatchRequest({
      prompt, agent, ...(model === undefined ? {} : { model }), cwd: targetCwd,
      ...controls, ...(role === undefined ? {} : { role }),
      ...(offloaded === undefined ? {} : { offloaded }),
    }, { background: true });
  } catch (error) {
    // An invalid request is a refusal the caller can act on, never a server failure.
    throw error.status ? error : jobError(400, error.message);
  }
  if (offloaded === true) {
    const capacity = await capacityStatus({ cwd: targetCwd });
    if (!canReserveCapacity(capacity)) throw jobError(409, 'Destination capacity is unavailable before submission.');
  }
  const launchResult = await runInOrchestratorContext(() => launch(request, { selection }));
  if (!launchResult.held) return { job_id: launchResult.job };
  const recovery = heldForCapacity(launchResult.job, launchResult.capacity);
  return { job_id: launchResult.job, state: 'queued', recovery, hold_reason: recoveryReason(recovery) };
}

/** Native local alert submission: only a persisted, verified owner identity is accepted. */
export async function submitAlertResponse(identity, {
  loadOwner = async () => {
    const { loadPluginModule } = await hostModule('plugin-runtime');
    return loadPluginModule('operator-alerts', 'response-owner', { activeRequired: true });
  }, manualRefusal = manualOrchestrationRefusal, launch = launchBackgroundDispatch,
  lookup = exactJob, claimDependencies = {},
} = {}) {
  const refusal = await manualRefusal();
  if (refusal) return refusal;
  const denied = (failureKind, error) => ({ ok: false, failureKind, launchPrevented: true, error });
  if (process.env.TR_META_HARNESS_RUN || !identity ||
      Object.keys(identity).sort().join(',') !== 'agent,attemptId,conditionKey' ||
      !/^[a-f0-9]{64}$/.test(identity.conditionKey || '') ||
      !/^[a-f0-9]{32}$/.test(identity.attemptId || '') ||
      !/^[a-z][a-z0-9-]{0,63}$/.test(identity.agent || '')) {
    return denied('submission-bypass', 'An exact local alert owner identity is required.');
  }
  let owner, request;
  try {
    owner = await loadOwner();
    request = await owner.buildReservedAlertRequest(identity);
  } catch { /* An unavailable owner cannot grant execution. */ }
  if (!request) return denied('alert-owner-unavailable', 'The current local alert request could not be verified.');
  const claim = await claimAlertResponseIntake(identity, request, {
    ...claimDependencies, manualRefusal, loadOwner: async () => owner,
  });
  if (!claim.ok) return claim;
  const unconfirmed = () => ({ ok: false, unconfirmed: true, job: claim.job,
    failureKind: 'alert-intake-unconfirmed', error: 'The original alert intake requires receipt reconciliation; do not submit again.' });
  const observe = reused => {
    try {
      const job = lookup(claim.job);
      if (job?.record?.job === claim.job && job.record.alertIntakeDigest === claim.digest) {
        return { ok: true, job: claim.job, ...(job.log ? { log: job.log } : {}), ...(reused ? { reused: true } : {}) };
      }
    } catch { /* Observation failure is not evidence of absence. */ }
    return unconfirmed();
  };
  if (!claim.claimed) return observe(true);
  const hold = await manualRefusal();
  if (hold) return hold;
  if (process.env.TR_META_HARNESS_RUN) return denied('worker-submission', 'A managed worker cannot submit an alert job.');
  try {
    const result = await runInOrchestratorContext(() => launch(request, {
      selection: { cwd: request.cwd, exactModel: request.model,
        alertResponse: { identity, digest: claim.digest } },
    }));
    if (result?.job !== claim.job) return unconfirmed();
    return observe(result.reused === true);
  } catch { return unconfirmed(); }
}

/** Only the canonical Code Quality reservation can launch an isolated, retained repair. */
export async function submitGateRepair(caseId, { load = reservedGateRepair, launch = launchBackgroundDispatch,
  lookup = exactJob, manualRefusal = manualOrchestrationRefusal, route } = {}) {
  const refusal = await manualRefusal();
  if (refusal) return refusal;
  if (process.env.TR_META_HARNESS_RUN || !/^[a-f0-9]{24}$/.test(caseId || '')) {
    return { ok: false, failureKind: 'submission-bypass', launchPrevented: true };
  }
  let contract;
  try { contract = await load(caseId); }
  catch (error) { return { ok: false, failureKind: 'workspace', launchPrevented: true, error: error.message }; }
  const { cwd, key, goal, revision, branch } = contract;
  if (contract.caseId !== caseId || !/^[a-f0-9]{32}$/.test(key || '') ||
      !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(revision || '') || branch !== 'codex/quality-' + caseId) {
    return { ok: false, failureKind: 'workspace', launchPrevented: true, error: 'Invalid canonical repair reservation.' };
  }
  const job = 'request-' + key;
  if (lookup(job)) return { ok: true, job, reused: true };
  route ??= (await import('./router.mjs')).routeTask;
  const selected = await route(goal, { cwd, role: 'Repair', node: 'local', includedPlanOnly: true,
    permissions: { read: true, write: true } });
  if (!selected?.ok || !selected.selected || !selected.model) return { ...selected, ok: false, launchPrevented: true };
  const request = validateDispatchRequest({ agent: selected.selected, model: selected.model, cwd, prompt: goal, backgroundKey: key,
    timeoutMs: 480_000, maxTurns: 20, maxTokens: 24000, includedPlanOnly: true, queueIfExhausted: false, role: 'Repair',
    permissions: { read: true, write: true, send: false, destructive: false } }, { background: true });
  return runInOrchestratorContext(() => launch(request, { selection: { cwd, exactModel: request.model,
    gateRepair: { caseId, cwd, revision, branch, goal } } }));
}

/** In-process owner operation for durable, scoped Lesson Review follow-ups. */
export async function submitLessonOrchestration(body, {
  launch = launchDetachedJob, lookup = orchestrationJob,
} = {}) {
  const refusal = await manualOrchestrationRefusal();
  if (refusal) throw jobError(403, refusal.error);
  if (process.env.TR_META_HARNESS_RUN) throw jobError(403, 'A managed worker cannot submit Metaharness jobs.');
  const { key, cwd, goal, commandName, includedPlanOnly, autoLand, permissions } =
    jobBody(body, ['key', 'cwd', 'goal', 'commandName', 'includedPlanOnly', 'autoLand', 'permissions', 'approvalPolicy']);
  if (!/^[a-f0-9]{32}$/.test(jobText(key, 'job key', 32))) throw jobError(400, 'Invalid job key.');
  jobText(goal, 'goal');
  if (commandName !== undefined && !/^[a-z][a-z0-9-]{0,63}$/.test(jobText(commandName, 'command name', 64))) {
    throw jobError(400, 'Invalid command name.');
  }
  jobBody(permissions, ['read', 'write']);
  if (includedPlanOnly !== true || autoLand !== false || permissions.read !== true || permissions.write !== true) {
    throw jobError(403, 'Lesson jobs require included usage and an isolated write workspace without publication.');
  }
  const workdir = workspace(jobText(cwd, 'workspace', 4096));
  if (!isGitRepo(workdir)) throw jobError(400, 'The lesson workspace is not a Git repository.');
  const job = `request-${key}`;
  const fingerprint = createHash('sha256').update(JSON.stringify([workdir, goal, commandName])).digest('hex');
  const prior = await lookup(job);
  if (prior) {
    if (prior.lesson?.fingerprint !== fingerprint || prior.workspace !== workdir) throw jobError(409, 'The job key belongs to another request.');
    return { ok: true, job, reused: true };
  }
  const worker = fileURLToPath(new URL('./lesson-orchestration-worker.mjs', import.meta.url));
  const input = JSON.stringify({ cwd: workdir, goal, lesson: { commandName, fingerprint } });
  return runInOrchestratorContext(() => launch(id => [worker, id], { key, input, admission: { purpose: 'lesson', request: JSON.parse(input) } }));
}

export async function loadJob(id, job = exactJob(id)) {
  const possibleLesson = /^request-[a-f0-9]{32}$/.test(id);
  const orchestration = job?.record.operation === 'orchestrate' || (!job && possibleLesson)
    ? await orchestrationJob(id) : null;
  if (!job && orchestration?.lesson) {
    job = { id, record: { operation: 'orchestrate', startedAt: orchestration.queuedAt,
      title: orchestration.title, repo: orchestration.repo, explicitTitle: true } };
  }
  if (!job) throw jobError(404, 'Job not found.');
  const status = readProgressStatus(jobPaths(id).events);
  const hostJob = job.result?.held || orchestration?.hostCapacity ? await hostAdmissionJob(id) : null;
  // The submitting job's initial result is a handoff, not a terminal failure. Ordinary quota
  // holds may have a separate durable queue ID; follow only the exact link in that receipt.
  const linked = !orchestration && job.result?.queued === true && validJobId(job.result.queueId)
    ? job.result.queueId : null;
  const owner = hostJob || (linked ? await includedJob(linked) : null);
  if (owner) {
    const recovery = { ...hostAdmissionResult(owner), ...(owner.status === 'waiting' ? {
      queued: true, queueId: owner.id, needsReview: owner.needsReview === true, canRetry: owner.canRetry === true,
    } : {}) };
    const state = { waiting: 'queued', completed: 'finished' }[owner.status] || owner.status;
    const receipt = observeRecoveryAttempt(owner);
    const attemptId = receipt.attemptId;
    const attempt = attemptId && readProgressStatus(jobPaths(attemptId).events);
    const terminal = ['finished', 'cancelled', 'failed'].includes(state);
    const result = receipt.missing ? missingRecoveryReceipt(id, owner.id) : terminal && !receipt.finalizing ? {
      ...(receipt.result || {}), ...recovery, job: id,
      ...(owner.id !== id ? { queueId: owner.id } : {}),
    } : null;
    const observedState = receipt.missing ? 'failed' : receipt.finalizing ? 'running'
      : state === 'running' && attempt?.state === 'stalled' ? 'stalled' : state;
    return { job, status: attempt || status, state: observedState, finalizing: receipt.finalizing === true,
      result, recovery, orchestration, attemptId, queueId: owner.id, hostAdmission: hostJob || undefined };
  }
  if (orchestration) {
    const state = orchestration.lesson && orchestration.needsReview ? 'failed'
      : { waiting: 'queued', completed: 'finished' }[orchestration.status] || orchestration.status;
    const recovery = { ...orchestrationResult(orchestration), canRetry: orchestration.canRetry === true };
    const single = orchestration.subtasks?.length === 1 ? orchestration.subtasks[0] : null;
    const deliverable = single ? Object.fromEntries(['branch', 'commit', 'harness', 'structured', 'attempts']
      .filter(key => single[key] !== undefined).map(key => [key, single[key]])) : {};
    const result = ['finished', 'cancelled', 'failed'].includes(state) ? { ...recovery, ...deliverable } : null;
    return { job, status, state, result, recovery, orchestration, queueId: orchestration.id };
  }
  const result = job.result || (status?.result?.failureKind === 'lost' ? status.result : null);
  const state = result ? (result.cancelled ? 'cancelled' : result.ok ? 'finished' : 'failed')
    : status?.state === 'stalled' ? 'stalled' : 'running';
  const queued = job.record.operation === 'usage-retry'
    ? await includedJobDisplay(job.record.parentJob) : null;
  return { job, status, result, state, queued };
}

function summary({ job, status, state, queued, orchestration }) {
  return {
    job_id: job.id, state, operation: job.record.operation, started_at: job.record.startedAt,
    title: jobDisplay(job.record, { queued: queued || orchestration, threadTitle: job.result?.threadId && job.result.title }).title,
    last_event_at: status?.last_event_at ?? null,
    agent: status?.harness === job.record.operation ? null : status?.harness ?? null,
  };
}

function jobSnapshot(snapshot) {
  const { job, state, recovery } = snapshot;
  return { job_id: job.id, state, hold_reason: state === 'queued' ? recoveryReason(recovery) : null };
}

const EVENT_BATCH_BYTES = 256 * 1024;
const MAX_EVENT_BYTES = 4 * 1024 * 1024;

/** Journal cursors are byte offsets following a complete JSONL record. */
function readJournal(file, cursor) {
  let fd;
  try { fd = fs.openSync(file, 'r'); }
  catch (error) { if (error.code === 'ENOENT') return { events: [], end: true }; throw error; }
  try {
    const size = fs.fstatSync(fd).size;
    if (cursor && cursor <= size) {
      const previous = Buffer.alloc(1);
      fs.readSync(fd, previous, 0, 1, cursor - 1);
      if (previous[0] !== 10) throw jobError(400, 'Invalid job event cursor.');
    }
    const remaining = Math.max(0, size - cursor);
    let length = Math.min(EVENT_BATCH_BYTES, remaining);
    let data, bytes, end;
    for (;;) {
      data = Buffer.alloc(length);
      bytes = fs.readSync(fd, data, 0, length, cursor);
      end = bytes ? data.lastIndexOf(10, bytes - 1) : -1;
      if (end >= 0 || length >= remaining) break;
      if (length >= MAX_EVENT_BYTES) throw jobError(503, 'The job event exceeds the streaming limit.');
      length = Math.min(length * 2, remaining);
    }
    const events = [];
    for (let from = 0; from <= end;) {
      const to = data.indexOf(10, from);
      if (to > from) {
        let entry;
        try {
          entry = JSON.parse(data.toString('utf8', from, to));
          if (!entry || typeof entry !== 'object' || Array.isArray(entry) || typeof entry.kind !== 'string') throw new Error('Invalid event');
        } catch {
          // A failed append can be followed by another writer. Report the corrupt
          // complete record explicitly and advance only across its newline.
          entry = { kind: 'journal-warning', text: 'An unreadable journal record was omitted.', journalIncomplete: true };
        }
        events.push({ seq: cursor + to + 1, entry });
      }
      from = to + 1;
    }
    const atEnd = cursor + bytes >= size;
    return { events, end: atEnd, size, incompleteTail: atEnd && bytes > end + 1 };
  } finally { fs.closeSync(fd); }
}

function eventBatch(snapshot, cursor) {
  const { job, status, result, state } = snapshot;
  const { events, end, size = 0, incompleteTail } = readJournal(jobPaths(job.id).events, cursor);
  if (cursor > size + (result ? 2 : 0)) throw jobError(400, 'Invalid job event cursor.');
  const timestamp = status?.last_event_at || job.record.startedAt;
  const frame = (type, seq, data, at = timestamp) => ({
    type, data: { ...data, job_id: job.id, seq, timestamp: at },
  });
  const frames = events.map(({ seq, entry }) => {
    switch (entry.kind) {
      case 'start':
      case 'resume': return frame('status', seq, { ...entry, state: 'running' }, entry.t);
      case 'stall': return frame('status', seq, { ...entry, state: 'stalled' }, entry.t);
      case 'hold':
      case 'queued': return frame('status', seq, { ...entry, state: 'queued' }, entry.t);
      case 'question':
      case 'approval': return frame(entry.kind, seq, { ...entry, request_id: entry.requestId }, entry.t);
      default: return frame('event', seq, entry, entry.t);
    }
  });
  if (end && result) {
    if (cursor < size + 1) frames.push(frame('status', size + 1, { state,
      ...(incompleteTail ? { journalIncomplete: true, journalWarning: 'The terminal journal contains an incomplete final record.' } : {}) }));
    if (cursor < size + 2) frames.push(frame('result', size + 2, { result }));
  }
  return { frames, more: !end, done: end && Boolean(result), snapshot: jobSnapshot(snapshot) };
}

/** This exact owner operation runs locally and on a selected Mesh peer. */
export async function runVerifiedPeerJobAction(action, args, packet) {
  await verifyPeerJobAdmission(action, args, packet);
  return runInOrchestratorContext(() => runJobAction(action, args), SUBMISSION.ORCHESTRATOR_ISSUED);
}

export async function runJobAction(action, args) {
  if (peerJobActionRequiresAdmission(action) && !isOrchestratorContext()) throw jobError(403, 'Verified orchestration owner required for job creation.');
  if (action === 'create') return createDispatchJob(args);
  if (action === 'orchestrate-placement') return createPlacedOrchestration(args);
  if (action === 'workspace') {
    // Read-only work from a workspace with no registered project runs in the destination's global brain workspace.
    if (args?.brain === 'global' && Object.keys(args).length === 1) return resolveSelection('global');
    const { projectId, revision, repository, key } = jobBody(args, ['projectId', 'revision', 'repository', 'key']);
    if (revision !== undefined) return planPlacementWorkspace({ projectId, revision, repository, key });
    if (repository !== undefined || key !== undefined) throw jobError(400, 'Git placement requires an exact commit.');
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(jobText(projectId, 'project ID', 36))) {
      throw jobError(400, 'An exact registered project ID is required.');
    }
    return resolveSelection(`project:${projectId}`, undefined, { exactProject: true });
  }
  if (action === 'list') {
    const ids = jobPage({ limit: args.limit + 1, offset: args.offset });
    const jobs = (await Promise.all(ids.slice(0, args.limit).map(async id => {
      // Reservations have no receipt until their worker starts.
      const job = exactJob(id);
      return job ? summary(await loadJob(id, job)) : null;
    }))).filter(Boolean);
    return { jobs, next_offset: ids.length > args.limit ? args.offset + args.limit : null };
  }
  const snapshot = await loadJob(args.id);
  switch (action) {
    case 'get':
      return { ...summary(snapshot), ...jobSnapshot(snapshot), result: snapshot.result, waiting: snapshot.result || snapshot.finalizing ? [] : waitingRequests(snapshot.attemptId || args.id),
        ...(snapshot.finalizing ? { finalizing: true } : {}),
        ...(snapshot.state === 'queued' ? { recovery: snapshot.recovery || orchestrationResult(snapshot.orchestration) } : {}) };
    case 'events': {
      // A short destination-side wait avoids opening an SSH session on every idle tick.
      const deadline = Date.now() + (args.waitMs === 8000 ? args.waitMs : 0);
      let batch = eventBatch(snapshot, args.cursor);
      while (!batch.frames.length && !batch.done && !batch.more &&
          batch.snapshot.state === args.knownState && batch.snapshot.hold_reason === args.knownHoldReason &&
          Date.now() < deadline) {
        await delay(250);
        batch = eventBatch(await loadJob(args.id), args.cursor);
      }
      return batch;
    }
    case 'reply':
    case 'approve':
    case 'cancel':
      if (snapshot.finalizing) throw jobError(409, 'The recovery is finalizing its terminal receipt.');
      if (snapshot.result) throw jobError(409, 'The job has finished.');
      try {
        if (action === 'cancel') {
          if (snapshot.state === 'queued') await cancelIncludedJob(snapshot.queueId || args.id);
          else await cancelJob(snapshot.attemptId || args.id, { exact: true });
          return { ok: true, state: 'cancelled' };
        }
        const { command } = await appendCommand(snapshot.attemptId || args.id,
          { ...args.command, type: action }, { local: true, exact: true });
        return { ok: true, command_id: command.id };
      } catch (error) {
        if (error.code) throw error;
        throw jobError(409, error.message);
      }
    default:
      throw jobError(400, 'Unsupported job operation.');
  }
}
