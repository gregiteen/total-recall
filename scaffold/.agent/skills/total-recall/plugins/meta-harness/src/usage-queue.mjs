/** SSSS-backed queue for capacity holds and orchestration recovery. */
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { configDir } from './paths.mjs';
import { destinationDispatchRequest } from './dispatch-request.mjs';
import { readIncludedPolicy } from './included-usage.mjs';
import { heldForCapacity } from './capacity.mjs';
import { decisionAuthDiagnostic } from './routing-decision.mjs';
import { decisionAuthRecoveryPreview, inspectDecisionAuthParent, safeDecisionPlanningReplay } from './decision-auth-recovery.mjs';
import { classifyFailure } from './failure-classification.mjs';
import { exactJob, jobSuccessors } from './jobs.mjs';
import { readProgress } from './worker.mjs';

async function queueStore(file = 'usage-queue.json') {
  const { PluginStateStore } = await import('./ssss-store.mjs');
  return new PluginStateStore(path.join(configDir(), file), 'meta-harness');
}

function readRows(store) {
  const jobs = store.read([]);
  if (!Array.isArray(jobs) || jobs.some(job => !job?.id || typeof job.task !== 'string' || !path.isAbsolute(job.workspace || '') ||
      !['waiting', 'running', 'completed', 'cancelled', 'failed'].includes(job.status))) {
    throw new Error('Invalid included usage queue.');
  }
  return jobs;
}

async function mutateQueue(change, file, shouldWrite = () => true) {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const store = await queueStore(file);
    const jobs = readRows(store);
    const result = change(jobs);
    if (!shouldWrite(result)) return result;
    try { store.write(jobs); return result; }
    catch (error) { if (!error.message.includes('version conflict') || attempt === 7) throw error; }
  }
}

function publicJob({ replay, task, ...job }) {
  return { ...job, task: task.slice(0, 160), canRetry: Boolean(replay) && !job.needsReview };
}

function mayRetry(job) {
  return job.status === 'waiting' && Boolean(job.replay) && (!job.needsReview || safeDecisionPlanningReplay(job));
}

export async function startOrchestrationJob(id, task, workspace, controls) {
  return mutateQueue(jobs => {
    const prior = jobs.find(job => job.id === id);
    const replay = { kind: 'orchestrate', controls, checkpoint: { phase: 'planning' } };
    if (prior) {
      if (prior.status !== 'running' || prior.ownerPid !== process.pid ||
          prior.replay?.kind !== 'host-command' || prior.replay.operation !== 'orchestrate') {
        throw new Error('Orchestration job already exists.');
      }
      Object.assign(prior, { role: 'Orchestrator', replay });
      return;
    }
    jobs.push({ id, task, workspace, role: 'Orchestrator', status: 'running', attempts: 0,
      ...(controls.lesson ? { lesson: controls.lesson } : {}),
      ownerPid: process.pid, queuedAt: new Date().toISOString(),
      replay });
  });
}

export async function holdHostJob({ id, task, workspace, replay, lesson }, capacity) {
  const outcome = heldForCapacity(id, capacity);
  return mutateQueue(jobs => {
    if (jobs.some(job => job.id === id)) throw new Error('The held job already exists.');
    jobs.push({ id, task, workspace, role: replay.kind === 'orchestrate' ? 'Orchestrator' : 'Capacity',
      status: 'waiting', attempts: 0, needsReview: false, queuedAt: new Date().toISOString(),
      reason: outcome.failureKind, lastError: outcome.message, hostCapacity: capacity, replay,
      ...(lesson ? { lesson } : {}) });
    return outcome;
  });
}

export async function holdHostRetry(id, capacity) {
  const outcome = heldForCapacity(id, capacity);
  return mutateQueue(jobs => {
    updateJob(jobs, id, job => {
      if (!mayRetry(job)) throw new Error('Only a replayable waiting job can be held.');
      return { ...job, hostCapacity: capacity, hostCapacityPending: true };
    });
    return outcome;
  });
}

export async function holdHostDrain(ids, capacity) {
  const eligible = new Set(ids);
  return mutateQueue(jobs => {
    let changed = false;
    for (const job of jobs) {
      if (!eligible.has(job.id) || !mayRetry(job)) continue;
      Object.assign(job, { hostCapacity: capacity, hostCapacityPending: true });
      changed = true;
    }
    return changed;
  }, undefined, changed => changed);
}

