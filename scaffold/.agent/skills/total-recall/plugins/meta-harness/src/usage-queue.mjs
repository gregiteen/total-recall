/** SSSS-backed queue for capacity holds and orchestration recovery. */
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { configDir } from './paths.mjs';
import { destinationDispatchRequest, PRIORITIES, readOnlyDispatch } from './dispatch-request.mjs';
import { readIncludedPolicy } from './included-usage.mjs';
import { heldForCapacity } from './capacity.mjs';
import { decisionAuthDiagnostic, isDecisionUnavailable, NO_ADMITTED_MODEL } from './routing-decision.mjs';
import { decisionAuthRecoveryPreview, inspectDecisionAuthParent, safeDecisionPlanningReplay } from './decision-auth-recovery.mjs';
import { classifyFailure } from './failure-classification.mjs';
import { exactJob, isProjectManagerTrackingTitle, jobDisplay, jobSuccessors, repoLabel, summarizeTaskTitle, validJobId } from './jobs.mjs';
import { readProgress } from './worker.mjs';
import { assertSubmissionOpen, lessonQueueMaxAgeMs, manualOrchestrationRefusal, readMetaharnessConfiguration, retryPolicy, sharedSubmissionRefusal } from './configuration.mjs';
import { runInOrchestratorContext } from './submission-guard.mjs';

// Quota and capacity holds wait in the durable queue and retry automatically. Every other failure is bounded.
const CAPACITY_KINDS = new Set(['quota', 'included-usage-exhausted', 'shared-capacity', 'circuit-breaker', 'host-capacity', 'billing-policy']);
export const isQuotaOrCapacityFailure = kind => CAPACITY_KINDS.has(kind);

/** Delay before the next retry after the given number of consecutive non-quota failures. */
export function retryBackoffMs(failures, { baseMs, maxMs }) {
  return Math.min(maxMs, baseMs * 2 ** Math.min(30, Math.max(0, failures - 1)));
}

function hasSavedWork(job, result) {
  return Boolean(result.branch || result.pendingLanding || job.replay?.checkpoint?.outcomes?.some(outcome =>
    outcome.branch || outcome.pendingLanding || outcome.continuation));
}

/**
 * Apply the retry cap to the next state of a job. A non-quota failure that would wait again is delayed by an
 * exponential backoff, and one that reaches the cap, or would already fail, is terminal with its exact cause.
 * Terminal jobs with saved work keep their replay and need review; others fail cleanly.
 */
export function applyRetryCap(next, prior, result, policy, now) {
  const kind = result.failureKind || 'unknown';
  if (result.ok || result.cancelled) {
    return { ...next, failureCount: 0, quotaHoldCount: 0, nextRetryAt: null };
  }
  const isReviewQuotaHold = kind === 'review-unavailable' && (
    result.review?.failureKind === 'quota' ||
    (Array.isArray(result.subtasks) && result.subtasks.some(s => s?.review?.failureKind === 'quota'))
  );
  if (isQuotaOrCapacityFailure(kind) || isReviewQuotaHold) {
    const quotaHoldCount = (prior.quotaHoldCount || 0) + 1;
    const maxQuotaHolds = Number.isInteger(policy?.maxQuotaHolds) && policy.maxQuotaHolds > 0 ? policy.maxQuotaHolds : null;
    if (maxQuotaHolds && next.status === 'waiting' && quotaHoldCount >= maxQuotaHolds) {
      const error = result.error || prior.lastError || 'quota or capacity allowance exhausted';
      const saved = hasSavedWork(prior, result);
      const cause = `${error} (stopped after ${quotaHoldCount} consecutive quota/capacity holds)`;
      return { ...next, status: 'failed', ownerPid: null, failureCount: 0, quotaHoldCount, nextRetryAt: null,
        needsReview: saved, hostCapacityPending: false, lastError: cause, replay: saved ? prior.replay : null,
        terminalFailure: { kind, error: cause, capped: true, at: new Date(now).toISOString() } };
    }
    return { ...next, failureCount: 0, quotaHoldCount, nextRetryAt: null };
  }
  const failureCount = (prior.failureCount || 0) + 1;
  if (next.status === 'waiting' && failureCount < policy.maxAttempts) {
    return { ...next, failureCount, nextRetryAt: new Date(now + retryBackoffMs(failureCount, policy)).toISOString() };
  }
  if (next.status !== 'waiting' && next.status !== 'failed') return next;
  const error = result.error || prior.lastError || 'no error was reported';
  const saved = hasSavedWork(prior, result);
  const capped = next.status === 'waiting';
  const cause = capped ? `${error} (stopped after ${failureCount} consecutive non-quota failures)` : error;
  return { ...next, status: 'failed', ownerPid: null, failureCount, nextRetryAt: null, needsReview: saved,
    hostCapacityPending: false, lastError: cause, replay: saved ? prior.replay : null,
    terminalFailure: { kind, error: cause, capped, at: new Date(now).toISOString() } };
}

/** Tell the owning agent through operator-alerts, whose responder investigates a failure alert. */
export async function notifyTerminalFailure(job, notify) {
  const { kind, error } = job.terminalFailure;
  try {
    notify ??= (await import('./alerts.mjs')).notifyAlert;
    await notify({ title: `Metaharness job stopped: ${kind}`, severity: 'high', failure: true,
      eventId: `meta-harness-retry-terminal-${job.id}`,
      message: `Job ${job.id} (${job.task.slice(0, 80)}) in ${job.workspace} stopped with ${kind}: ${error}` +
        `${job.needsReview ? ' Its saved work needs review.' : ''}` });
  } catch { /* the recorded terminalFailure remains the durable evidence */ }
}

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
  for (let attempt = 0; attempt < 30; attempt += 1) {
    const store = await queueStore(file);
    const jobs = readRows(store);
    const result = change(jobs);
    if (!shouldWrite(result)) return result;
    try { store.write(jobs); return result; }
    catch (error) {
      if (!error.message.includes('version conflict') || attempt === 29) throw error;
      // Stagger competing retry owners before reading the next committed version.
      await delay(30 * Math.min(attempt + 1, 8) + Math.floor(Math.random() * 100));
    }
  }
}

function queuedJobDisplay({ task, title, threadTitle, workspace, replay }) {
  const savedThread = replay?.checkpoint;
  return jobDisplay({ title, repo: repoLabel(workspace), operation: 'Queued job', explicitTitle: Boolean(title) }, {
    task, threadTitle: threadTitle || (savedThread?.threadId && savedThread.plan?.title),
  });
}

export async function includedJobDisplay(id) {
  if (!validJobId(id)) return null;
  const job = readRows(await queueStore()).find(row => row.id === id);
  if (job) return queuedJobDisplay(job);
  const receipt = exactJob(id);
  return receipt?.record.title ? jobDisplay(receipt.record, {
    threadTitle: receipt.result?.threadId && receipt.result.title,
  }) : null;
}

