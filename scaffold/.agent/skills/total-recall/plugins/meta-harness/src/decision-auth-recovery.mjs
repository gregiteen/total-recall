import { createHash } from 'node:crypto';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { exactJob } from './jobs.mjs';
import { decisionAuthDiagnostic, isDecisionUnavailable } from './routing-decision.mjs';

const legacyAuthError = 'The configured Decision selection request failed (auth_unavailable).';
const unlockCodes = new Set(['auth_store_locked', 'auth_carrier_unavailable']);
const caps = ['maxBudgetUsd', 'maxTokens', 'maxTurns'];
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

function authFailure(result) {
  if (result?.failureKind !== 'decision') return null;
  const auth = decisionAuthDiagnostic(result.decisionAuth);
  return auth || (result.error === legacyAuthError ? {
    code: 'auth_unavailable', stage: 'credential_lookup', providerAttempted: false, legacy: true,
  } : null);
}

function unlockFailure(auth) {
  return auth?.legacy === true || unlockCodes.has(auth?.code);
}

function planningProof(result) {
  return result?.ok === false && result.selected === null && !result.plannerReceipt &&
    /^[a-f0-9]{64}$/.test(result.stateHash) && result.candidates?.length > 0;
}

/** Recognize a saved selection outage that prevented the planner from launching. */
export function safeDecisionPlanningReplay(job, readJob = exactJob) {
  const { id, status, needsReview, ownerPid, reason, lastError, replay, attemptJobId } = job;
  if (status !== 'waiting' || !needsReview || ownerPid != null || reason !== 'decision'
      || replay?.kind !== 'orchestrate' || job.decisionAuthRecovery) return false;
  const checkpoint = replay.checkpoint;
  if (checkpoint?.phase !== 'planning' || checkpoint.plannerLaunched || checkpoint.plannerAttemptInFlight
      || checkpoint.plannerFailure || checkpoint.plan || checkpoint.plannerReceipt || checkpoint.outcomes?.length
      || checkpoint.inFlight?.length || job.subtasks?.length) return false;
  const code = /^The configured Decision selection request failed \(([a-z0-9_]+)\)\.$/.exec(lastError ?? '')?.[1];
  if (!isDecisionUnavailable(code)) return false;
  const terminal = readJob(attemptJobId || id)?.result;
  const matchesJob = terminal?.job === id || (terminal?.job === attemptJobId && terminal?.queueId === id);
  return matchesJob && terminal.failureKind === 'decision' && terminal.error === lastError
    && planningProof(terminal) && (!job.decisionStateHash || terminal.stateHash === job.decisionStateHash);
}

function subtaskProof(outcome) {
  return outcome?.ok === false && !outcome.skipped && outcome.branch === null && outcome.commit === null &&
    !outcome.continuation && !outcome.pendingLanding && !outcome.landing && !outcome.review &&
    (outcome.launchPrevented === true || outcome.recovery?.strategy === 'escalate');
}