export async function hostAdmissionJob(id) {
  const job = readRows(await queueStore()).find(row => row.id === id && row.hostCapacity);
  return job ? publicJob(job) : null;
}

export function hostAdmissionResult(job) {
  if (job.status === 'waiting' && job.hostCapacity && (job.reason === 'host-capacity' || job.hostCapacityPending)) {
    return heldForCapacity(job.id, job.hostCapacity);
  }
  return { ok: job.status === 'completed', job: job.id, error: job.lastError || null,
    failureKind: job.reason || null, ...(job.status === 'cancelled' ? { cancelled: true } : {}),
    ...(job.status === 'waiting' ? { queued: true, queueId: job.id, resetsAt: job.resetsAt || null } : {}) };
}

export async function checkpointOrchestrationJob(id, checkpoint) {
  await mutateQueue(jobs => updateJob(jobs, id, job => {
    if (job.status !== 'running' || job.ownerPid !== process.pid) throw new Error('Orchestration lost its claim.');
    return { ...job, replay: { ...job.replay, checkpoint } };
  }));
}

export async function finishOrchestrationJob(id, result) {
  return mutateQueue(jobs => publicJob(updateJob(jobs, id, job => {
    if (job.status !== 'running' || job.ownerPid !== process.pid) throw new Error('Orchestration lost its claim.');
    return { ...job, ownerPid: null, status: result.cancelled ? 'cancelled' : result.ok ? 'completed' : 'waiting',
      reason: result.failureKind || null, lastError: result.error || null, resetsAt: result.resetsAt || null,
      decisionAuth: decisionAuthDiagnostic(result.decisionAuth) ||
        (result.failureKind === 'decision' ? decisionAuthDiagnostic(result.subtasks?.find(task => task.failureKind === 'decision')?.decisionAuth) : null),
      decisionStateHash: /^[a-f0-9]{64}$/.test(result.stateHash) ? result.stateHash : null,
      needsReview: !result.ok && !result.cancelled && result.recoverable !== true,
      finishedAt: new Date().toISOString(), subtasks: result.subtasks || [],
      replay: result.ok || result.cancelled ? null : job.replay };
  })));
}

export async function orchestrationJob(id) {
  const job = readRows(await queueStore()).find(row => row.id === id && row.role === 'Orchestrator');
  return job ? publicJob(job) : null;
}

export function orchestrationResult(job) {
  return { ok: job.status === 'completed', job: job.id, mode: 'orchestrate',
    ...(job.status === 'waiting' ? { queued: true, queueId: job.id, needsReview: job.needsReview, resetsAt: job.resetsAt } : {}),
    ...(job.status === 'cancelled' ? { cancelled: true } : {}),
    error: job.lastError || null, failureKind: job.reason || null, subtasks: job.subtasks || [],
    ...(job.lesson && job.status === 'completed' && job.subtasks?.[0]?.lessonOutcome ? { lessonOutcome: job.subtasks[0].lessonOutcome } : {}),
    ...(job.decisionAuth ? { decisionAuth: job.decisionAuth } : {}) };
}

function processIsAlive(pid) {
  if (!Number.isInteger(pid) || pid < 1) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) { return error.code !== 'ESRCH'; }
}

async function recoverAbandonedJobs(jobs, now) {
  const abandoned = job => job.status === 'running' && job.ownerPid != null && !processIsAlive(job.ownerPid);
  if (!jobs.some(abandoned)) return jobs;
  return mutateQueue(rows => {
    for (const job of rows.filter(abandoned)) {
      const checkpoint = job.replay?.checkpoint;
      const closeouts = new Set(checkpoint?.outcomes?.filter(outcome => outcome.pendingLanding).map(outcome => outcome.id));
      const executionUncertain = job.replay?.kind !== 'orchestrate' ||
        (checkpoint?.phase === 'executing' && (!Array.isArray(checkpoint.inFlight) ||
          checkpoint.inFlight.some(id => !closeouts.has(id))));
      updateJob(rows, job.id, current => ({ ...current, status: 'waiting', ownerPid: null, reason: 'lost',
        needsReview: executionUncertain, finishedAt: new Date(now).toISOString(),
        lastError: executionUncertain ? 'Worker execution was interrupted. Verify the saved attempt before replay.'
          : 'The orchestration process stopped before completion.' }));
    }
    return rows;
  });
}