/** Measure the persisted execution workspace, not the retry CLI's current directory. */
export async function includedJobAdmissionWorkspace(id) {
  if (!validJobId(id)) throw new Error('Invalid queued job ID.');
  const job = readRows(await queueStore()).find(row => row.id === id);
  if (!job) throw new Error('No exact queued job matches this retry.');
  const cwd = ['dispatch', 'host-dispatch'].includes(job.replay?.kind)
    ? job.replay.request?.cwd : job.workspace;
  if (typeof cwd !== 'string' || !path.isAbsolute(cwd)) throw new Error('Queued execution workspace is unavailable.');
  return cwd;
}

function publicJob({ replay, task, ...job }) {
  return { ...job, ...(job.status === 'cancelled' ? { needsReview: false } : {}),
    ...queuedJobDisplay({ ...job, task, replay }), task: task.slice(0, 160), canRetry: mayRetry({ ...job, replay }) };
}

export function retryableDecisionOutcome(outcome) {
  return outcome?.failureKind === 'decision' && outcome.launchPrevented === true &&
    isDecisionUnavailable(outcome.decisionUnavailable || decisionAuthDiagnostic(outcome.decisionAuth)?.code);
}

export function canInspectContinuation(outcome) {
  const attempt = outcome?.continuation;
  return ['continuation-needs-review', 'retained-attempt-check'].includes(outcome?.failureKind) &&
    Boolean(attempt?.progressFile && attempt?.sessionId &&
    attempt.branch?.startsWith('meta-harness/') && attempt.workspace === outcome.cwd);
}

function legacyModelAdmissionOutcome(outcome) {
  return outcome.ok === false && outcome.failureKind === 'not-ready' && outcome.error === NO_ADMITTED_MODEL &&
    !outcome.branch && !outcome.commit && !outcome.continuation && !outcome.pendingLanding;
}

function hasLegacyModelAdmissionHold(job) {
  const checkpoint = job.replay?.checkpoint;
  return job.reason === 'not-ready' && job.replay?.kind === 'orchestrate' && checkpoint?.plan &&
    Array.isArray(checkpoint.inFlight) && !checkpoint.inFlight.length &&
    checkpoint.outcomes?.some(legacyModelAdmissionOutcome) &&
    checkpoint.outcomes.every(outcome => outcome.skipped || legacyModelAdmissionOutcome(outcome));
}

function hasOwnedRecovery(job) {
  if (job.replay?.kind !== 'orchestrate' || job.replay.checkpoint?.inFlight?.length) return false;
  // The retained checkpoint must prove what was affected before an existing job may be replayed.
  if (['maxBudgetUsd', 'maxTokens', 'maxTurns'].some(key => job.replay.controls?.[key] !== undefined)) return false;
  return hasLegacyModelAdmissionHold(job) || job.replay.checkpoint?.outcomes?.some(outcome => canInspectContinuation(outcome) ||
    (job.lesson && (retryableDecisionOutcome(outcome) || (outcome.failureKind === 'goal' && outcome.branch))));
}

function mayRetry(job) {
  return job.status === 'waiting' && Boolean(job.replay) &&
    (!job.needsReview || hasOwnedRecovery(job) || safeDecisionPlanningReplay(job));
}

function waitingLessonExpired(job, now, maxAgeMs) {
  return job.status === 'waiting' && Boolean(job.lesson) && now - Date.parse(job.queuedAt) >= maxAgeMs;
}

function cancelWaitingJob(job, now) {
  return { ...job, status: 'cancelled', ownerPid: null, replay: null, needsReview: false,
    hostCapacityPending: false, resetsAt: null, finishedAt: new Date(now).toISOString() };
}

function expireWaitingLesson(job, now) {
  return { ...cancelWaitingJob(job, now), reason: 'lesson-expired',
    lastError: 'Lesson follow-up exceeded its configured queue age.' };
}

function expiredLessonResult(job) {
  return { ok: false, cancelled: true, failureKind: job.reason, error: job.lastError, job: publicJob(job) };
}

const RECENT_COMPLETE_DEDUP_MS = 30 * 60 * 1000;

function blockedWorkspaces() {
  return new Set(
    String(process.env.TR_BLOCKED_WORKSPACES || '')
      .split(',')
      .map(s => s.trim().toLowerCase())
      .filter(Boolean)
  );
}

export function assertWorkspaceAllowed(workspace) {
  const base = path.basename(path.resolve(String(workspace || ''))).toLowerCase();
  if (blockedWorkspaces().has(base)) {
    throw new Error(`Workspace ${base} is excluded by operator policy (TR_BLOCKED_WORKSPACES).`);
  }
}

export function assertBoundedDiscreteTask(task, controls = {}) {
  if (controls?.crossRepo || (Array.isArray(controls?.peerWorkspaces) && controls.peerWorkspaces.length > 0)) return;
  const text = String(task || '');
  const mentioned = new Set((text.match(/\btr-plugin-[a-z0-9-]+\b/gi) || []).map(s => s.toLowerCase()));
  if (mentioned.size >= 2) {
    throw new Error(`Multi-repo batch rejected (${[...mentioned].join(', ')}): Metaharness jobs are capped at 1 repo / 1 bounded discrete objective per job (pass --peer-workspaces for an explicit cross-repo integration).`);
  }
  const phases = new Set((text.match(/\b(?:phase|wave)\s+[1-9a-z]\b/gi) || []).map(s => s.toLowerCase()));
  if (phases.size >= 3 || /\b(?:all\s+\d+\s+plugins|every\s+plugin|all\s+repos(?:itories)?)\b/i.test(text)) {
    throw new Error('Unbounded multi-phase or fleet-wide batch prompt rejected: split into discrete single-objective tasks before submitting to Metaharness.');
  }
}

export const assertSingleRepoScope = assertBoundedDiscreteTask;

export function normalizedTaskKey(workspace, task) {
  const resolved = path.resolve(String(workspace || ''));
  const normalized = String(task || '').replace(/\s+/g, ' ').trim().toLowerCase().slice(0, 240);
  return `${resolved}::${normalized}`;
}

function isActiveDuplicateJob(job, key) {
  if (normalizedTaskKey(job.workspace, job.task) !== key) return false;
  return job.status === 'waiting' || job.status === 'running';
}

function isDuplicateJob(job, key, now = Date.now(), { includeCompleted = true } = {}) {
  if (isActiveDuplicateJob(job, key)) return true;
  if (includeCompleted && normalizedTaskKey(job.workspace, job.task) === key &&
      job.status === 'completed' && job.finishedAt && now - Date.parse(job.finishedAt) < RECENT_COMPLETE_DEDUP_MS) {
    return true;
  }
  return false;
}

export async function findMatchingActiveOrRecentJob(workspace, task, { excludeId, now = Date.now(), includeCompleted = true } = {}) {
  const key = normalizedTaskKey(workspace, task);
  const jobs = readRows(await queueStore());
  const match = jobs.find(job => job.id !== excludeId && isDuplicateJob(job, key, now, { includeCompleted }));
  return match ? publicJob(match) : null;
}

