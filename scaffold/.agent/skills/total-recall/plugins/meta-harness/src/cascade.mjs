/**
 * Verification-gated escalation: run the routed harness on its own branch, run the gate,
 * and hand any failure to a stronger harness with the diagnostic.
 */
import { dispatchWithReceipt } from './dispatch.mjs';
import { orchestratorMarker, runInOrchestratorContext, isOrchestratorContext } from './submission-guard.mjs';
import { notifyAlert } from './alerts.mjs';
import { recordRunReceipt } from './learner.mjs';
import { localExecutionNode } from './pool.mjs';
import { routeTask } from './router.mjs';
import { runQualityGate } from './gate.mjs';
import { isGitRepo, isDirty, gitPointerProblem, createWorktree, removeWorktree, commitAll, linkDependencies, deleteBranch, provideDependencies, headCommit, runWorktreeGit } from './worktree.mjs';
import { closeOutJob } from './closeout.mjs';
import { sweepAfterJob } from './job-branches.mjs';
import { forwardRemoteOperation } from './remote-operation.mjs';
import { queueIncludedJob } from './usage-queue.mjs';
import { configDir } from './paths.mjs';
import path from 'node:path';
import { cancellationResult, getActiveAdapters } from './worker.mjs';
import { lessonWorkerTools, sessionOptions } from './session/run.mjs';
import fs from 'node:fs';
import { jobPaths } from './control.mjs';
import { newJobId } from './jobs.mjs';

/**
 * What Metaharness itself recorded about this job, for the reviewer (A-122): questions the agent
 * asked, the operator's replies, the goal check and the gate. The reviewer sees only the diff
 * otherwise and cannot verify claims about how the job ran.
 */
export function reviewEvidence(jobId, attempt = {}) {
  const evidence = { goalCheck: attempt.goalCheck ?? null, gate: attempt.gate ? { status: attempt.gate.status, passed: attempt.gate.passed } : null, questions: [], replies: [] };
  if (!jobId) return evidence;
  let paths;
  try { paths = jobPaths(jobId); } catch { return evidence; }
  const lines = file => { try { return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean); } catch { return []; } };
  for (const e of lines(paths.events)) if (e.kind === 'question') evidence.questions.push({ requestId: e.requestId, questions: e.questions || e.text, source: e.source, t: e.t });
  for (const c of lines(paths.inbox)) if (c.type === 'reply' || c.command === 'reply') evidence.replies.push({ requestId: c.requestId || null, text: c.text, t: c.t });
  return evidence;
}

/**
 * The orchestrator's routed-execution engine. It runs inside the orchestrator context so its attempt launches
 * are internal submissions; the operator-facing `route --execute` CLI arm refuses a direct call before here.
 */
export async function executeRoutedTask(task, options = {}) {
  if (isOrchestratorContext()) return executeRoutedTaskInContext(task, options);
  return runInOrchestratorContext(() => executeRoutedTaskInContext(task, options));
}

import { tokenAllowance } from './token-allowance.mjs';