function retryInProgress(job) {
  return job.status === 'running' && job.ownerPid != null && (job.role !== 'Orchestrator' || job.attempts > 0);
}

const externalPlacement = job => job.replay?.kind === 'orchestrate' && Boolean(job.replay.controls?.placement);
const retryWorkspace = job => `${externalPlacement(job) ? 'analysis' : 'local'}:${job.workspace}`;

export async function queueIncludedJob(request, result, { role, replay, launchPrevented = false, includedUsageOnly = false } = {}) {
  const workspace = request.contextCwd || request.cwd;
  const direct = !replay && role === 'Dispatch' && (includedUsageOnly || workspace === request.cwd);
  if (direct) replay = { kind: 'dispatch', request: destinationDispatchRequest(request),
    ...(includedUsageOnly ? { includedUsageOnly, contextCwd: workspace, contextLayer: request.contextLayer } : {}) };
  const job = {
    id: randomUUID(), status: 'waiting', agent: request.agent, workspace, role: role || 'Dispatch',
    task: String(request.contextTask || request.prompt).slice(0, direct ? 160 : 65536),
    reason: result.failureKind === 'circuit-breaker' ? 'shared-capacity' : 'included-usage-exhausted',
    resetsAt: Number.isFinite(Date.parse(result.resetsAt)) ? result.resetsAt : null,
    queuedAt: new Date().toISOString(), attempts: 0,
    needsReview: !replay || (!launchPrevented && request.permissions?.write === true),
    replay: replay || null,
  };
  return mutateQueue(jobs => {
    if (jobs.filter(item => ['waiting', 'running'].includes(item.status)).length >= 200) throw new Error('Included usage queue is full.');
    const history = jobs.filter(item => item.role !== 'Orchestrator' && !['waiting', 'running'].includes(item.status)).slice(0, -50);
    for (const item of history) jobs.splice(jobs.indexOf(item), 1);
    jobs.push(job);
    if (Buffer.byteLength(JSON.stringify(jobs)) > 4 * 1024 * 1024) throw new Error('Included usage queue exceeds its storage bound.');
    return publicJob(job);
  });
}

export async function listIncludedJobs() {
  const jobs = readRows(await queueStore());
  return jobs.map(publicJob);
}

/** Arm reviewed parents in place. The normal queue still owns eligibility, claims and dispatch. */
export async function recoverDecisionAuthParents({ ids, fingerprint, apply = false } = {}) {
  if (ids !== undefined && (!Array.isArray(ids) || !ids.length || new Set(ids).size !== ids.length ||
      ids.some(id => typeof id !== 'string' || !/^[a-z0-9-]{1,120}$/.test(id)))) {
    throw new Error('Supply distinct exact parent IDs.');
  }
  if (!apply) return { ok: true, ...decisionAuthRecoveryPreview(readRows(await queueStore()), ids) };
  if (!ids?.length || !/^[a-f0-9]{64}$/.test(fingerprint || '')) {
    throw new Error('Apply requires explicit parent IDs and their preview fingerprint.');
  }
  return mutateQueue(jobs => {
    const preview = decisionAuthRecoveryPreview(jobs, ids);
    if (preview.fingerprint !== fingerprint || preview.counts.excluded !== 0) {
      return { ok: false, error: 'The selected parents changed or include exclusions. Read a new preview.', armed: [], ...preview };
    }
    const armed = [];
    for (const row of preview.rows) {
      if (row.decision !== 'eligible') continue;
      updateJob(jobs, row.id, job => ({
        ...job, needsReview: false,
        decisionAuthRecovery: { attempts: job.attempts, fingerprint: row.fingerprint, resumeAt: row.resumeAt, subtaskIds: row.subtaskIds },
      }));
      armed.push(row.id);
    }
    return { ok: true, armed, alreadyArmed: preview.rows.filter(row => row.decision === 'already-armed').map(row => row.id) };
  }, undefined, result => result.armed.length > 0);
}