export async function startOrchestrationJob(id, task, workspace, controls) {
  await assertSubmissionOpen();
  assertWorkspaceAllowed(workspace);
  assertBoundedDiscreteTask(task, controls);
  const receipt = exactJob(id)?.record;
  const title = receipt?.explicitTitle ? receipt.title : undefined;
  const key = normalizedTaskKey(workspace, task);
  return mutateQueue(jobs => {
    const prior = jobs.find(job => job.id === id);
    const replay = { kind: 'orchestrate', controls, checkpoint: { phase: 'planning' } };
    if (prior) {
      if (prior.status !== 'running' || prior.ownerPid !== process.pid ||
          prior.replay?.kind !== 'host-command' || prior.replay.operation !== 'orchestrate') {
        throw new Error('Orchestration job already exists.');
      }
      Object.assign(prior, { role: 'Orchestrator', replay, ...(title ? { title } : {}) });
      return;
    }
    const duplicate = jobs.find(job => job.id !== id && isActiveDuplicateJob(job, key));
    if (duplicate) {
      throw new Error(`Duplicate job rejected: ${duplicate.id} (${duplicate.status}) already covers this workspace and task.`);
    }
    jobs.push({ id, task, workspace, role: 'Orchestrator', status: 'running', attempts: 0,
      ...(title ? { title } : {}),
      ...(controls.lesson ? { lesson: controls.lesson } : {}),
      ...(PRIORITIES.includes(controls.priority) ? { priority: controls.priority } : {}),
      ownerPid: process.pid, queuedAt: new Date().toISOString(),
      replay });
  });
}

export async function holdHostJob({ id, task, title, workspace, replay, lesson, priority }, capacity) {
  await assertSubmissionOpen();
  assertWorkspaceAllowed(workspace);
  const outcome = heldForCapacity(id, capacity);
  const key = normalizedTaskKey(workspace, task);
  return mutateQueue(jobs => {
    if (jobs.some(job => job.id === id)) throw new Error('The held job already exists.');
    const duplicate = jobs.find(job => isActiveDuplicateJob(job, key));
    if (duplicate) {
      return { ...heldForCapacity(duplicate.id, capacity), deduplicated: true, existingJob: duplicate.id };
    }
    jobs.push({ id, task, workspace, role: replay.kind === 'orchestrate' ? 'Orchestrator' : 'Capacity',
      ...(title ? { title: summarizeTaskTitle(title, { explicit: true }) } : {}),
      status: 'waiting', attempts: 0, needsReview: false, queuedAt: new Date().toISOString(),
      reason: outcome.failureKind, lastError: outcome.message, hostCapacity: capacity, replay,
      ...(lesson ? { lesson } : {}), ...(PRIORITIES.includes(priority) ? { priority } : {}) });
    return outcome;
  });
}