async function executeRoutedTaskInContext(task, options = {}) {
  if (cancellationResult()) return cancellationResult();
  const remote = await forwardRemoteOperation('route', task, { ...options, execute: true });
  if (remote) return remote;
  if (options.node) localExecutionNode(options);
  const cwd = options.cwd || process.cwd();
  // The requested model travels with the controls, so every attempt and a queued replay run it.
  const controls = { ...sessionOptions({ ...options, cwd }), ...(options.model !== undefined ? { model: options.model } : {}) };
  const allowance = tokenAllowance(controls.maxTokens);
  if (!isGitRepo(cwd)) throw new Error('Routed execution writes on its own branch, so it must run inside a git repository');
  let baseCommit;
  const checkpoint = options.quotaCheckpoint;
  if (checkpoint && (!checkpoint.branch?.startsWith('meta-harness/') ||
      !/^[0-9a-f]{40,64}$/.test(checkpoint.commit) || !/^[0-9a-f]{40,64}$/.test(checkpoint.baseCommit) ||
      runWorktreeGit(cwd, ['rev-parse', '--verify', `refs/heads/${checkpoint.branch}^{commit}`]).stdout?.trim() !== checkpoint.commit ||
      runWorktreeGit(cwd, ['merge-base', '--is-ancestor', checkpoint.baseCommit, checkpoint.commit]).status !== 0)) {
    return { ok: false, failureKind: 'continuation-needs-review', launchPrevented: true,
      error: 'The saved branch no longer matches its verified quota checkpoint.' };
  }
  try { baseCommit = checkpoint?.baseCommit || headCommit(cwd); }
  catch (error) {
    if (!String(error.message).includes("ambiguous argument 'HEAD'")) throw error;
    return { ok: false, failureKind: 'workspace-unborn', launchPrevented: true, attempts: [],
      error: 'The local checkout needs a starting commit before Metaharness can create a worktree.' };
  }
  // A chosen harness is the operator's decision. Nothing else is tried after it, so a run can never move to
  // another harness's billing; dispatch still applies every admission check.
  if (options.agent !== undefined && !getActiveAdapters().some(adapter => adapter.id === options.agent)) throw new Error(`Unknown harness ${options.agent}`);
  const chosen = options.agent === undefined ? null : { ok: true, selected: options.agent, tier: 'frontier', reason: 'Chosen by the operator' };
  const select = options.routeFn || routeTask;
  const routeOptions = { ...options, availableHarnesses: options.availableHarnesses || options.pool,
    verifierHarness: options.reviewer,
    permissions: { read: true, write: true } };
  const route = chosen || options.route || await select(task, routeOptions);
  const replay = { kind: 'route', gate: options.gate === true, gateOptions: options.gateOptions,
    controls: { ...controls, availableHarnesses: routeOptions.availableHarnesses, reviewer: options.reviewer,
      requireIndependentVerifier: routeOptions.requireIndependentVerifier, excludeHarnesses: options.excludeHarnesses },
    ...(chosen ? { agent: options.agent } : {}) };
  if (!route.selected && route.deferred) {
    const blocked = { ok: false, failureKind: 'quota', error: 'The included usage allowance is exhausted.',
      resetsAt: route.deferred.resetsAt, launchPrevented: true };
    if (options.retryId) return { ...blocked, route, attempts: [], queued: true, queueId: options.retryId };
    const job = await queueIncludedJob({ agent: route.deferred.harness, cwd, prompt: task }, blocked,
      { role: 'Routed', replay, launchPrevented: true });
    return { ...blocked, route, attempts: [], queued: true, queueId: job.id };
  }
  if (!route.selected) return { ok: false, route, attempts: [], failureKind: route.failureKind || 'not-ready',
    error: route.error || 'No harness can take this task right now.',
    ...(route.launchPrevented === true ? { launchPrevented: true } : {}),
    ...(route.reviewConstraint ? { reviewConstraint: route.reviewConstraint } : {}),
    ...(route.decisionAuth ? { decisionAuth: route.decisionAuth } : {}),
    ...(route.decisionUnavailable ? { decisionUnavailable: route.decisionUnavailable } : {}) };
  const node = localExecutionNode(options, route.placement);
  const maxAttempts = options.maxAttempts ?? 3;
  const id = `route-${newJobId()}`;
  const attempts = [];
  const alerts = [];
  const tried = new Set();
  // Included usage never fails a route: the route holds once, under its caller's job or its own queue entry.
  const holdForUsage = async (resetsAt, harness, detail = {}) => {
    const launchPrevented = attempts.every(prior => prior.launchPrevented);
    const blocked = { ok: false, failureKind: 'quota', error: 'The included usage allowance is exhausted.',
      resetsAt: resetsAt || null, launchPrevented, route, attempts, alerts, baseCommit, ...detail };
    if (options.retryId) return { ...blocked, queued: true, queueId: options.retryId };
    try {
      const job = await queueIncludedJob({ agent: harness, cwd, prompt: task, permissions: { read: true, write: true } }, blocked,
        { role: 'Routed', replay, launchPrevented });
      return { ...blocked, queued: true, queueId: job.id, needsReview: job.needsReview };
    } catch (error) { return { ...blocked, queueError: error.message }; }
  };
  let selection = route, diagnostic = checkpoint ? 'Continue the saved branch from the previous attempt and verify its prior effects.' : null,
    previous = checkpoint?.harness ?? null, carried = checkpoint?.commit ?? null, selectionFailure = null;
  let nonQuotaFailures = 0;
  const { timeoutMs } = options;

  for (let index = 1; selection.selected && !tried.has(selection.selected); index += 1) {
    if (cancellationResult()) return { route, attempts, alerts, ...cancellationResult() };
    const harness = selection.selected;
    const model = selection.model ?? options.model;
    tried.add(harness);
    const branch = `meta-harness/${id}-${index}-${harness}`;
    // An escalation continues from the previous attempt's unfinished work instead of starting over (A-102).
    const startCommit = carried || baseCommit;
    const directory = createWorktree(cwd, { branch, ref: startCommit });
    // A-107: each attempt streams its agent's events here live; the path is announced first.
    const progressFile = options.progressDir === false ? undefined
      : path.join(options.progressDir || path.join(configDir(), 'jobs'), `${id}-${index}-${harness}.events.jsonl`);
    const attempt = { harness, model: model ?? null, stateHash: selection.stateHash ?? null,
      decisionId: selection.decisionId ?? null, decisionModel: selection.decisionModel ?? null,
      branch: null, commit: null, startCommit, gate: null, escalatedFrom: previous, ...(progressFile ? { progressFile } : {}) };
    attempts.push(attempt);
    if (progressFile) console.error(JSON.stringify({ progress: progressFile, attempt: index, harness }));
    // A-109: the agent gets the repository's dependencies in its own checkout, so its tests run.
    let stopped;
    try {
      attempt.dependencies = (options.provideDependencies || provideDependencies)(cwd, directory);
      const prompt = `Work only in this checkout. Do not commit; the harness commits your changes.\nTask:\n${task}${diagnostic ? `\n\nA previous attempt by ${previous} failed. Diagnostic:\n${diagnostic}` : ''}`;
      // The route owns the hold, so one attempt's quota result does not queue a competing replay.
      const result = await dispatchWithReceipt({ agent: harness, node, branch, cwd: directory, contextCwd: cwd, contextTask: task, prompt, permissions: { read: true, write: true }, timeoutMs, queueIfExhausted: false,
        ...(options.includedPlanOnly ? { includedPlanOnly: true } : {}),
        ...controls, ...(options.lesson ? lessonWorkerTools(harness) : {}),
        ...(allowance ? { maxTokens: allowance.remaining } : {}),
        ...(model !== undefined ? { model } : {}), goal: controls.goal || task.slice(0, 4000),
        ...(progressFile ? { progressFile } : {}), allowUnknownAuth: options.allowUnknownAuth === true }, {
        dispatchFn: options.dispatchFn, validateModel: options.modelValidator, usagePolicy: options.policy ? async () => options.policy : undefined,
        admit: options.admit, role: 'Routed', complexityScore: route.complexity?.score, escalatedFrom: previous,
        replay, retryId: options.retryId, selection, includedUsageOnly: options.includedPlanOnly === true || selection.requiresIncludedUsage === true,
        orchestratorMarker: options.orchestratorMarker ?? orchestratorMarker(),
      });
      attempt.observedModel = result.model ?? null;
      attempt.receiptId = result.receiptId ?? null;
      attempt.node = result.execution?.node || node;
      attempt.exitCode = result.exitCode ?? null;
      attempt.launchPrevented = result.launchPrevented === true;
      attempt.ok = result.ok === true;
      if (result.cancelled) stopped = result;
      attempt.durationMs = result.durationMs;
      attempt.timeoutMs = timeoutMs;
      attempt.output = result.response || result.partialOutput || null;
      if (result.sessionId) { attempt.sessionId = result.sessionId; attempt.branch = branch; }
      attempt.goalCheck = result.goalCheck;
      attempt.structured = result.structured;
      attempt.usage = result.usage;
      if (allowance) {
        attempt.tokenLedger = allowance.ledger;
        if (!allowance.debit('worker', result)) {
          attempt.ok = false;
          stopped = { ok: false, failureKind: 'limit', error: 'Worker token allowance exhausted or unverified.' };
          Object.assign(attempt, stopped);
        }
      }
      if (!attempt.ok && result.stderr) attempt.stderr = result.stderr;
      if (result.ok) {
        const tip = commitAll(directory, `meta-harness: ${task.slice(0, 60)}\n\nAgent: ${harness}`) || headCommit(directory);
        attempt.commit = tip === baseCommit ? null : tip;
        attempt.branch = branch;
      } else {
        attempt.error = result.error;
        attempt.failureKind = result.failureKind;
        attempt.resetsAt = result.resetsAt ?? null;
        // A quota result moves to another included harness; a remote hold or a hard refusal ends the route.
        if (result.queued || result.queueError || ['billing-policy', 'limit', 'interrupted'].includes(result.failureKind)) stopped = result;
        if (result.failureKind === 'admission-unavailable' && attempts.some(prior => !prior.launchPrevented)) stopped = result;
      }
      if (attempt.ok && options.gate && !cancellationResult()) {
        linkDependencies(cwd, directory);
        attempt.gate = await (options.gateFn || runQualityGate)(directory, options.gateOptions);
        // A gate that could not run says nothing about this agent's work, so it does not escalate.
        if (['unavailable', 'unconfigured'].includes(attempt.gate.status)) {
          attempt.ok = false;
          attempt.error = `The quality gate is ${attempt.gate.status}: ${attempt.gate.summary}`;
          return { ok: false, route, attempts, error: attempt.error };
        }
        await recordRunReceipt({ harness, role: 'Gate', task, success: attempt.gate.passed, failureKind: attempt.gate.passed ? null : 'gate', error: attempt.gate.passed ? null : attempt.gate.summary, gate: attempt.gate.status });
        attempt.ok = attempt.gate.passed;
      }
    } catch (error) {
      attempt.ok = false;
      attempt.error = String(error.message);
    } finally {
      if (cancellationResult()) {
        Object.assign(attempt, cancellationResult());
        stopped = cancellationResult();
      }
      // A failed attempt's edits are kept as an unfinished commit on its branch for review and for the
      // next attempt to continue from; only an attempt that changed nothing loses its branch (A-102).
      if (!attempt.ok && !attempt.commit) {
        let wip = null;
        try { wip = commitAll(directory, `meta-harness: unfinished attempt by ${harness}\n\n${String(attempt.error || '').slice(0, 300)}`); }
        catch (error) { attempt.wipError = String(error.message); }
        if (wip) { attempt.wip = wip; attempt.branch = branch; carried = wip; }
      } else if (!attempt.ok && attempt.commit) carried = attempt.commit;
      // Edits that could not be committed are never deleted (A-114): the checkout and branch stay for recovery.
      const unsafeGit = gitPointerProblem(directory);
      if (unsafeGit) {
        stopped = { ok: false, failureKind: 'security', error: `Refusing to run git as root: ${unsafeGit} during an agent-user run.` };
        attempt.ok = false; attempt.error = stopped.error; attempt.failureKind = stopped.failureKind;
      }
      if (unsafeGit || (attempt.wipError && isDirty(directory))) { attempt.keptWorktree = directory; attempt.branch = branch; }
      else {
        removeWorktree(cwd, directory);
        if (!attempt.ok && !attempt.wip && !attempt.commit && !attempt.sessionId) { deleteBranch(cwd, branch); attempt.branch = null; }
        // An earlier attempt's branch is contained in this one once it carried the work forward; drop it now, whatever the route's outcome.
        if (!attempt.ok) sweepAfterJob(cwd);
      }
    }

    if (stopped?.cancelled) return { ...stopped, route, attempts, alerts, branch: attempt.branch, commit: attempt.commit, wip: attempt.wip, harness };
    if (allowance && !attempt.ok && attempt.launchPrevented === undefined && !stopped) {
      return { ok: false, failureKind: 'limit', error: 'Unverified worker usage after exception.', attempts, route, alerts };
    }
    if (attempt.ok) {
      const superseded = attempts.slice(0, -1).filter(prior => prior.branch && !prior.keptWorktree)
        .map(prior => ({ branch: prior.branch, commit: prior.commit || prior.wip || prior.startCommit }));
      if (checkpoint) superseded.unshift({ branch: checkpoint.branch, commit: checkpoint.commit });
      const closeout = await closeOutJob({ cwd, branch, baseCommit, commit: attempt.commit || baseCommit, author: harness, task,
        evidence: reviewEvidence(options.jobId || process.env.TR_METAHARNESS_JOB, attempt), superseded,
        dispatchFn: options.dispatchFn, reviewFn: options.reviewFn, reviewer: options.reviewer, allowance,
        allowUnknownAuth: options.allowUnknownAuth === true, availableHarnesses: options.availableHarnesses,
        allowSameFamily: options.allowSameFamily === true,
        autoLand: options.autoLand, includedUsageOnly: options.includedPlanOnly === true || selection.requiresIncludedUsage === true, retryId: options.retryId });
      Object.assign(attempt, { ok: closeout.ok, review: closeout.review, failureKind: closeout.failureKind, error: closeout.error,
        ...(closeout.needsLanding ? { needsLanding: true } : {}) });
      if (closeout.failureKind !== 'review' || allowance) {
        return { ...closeout, route, goalCheck: attempt.goalCheck, structured: attempt.structured,
          gateApplied: Boolean(options.gate), branch: attempt.branch, commit: attempt.commit, baseCommit, harness, attempts, alerts };
      }
      if (options.autoLand === false) return { ...closeout, route, attempts, branch, commit: attempt.commit, baseCommit, harness };
      carried = attempt.commit || carried;
    }
    if (stopped) return { ...stopped, route, attempts, alerts };
    // A lesson command can affect its owner registry outside the branch. Retry only work that did not start.
    if (options.autoLand === false && !attempt.launchPrevented) {
      return { ok: false, error: attempt.error, failureKind: attempt.failureKind || 'agent', route, attempts, alerts,
        branch: attempt.branch, commit: attempt.commit, baseCommit, harness };
    }

    if (chosen || (options.maxAttempts !== undefined ? index >= maxAttempts
      : attempt.failureKind !== 'quota' && ++nonQuotaFailures >= maxAttempts)) break;
    diagnostic = attempt.gate?.summary || attempt.error || 'The previous attempt failed.';
    previous = harness;
    selection = await select(task, { ...routeOptions,
      includedUsageOnly: routeOptions.includedUsageOnly || route.requiresIncludedUsage === true,
      excludeHarnesses: [...(options.excludeHarnesses || []), ...tried],
      stageContext: { ...options.stageContext, previousAttempt: { harness, model: model ?? null, diagnostic, failureKind: attempt.failureKind ?? null } },
    });
    if (!selection.selected) selectionFailure = selection;
    else if (!options.orchestration) {
      alerts.push(await notifyAlert({ title: 'Metaharness: escalating', message: `${previous} failed on "${task.slice(0, 60)}"; escalating to ${selection.selected}.`, severity: 'warning' }));
    }
  }
  const lastAttempt = attempts.at(-1);
  const walls = attempts.filter(prior => prior.failureKind === 'quota');
  const couldNotStart = attempts.every(prior => prior.launchPrevented);
  if (lastAttempt?.failureKind === 'quota' || (couldNotStart && selectionFailure && (selectionFailure.deferred || walls.length))) {
    const resets = [...walls.map(prior => prior.resetsAt), selectionFailure?.deferred?.resetsAt].filter(value => Number.isFinite(Date.parse(value))).sort();
    // A fallback refused before launch must not erase the prior attempt's retained branch.
    // Resume a native session only when its own receipt matches the preserved commit.
    const retained = lastAttempt.branch ? lastAttempt : attempts.findLast(prior =>
      prior.branch && !prior.keptWorktree && carried && (prior.commit === carried || prior.wip === carried));
    const detail = retained ? { branch: retained.branch, commit: retained.commit || retained.wip,
      ...(retained.sessionId && retained.progressFile && !retained.keptWorktree ? {
        sessionId: retained.sessionId, progressFile: retained.progressFile,
      } : {}) } : checkpoint ? { branch: checkpoint.branch, commit: checkpoint.commit } : {};
    return holdForUsage(resets[0], walls.at(-1)?.harness || selectionFailure?.deferred?.harness || lastAttempt.harness, detail);
  }
  const terminalSelectionFailure = selectionFailure?.failureKind !== 'not-ready' ? selectionFailure : null;
  const error = terminalSelectionFailure?.error || lastAttempt?.error || lastAttempt?.gate?.summary || selectionFailure?.error || 'No attempt passed.';
  const failureKind = terminalSelectionFailure?.failureKind || lastAttempt?.failureKind ||
    (lastAttempt?.gate?.passed === false ? 'gate' : selectionFailure?.failureKind);
  return { ok: false, route, gateApplied: Boolean(options.gate), attempts, alerts, error, baseCommit,
    ...(failureKind ? { failureKind } : {}), ...(selectionFailure ? { selectionFailure } : {}),
    ...(selectionFailure?.reviewConstraint ? { reviewConstraint: selectionFailure.reviewConstraint } : {}),
    ...(lastAttempt?.branch ? { branch: lastAttempt.branch, commit: lastAttempt.commit || lastAttempt.wip } : {}) };
}