/** Admit a legacy native quota failure using the original local job records. */
export async function recoverLegacyQuota(id, { resetsAt, apply = false } = {}) {
  const existing = (await listIncludedJobs()).find(job => job.id === id);
  if (existing) return { ok: true, job: existing, registered: false };
  const original = exactJob(id);
  if (original?.record.operation !== 'dispatch' || original.result?.ok !== false ||
      !['agent', 'quota'].includes(original.result.failureKind) || original.result.execution?.remote) {
    throw new Error('Recovery requires an exact local terminal Claude dispatch with a quota failure.');
  }
  const file = original.log.replace(/\.log$/, '.events.jsonl');
  const { status, events } = readProgress(file, 0);
  const native = events.findLast(event => event.kind === 'session' && event.sessionId === status?.session_id &&
    event.text === `Claude session ${status.session_id}`);
  const finish = events.findLast(event => event.kind === 'finish' && event.ok === false);
  if (!native || !finish || status.state !== 'failed' || !events.some(event =>
    event.kind === 'error' && (event.text === 'rate_limit' || event.failureKind === 'quota') && event.t >= native.t && event.t <= finish.t)) {
    throw new Error('The saved run does not prove a native Claude rate-limit failure.');
  }
  const reset = classifyFailure(original.result.error, new Date(finish.t)).resetsAt;
  const utcReset = typeof resetsAt === 'string' && /Z$/i.test(resetsAt) && Number.isFinite(Date.parse(resetsAt))
    ? new Date(resetsAt).toISOString() : null;
  if (!utcReset || utcReset !== reset) throw new Error('Supply the explicit UTC reset recorded for the original attempt.');
  const successors = jobSuccessors(id, original.record.startedAt, native.sessionId);
  if (successors.length) return { ok: false, original: id, successors, error: 'Verify the newer continuation before recovering this attempt.' };

  let saved;
  try { saved = JSON.parse(fs.readFileSync(file.replace('.events.jsonl', '.session.json'), 'utf8')); }
  catch { throw new Error('The original dispatch has no readable Metaharness session receipt.'); }
  const workspace = saved.workspace;
  const evidence = { sessionId: native.sessionId, resetsAt: utcReset, failedAt: finish.t, workspace };
  if (saved.request?.agent !== 'claude' || !path.isAbsolute(workspace || '')) {
    return { ok: false, original: id, evidence, error: 'The saved Claude request has no absolute owning workspace.' };
  }
  if (!fs.statSync(workspace, { throwIfNoEntry: false })?.isDirectory()) {
    return { ok: false, original: id, evidence, error: 'The original workspace no longer exists. Recover through the originating owner.' };
  }
  if (saved.branch || original.result.branch || events.some(event => ['step-start', 'step-end', 'approval', 'unmatched-step-end'].includes(event.kind)) ||
      ['maxTokens', 'maxTurns', 'maxBudgetUsd'].some(field => saved.request[field] !== undefined)) {
    return { ok: false, original: id, evidence, error: 'Prior tool use, a write branch, or an explicit cap requires owner verification before continuation.' };
  }
  if (!apply) return { ok: true, original: id, evidence, registered: false };
  if (!(await readIncludedPolicy()).enabled) throw new Error('Included usage policy must be enabled to recover a quota job.');
  return mutateQueue(rows => {
    const prior = rows.find(row => row.id === id);
    if (prior) return { ok: true, job: publicJob(prior), registered: false };
    const job = { id, task: original.record.title || 'Continue the saved Claude dispatch', workspace, status: 'waiting',
      agent: 'claude', role: 'Resume', reason: 'included-usage-exhausted', attempts: 0, needsReview: false,
      queuedAt: new Date().toISOString(), resetsAt: utcReset, recovery: evidence, replay: { kind: 'legacy-quota' } };
    rows.push(job);
    return { ok: true, job: publicJob(job), registered: true };
  });
}