export async function holdHostRetry(id, capacity, now = Date.now()) {
  const maxAgeMs = lessonQueueMaxAgeMs(await readMetaharnessConfiguration());
  return mutateQueue(jobs => {
    const updated = updateJob(jobs, id, job => {
      if (waitingLessonExpired(job, now, maxAgeMs)) return expireWaitingLesson(job, now);
      if (!mayRetry(job)) throw new Error('Only a replayable waiting job can be held.');
      return { ...job, hostCapacity: capacity, hostCapacityPending: true };
    });
    return updated.status === 'cancelled' ? expiredLessonResult(updated) : heldForCapacity(id, capacity);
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

export async function finishOrchestrationJob(id, result, { notify, now = Date.now() } = {}) {
  const policy = retryPolicy(await readMetaharnessConfiguration());
  const updated = await mutateQueue(jobs => publicJob(updateJob(jobs, id, job => {
    if (job.status !== 'running' || job.ownerPid !== process.pid) throw new Error('Orchestration lost its claim.');
    const refusedPeer = job.replay?.controls?.placementWorkspace && ['peer-admission', 'placement-workspace'].includes(result.failureKind);
    // A blocked recovery cannot succeed on a later attempt, so it is terminal: failed, not held and re-armed.
    const recoveryBlocked = result.recoveryBlocked === true && result.recoverable !== true;
    const settled = result.ok || result.cancelled || refusedPeer || recoveryBlocked || (job.lesson && result.recoverable !== true);
    // A blocked recovery is the terminal reason, and it must name the retained work. applyRetryCap reads
    // lastError from the result, so the amended reason travels there.
    const terminalResult = recoveryBlocked && !result.ok
      ? { ...result, error: `${result.recoveryError || result.error || 'The saved attempt cannot be recovered.'}${retainedWorkNote({ subtasks: result.subtasks?.length ? result.subtasks : job.subtasks })}` }
      : result;
    const threadTitle = isProjectManagerTrackingTitle(job.title) && result.threadId && result.title;
    return applyRetryCap({ ...job, ownerPid: null,
      ...(threadTitle ? { threadTitle: summarizeTaskTitle(threadTitle, { explicit: true }) } : {}),
      status: result.cancelled ? 'cancelled' : result.ok ? 'completed' : settled ? 'failed' : 'waiting',
      reason: result.failureKind || null,
      lastError: terminalResult.ok ? null : terminalResult.error || null,
      resetsAt: result.resetsAt || null,
      ...(result.executed === true ? { executed: true } : {}),
      reviewConstraint: result.reviewConstraint || null,
      plannerReceipt: result.plannerReceipt || job.replay?.checkpoint?.plannerReceipt || job.plannerReceipt || null,
      ...(recoveryBlocked ? { recoveryBlocked: true } : {}),
      decisionAuth: decisionAuthDiagnostic(result.decisionAuth) ||
        (result.failureKind === 'decision' ? decisionAuthDiagnostic(result.subtasks?.find(task => task.failureKind === 'decision')?.decisionAuth) : null),
      decisionStateHash: /^[a-f0-9]{64}$/.test(result.stateHash) ? result.stateHash : null,
      needsReview: !settled && result.recoverable !== true,
      finishedAt: new Date().toISOString(), subtasks: result.subtasks || [],
      replay: settled ? null : job.replay }, job, terminalResult, policy, now);
  })));
  if (updated.terminalFailure?.at === new Date(now).toISOString()) await notifyTerminalFailure(updated, notify);
  return updated;
}

export async function orchestrationJob(id) {
  const job = readRows(await queueStore()).find(row => row.id === id && row.role === 'Orchestrator');
  return job ? publicJob(job) : null;
}

/**
 * Unfinished attempts whose only copy is a job branch. A failed or held job must keep these visible, so the
 * work is never silently stranded on an unmerged branch with no live owner.
 */
export function retainedAttempts(job) {
  return (Array.isArray(job?.subtasks) ? job.subtasks : []).map(subtask => subtask?.continuation)
    .filter(attempt => attempt && typeof attempt.branch === 'string' && attempt.branch.startsWith('meta-harness/') &&
      /^[0-9a-f]{7,64}$/.test(attempt.commit || ''))
    .map(attempt => ({ branch: attempt.branch, commit: attempt.commit, workspace: attempt.workspace ?? null, sessionId: attempt.sessionId ?? null }));
}

function retainedWorkNote(job) {
  const retained = retainedAttempts(job);
  return retained.length ? ` Retained work: ${retained.map(attempt => `${attempt.branch}@${attempt.commit}`).join(', ')}.` : '';
}

export function orchestrationResult(job) {
  const retained = retainedAttempts(job);
  // `executed` is stored on the row when the orchestrator ran. A completed row from before that field existed
  // still ran its work, so it reports true; anything else reports only what the record proves.
  const executed = job.executed === true || (job.executed === undefined && job.status === 'completed');
  return { ok: job.status === 'completed', executed, job: job.id, mode: 'orchestrate',
    ...(job.status === 'waiting' ? { queued: true, queueId: job.id, needsReview: job.needsReview, resetsAt: job.resetsAt } : {}),
    ...(job.status === 'cancelled' ? { cancelled: true } : {}),
    ...(job.reason === 'peer-admission' ? { launchPrevented: true } : {}),
    ...(job.recoveryBlocked ? { recoveryBlocked: true } : {}),
    error: job.lastError || null, failureKind: job.reason || null, subtasks: job.subtasks || [],
    ...(retained.length ? { retainedWork: retained } : {}),
    ...(job.reviewConstraint ? { reviewConstraint: job.reviewConstraint } : {}),
    ...(job.plannerReceipt ? { plannerReceipt: job.plannerReceipt } : {}),
    ...(job.lesson && job.status === 'completed' && job.subtasks?.[0]?.lessonOutcome ? { lessonOutcome: job.subtasks[0].lessonOutcome } : {}),
    ...(job.decisionAuth ? { decisionAuth: job.decisionAuth } : {}) };
}

function processIsAlive(pid) {
  if (!Number.isInteger(pid) || pid < 1) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) { return error.code !== 'ESRCH'; }
}

async function reconcileRetryJobs(jobs, now, notify) {
  const configuration = await readMetaharnessConfiguration();
  const maxAgeMs = lessonQueueMaxAgeMs(configuration);
  const policy = retryPolicy(configuration);
  const expired = job => waitingLessonExpired(job, now, maxAgeMs);
  const abandoned = job => job.status === 'running' && job.ownerPid != null && !processIsAlive(job.ownerPid);
  const recoverableHold = job => job.status === 'waiting' && job.needsReview && hasOwnedRecovery(job);
  if (!jobs.some(job => abandoned(job) || recoverableHold(job) || expired(job))) return jobs;
  const stopped = await mutateQueue(rows => {
    const terminal = [];
    for (const job of rows.filter(recoverableHold)) job.needsReview = false;
    for (const job of rows.filter(abandoned)) {
      const checkpoint = job.replay?.checkpoint;
      const closeouts = new Set(checkpoint?.outcomes?.filter(outcome => outcome.pendingLanding).map(outcome => outcome.id));
      const executionUncertain = job.replay?.kind !== 'orchestrate' ||
        (checkpoint?.phase === 'executing' && (!Array.isArray(checkpoint.inFlight) ||
          checkpoint.inFlight.some(id => !closeouts.has(id))));
      const unsafeLessonReplay = job.lesson && executionUncertain;
      const lastError = executionUncertain ? 'Worker execution was interrupted. Verify the saved attempt before replay.'
        : 'The orchestration process stopped before completion.';
      const lost = updateJob(rows, job.id, current => applyRetryCap({ ...current, status: unsafeLessonReplay ? 'failed' : 'waiting', ownerPid: null, reason: 'lost',
        needsReview: !job.lesson && executionUncertain, finishedAt: new Date(now).toISOString(),
        ...(unsafeLessonReplay ? { replay: null } : {}), lastError },
      current, { ok: false, failureKind: 'lost', error: lastError }, policy, now));
      if (lost.terminalFailure?.at === new Date(now).toISOString()) terminal.push(lost);
    }
    for (const job of rows.filter(expired)) {
      updateJob(rows, job.id, current => expireWaitingLesson(current, now));
    }
    return { rows, terminal };
  });
  for (const job of stopped.terminal) await notifyTerminalFailure(job, notify);
  return stopped.rows;
}

function retryInProgress(job) {
  return job.status === 'running' && job.ownerPid != null && (job.role !== 'Orchestrator' || job.attempts > 0);
}

const externalPlacement = job => job.replay?.kind === 'orchestrate' && Boolean(job.replay.controls?.placement);
const retryWorkspace = job => `${externalPlacement(job) ? 'analysis' : 'local'}:${job.workspace}`;

/**
 * Orchestrations run their workers in their own worktrees, and a read-only dispatch runs in a disposable
 * checkout, so neither shares the workspace's files with another retry.
 */
export const isolatedReplay = job => job.replay?.kind === 'orchestrate' ||
  (job.replay?.kind === 'host-command' && job.replay.operation === 'orchestrate') ||
  (['host-dispatch', 'dispatch'].includes(job.replay?.kind) && job.replay.request?.permissions?.write !== true);

export { PRIORITIES };
/**
 * Mission-critical work Greg names drains first, then operator alert responses (critical), then Lesson
 * Review repairs with high, then normal; Project Manager bulk work submits as background.
 */
export function retryPriority(job) {
  const priority = job.priority || job.replay?.controls?.priority || job.replay?.request?.priority;
  if (['mission', 'critical'].includes(priority)) return PRIORITIES.indexOf(priority);
  if (job.lesson) return PRIORITIES.indexOf('high');
  return PRIORITIES.includes(priority) ? PRIORITIES.indexOf(priority) : PRIORITIES.indexOf('normal');
}

const workspaceConflict = (jobs, job) => !isolatedReplay(job) &&
  jobs.some(row => row !== job && retryInProgress(row) && !isolatedReplay(row) && retryWorkspace(row) === retryWorkspace(job));

export async function queueIncludedJob(request, result, { role, replay, launchPrevented = false, includedUsageOnly = false } = {}) {
  await assertSubmissionOpen();
  const workspace = request.contextCwd || request.cwd;
  const direct = !replay && role === 'Dispatch' && (includedUsageOnly || workspace === request.cwd);
  if (direct) replay = { kind: 'dispatch', request: destinationDispatchRequest(request),
    ...(includedUsageOnly ? { includedUsageOnly, contextCwd: workspace, contextLayer: request.contextLayer } : {}) };
  const job = {
    id: randomUUID(), status: 'waiting', agent: request.agent, workspace, role: role || 'Dispatch',
    task: String(request.contextTask || request.prompt).slice(0, direct ? 160 : 65536),
    ...(request.title ? { title: summarizeTaskTitle(request.title, { explicit: true }) } : {}),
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

/** Minimal native storage ownership projection, including retained checkpoint evidence.
 * Never expose replay prompts, credentials, or arbitrary continuation content.
 */
export async function storageOwnershipRows() {
  return readRows(await queueStore()).map(row => ({
    id: row.id, status: row.status, needsReview: row.needsReview === true,
    attemptJobId: row.attemptJobId,
    recoverySessions: [...(row.recovery?.sessionId ? [{ sessionId: row.recovery.sessionId, harness: row.agent }] : []),
      ...(Array.isArray(row.subtasks) ? row.subtasks : []),
      ...(Array.isArray(row.replay?.checkpoint?.outcomes) ? row.replay.checkpoint.outcomes : [])]
      .flatMap(outcome => [outcome, outcome?.continuation, ...(Array.isArray(outcome?.attempts) ? outcome.attempts : [])]
        .filter(item => typeof item?.sessionId === 'string')
        .map(item => ({ sessionId: item.sessionId, harness: item.harness || outcome?.harness }))),
  }));
}

export async function includedJob(id) {
  if (!validJobId(id)) return null;
  const row = readRows(await queueStore()).find(job => job.id === id);
  return row ? publicJob(row) : null;
}

export async function listIncludedJobs() {
  const jobs = readRows(await queueStore());
  return jobs.map(publicJob);
}

/** Arm reviewed parents in place. The normal queue still owns eligibility, claims and dispatch. */
export async function recoverDecisionAuthParents({ ids, fingerprint, apply = false } = {}) {
  if (apply) await assertSubmissionOpen();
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
  if (apply) await assertSubmissionOpen();
  const existing = (await listIncludedJobs()).find(job => job.id === id);
  if (existing) return { ok: true, job: existing, registered: false };
  const original = exactJob(id);
  if (original?.record.operation !== 'dispatch' || original.result?.ok !== false ||
      !['agent', 'quota'].includes(original.result.failureKind) || original.result.execution?.remote) {
    throw new Error('Recovery requires an exact local terminal Claude dispatch with a quota failure.');
  }
  const file = original.log.replace(/\.log$/, '.events.jsonl');
  const { status, events, journalIncomplete } = readProgress(file, 0);
  if (journalIncomplete) throw new Error('The saved run has incomplete journal evidence; verify the original receipt before recovery.');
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

const lastAttempt = job => Math.max(Date.parse(job.startedAt) || 0, Date.parse(job.drainLaunchFailedAt) || 0);

/** Deterministic drain comparator: priority tier first, then explicit operator queueRank, then attempt/queued age. */
export function queueDrainOrder(a, b) {
  const priDiff = retryPriority(a) - retryPriority(b);
  if (priDiff !== 0) return priDiff;
  const aRank = Number.isFinite(a.queueRank) ? a.queueRank : Infinity;
  const bRank = Number.isFinite(b.queueRank) ? b.queueRank : Infinity;
  if (aRank !== bRank) return aRank - bRank;
  const attemptDiff = lastAttempt(a) - lastAttempt(b);
  if (attemptDiff !== 0) return attemptDiff;
  return (Date.parse(a.queuedAt) || 0) - (Date.parse(b.queuedAt) || 0);
}

/** Stable optimistic-concurrency revision over the queue's live waiting/running state. */
export function queueRevision(jobs) {
  const digest = jobs
    .filter(job => job.status === 'waiting' || job.status === 'running')
    .toSorted(queueDrainOrder)
    .map(job => [job.id, job.status, PRIORITIES[retryPriority(job)], job.queueRank ?? null, job.attempts || 0, job.finishedAt || null]);
  return createHash('sha256').update(JSON.stringify(digest)).digest('hex').slice(0, 16);
}

function queueError(status, message, extra = {}) {
  return Object.assign(new Error(message), { status, ...extra });
}

function effectivePriorityName(job) {
  return PRIORITIES[retryPriority(job)] || 'normal';
}

export function buildQueueSnapshot(jobs, { recentLimit = 20, active = [], observedAt = new Date().toISOString() } = {}) {
  const runningFromQueue = jobs.filter(job => job.status === 'running').map(job => ({
    ...publicJob(job),
    priority: effectivePriorityName(job),
  }));
  const seenRunning = new Set(runningFromQueue.map(j => j.id));
  const running = [
    ...runningFromQueue,
    ...(Array.isArray(active) ? active.filter(s => s?.job && !seenRunning.has(s.job)).map(s => ({
      id: s.job,
      title: s.title || s.job,
      repo: s.repo || null,
      harness: s.harness || null,
      status: 'running',
      startedAt: s.startedAt || null,
      observedAt: s.observedAt || observedAt,
      priority: 'normal',
    })) : []),
  ];
  const waiting = jobs
    .filter(job => job.status === 'waiting')
    .toSorted(queueDrainOrder)
    .map((job, index) => ({
      ...publicJob(job),
      priority: effectivePriorityName(job),
      queueRank: Number.isFinite(job.queueRank) ? job.queueRank : index + 1,
      position: index,
      holdReason: job.reason || null,
    }));
  const recent = jobs
    .filter(job => ['completed', 'failed', 'cancelled'].includes(job.status))
    .toSorted((a, b) => (Date.parse(b.finishedAt || b.queuedAt) || 0) - (Date.parse(a.finishedAt || a.queuedAt) || 0))
    .slice(0, recentLimit)
    .map(job => ({ ...publicJob(job), priority: effectivePriorityName(job) }));
  return {
    ok: true,
    observedAt,
    revision: queueRevision(jobs),
    priorities: [...PRIORITIES],
    running,
    waiting,
    recent,
  };
}

export async function readQueueSnapshot({ recentLimit = 20, active = [] } = {}) {
  const jobs = readRows(await queueStore());
  return buildQueueSnapshot(jobs, { recentLimit, active });
}

/** Return a bounded, explicitly redacted queue projection for operator dashboards. */
export async function readQueueSummary({ active = [] } = {}) {
  const snapshot = await readQueueSnapshot({ active, recentLimit: 20 });
  return {
    ok: true, observedAt: snapshot.observedAt, revision: snapshot.revision,
    running: snapshot.running.length, waiting: snapshot.waiting.length, recent: snapshot.recent.length,
    preview: snapshot.waiting.slice(0, 5).map(job => ({
      id: job.id, title: job.title || job.id, priority: job.priority,
    })),
  };
}

/**
 * Atomically reorder a waiting job and/or update its priority tier with optional optimistic concurrency.
 * Persists dense queueRank values so drain order honors the exact operator arrangement.
 */
export async function reorderIncludedJob(id, { targetIndex, beforeJobId, afterJobId, priority, expectedRevision } = {}) {
  if (typeof id !== 'string' || !id.trim()) throw queueError(400, 'Choose a queued job ID.');
  if (priority !== undefined && !PRIORITIES.includes(priority)) {
    throw queueError(400, `Priority must be ${PRIORITIES.join(', ')}.`);
  }
  const hasPosition = targetIndex !== undefined || beforeJobId !== undefined || afterJobId !== undefined;
  if (!hasPosition && priority === undefined) {
    throw queueError(400, 'Supply target_index, before_job_id, after_job_id, or priority.');
  }
  if ([targetIndex !== undefined, beforeJobId !== undefined, afterJobId !== undefined].filter(Boolean).length > 1) {
    throw queueError(400, 'Supply only one position target (target_index, before_job_id, or after_job_id).');
  }
  if (targetIndex !== undefined && (!Number.isInteger(targetIndex) || targetIndex < 0)) {
    throw queueError(400, 'target_index must be a non-negative integer.');
  }
  if (beforeJobId === id || afterJobId === id) {
    throw queueError(400, 'Cannot position a job relative to itself.');
  }
  return mutateQueue(jobs => {
    const currentRev = queueRevision(jobs);
    if (expectedRevision !== undefined && expectedRevision !== currentRev) {
      throw queueError(409, 'Queue changed since last read; refresh and retry.', {
        code: 'revision-conflict',
        snapshot: buildQueueSnapshot(jobs),
      });
    }
    const target = jobs.find(row => row.id === id);
    if (!target) throw queueError(404, 'Included usage job was not found.');
    if (target.status !== 'waiting') {
      throw queueError(409, 'Only a waiting job can be reordered.', {
        code: 'not-waiting',
        snapshot: buildQueueSnapshot(jobs),
      });
    }
    const waiting = jobs.filter(row => row.status === 'waiting').toSorted(queueDrainOrder);
    const remaining = waiting.filter(row => row.id !== id);
    if (priority !== undefined) target.priority = priority;
    let insertAt;
    if (beforeJobId !== undefined) {
      const idx = remaining.findIndex(row => row.id === beforeJobId);
      if (idx < 0) throw queueError(404, `Target job ${beforeJobId} is not waiting in the queue.`);
      insertAt = idx;
      if (priority === undefined) target.priority = effectivePriorityName(remaining[idx]);
    } else if (afterJobId !== undefined) {
      const idx = remaining.findIndex(row => row.id === afterJobId);
      if (idx < 0) throw queueError(404, `Target job ${afterJobId} is not waiting in the queue.`);
      insertAt = idx + 1;
      if (priority === undefined) target.priority = effectivePriorityName(remaining[idx]);
    } else if (targetIndex !== undefined) {
      insertAt = Math.max(0, Math.min(targetIndex, remaining.length));
      if (priority === undefined && remaining.length > 0) {
        const neighbor = remaining[Math.min(insertAt, remaining.length - 1)];
        target.priority = effectivePriorityName(neighbor);
      }
    } else {
      // Priority-only change: place at the end of the target priority tier
      const priRank = retryPriority(target);
      const afterTier = remaining.findIndex(row => retryPriority(row) > priRank);
      insertAt = afterTier < 0 ? remaining.length : afterTier;
    }
    remaining.splice(insertAt, 0, target);
    const ordered = remaining.toSorted((a, b) => retryPriority(a) - retryPriority(b));
    ordered.forEach((row, idx) => { row.queueRank = idx + 1; });
    return { ok: true, job: publicJob(target), snapshot: buildQueueSnapshot(jobs) };
  });
}

/** Reconcile dead-PID running rows and expired waiting lessons without launching new retries. */
export async function reconcileQueueJobs(now = Date.now(), { notify } = {}) {
  return reconcileRetryJobs(readRows(await queueStore()), now, notify);
}

/** Recheck every settled replay against live admission; reset times never substitute for route admission. */
export async function eligibleRetries(now = Date.now(), { notify } = {}) {
  const jobs = await reconcileQueueJobs(now, { notify });
  const busy = new Set(jobs.filter(job => retryInProgress(job) && !isolatedReplay(job)).map(retryWorkspace));
  const eligible = [];
  for (const job of jobs.toSorted(queueDrainOrder)) {
    if (!mayRetry(job) || Date.parse(job.finishedAt) > now - 5 * 60_000) continue;
    if (Date.parse(job.nextRetryAt) > now) continue; // backing off after a non-quota failure
    if (!isolatedReplay(job)) {
      const workspace = retryWorkspace(job);
      if (busy.has(workspace)) continue;
      busy.add(workspace);
    }
    eligible.push(job.id);
  }
  return eligible;
}

export async function recordDrainLaunchFailure(id, now = Date.now()) {
  return mutateQueue(jobs => {
    const job = jobs.find(row => row.id === id);
    if (!job || !mayRetry(job)) return false;
    job.drainLaunchFailedAt = new Date(now).toISOString();
    return true;
  }, undefined, Boolean);
}

export async function nextPipelineRetry(now = Date.now()) {
  return (await eligibleRetries(now))[0] || null;
}

export async function drainableJobs(eligible) {
  if ((await readIncludedPolicy()).enabled) return eligible;
  const hostHeld = new Set(readRows(await queueStore()).filter(job =>
    job.lesson || job.reason === 'host-capacity' || externalPlacement(job)).map(job => job.id));
  return eligible.filter(id => hostHeld.has(id));
}

export async function offloadedRetries(eligible, savedOffload) {
  const ids = new Set(eligible);
  return new Set(readRows(await queueStore()).filter(({ id, replay }) => ids.has(id) &&
    (externalPlacement({ replay }) ||
     replay?.kind === 'host-command' && replay.operation === 'orchestrate' && savedOffload(replay.argv)))
    .map(job => job.id));
}

export async function meshOrchestrationRetries(eligible, portable) {
  const ids = new Set(eligible);
  return new Set(readRows(await queueStore()).filter(({ id, replay }) => ids.has(id) &&
    replay?.kind === 'host-command' && replay.operation === 'orchestrate' &&
    Array.isArray(replay.argv) && portable(replay.argv)).map(job => job.id));
}

/**
 * Existing host holds for read-only dispatches can retry regardless of local capacity.
 */
export const offloadableDispatch = job => job.replay?.kind === 'host-dispatch' &&
  readOnlyDispatch(job.replay.request) && [undefined, 'local'].includes(job.replay.request?.node);

export async function offloadableRetries(eligible) {
  const ids = new Set(eligible);
  return new Set(readRows(await queueStore()).filter(job => ids.has(job.id) && offloadableDispatch(job)).map(job => job.id));
}

export async function readOnlyRetries(eligible) {
  const ids = new Set(eligible);
  return new Set(readRows(await queueStore()).filter(job => ids.has(job.id) && (offloadableDispatch(job) ||
    (job.replay?.kind === 'dispatch' && readOnlyDispatch(job.replay.request)))).map(job => job.id));
}

/** The drain paces saved retries without introducing a new capacity hold. */
export async function runningReadOnlyRetries() {
  return readRows(await queueStore()).filter(job => retryInProgress(job) && ['host-dispatch', 'dispatch'].includes(job.replay?.kind) &&
    readOnlyDispatch(job.replay.request)).length;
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
  const cancelled = await mutateQueue(jobs => publicJob(updateJob(jobs, id, job => {
    if (job.status !== 'waiting') throw new Error('Only a waiting job can be cancelled.');
    return cancelWaitingJob(job, Date.now());
  })));
  (await import('./mesh-checkout.mjs')).discardUnusedMeshCheckout(id, cancelled.workspace);
  return cancelled;
}

/** Non-executing operator maintenance. Preserve the original replay and checkout. */
async function requireHeldMaintenance() {
  if (process.env.TR_META_HARNESS_RUN || process.env.TR_MANAGED_AGENT_UNTRUSTED) throw new Error('Managed workers cannot perform queue maintenance.');
  const refusal = await sharedSubmissionRefusal();
  if (refusal?.error !== 'Metaharness is held by shared activation policy.') throw new Error('Queue maintenance requires confirmed shared disable policy.');
}
const maintenanceFingerprint = row => createHash('sha256').update(JSON.stringify(row)).digest('hex');
export async function inspectHeldQueue(ids = []) {
  await requireHeldMaintenance();
  if (!Array.isArray(ids) || ids.some(id => !validJobId(id))) throw new Error('Supply exact job IDs.');
  return readRows(await queueStore()).filter(row => ids.length ? ids.includes(row.id) : row.status === 'waiting').map(row => {
    const receipt = exactJob(row.attemptJobId || row.id)?.result;
    return { ...publicJob(row), fingerprint: maintenanceFingerprint(row), maintenance: {
      checkpointPhase: row.replay?.checkpoint?.phase ?? null, inFlight: row.replay?.checkpoint?.inFlight ?? [],
      attemptJobId: row.attemptJobId ?? null,
      outcomes: (row.replay?.checkpoint?.outcomes ?? []).map(item => ({ id: item.id, ok: item.ok, failureKind: item.failureKind, pendingLanding: Boolean(item.pendingLanding) })),
      receipt: receipt ? { ok: receipt.ok, cleanup: receipt.cleanup, execution: receipt.execution, failureKind: receipt.failureKind } : null,
    } };
  });
}
// A terminal Cloudroom receipt can resolve a stale offload checkpoint without
// clearing it or treating an uncertain remote execution as completed.
function closedOffloadReceipt(job) {
  const checkpoint = job.replay?.checkpoint;
  if (checkpoint?.phase !== 'executing' || checkpoint.inFlight?.length !== 1 || checkpoint.inFlight[0] !== 'offload' || checkpoint.outcomes?.length) return false;
  const receipt = exactJob(job.attemptJobId || job.id);
  const result = receipt?.result;
  if (!result || typeof result.ok !== 'boolean' || fs.existsSync(receipt.log.replace(/\.log$/, '.pid'))) return false;
  const execution = result.execution;
  return result.cleanup === 'closed' && execution?.remote === true && execution.node === 'cloudroom' &&
    /^cr_mh-start-[a-f0-9]{32}$/.test(execution.sessionId || '') && execution.workspace === execution.sessionId.replace('cr_mh-start-', 'mh-');
}
export async function cancelManuallyCompletedJob(id, { fingerprint, evidence } = {}) {
  await requireHeldMaintenance();
  if (!validJobId(id) || !/^[a-f0-9]{64}$/.test(fingerprint || '') || typeof evidence !== 'string' || !evidence.trim() || evidence.length > 4096) throw new Error('Exact job ID, observed fingerprint and completion evidence required.');
  return mutateQueue(jobs => publicJob(updateJob(jobs, id, job => {
    if (job.status !== 'waiting' || job.ownerPid || (job.replay?.checkpoint?.inFlight?.length && !closedOffloadReceipt(job))) throw new Error('Only an unowned waiting job can be reconciled.');
    if (maintenanceFingerprint(job) !== fingerprint) throw new Error('Queue record changed; inspect again.');
    return { ...cancelWaitingJob(job, Date.now()), replay: job.replay, reason: 'manually-completed', manualCompletion: { evidence: evidence.trim(), priorFingerprint: fingerprint, priorReason: job.reason ?? null }, nextRetryAt: null };
  })));
}

/** Reorder a waiting job. The drain reads priority on every pass, so the change takes effect at the next drain. */
export async function setIncludedJobPriority(id, priority) {
  if (!PRIORITIES.includes(priority)) throw new Error(`Priority must be ${PRIORITIES.join(', ')}.`);
  return mutateQueue(jobs => publicJob(updateJob(jobs, id, job => {
    if (job.status !== 'waiting') throw new Error('Only a waiting job can be reprioritized.');
    return { ...job, priority };
  })));
}

/** Authorize a fresh same-family review without replacing the job or its saved work. */
export async function allowSameFamilyReview(id) {
  if (process.env.TR_META_HARNESS_RUN) throw new Error('Only the operator may change the review policy.');
  return mutateQueue(jobs => publicJob(updateJob(jobs, id, job => {
    if (job.status !== 'waiting' || job.replay?.kind !== 'orchestrate') {
      throw new Error('Choose a waiting orchestration job.');
    }
    const checkpoint = job.replay.checkpoint;
    const refusedBeforeWork = job.reason === 'not-ready' && checkpoint?.plan &&
      !checkpoint.inFlight?.length && checkpoint.outcomes?.some(outcome =>
        outcome.failureKind === 'not-ready' && !outcome.ok && !outcome.branch && !outcome.continuation) &&
      checkpoint.outcomes.every(outcome => !outcome.ok && !outcome.branch && !outcome.continuation && !outcome.pendingLanding);
    return {
      ...job,
      needsReview: refusedBeforeWork ? false : job.needsReview,
      replay: {
        ...job.replay,
        controls: { ...job.replay.controls, allowSameFamily: true },
        ...(refusedBeforeWork ? { checkpoint: {
          ...checkpoint,
          outcomes: checkpoint.outcomes.map(outcome => outcome.failureKind === 'not-ready'
            ? { ...outcome, recoverable: true } : outcome),
        } } : {}),
      },
    };
  })));
}

/**
 * Chat sends follow-ups to the same job. A held orchestration has a result but stays open in this queue,
 * so its follow-ups are kept here and given to the resumed run (AH-14).
 */
export async function addQueuedFollowUp(id, { type, text }) {
  if (!['reply', 'goal'].includes(type) || typeof text !== 'string' || !text.trim()) throw new Error('A follow-up needs reply or goal text.');
  return mutateQueue(jobs => publicJob(updateJob(jobs, id, job => {
    if (job.status !== 'waiting' || job.replay?.kind !== 'orchestrate') {
      throw new Error(`Job ${id} has finished.`);
    }
    const followUps = [...(job.followUps || []), { type, text: text.trim().slice(0, 8192), t: new Date().toISOString() }];
    if (followUps.length > 20) throw new Error('This held job already has 20 follow-ups. Cancel it and submit one brief.');
    return { ...job, followUps };
  })));
}

/** Claim atomically before retry, so two callers cannot start the same job. */
export async function retryIncludedJob(id, { dispatch, route, coordinate, orchestrate, resume,
  replayHostCommand, replayHostDispatch, recoverDispatch, retryJobId, notify, now = Date.now() } = {}) {
  const configuration = await readMetaharnessConfiguration();
  const refusal = await manualOrchestrationRefusal(false, configuration);
  if (refusal) return refusal;
  const included = (await readIncludedPolicy()).enabled;
  const maxAgeMs = lessonQueueMaxAgeMs(configuration);
  const policy = retryPolicy(configuration);
  const claimed = await mutateQueue(jobs => updateJob(jobs, id, job => {
    if (job.status !== 'waiting') throw new Error('Only a waiting job can be retried.');
    if (waitingLessonExpired(job, now, maxAgeMs)) return expireWaitingLesson(job, now);
    if (!mayRetry(job)) {
      throw new Error('Review the prior attempt and resubmit this task from its original workspace.');
    }
    if (!included && !job.lesson && job.reason !== 'host-capacity' && !externalPlacement(job)) throw new Error('Included usage policy must be enabled to retry.');
    if (workspaceConflict(jobs, job)) {
      throw new Error('Another retry is already running in this workspace.');
    }
    const recovery = job.decisionAuthRecovery;
    if (recovery?.attempts === job.attempts) {
      const current = inspectDecisionAuthParent({ ...job, needsReview: true });
      if (current.decision !== 'eligible' || current.fingerprint !== recovery.fingerprint) {
        throw new Error('The armed Decision Auth parent changed. Review its current checkpoint before retrying.');
      }
    }
    const checkpoint = job.replay.checkpoint;
    const replay = hasLegacyModelAdmissionHold(job) ? {
      ...job.replay,
      checkpoint: { ...checkpoint, outcomes: checkpoint.outcomes.map(outcome => legacyModelAdmissionOutcome(outcome)
        ? { ...outcome, launchPrevented: true, recoverable: true } : outcome) },
    } : job.replay;
    return { ...job, replay, status: 'running', needsReview: false, ownerPid: process.pid, attempts: job.attempts + 1, hostCapacityPending: false,
      attemptJobId: retryJobId || null,
      startedAt: new Date(now).toISOString() };
  }));
  if (claimed.status === 'cancelled') return expiredLessonResult(claimed);
  let result;
  try {
    if (claimed.replay.kind === 'orchestrate') {
      orchestrate ??= (await import('./orchestrator.mjs')).orchestrateGoal;
      result = await runInOrchestratorContext(() => orchestrate(claimed.task, { ...claimed.replay.controls, cwd: claimed.workspace, execute: true,
        orchestrationId: id, checkpoint: claimed.replay.checkpoint, retry: true,
        ...(claimed.followUps?.length ? { followUps: claimed.followUps } : {}),
        ...(claimed.decisionAuthRecovery?.attempts === claimed.attempts - 1
          ? { recoverAuthSubtasks: claimed.decisionAuthRecovery.subtaskIds } : {}) }));
      // The orchestration owns its own queue row: it settles the claim through finishOrchestrationJob.
      return result;
    } else {
    // A queued replay is the orchestrator resuming its own submission, so its internal launch is authorized.
    result = await runInOrchestratorContext(async () => {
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
    if (result.failureKind === 'quota' && result.launchPrevented === true &&
        ['host-dispatch', 'dispatch'].includes(claimed.replay.kind) && readOnlyDispatch(claimed.replay.request)) {
      recoverDispatch ??= (await import('./orchestrator.mjs')).recoverReadOnlyDispatch;
      const { request, includedUsageOnly, contextCwd, contextLayer } = claimed.replay;
      result = await recoverDispatch(includedUsageOnly ? { ...request, contextCwd, contextLayer } : request,
        result, { includedUsageOnly, retryId: id, jobId: retryJobId });
    }
    return result;
    });
    }
  } catch (error) {
    // A recovery that cannot proceed is terminal and loud: record it as failed with the reason and the
    // retained work, never leave the job held with no owner and no trigger.
    result = { ok: false, failureKind: 'execution', error: `${error.message}${retainedWorkNote(claimed)}` };
  }
  // A held dispatch that no mesh node took stays waiting for capacity under its original ID.
  const held = claimed.replay.kind === 'coordinate' ? result.queued === true
    : ['quota', 'billing-policy', 'auth', 'host-capacity'].includes(result.failureKind) ||
      (result.failureKind === 'not-ready' && result.launchPrevented === true &&
        ['host-dispatch', 'dispatch'].includes(claimed.replay.kind) && readOnlyDispatch(claimed.replay.request));
  const updated = await mutateQueue(jobs => updateJob(jobs, id, job => {
    if (job.status !== 'running') throw new Error('Included usage job lost its claim.');
    return applyRetryCap({ ...job, ownerPid: null, status: result.cancelled ? 'cancelled' : result.ok ? 'completed' : held ? 'waiting' : 'failed',
      reason: result.failureKind === 'circuit-breaker' ? 'shared-capacity' : result.failureKind || null,
      resetsAt: held && Number.isFinite(Date.parse(result.resetsAt)) ? result.resetsAt : null,
      needsReview: job.needsReview || result.needsReview === true ||
        (held && !result.launchPrevented && (job.replay.kind === 'route' || job.replay.operation === 'route' ||
          job.replay.request?.permissions?.write === true)),
      lastError: result.ok ? null : result.error,
      ...(result.recoveryDecisions?.length ? { lastRecovery: result.recoveryDecisions.map(decision => ({
        selected: decision.selected ?? null, model: decision.model ?? null, billing: decision.billing ?? null,
        reason: decision.result?.reason || decision.error || decision.reason || null, excluded: decision.excluded ?? [],
      })) } : {}),
      ...(job.replay.kind === 'legacy-quota' ? { successorJobId: retryJobId || result.job || null } : {}),
      replay: held ? job.replay : null, finishedAt: new Date().toISOString(),
      // No mesh node took the held dispatch and nothing launched: it stays exactly as a plain capacity hold.
      ...(result.failureKind === 'host-capacity' && result.launchPrevented
        ? { attempts: job.attempts - 1, finishedAt: job.finishedAt, hostCapacity: result.capacity, hostCapacityPending: true } : {}) },
    job, result, policy, now);
  }));
  if (updated.terminalFailure?.at === new Date(now).toISOString()) await notifyTerminalFailure(updated, notify);
  return { ...result, job: publicJob(updated), ...(claimed.replay.kind === 'coordinate' ? { usageJob: publicJob(updated) } : {}) };
}