/** Return public evidence only. A fingerprint binds approval to the entire saved replay. */
export function inspectDecisionAuthParent(job, readJob = exactJob) {
  const { id, status, needsReview, attempts, workspace, replay } = job;
  const checkpoint = replay?.checkpoint;
  const auth = authFailure({ failureKind: job.reason, error: job.lastError, decisionAuth: job.decisionAuth });
  const info = { id, workspace: path.basename(workspace), status, needsReview: needsReview === true,
    attempts, reason: job.reason ?? null, checkpoint: checkpoint?.phase ?? null,
    incident: unlockFailure(auth), auth };
  const exclude = detail => ({ ...info, decision: 'exclude', detail });
  if (job.decisionAuthRecovery?.attempts === attempts && status === 'waiting' && needsReview === false) {
    const current = inspectDecisionAuthParent({ ...job, needsReview: true }, readJob);
    if (current.decision !== 'eligible' || current.fingerprint !== job.decisionAuthRecovery.fingerprint) {
      return exclude('armed-checkpoint-changed');
    }
    return { ...current, needsReview: false, decision: 'already-armed' };
  }
  if (!unlockFailure(auth)) return exclude(auth ? 'different-auth-failure' : 'different-failure');
  if (status !== 'waiting') return exclude(`parent-${status}`);
  if (!needsReview || job.ownerPid != null) return exclude('parent-already-eligible-or-owned');
  if (replay?.kind !== 'orchestrate' || !checkpoint || !replay.controls ||
      typeof replay.controls !== 'object' || Array.isArray(replay.controls)) return exclude('missing-or-invalid-replay');
  const terminal = readJob(id)?.result;
  if (auth.legacy && (!terminal || terminal.job !== id || !unlockFailure(authFailure(terminal)) ||
      terminal.error !== job.lastError)) return exclude('missing-or-different-terminal-receipt');

  const capped = caps.filter(key => Object.hasOwn(replay.controls, key));
  const failedStage = terminal?.excluded?.some(x => x.failureKind === 'auth' &&
    x.reason?.includes('Unlock auth to read the encrypted credential store'))
    ? 'store-locked-in-same-route-admission' : auth.legacy ? 'native-cause-not-recorded' : auth.stage;
  const proof = { failedStage, terminalReceipt: terminal?.job === id, capped };
  const eligible = (resumeAt, subtaskIds, evidence) => ({
    ...info, decision: 'eligible', resumeAt, subtaskIds, evidence: { ...proof, ...evidence },
    fingerprint: digest({ id, workspace, status, attempts, task: job.task, queuedAt: job.queuedAt, finishedAt: job.finishedAt,
      reason: job.reason, resetsAt: job.resetsAt, auth, replay, subtasks: job.subtasks, resumeAt, subtaskIds,
      stateHash: terminal?.stateHash ?? job.decisionStateHash ?? null }),
  });

  if (checkpoint.phase === 'planning') {
    if (checkpoint.plan || checkpoint.plannerReceipt || checkpoint.outcomes?.length || checkpoint.inFlight?.length ||
        job.subtasks?.length) return exclude('planning-checkpoint-has-execution-state');
    if (auth.legacy && !planningProof(terminal)) return exclude('no-proof-of-pre-planner-failure');
    if (capped.length && (attempts !== 0 || checkpoint.plannerFailure)) return exclude('remaining-explicit-cap-unproven');
    return eligible('planning', [], { stateHash: terminal?.stateHash ?? job.decisionStateHash ?? null, completed: [] });
  }
  if (!['between-steps', 'executing'].includes(checkpoint.phase)) return exclude('unrecognized-checkpoint-phase');
  if (!Array.isArray(checkpoint.inFlight) || checkpoint.inFlight.length) {
    const inFlight = Array.isArray(checkpoint.inFlight) ? checkpoint.inFlight : null;
    return { ...exclude('in-flight-work-not-verified'), inFlight };
  }
  if (capped.length) return { ...exclude('remaining-explicit-cap-unproven'), capped };
  const plan = checkpoint.plan?.subtasks;
  const outcomes = checkpoint.outcomes;
  const byTask = entries => [...entries].sort((a, b) => String(a?.id).localeCompare(String(b?.id)));
  const matchesOutcomes = entries => Array.isArray(entries) && isDeepStrictEqual(byTask(outcomes), byTask(entries));
  if (!Array.isArray(plan) || !plan.length || !Array.isArray(outcomes) || !checkpoint.plannerReceipt ||
      !matchesOutcomes(job.subtasks)) return exclude('checkpoint-and-recorded-outcomes-disagree');
  const planned = new Map(plan.map(task => [task?.id, task]));
  const saved = new Map(outcomes.map(outcome => [outcome?.id, outcome]));
  if (planned.size !== plan.length || saved.size !== outcomes.length || planned.has(undefined) || saved.has(undefined) ||
      plan.some(task => !Array.isArray(task.dependsOn) || task.dependsOn.some(dep => dep === task.id || !planned.has(dep))) ||
      outcomes.some(outcome => planned.get(outcome.id)?.cwd !== outcome.cwd)) return exclude('invalid-plan-or-outcomes');
  if (auth.legacy && !matchesOutcomes(terminal.subtasks)) return exclude('checkpoint-and-terminal-receipt-disagree');
  const failed = outcomes.filter(outcome => unlockFailure(authFailure(outcome)));
  if (!failed.length) return exclude('no-auth-failed-subtask');
  const unsafe = failed.filter(outcome => !subtaskProof(outcome) ||
    planned.get(outcome.id).dependsOn.some(dep => saved.get(dep)?.ok !== true));
  if (unsafe.length) return { ...exclude('auth-failed-subtask-has-uncertain-work-or-dependency'), subtaskIds: unsafe.map(outcome => outcome.id) };

  return eligible('subtasks', failed.map(outcome => outcome.id), {
    completed: outcomes.filter(outcome => outcome.ok === true).map(outcome => outcome.id),
    existingWork: outcomes.filter(outcome => outcome.branch || outcome.commit || outcome.continuation || outcome.pendingLanding)
      .map(outcome => outcome.id),
    dependencies: Object.fromEntries(failed.map(outcome => [outcome.id, planned.get(outcome.id).dependsOn])),
  });
}

export function decisionAuthRecoveryPreview(jobs, ids, readJob) {
  const parents = jobs.filter(job => job.role === 'Orchestrator');
  const byId = new Map(parents.map(job => [job.id, job]));
  const scope = ids || parents.map(job => job.id);
  const rows = [...scope].sort().map(id => byId.has(id) ? inspectDecisionAuthParent(byId.get(id), readJob)
    : { id, decision: 'exclude', detail: 'original-parent-not-found' });
  const counts = {
    originalParents: parents.length,
    waiting: parents.filter(job => job.status === 'waiting').length,
    needsReview: parents.filter(job => job.needsReview === true).length,
    waitingNeedsReview: parents.filter(job => job.status === 'waiting' && job.needsReview === true).length,
    incident: rows.filter(row => row.incident).length,
    waitingIncident: rows.filter(row => row.incident && row.status === 'waiting').length,
    eligible: rows.filter(row => row.decision === 'eligible').length,
    alreadyArmed: rows.filter(row => row.decision === 'already-armed').length,
    excluded: rows.filter(row => row.decision === 'exclude').length,
  };
  const armable = rows.filter(row => row.fingerprint);
  return { counts, rows, fingerprint: armable.length ? digest(armable.map(row => [row.id, row.fingerprint])) : null };
}