/** Recheck every settled replay against live admission; reset times never substitute for route admission. */
export async function eligibleRetries(now = Date.now()) {
  const jobs = await recoverAbandonedJobs(readRows(await queueStore()), now);
  const busy = new Set(jobs.filter(retryInProgress).map(retryWorkspace));
  const eligible = [];
  for (const job of jobs) {
    const workspace = retryWorkspace(job);
    if (!mayRetry(job) || busy.has(workspace) ||
        (job.lesson && Date.parse(job.resetsAt) > now) ||
        Date.parse(job.finishedAt) > now - 5 * 60_000) continue;
    busy.add(workspace);
    eligible.push(job.id);
  }
  return eligible;
}

export async function nextPipelineRetry(now = Date.now()) {
  return (await eligibleRetries(now))[0] || null;
}

export async function drainableJobs(eligible) {
  if ((await readIncludedPolicy()).enabled) return eligible;
  const hostHeld = new Set(readRows(await queueStore()).filter(job => job.reason === 'host-capacity' || externalPlacement(job)).map(job => job.id));
  return eligible.filter(id => hostHeld.has(id));
}

export async function offloadedRetries(eligible, savedOffload) {
  const ids = new Set(eligible);
  return new Set(readRows(await queueStore()).filter(({ id, replay }) => ids.has(id) &&
    (externalPlacement({ replay }) ||
     replay?.kind === 'host-command' && replay.operation === 'orchestrate' && savedOffload(replay.argv)))
    .map(job => job.id));
}

/** Preserve legacy, non-replayable attempts before removing them from the waiting count. */
export async function archiveUnreplayableReasoning({ apply = false, now = Date.now() } = {}) {
  const eligible = job => job.status === 'waiting' && job.role === 'Reasoning' && job.reason === 'included-usage-exhausted'
    && job.needsReview && !job.replay && job.attempts === 0 && Date.parse(job.resetsAt) <= now;
  const candidates = readRows(await queueStore()).filter(eligible);
  if (!apply || !candidates.length) return { ok: true, eligible: candidates.length, archived: 0 };

  const ids = new Set(candidates.map(job => job.id));
  const archivedAt = new Date(now).toISOString();
  await mutateQueue(rows => {
    const archived = new Set(rows.map(job => job.id));
    rows.push(...candidates.filter(job => !archived.has(job.id)).map(job => ({ ...job, archivedAt })));
  }, 'unreplayable-reasoning.json');

  const archived = await mutateQueue(rows => {
    let count = 0;
    for (const job of rows) {
      if (!ids.has(job.id) || !eligible(job)) continue;
      Object.assign(job, { status: 'failed', needsReview: false, finishedAt: archivedAt,
        lastError: 'Legacy internal reasoning has no replay request. The original record is archived.' });
      count += 1;
    }
    return count;
  });
  return { ok: true, eligible: candidates.length, archived };
}

function updateJob(jobs, id, change) {
  const index = jobs.findIndex(job => job.id === id);
  if (index < 0) throw new Error('Included usage job was not found.');
  return jobs[index] = change(jobs[index]);
}

export async function cancelIncludedJob(id) {
  return mutateQueue(jobs => publicJob(updateJob(jobs, id, job => {
    if (job.status !== 'waiting') throw new Error('Only a waiting job can be cancelled.');
    return { ...job, status: 'cancelled', replay: null };
  })));
}

/** Claim atomically before retry, so two callers cannot start the same job. */
export async function retryIncludedJob(id, { dispatch, route, coordinate, orchestrate, resume,
  replayHostCommand, replayHostDispatch, retryJobId, now = Date.now() } = {}) {
  const included = (await readIncludedPolicy()).enabled;
  const claimed = await mutateQueue(jobs => updateJob(jobs, id, job => {
    if (job.status !== 'waiting') throw new Error('Only a waiting job can be retried.');
    if (!mayRetry(job)) {
      throw new Error('Review the prior attempt and resubmit this task from its original workspace.');
    }
    if (!included && job.reason !== 'host-capacity' && !externalPlacement(job)) throw new Error('Included usage policy must be enabled to retry.');
    if (jobs.some(row => retryInProgress(row) && retryWorkspace(row) === retryWorkspace(job))) {
      throw new Error('Another retry is already running in this workspace.');
    }
    const recovery = job.decisionAuthRecovery;
    if (recovery?.attempts === job.attempts) {
      const current = inspectDecisionAuthParent({ ...job, needsReview: true });
      if (current.decision !== 'eligible' || current.fingerprint !== recovery.fingerprint) {
        throw new Error('The armed Decision Auth parent changed. Review its current checkpoint before retrying.');
      }
    }
    return { ...job, status: 'running', needsReview: false, ownerPid: process.pid, attempts: job.attempts + 1, hostCapacityPending: false,
      ...(retryJobId ? { attemptJobId: retryJobId } : {}),
      startedAt: new Date(now).toISOString() };
  }));
  if (claimed.replay.kind === 'orchestrate') {
    orchestrate ??= (await import('./orchestrator.mjs')).orchestrateGoal;
    return orchestrate(claimed.task, { ...claimed.replay.controls, cwd: claimed.workspace, execute: true,
      orchestrationId: id, checkpoint: claimed.replay.checkpoint, retry: true,
      ...(claimed.decisionAuthRecovery?.attempts === claimed.attempts - 1
        ? { recoverAuthSubtasks: claimed.decisionAuthRecovery.subtaskIds } : {}) });
  }
  let result;
  try {
    if (claimed.replay.kind === 'host-command') {
      result = await replayHostCommand(claimed.replay.argv, { originalJobId: id });
      if (claimed.replay.operation === 'orchestrate' && await orchestrationJob(id)) return result;
    } else if (claimed.replay.kind === 'host-dispatch') {
      result = await replayHostDispatch(claimed.replay.request, { selection: claimed.replay.selection, retryId: id });
    } else if (claimed.replay.kind === 'dispatch') {
      dispatch ??= (await import('./dispatch.mjs')).dispatchWithReceipt;
      const { request, includedUsageOnly, contextCwd, contextLayer } = claimed.replay;
      result = await dispatch(includedUsageOnly ? { ...request, contextCwd, contextLayer } : request,
        { role: 'Dispatch', retryId: id, ...(includedUsageOnly ? { includedUsageOnly } : {}) });
    } else if (claimed.replay.kind === 'legacy-quota') {
      resume ??= (await import('./session-jobs.mjs')).continueJob;
      result = await resume(id, 'Continue the original task from this saved session. Verify prior effects before taking another action and report terminal evidence for the original objective.', { includedUsageOnly: true });
    } else if (claimed.replay.kind === 'route') {
      route ??= (await import('./cascade.mjs')).executeRoutedTask;
      result = await route(claimed.task, { ...claimed.replay.controls, cwd: claimed.workspace, gate: claimed.replay.gate, gateOptions: claimed.replay.gateOptions,
        agent: claimed.replay.agent, retryId: id });
    } else if (claimed.replay.kind === 'coordinate') {
      coordinate ??= (await import('./coordinator.mjs')).coordinateTask;
      result = await coordinate(claimed.task, { ...claimed.replay.controls, cwd: claimed.workspace, retryId: id });
    } else throw new Error('Unknown included usage job operation.');
  } catch (error) {
    result = { ok: false, failureKind: 'execution', error: error.message };
  }
  const held = claimed.replay.kind === 'coordinate' ? result.queued === true : ['quota', 'billing-policy', 'auth'].includes(result.failureKind);
  const updated = await mutateQueue(jobs => updateJob(jobs, id, job => {
    if (job.status !== 'running') throw new Error('Included usage job lost its claim.');
    return { ...job, ownerPid: null, status: result.cancelled ? 'cancelled' : result.ok ? 'completed' : held ? 'waiting' : 'failed',
      reason: result.failureKind === 'circuit-breaker' ? 'shared-capacity' : result.failureKind || null,
      resetsAt: held && Number.isFinite(Date.parse(result.resetsAt)) ? result.resetsAt : null,
      needsReview: job.needsReview || result.needsReview === true ||
        (held && !result.launchPrevented && (job.replay.kind === 'route' || job.replay.operation === 'route' ||
          job.replay.request?.permissions?.write === true)),
      lastError: result.ok ? null : result.error,
      ...(job.replay.kind === 'legacy-quota' ? { successorJobId: retryJobId || result.job || null } : {}),
      replay: held ? job.replay : null, finishedAt: new Date().toISOString() };
  }));
  return { ...result, job: publicJob(updated), ...(claimed.replay.kind === 'coordinate' ? { usageJob: publicJob(updated) } : {}) };
}
