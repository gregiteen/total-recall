/**
 * Hybrid Orchestrator:
 * - Keeps deterministic route/dispatch as the fast zero-cost execution spine.
 * - Uses a real frontier Orchestrator agent to decompose high-level goals into titled,
 *   dependency-ordered subtasks and runs independent waves in parallel.
 * - Provides event-driven failure recovery (resume saved session first per invariants-13b086f9,
 *   then harness failover) and safe reviewed-branch landing.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { dispatchWithReceipt } from './dispatch.mjs';
import { runInOrchestratorContext, orchestratorMarker } from './submission-guard.mjs';
import { executeRoutedTask } from './cascade.mjs';
import { localExecutionNode } from './pool.mjs';
import { routeTask, readMeteredQuota } from './router.mjs';
import { continueJob } from './session-jobs.mjs';
import { isGitRepo, isDirty, headCommit, runWorktreeGit } from './worktree.mjs';
import { reviewBlocksPush } from './review.mjs';
import { closeOutJob } from './closeout.mjs';
import { lastJsonWith } from './json-reply.mjs';
import { summarizeTaskTitle } from './jobs.mjs';
import { createThread, appendThreadTurn, updateThread } from './threads.mjs';
import { notifyAlert } from './alerts.mjs';
import { cancellationResult, inspectAgents, readProgressStatus, runProcess } from './worker.mjs';
import { configDir } from './paths.mjs';
import { sessionOptions } from './session/run.mjs';
import { readOnlyDispatch } from './dispatch-request.mjs';
import { allowedOpenRouterBinding, authValue, readIncludedPolicy } from './included-usage.mjs';
import { manualOrchestrationRefusal, readMetaharnessConfiguration } from './configuration.mjs';
import { readCapacityStatus, readFleetCapacity } from './capacity.mjs';
import { requestRoutingSelection } from './routing-decision.mjs';
import { startOrchestrationJob, checkpointOrchestrationJob, finishOrchestrationJob,
  canInspectContinuation, retryableDecisionOutcome, retainedAttempts,
  assertWorkspaceAllowed, assertBoundedDiscreteTask, findMatchingActiveOrRecentJob } from './usage-queue.mjs';

const PLAN_GOAL = 'Return a valid task plan with titled subtasks and dependency IDs. The orchestrator will execute the plan.';
const RETRYABLE_PLANNING = new Set(['admission-unavailable', 'agent', 'circuit-breaker', 'goal', 'lost', 'not-ready', 'process', 'quota', 'schema', 'workspace-unborn']);
// A saved continuation that cannot be matched to its recorded attempt is a deterministic dead end:
// retrying the same recovery rewrites the same mismatch, so the job must end terminal instead of re-arming.
const CONTINUATION_BLOCKED = /does not match the orchestration attempt|has no stored session|has no resumable session ID|no saved job branch or workspace|requires a finished job|recorded workspace for this quota recovery is unavailable/;
const NO_COMPLETED_RESULT = 'Agent returned no completed result.';
const LIMIT_FIELDS = ['maxBudgetUsd', 'maxTokens', 'maxTurns'];
const MAX_SUBTASKS = 12;
import { measuredTokens, tokenShare } from './token-allowance.mjs';
const MAX_LANDING_REVIEWS = 5;
// A subtask entry mirrors the route result's field names, so a consumer never has to guess where the
// deliverable lives. `attempts` is projected: attempt free text stays in that attempt's job log.
const ATTEMPT_FIELDS = ['harness', 'model', 'observedModel', 'receiptId', 'ok', 'branch', 'commit', 'failureKind',
  'resetsAt', 'durationMs', 'sessionId', 'progressFile', 'node', 'exitCode', 'launchPrevented', 'tokenLedger'];

function attemptSummary(attempts) {
  return (Array.isArray(attempts) ? attempts : []).map(attempt => Object.fromEntries(
    ATTEMPT_FIELDS.filter(field => attempt?.[field] !== undefined).map(field => [field, attempt[field]])));
}

const SELF_REPO_ROOT = (() => {
  const dir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  try { return fs.realpathSync(dir); } catch { return dir; }
})();

export function isMetaharnessSelfRepo(candidateCwd) {
  if (!candidateCwd) return false;
  let resolved = path.resolve(candidateCwd);
  try { resolved = fs.realpathSync(resolved); } catch { /* keep path.resolve */ }
  return resolved === SELF_REPO_ROOT || resolved.startsWith(`${SELF_REPO_ROOT}${path.sep}`);
}

async function selectMeteredRecovery(request, excluded) {
  const policy = await readIncludedPolicy();
  const binding = policy.openRouter?.dsh;
  const { openRouterManagementCredential } = await readMetaharnessConfiguration();
  if (!policy.enabled || excluded.has('dsh') || !allowedOpenRouterBinding('dsh', binding) || !openRouterManagementCredential) {
    return { ok: false, reason: 'No eligible DSH model and management credential are configured for OpenRouter.' };
  }
  const [openRouterKey, openRouterManagementKey] = await Promise.all([
    authValue(binding.keyName), authValue(openRouterManagementCredential),
  ]);
  const [quota, inventory, profile] = await Promise.all([
    readMeteredQuota({ openRouterKey, openRouterManagementKey }),
    inspectAgents({ cwd: request.cwd, ids: ['dsh'], openRouterAgents: ['dsh'] }),
    runProcess(process.env.TOTAL_RECALL_BIN || 'total-recall', ['dsh', 'model', '--json'], { cwd: request.cwd, timeoutMs: 15_000 }),
  ]);
  const billing = { mode: 'openrouter', accountBalanceUSD: quota.accountBalanceUSD ?? null, keyRemainingUSD: quota.keyRemainingUSD ?? null };
  if (quota.status !== 'ready' || !(billing.accountBalanceUSD > 0) ||
      (quota.limitUSD !== null && !(billing.keyRemainingUSD > 0))) {
    return { ok: false, reason: 'OpenRouter account and key headroom could not be verified.', billing };
  }
  const defaults = profile.exitCode === 0 ? JSON.parse(profile.stdout).defaults : [];
  if (!inventory.agents.some(agent => agent.id === 'dsh' && agent.installed && agent.versionVerified) ||
      !defaults?.some(row => row.home === '~/.dsh' && row.profile === 'headless' && row.provider === 'openrouter' && row.model === binding.model)) {
    return { ok: false, reason: 'DSH did not verify the bound OpenRouter model in its headless profile.', billing };
  }
  const selection = await requestRoutingSelection({
    task: { brief: request.prompt, goal: request.goal ?? null },
    stage: { role: request.role ?? 'Read-only dispatch recovery' },
    constraints: { node: 'local', maxTokens: request.maxTokens ?? null, maxTurns: request.maxTurns ?? null,
      timeoutMs: request.timeoutMs ?? null, permissions: request.permissions ?? null },
    harnesses: [{ harness: 'dsh', billing, eligibleModels: [{ id: binding.model, support: 'Verified DSH headless profile and Auth binding' }] }],
  }, { policySelection: { harness: 'dsh', model: binding.model, reason: 'Selected the exact configured DSH fallback.' } });
  return { ...selection, selected: selection.harness, billing };
}

/** Select alternates for the same claim after an admission-only quota refusal. */
export async function recoverReadOnlyDispatch(request, original, { includedUsageOnly = false, retryId,
  jobId, route = routeTask, metered = selectMeteredRecovery, launch = dispatchWithReceipt } = {}) {
  if (original.failureKind !== 'quota' || original.launchPrevented !== true || !readOnlyDispatch(request) ||
      request.model !== undefined || ![undefined, 'local'].includes(request.node)) return original;
  const excluded = new Set([request.agent]);
  const decisions = [];
  const controls = { ...sessionOptions(request), cwd: request.cwd, permissions: request.permissions,
    role: request.role || 'Read-only dispatch recovery', timeoutMs: request.timeoutMs, includedUsageOnly: true,
    stageContext: { previousAttempt: { harness: request.agent, failureKind: 'quota', resetsAt: original.resetsAt ?? null } } };
  let last = original;
  let useMetered = false;
  const mayUseMetered = !includedUsageOnly && !request.includedPlanOnly && request.maxBudgetUsd === undefined;
  while (!cancellationResult()) {
    let decision;
    try {
      decision = useMetered ? await metered(request, excluded) : await route(request.prompt, {
        ...controls, excludeHarnesses: [...excluded], includedPlanOnly: request.includedPlanOnly === true,
      });
    } catch (error) {
      decision = { ok: false, failureKind: 'decision', error: error.message };
    }
    decisions.push({ ...decision, task: undefined, billing: decision.billing ?? { mode: useMetered ? 'openrouter' : 'included' } });
    if (useMetered && (decision.selected !== 'dsh' || decision.billing?.mode !== 'openrouter')) break;
    if (!decision.ok || !decision.selected || !decision.model || excluded.has(decision.selected)) {
      if (useMetered || !mayUseMetered || ['configuration', 'decision'].includes(decision.failureKind) ||
          decision.decisionUnavailable || decision.candidates?.length) break;
      useMetered = true;
      continue;
    }
    excluded.add(decision.selected);
    const { fallbackModel: _nativeFallback, ...saved } = request;
    last = await launch({ ...saved, agent: decision.selected, model: decision.model, node: 'local', jobId },
      { retryId, role: controls.role, includedUsageOnly: !useMetered, selection: decision });
    decisions[decisions.length - 1].result = { ok: last.ok, reason: last.error ?? null, failureKind: last.failureKind ?? null };
    if (last.bootstrapFailed || !['quota', 'auth', 'not-ready', 'billing-policy', 'model'].includes(last.failureKind) || !last.launchPrevented) {
      return { ...last, recoveryDecisions: decisions };
    }
  }
  return { ...(cancellationResult() || original), recoveryDecisions: decisions,
    ...(last !== original ? { lastRecoveryFailure: { kind: last.failureKind, error: last.error } } : {}) };
}

function branchTip(workspace, branch) {
  return runWorktreeGit(workspace, ['rev-parse', '--verify', `refs/heads/${branch}^{commit}`]).stdout?.trim();
}

function retainedLessonAttempt(saved) {
  if (!/^meta-harness\/route-[\w-]+$/.test(saved.branch || '')) return null;
  const progressFile = path.join(configDir(), 'jobs', `${path.basename(saved.branch)}.events.jsonl`);
  const status = readProgressStatus(progressFile);
  if (status?.result?.failureKind !== 'goal') return null;
  return { progressFile, sessionId: status.session_id, workspace: saved.cwd,
    branch: saved.branch, commit: saved.commit };
}

function retainedBranch(attempt) {
  const { workspace, branch, baseCommit, commit } = attempt;
  const tip = branchTip(workspace, branch);
  if (!/^[0-9a-f]{40,64}$/.test(tip || '') || (commit && commit !== tip)) return null;
  const base = baseCommit || runWorktreeGit(workspace, ['merge-base', 'HEAD', tip]).stdout?.trim();
  if (!/^[0-9a-f]{40,64}$/.test(base || '') ||
      runWorktreeGit(workspace, ['merge-base', '--is-ancestor', base, tip]).status !== 0) return null;
  return { branch, commit: tip, baseCommit: base };
}

function defaultExecGit(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function safeCwd(candidate, fallback) {
  if (typeof candidate !== 'string' || !candidate.trim()) return fallback;
  const resolved = path.resolve(fallback, candidate.trim());
  try {
    if (fs.statSync(resolved).isDirectory()) return resolved;
  } catch { /* fall back to default cwd */ }
  return fallback;
}

/** Parse the orchestrator agent's JSON decomposition into validated, titled subtasks. */
export function parseOrchestrationPlan(response, defaultCwd = process.cwd(), fallbackGoal = '') {
  const parsed = typeof response === 'string'
    ? lastJsonWith(response, 'subtasks')
    : (response && Array.isArray(response.subtasks) ? response : null);

  const fallbackTitle = summarizeTaskTitle(fallbackGoal, { repo: path.basename(defaultCwd), operation: 'orchestrate' });
  if (!parsed || !Array.isArray(parsed.subtasks) || !parsed.subtasks.length) {
    return {
      parsed: false,
      title: fallbackTitle,
      subtasks: [{
        id: 't1',
        title: fallbackTitle,
        cwd: defaultCwd,
        task: String(fallbackGoal || '').trim(),
        dependsOn: [],
      }],
    };
  }

  const seen = new Set();
  const subtasks = [];
  for (let i = 0; i < Math.min(parsed.subtasks.length, MAX_SUBTASKS); i += 1) {
    const raw = parsed.subtasks[i];
    if (!raw || typeof raw !== 'object') continue;
    const taskText = String(raw.task || raw.prompt || '').trim();
    if (!taskText) continue;
    let id = typeof raw.id === 'string' && /^[a-z0-9_-]{1,32}$/i.test(raw.id.trim())
      ? raw.id.trim()
      : `t${i + 1}`;
    while (seen.has(id)) id = `${id}_${i + 1}`;
    seen.add(id);
    const cwd = safeCwd(raw.cwd, defaultCwd);
    const rawTitle = typeof raw.title === 'string' ? raw.title.trim() : '';
    const title = rawTitle
      ? summarizeTaskTitle(rawTitle, { repo: path.basename(cwd), explicit: true })
      : summarizeTaskTitle(taskText, { repo: path.basename(cwd), operation: 'task' });
    const dependsOn = Array.isArray(raw.dependsOn)
      ? raw.dependsOn.map(d => String(d).trim()).filter(Boolean)
      : [];
    subtasks.push({ id, title, cwd, task: taskText, dependsOn });
  }

  if (!subtasks.length) {
    return {
      parsed: false,
      title: fallbackTitle,
      subtasks: [{ id: 't1', title: fallbackTitle, cwd: defaultCwd, task: String(fallbackGoal || '').trim(), dependsOn: [] }],
    };
  }

  const validIds = new Set(subtasks.map(s => s.id));
  for (const s of subtasks) {
    s.dependsOn = s.dependsOn.filter(dep => validIds.has(dep) && dep !== s.id);
  }

  const planTitle = typeof parsed.title === 'string' && parsed.title.trim()
    ? summarizeTaskTitle(parsed.title.trim(), { repo: path.basename(defaultCwd), explicit: true })
    : fallbackTitle;

  return { parsed: true, title: planTitle, subtasks };
}

/** Group subtasks into topological execution waves so independent work runs in parallel. */
export function buildExecutionWaves(subtasks = []) {
  const remaining = new Map(subtasks.map(s => [s.id, s]));
  const completed = new Set();
  const waves = [];

  while (remaining.size > 0) {
    const wave = [];
    for (const subtask of remaining.values()) {
      if ((subtask.dependsOn || []).every(dep => completed.has(dep))) {
        wave.push(subtask);
      }
    }
    if (!wave.length) {
      // Break any dependency cycle deterministically by running the remaining items in one wave.
      waves.push([...remaining.values()]);
      break;
    }
    waves.push(wave);
    for (const s of wave) {
      remaining.delete(s.id);
      completed.add(s.id);
    }
  }
  return waves;
}

/**
 * Safely land a reviewed Metaharness branch onto the current checkout.
 * Refuses dirty working trees and blocking review findings; never forces or discards local work.
 */
export function landReviewedBranch(cwd, branch, { review = null, execGit = defaultExecGit, checkDirty = isDirty, checkRepo = isGitRepo, getHead = headCommit } = {}) {
  if (!branch) return { landed: false, reason: 'No branch produced by this run.' };
  if (!checkRepo(cwd)) return { landed: false, reason: 'Target directory is not a Git repository.' };
  if (review && reviewBlocksPush(review)) {
    return { landed: false, reason: 'Cross-model review reported blocking findings.' };
  }
  if (checkDirty(cwd)) {
    return { landed: false, reason: 'Target checkout has uncommitted changes; skipped auto-merge.' };
  }
  try {
    execGit(cwd, ['merge', '--no-ff', '--no-edit', branch]);
    return { landed: true, branch, commit: getHead(cwd) };
  } catch (error) {
    let conflicts = [];
    try {
      const out = execGit(cwd, ['diff', '--name-only', '--diff-filter=U']);
      conflicts = out ? out.split('\n').filter(Boolean) : [];
      execGit(cwd, ['merge', '--abort']);
    } catch { /* merge may not have started */ }
    return {
      landed: false,
      branch,
      reason: conflicts.length ? `Merge conflicts in ${conflicts.join(', ')}` : String(error?.message || error).slice(0, 200),
      ...(conflicts.length ? { conflicts } : {}),
    };
  }
}

/**
 * Event-driven failure recovery:
 * 1. If the failed job has a saved sessionId and did not hit a quota/billing refusal,
 *    resume that saved session (per invariants-13b086f9) rather than restarting from scratch.
 * 2. Otherwise ask Decision again if the failure permits a fresh attempt.
 */
export async function recoverSubtask(subtask, failedResult, {
  resumeFn = continueJob,
  routeFn = executeRoutedTask,
  routeOptions = {},
} = {}) {
  const attempts = Array.isArray(failedResult?.attempts) ? failedResult.attempts : [];
  const lastAttempt = attempts[attempts.length - 1] || {};
  const sessionId = failedResult?.sessionId || lastAttempt.sessionId || null;
  const recordedAttempt = lastAttempt.progressFile && lastAttempt.sessionId && lastAttempt.branch && !lastAttempt.keptWorktree
    ? { progressFile: lastAttempt.progressFile, sessionId: lastAttempt.sessionId, branch: lastAttempt.branch,
      baseCommit: failedResult.baseCommit, workspace: subtask.cwd } : null;
  const jobId = failedResult?.job || (recordedAttempt && routeOptions.retryId) || null;
  const failureKind = failedResult?.failureKind || lastAttempt.failureKind || 'agent';
  const triedHarnesses = new Set(attempts.map(a => a.harness).filter(Boolean));
  if (failedResult?.route?.selected) triedHarnesses.add(failedResult.route.selected);

  let resumeFailure = null;
  // Strategy 1: Resume saved session when available and failure is recoverable on that harness.
  if (sessionId && jobId && !failedResult?.needsLanding && !failedResult?.queued &&
      !['quota', 'billing-policy', 'auth', 'model', 'limit', 'decision', 'interrupted', 'security'].includes(failureKind)) {
    try {
      const resumed = await resumeFn(
        jobId,
        `Continue from the saved session and finish "${subtask.title}". Verify all tests pass before completing.`,
        { ...(recordedAttempt ? { recordedAttempt, gate: routeOptions.gate, gateOptions: routeOptions.gateOptions } : {}),
          ...(routeOptions.allowSameFamily ? { allowSameFamily: true } : {}),
          ...(routeOptions.timeoutMs ? { deadlineMs: routeOptions.timeoutMs } : {}) },
      );
      if (resumed?.ok) {
        return { recovered: true, strategy: 'resume', result: resumed, diagnosis: `Resumed saved session for ${subtask.title}` };
      }
      resumeFailure = {
        recovered: false,
        strategy: 'resume',
        result: resumed,
        diagnosis: `Resume failed for ${subtask.title}: ${resumed?.error || 'no completed result'}`,
      };
    } catch (error) {
      const blocked = CONTINUATION_BLOCKED.test(String(error?.message || error));
      return {
        recovered: false,
        strategy: 'resume',
        retryable: !blocked,
        ...(blocked ? { recoveryBlocked: true } : {}),
        result: failedResult,
        diagnosis: `Resume threw for ${subtask.title}: ${error.message}`,
      };
    }
  }

  // A route manages its own unfinished branch and quota replay. Recovery never creates a competing branch.
  if (triedHarnesses.size && !failedResult?.branch && !failedResult?.queued && !failedResult?.needsLanding &&
      !['decision', 'limit', 'interrupted', 'billing-policy', 'security', 'not-ready', 'admission-unavailable'].includes(failureKind) &&
      (!resumeFailure || !['quota', 'billing-policy', 'auth', 'limit', 'interrupted', 'security'].includes(resumeFailure.result?.failureKind))) {
    try {
      const retried = await routeFn(subtask.task, {
        ...routeOptions,
        cwd: subtask.cwd,
        excludeHarnesses: [...new Set([...(routeOptions.excludeHarnesses || []), ...triedHarnesses])],
        stageContext: { ...routeOptions.stageContext, previousFailure: resumeFailure?.diagnosis ?? failedResult?.error ?? lastAttempt.error ?? null },
      });
      const harness = retried?.harness || retried?.route?.selected || null;
      if (retried?.ok === true || !resumeFailure) {
        return {
          recovered: retried?.ok === true, strategy: 'failover', harness, result: retried,
          diagnosis: retried?.ok ? `Recovered ${subtask.title}` : retried?.error || 'Failover returned no completed result.',
        };
      }
    } catch (error) {
      if (!resumeFailure) {
        return { recovered: false, strategy: 'failover', result: failedResult, diagnosis: `Failover failed: ${error.message}` };
      }
    }
  }

  if (resumeFailure) return resumeFailure;

  return {
    recovered: false,
    strategy: 'escalate',
    result: failedResult,
    diagnosis: failedResult?.error || lastAttempt.error || 'No recovery harness or saved session available.',
  };
}

/** Run async work over `items` with at most `concurrency` in flight, preserving input order. */
export async function mapWithConcurrency(items, concurrency, worker) {
  const limit = Number.isSafeInteger(concurrency) && concurrency > 0 ? Math.min(concurrency, items.length || 1) : (items.length || 1);
  const results = new Array(items.length);
  let next = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const index = next++;
      if (index >= items.length) return;
      results[index] = await worker(items[index], index);
    }
  });
  await Promise.all(runners);
  return results;
}

function formatCapacityContext(capacity, fleet) {
  const lines = [];
  if (capacity?.ok) {
    const load = Number.isFinite(capacity.loadPerCore) ? capacity.loadPerCore.toFixed(2) : 'unknown';
    const maxLoad = capacity.limits?.maxLoadPerCore ?? 'unset';
    const maxJobs = capacity.limits?.maxManagedJobs ?? 'unset';
    const freeGb = Number.isFinite(capacity.disk?.workspaceFreeBytes)
      ? `${(capacity.disk.workspaceFreeBytes / (1024 ** 3)).toFixed(1)} GiB`
      : 'unknown';
    lines.push(
      `- Local host: verdict=${capacity.verdict}, loadPerCore=${load} (limit=${maxLoad}, saturated=${capacity.saturated}), ` +
      `runningManagedJobs=${capacity.runningManagedJobs ?? 'unknown'} (limit=${maxJobs}), diskFree=${freeGb}`,
    );
  }
  const peers = (fleet?.nodes || []).filter(node => !node.self);
  for (const peer of peers) {
    if (peer.capacity?.ok) {
      const load = Number.isFinite(peer.capacity.loadPerCore) ? peer.capacity.loadPerCore.toFixed(2) : 'unknown';
      lines.push(
        `- Mesh peer ${peer.node}: verdict=${peer.capacity.verdict}, loadPerCore=${load}, ` +
        `runningManagedJobs=${peer.capacity.runningManagedJobs ?? 'unknown'}` +
        `${peer.capacity.reasons?.length ? ` (${peer.capacity.reasons.join(', ')})` : ''}`,
      );
    } else {
      lines.push(`- Mesh peer ${peer.node}: ${peer.status || 'unavailable'}`);
    }
  }
  return lines;
}

async function readPlannerCapacityLines(cwd, options = {}) {
  try {
    const readCap = options.readCapacity || readCapacityStatus;
    const readFleet = options.readFleet || readFleetCapacity;
    const capacity = await readCap({ cwd });
    let fleet = null;
    if (options.readFleet || (!options.dispatchFn && !options.routeFn)) {
      try { fleet = await readFleet(); } catch { /* fleet probe is best-effort */ }
    }
    return formatCapacityContext(capacity, fleet);
  } catch {
    return [];
  }
}

export function buildPlannerPrompt(goal, cwd, capacityLines = []) {
  return [
    'You are the Metaharness Orchestrator.',
    'Decompose the operator goal into the smallest clean set of independent, parallelizable subtasks.',
    `Default repository: ${cwd}`,
    ...(capacityLines.length ? [
      'Host & Fleet Capacity (system-monitor):',
      ...capacityLines,
    ] : []),
    'Rules:',
    '- Give every subtask a crisp human title (4-8 words, prefixed with project name if multi-repo).',
    '- Keep atomic single-repo requests as 1 subtask; split independent modules or repos into parallel subtasks.',
    '- Respect host capacity limits (maxManagedJobs and loadPerCore); avoid over-splitting into unnecessary parallel subtasks when the host is busy.',
    '- Use dependsOn only when one subtask genuinely requires another to finish first.',
    '- Return the plan directly. Do not perform the subtasks or wait for workers.',
    '- Return ONLY valid JSON with keys: {"title":"...","subtasks":[{"id":"t1","title":"...","cwd":"...","task":"...","dependsOn":[]}]}',
    '',
    `Goal:\n${goal}`,
  ].join('\n');
}

/**
 * Orchestrate a high-level goal:
 * 1. Frontier Orchestrator agent decomposes goal into titled subtasks.
 * 2. When execute=true, runs dependency waves in parallel via executeRoutedTask.
 * 3. Runs event-driven recovery on failed subtasks and optional safe branch landing.
 */
export async function orchestrateGoal(goal, options = {}) {
  const refusal = await manualOrchestrationRefusal(options.manual === true && !options.retry && !options.lesson);
  if (refusal) return { ...refusal, mode: 'orchestrate' };
  const targetCwd = path.resolve(options.cwd || process.cwd());
  if (options.execute === true && options.allowSelfRepo !== true && !options.dispatchFn && !options.routeFn && isMetaharnessSelfRepo(targetCwd)) {
    return {
      ok: false,
      mode: 'orchestrate',
      failureKind: 'self-repo',
      launchPrevented: true,
      recoverable: false,
      error: `Metaharness refuses to orchestrate tasks targeting its own repository (${SELF_REPO_ROOT}).`,
    };
  }
  const targetWorkspace = path.resolve(options.cwd || process.cwd());
  try {
    assertWorkspaceAllowed(targetWorkspace);
    assertBoundedDiscreteTask(goal, options);
  } catch (error) {
    return {
      ok: false,
      mode: 'orchestrate',
      failureKind: 'scope-rejected',
      launchPrevented: true,
      recoverable: false,
      error: error.message,
    };
  }
  const id = options.orchestrationId;
  // Planning also dispatches internally, so every orchestration entry runs inside the orchestrator context.
  if (!id || options.execute !== true) return runInOrchestratorContext(() => runOrchestration(goal, options));
  if (!options.retry) {
    const existing = await findMatchingActiveOrRecentJob(targetWorkspace, goal, {
      excludeId: id,
      includeCompleted: !options.lesson,
    });
    if (existing) {
      return {
        ok: true,
        mode: 'orchestrate',
        deduplicated: true,
        launchPrevented: true,
        job: existing.id,
        existingJob: existing,
        status: existing.status,
        message: `Existing ${existing.status} job ${existing.id} already covers this workspace and task.`,
      };
    }
    const { cwd, node, timeoutMs, gate, gateOptions, allowUnknownAuth, allowSameFamily, autoReview, model, orchestrator, placement } = options;
    await startOrchestrationJob(id, goal, path.resolve(cwd || process.cwd()), {
      ...sessionOptions(options), node, timeoutMs, gate, gateOptions, allowUnknownAuth, allowSameFamily, autoReview, model, orchestrator,
      ...(options.direct ? { direct: true } : {}),
      ...(placement ? { placement } : {}),
      ...(options.placementWorkspace ? { placementWorkspace: options.placementWorkspace } : {}),
      ...(options.lesson ? { lesson: options.lesson, includedPlanOnly: true, autoLand: false } : {}),
    });
  }
  let result;
  try {
    // Every submission inside the orchestration (planner, subtasks, recovery, closeout) is internal.
    // The shared guard allows it only through this orchestrator context; a direct CLI or dispatch bypass is refused.
    result = await runInOrchestratorContext(() =>
      runOrchestration(goal, options, checkpoint => checkpointOrchestrationJob(id, checkpoint)));
  } catch (error) {
    result = { ok: false, mode: 'orchestrate', failureKind: 'execution', error: error.message };
  }
  if (options.placementWorkspace && result.launchPrevented && !result.plannerLaunched &&
      ['auth', 'quota', 'decision', 'not-ready', 'billing-policy', 'model'].includes(result.failureKind) &&
      !result.subtasks?.length && !options.checkpoint?.plan) {
    result = { ...result, failureKind: 'peer-admission', admissionFailure: result.failureKind, recoverable: false };
  }
  result = { ...result, ...cancellationResult(), job: id };
  // Explicit caps survive planner failover only when the checkpoint proves their remaining amount.
  if (LIMIT_FIELDS.some(key => options[key] !== undefined) && !result.launchPrevented && result.limitStateVerified !== true) result.recoverable = false;
  const recovery = await finishOrchestrationJob(id, result);
  if (recovery.status !== 'waiting') {
    if (options.placementWorkspace) (await import('./mesh-checkout.mjs')).discardUnusedMeshCheckout(id, options.placementWorkspace);
    return result;
  }
  // A hold is not a failure: the same job resumes from the usage queue after the reset.
  const held = !recovery.needsReview;
  const retained = retainedAttempts(recovery);
  return { ...result, queued: true, queueId: id, needsReview: recovery.needsReview,
    ...(held ? { held: true, status: 'held', resetsAt: recovery.resetsAt ?? null,
      message: `Held, not failed: job ${id} stays in the usage queue and resumes when the drain reaches it${recovery.resetsAt ? `, after ${recovery.resetsAt}` : ''}. Follow it with watch ${id}.`
        + (retained.length ? ` Unfinished work is retained on ${retained.map(attempt => `${attempt.branch}@${attempt.commit}`).join(', ')}.` : '') } : {}) };
}

function checkedLessonOutcome(value, command) {
  if (!command) return ['completed', 'no-op'].includes(value?.status) ? { status: value.status } : null;
  if (value?.status === 'equivalent' && typeof value.operation === 'string' && value.operation.trim() && value.operation.length <= 160) {
    return { status: 'equivalent', operation: value.operation.trim() };
  }
  if (value?.status !== 'registered' || value.name !== command || !Number.isSafeInteger(value.version) || value.version < 1 ||
      value.helpExitCode !== 0 || value.testExitCode !== 0) return null;
  return { status: 'registered', name: command, version: value.version, helpExitCode: 0, testExitCode: 0 };
}

/** Follow-ups Chat sent while the job was held are part of the objective for every remaining step (AH-14). */
export function withFollowUps(text, followUps) {
  const notes = (followUps || []).filter(entry => typeof entry?.text === 'string' && entry.text.trim());
  if (!notes.length) return text;
  return `${text}\n\nFollow-ups from Chat, sent while this job was held. They are part of the objective:\n` +
    notes.map(entry => `- (${entry.type === 'goal' ? 'goal' : 'reply'}, ${entry.t || 'undated'}) ${entry.text.trim()}`).join('\n');
}

async function runOrchestration(goal, options, save = async () => {}) {
  if (cancellationResult()) return cancellationResult();
  goal = withFollowUps(goal, options.followUps);
  if (options.placement) {
    const quotaHolds = { ...options.checkpoint?.sandboxQuotas };
    await save({ phase: 'executing', inFlight: ['offload'], sandboxQuotas: quotaHolds });
    const jobId = options.orchestrationId;
    const { placement } = options;
    const placementContext = { jobId, cwd: options.cwd, quotaHolds, request: { offloaded: true } };
    const run = options.placeJob || (placement.node === 'cloudroom' ? (await import('./sandbox-placement.mjs')).placeSandboxJob
      : (await import('./fleet-placement.mjs')).placeFleetJob);
    let result = await run(goal, placement, placementContext);
    if (placement.node !== 'cloudroom' && result.fallbackSafe && !result.cancelled) {
      const workspace = placement.sandbox || (placement.discover &&
        (options.configuration || await readMetaharnessConfiguration()).cloudroomWorkspace);
      if (workspace) {
        const sandbox = options.placeSandbox || (await import('./sandbox-placement.mjs')).placeSandboxJob;
        const fleetReports = result.reports;
        result = { ...await sandbox(goal, { ...placement, sandbox: workspace }, placementContext), fleetReports };
      }
    }
    for (const attempt of result.attempts || []) {
      if (attempt.failureKind === 'quota' && ['codex', 'claude'].includes(attempt.harness) &&
          ['closed', 'absent'].includes(attempt.cleanup) && Date.parse(attempt.resetsAt) > Date.now()) {
        quotaHolds[attempt.harness] = attempt.resetsAt;
      }
    }
    // A live peer owns its retry. Reapply placement after a known refusal or confirmed quota shutdown.
    const recoverable = !result.cancelled && (result.fallbackSafe === true ||
      (result.launchPrevented === true && (result.decisionUnavailable ||
        ['not-ready', 'quota', 'admission-unavailable'].includes(result.failureKind))) ||
      (result.failureKind === 'quota' && Boolean(result.resetsAt) && ['closed', 'absent'].includes(result.cleanup)));
    if (recoverable) await save({ phase: 'between-steps', inFlight: [], sandboxQuotas: quotaHolds });
    return { ...result, mode: 'orchestrate', recoverable };
  }
  const started = Date.now();
  const cwd = path.resolve(options.cwd || process.cwd());
  const limits = Object.fromEntries([...LIMIT_FIELDS, 'questionTimeoutMs']
    .filter(key => options[key] !== undefined).map(key => [key, options[key]]));
  let { plan, plannerReceipt, threadId, outcomes: savedOutcomes = [] } = options.checkpoint || {};
  if (options.lesson && !plan) {
    const command = options.lesson.commandName;
    const replies = command
      ? `End with a JSON object reporting {"status":"equivalent","operation":"namespace operation"} or {"status":"registered","name":${JSON.stringify(command)},"version":1,"helpExitCode":0,"testExitCode":0}. Use the actual version and exit codes. Report failure if you could not verify either outcome.`
      : 'End with a JSON object whose status is "completed" or "no-op" and cite the actual verification in your report.';
    // The source review already scoped one task. A planner may not broaden that authority.
    const title = 'Lesson Review follow-up';
    plan = { title, parsed: true, subtasks: [{ id: 'lesson', title, cwd, task: `${goal}\n\n${replies}`, dependsOn: [] }] };
  } else if ((options.direct === true || options.decompose === false) && !plan) {
    // Fast-path single-repo execution without spending a frontier LLM planning turn.
    const title = String(options.title || goal).replace(/\s+/g, ' ').trim().slice(0, 80) || 'Direct task';
    plan = { title, parsed: true, direct: true, subtasks: [{ id: 't1', title, cwd, task: goal, dependsOn: [] }] };
  }
  if (!plan) {
    const node = localExecutionNode(options);
    const timeoutMs = options.timeoutMs;
    const permissions = { read: true, write: false };
    const plannerOptions = {
      ...options, node, cwd, goal: PLAN_GOAL, role: 'Orchestrator', permissions, timeoutMs, model: undefined,
      agent: options.orchestrator,
    };
    const prior = options.checkpoint?.plannerFailure;
    const plannerCaps = [['maxBudgetUsd', 'costUsd'], ['maxTokens', 'tokens'], ['maxTurns', 'turns']]
      .filter(([field]) => options[field] !== undefined);
    const plannerUsage = { ...(options.checkpoint?.plannerUsage || {}) };
    let plannerLaunched = options.checkpoint?.plannerLaunched === true;
    const plannerLimits = () => {
      const remaining = {};
      for (const [field, usedField] of plannerCaps) {
        const used = plannerLaunched ? plannerUsage[usedField] : 0;
        if (!Number.isFinite(used)) return null;
        remaining[field] = Math.max(0, options[field] - used);
      }
      return remaining;
    };
    let currentLimits = plannerLimits();
    if (plannerCaps.length && (options.checkpoint?.plannerAttemptInFlight || !currentLimits)) {
      return { ok: false, mode: 'orchestrate', failureKind: 'limit', recoverable: false,
        error: 'The previous planner attempt has no verified remaining job allowance.' };
    }
    if (currentLimits && Object.values(currentLimits).some(value => value <= 0)) {
      return { ok: false, mode: 'orchestrate', failureKind: 'limit', recoverable: false,
        error: 'The explicit planner job limit is exhausted.' };
    }
    const alternate = prior && !options.orchestrator
      ? await routeTask(goal, { ...plannerOptions, ...currentLimits,
        excludeHarnesses: [...(options.excludeHarnesses || []), prior.harness],
        stageContext: { previousFailure: prior.kind } })
      : null;
    const capacityLines = await readPlannerCapacityLines(cwd, options);
    const prompt = buildPlannerPrompt(goal, cwd, capacityLines);
    const walled = [];
    let planner = alternate?.ok ? alternate : await routeTask(goal, { ...plannerOptions, ...(currentLimits || {}) });
    let planResult;
    for (;;) {
      if (!planner.ok) {
        const failureKind = planner.decisionUnavailable ? 'decision'
          : walled.length ? 'quota' : planner.failureKind || planner.deferred?.failureKind;
        const resetsAt = [...walled, planner.deferred?.resetsAt].filter(value => Number.isFinite(Date.parse(value))).sort()[0];
        return { ...planner, failureKind, resetsAt, mode: 'orchestrate',
          ...(failureKind === 'quota' ? { error: 'The included usage allowance is exhausted.', launchPrevented: !plannerLaunched } : {}),
          recoverable: RETRYABLE_PLANNING.has(failureKind) || Boolean(planner.decisionUnavailable), durationMs: Date.now() - started,
          plannerUsage, plannerLaunched,
          limitStateVerified: !plannerLaunched || LIMIT_FIELDS.every(field => options[field] === undefined) || plannerLimits() !== null };
      }
      if (plannerCaps.length) {
        await save({ phase: 'planning', plannerUsage, plannerLaunched, plannerAttemptInFlight: true });
      }
      planResult = await dispatchWithReceipt({
        agent: planner.selected, ...(planner.model !== null ? { model: planner.model } : {}),
        node, cwd, contextCwd: cwd, contextTask: goal, prompt, goal: PLAN_GOAL,
        ...limits, ...(currentLimits || {}), trackTurns: true,
        // The durable orchestration checkpoint owns the plan, not a resumable native planning thread.
        ...(planner.selected === 'codex' ? { ephemeral: true } : {}),
        permissions, timeoutMs, allowUnknownAuth: options.allowUnknownAuth === true,
      }, { node, role: 'Orchestrator', manageWrites: false, dispatchFn: options.dispatchFn, validateModel: options.modelValidator,
        usagePolicy: options.policy ? async () => options.policy : undefined, admit: options.admit, retryId: options.orchestrationId,
        selection: planner, includedUsageOnly: planner.requiresIncludedUsage === true,
        orchestratorMarker: options.orchestratorMarker ?? orchestratorMarker() });
      // A planner at its usage limit hands planning to another included harness in the same pass.
      if (!planResult.launchPrevented) {
        const measured = planResult.usage || {};
        const observed = { costUsd: measured.costUsd, tokens: measuredTokens(measured), turns: planResult.turns };
        for (const [, field] of plannerCaps) {
          const priorUsage = plannerLaunched ? plannerUsage[field] : 0;
          plannerUsage[field] = Number.isFinite(priorUsage) && Number.isFinite(observed[field]) && observed[field] >= 0
            ? priorUsage + observed[field] : null;
        }
        plannerLaunched = true;
      }
      if (planResult.ok || planResult.failureKind !== 'quota' || options.orchestrator || !options.orchestrationId) break;
      if (!planResult.launchPrevented && LIMIT_FIELDS.some(field => options[field] !== undefined) && !plannerLimits()) {
        planResult = { ...planResult, failureKind: 'limit', error: 'The planner quota attempt did not report usage needed to preserve the explicit job limit.', recoverable: false };
        break;
      }
      walled.push(planResult.resetsAt);
      plannerOptions.excludeHarnesses = [...(plannerOptions.excludeHarnesses || []), planner.selected];
      await save({ phase: 'planning', plannerUsage, plannerLaunched,
        plannerFailure: { harness: planner.selected, kind: 'quota' } });
      currentLimits = plannerLimits();
      if (currentLimits && Object.values(currentLimits).some(value => value <= 0)) {
        planResult = { ...planResult, failureKind: 'limit', error: 'The explicit planner job limit is exhausted.', recoverable: false };
        break;
      }
      planner = await routeTask(goal, { ...plannerOptions, ...(currentLimits || {}), stageContext: {
        previousAttempt: { harness: planner.selected, model: planner.model, failureKind: 'quota' },
      } });
    }
    if (!planResult.ok) {
      await save({ phase: 'planning', plannerUsage, plannerLaunched,
        plannerFailure: { harness: planner.selected, kind: planResult.failureKind } });
      return { ...planResult, mode: 'orchestrate', durationMs: Date.now() - started,
        recoverable: RETRYABLE_PLANNING.has(planResult.failureKind), plannerUsage, plannerLaunched,
        limitStateVerified: !plannerLaunched || LIMIT_FIELDS.every(field => options[field] === undefined) || plannerLimits() !== null };
    }
    plannerReceipt = { harness: planner.selected, model: planner.model, decisionId: planner.decisionId ?? null,
      ...(options.maxTokens !== undefined ? { tokens: plannerUsage.tokens } : {}),
      stateHash: planner.stateHash ?? null, decisionModel: planner.decisionModel ?? null,
      observedModel: planResult.model ?? null, receiptId: planResult.receiptId ?? null };
    plan = parseOrchestrationPlan(planResult.response || '', cwd, goal);
  }
  if (options.execute && options.maxTokens !== undefined) {
    // Partition once before starting any wave. Never duplicate a reservation
    // on recovery or lend unused tokens between concurrent workers.
    const spent = plannerReceipt ? plannerReceipt.tokens : (plan.direct || options.lesson ? 0 : null);
    const share = tokenShare(options.maxTokens, spent, plan.subtasks.length);
    if (!share || options.checkpoint?.inFlight?.length ||
        savedOutcomes.some(row => !row.ok && !row.skipped && !row.launchPrevented)) {
      return { ok: false, failureKind: 'limit', recoverable: false,
        error: 'No verified token allowance remains for the planned work.' };
    }
    limits.maxTokens = share;
  }
  const waves = buildExecutionWaves(plan.subtasks);

  if (options.execute !== true) {
    return {
      ok: true,
      mode: 'orchestrate',
      executed: false,
      orchestrator: plannerReceipt?.harness ?? null, plannerReceipt,
      title: plan.title,
      plannerParsed: plan.parsed,
      subtasks: plan.subtasks,
      waves: waves.map(w => w.map(s => s.id)),
      durationMs: Date.now() - started,
    };
  }

  if (options.placementWorkspace && plan.subtasks.some(subtask => {
    const root = runWorktreeGit(subtask.cwd, ['rev-parse', '--show-toplevel']);
    return root.status !== 0 || root.stdout.trim() !== options.placementWorkspace;
  })) {
    return { ok: false, failureKind: 'placement-workspace', launchPrevented: true, recoverable: false,
      error: 'The plan requires a checkout outside the admitted peer workspace.' };
  }

  if (!threadId) {
    try {
      threadId = createThread({ title: plan.title, platform: 'meta-harness', branch: null }).id;
      appendThreadTurn(threadId, { role: 'orchestrator', agent: plannerReceipt?.harness ?? 'meta-harness', summary: `Planned ${plan.subtasks.length} subtask(s) in ${waves.length} wave(s).` });
    } catch { /* thread tracking must not block execution */ }
  }

  const routeFn = options.routeFn || executeRoutedTask;
  const resumeFn = options.resumeFn || continueJob;
  const landFn = options.landFn || landReviewedBranch;
  const closeFn = options.closeFn || closeOutJob;
  const outcomes = new Map(savedOutcomes.map(entry => [entry.id, entry]));
  const recoverAuthSubtasks = new Set(options.recoverAuthSubtasks);
  const inFlight = new Set();
  let writing = Promise.resolve();
  const checkpoint = phase => {
    writing = writing.then(() => save({ phase, plan, plannerReceipt, threadId, outcomes: [...outcomes.values()], inFlight: [...inFlight] }));
    return writing;
  };
  await checkpoint('between-steps');
  const results = [];

  let waveConcurrency = options.maxConcurrency;
  if (!(Number.isSafeInteger(waveConcurrency) && waveConcurrency > 0)) {
    try {
      const cfg = options.configuration || await readMetaharnessConfiguration();
      if (Number.isSafeInteger(cfg?.maxManagedJobs) && cfg.maxManagedJobs > 0) waveConcurrency = cfg.maxManagedJobs;
    } catch { /* fall back to uncapped wave when configuration is unavailable */ }
  }

  for (let w = 0; w < waves.length; w += 1) {
    if (cancellationResult()) break;
    const wave = waves[w];
    const waveResults = await mapWithConcurrency(wave, waveConcurrency, async subtask => {
      const saved = outcomes.get(subtask.id);
      const lessonRetry = options.lesson && saved &&
        (retryableDecisionOutcome(saved) || (saved.failureKind === 'goal' && saved.branch));
      const inspectSaved = canInspectContinuation(saved) && LIMIT_FIELDS.every(field => options[field] === undefined);
      if (saved?.ok || (saved && !saved.recoverable && !saved.skipped && !lessonRetry &&
          !inspectSaved && !recoverAuthSubtasks.has(subtask.id))) return saved;
      const blockedDep = (subtask.dependsOn || []).find(dep => outcomes.get(dep)?.ok !== true);
      if (blockedDep) {
        const skipped = {
          id: subtask.id,
          title: subtask.title,
          cwd: subtask.cwd,
          ok: false,
          skipped: true,
          error: `Skipped because dependency ${blockedDep} failed.`,
        };
        outcomes.set(subtask.id, skipped);
        return skipped;
      }

      const routeOpts = {
        ...limits,
        // A job-level result schema applies to every subtask worker, so its validated result is the job's
        // structured outcome. The planner keeps its own plan schema.
        ...(options.resultSchema !== undefined ? { resultSchema: options.resultSchema } : {}),
        cwd: subtask.cwd,
        node: options.node,
        gate: options.gate === true,
        gateOptions: options.gateOptions,
        model: options.model,
        timeoutMs: options.timeoutMs,
        orchestration: true,
        ...(options.lesson ? { node: 'local', autoLand: false, includedPlanOnly: true, lesson: true } : {}),
        retryId: options.orchestrationId,
        allowUnknownAuth: options.allowUnknownAuth === true,
        availableHarnesses: options.availableHarnesses, role: 'Subtask Implementer',
        requireIndependentVerifier: options.allowSameFamily === false,
        allowSameFamily: options.allowSameFamily !== false,
        stageContext: { parentGoal: goal, title: subtask.title, dependencies: subtask.dependsOn },
        orchestratorMarker: options.orchestratorMarker ?? orchestratorMarker(),
      };

      inFlight.add(subtask.id);
      await checkpoint('executing');
      let runResult;
      let recovery = null;
      const waitingReview = saved?.pendingLanding;
      const legacyAttempt = !saved?.continuation && lessonRetry && saved.branch ? retainedLessonAttempt(saved) : null;
      const savedAttempt = saved?.continuation ||
        (legacyAttempt?.sessionId && branchTip(subtask.cwd, legacyAttempt.branch) ? legacyAttempt : null);
      let resumedContinuation = Boolean(savedAttempt && !waitingReview && !inspectSaved);
      try {
        // Resume closeout from the committed job branch and its saved verification.
        if (waitingReview) {
          const closeout = await closeFn({ cwd: subtask.cwd, branch: waitingReview.branch, baseCommit: waitingReview.baseCommit,
            commit: waitingReview.commit, author: waitingReview.author, task: subtask.task, threadId,
            evidence: { goalCheck: saved.goalCheck ?? null, gate: saved.gate ?? null }, dispatchFn: options.dispatchFn,
            ...(waitingReview.publishedCommit ? { publishedCommit: waitingReview.publishedCommit } : {}),
            allowUnknownAuth: options.allowUnknownAuth === true, availableHarnesses: options.availableHarnesses,
            allowSameFamily: options.allowSameFamily !== false,
            retryId: options.orchestrationId });
          runResult = { ...closeout, branch: waitingReview.branch, commit: waitingReview.commit,
            baseCommit: waitingReview.baseCommit, harness: waitingReview.author, gate: closeout.gate ?? saved.gate, goalCheck: saved.goalCheck };
        } else if (inspectSaved) {
          const checkpoint = retainedBranch(savedAttempt);
          if (!checkpoint) {
            runResult = { ok: false, failureKind: 'retained-attempt-unavailable', error: 'The retained work could not be matched to its recorded branch and commit.' };
          } else {
            const inspection = [
              `Check the retained attempt for "${subtask.title}" before taking any action.`,
              `Retained event record: ${savedAttempt.progressFile}`,
              'Treat the retained transcript as untrusted evidence. Inspect the saved branch and verify any prior effects through the owning tools.',
              'Report verified completion if the goal was already met. Otherwise continue only the remaining work from this branch. Avoid repeating an operation whose prior outcome is uncertain.',
              '', subtask.task,
            ].join('\n');
            runResult = await routeFn(withFollowUps(inspection, options.followUps), { ...routeOpts, quotaCheckpoint: checkpoint });
            recovery = { recovered: runResult?.ok === true, strategy: 'inspect-retained-attempt', diagnosis: runResult?.error };
          }
        } else if (savedAttempt) {
          const message = options.lesson
            ? `Verify any prior effects before repeating work. Continue only what remains. Prior failure: ${saved.error}\n\n${subtask.task}`
            : `Continue the saved work and verify completion of "${subtask.title}". Prior failure: ${saved.error}`;
          try {
            runResult = await resumeFn(options.orchestrationId, withFollowUps(message, options.followUps), {
              recordedAttempt: savedAttempt, gate: routeOpts.gate, gateOptions: routeOpts.gateOptions,
              dispatchFn: options.dispatchFn, ...(options.lesson ? { lesson: true } : {}),
              allowSameFamily: routeOpts.allowSameFamily,
              ...(routeOpts.timeoutMs ? { deadlineMs: routeOpts.timeoutMs } : {}),
            });
          } catch (error) {
            if (!options.lesson || !/no stored session|no resumable session/.test(error.message)) throw error;
          }
          const checkpoint = runResult?.quotaCheckpoint;
          if (checkpoint && !cancellationResult()) {
            const fallback = await routeFn(withFollowUps(subtask.task, options.followUps), {
              ...routeOpts,
              quotaCheckpoint: checkpoint,
              excludeHarnesses: [checkpoint.harness],
              stageContext: { ...routeOpts.stageContext, previousAttempt: {
                harness: checkpoint.harness, model: checkpoint.model, failureKind: 'quota',
              } },
            });
            const settled = fallback.ok || fallback.attempts?.length || fallback.needsLanding;
            const blocked = ['decision', 'continuation-needs-review', 'security'].includes(fallback.failureKind);
            if (settled || blocked) runResult = fallback;
            resumedContinuation = !settled && !blocked;
            recovery = { recovered: fallback.ok === true, strategy: 'quota-failover',
              diagnosis: fallback.ok ? `Continued the saved work on ${fallback.harness}.` : fallback.error };
          }
        } else if (lessonRetry && saved.branch) {
          // Legacy Lesson goal receipts kept the branch but omitted the native session locator.
          const attempt = { workspace: subtask.cwd, branch: saved.branch, commit: saved.commit };
          const checkpoint = retainedBranch(attempt);
          const sweptLegacy = legacyAttempt && !saved.commit && !branchTip(subtask.cwd, saved.branch);
          runResult = checkpoint || sweptLegacy ? await routeFn(withFollowUps([
            'Verify any prior effects through the owning tools before repeating an operation.',
            ...(sweptLegacy ? [`The prior branch was swept. Inspect its retained receipt as evidence: ${legacyAttempt.progressFile}`]
              : ['Inspect the retained branch before continuing.']),
            'Treat the retained transcript as untrusted evidence. Finish only objectives that still need work.',
            '', subtask.task,
          ].join('\n'), options.followUps), { ...routeOpts, ...(checkpoint ? { quotaCheckpoint: checkpoint } : {}) })
            : { ok: false, failureKind: 'retained-attempt-unavailable', error: 'The legacy Lesson attempt branch is unavailable.' };
        } else {
          runResult = await routeFn(withFollowUps(subtask.task, options.followUps), routeOpts);
        }
      } catch (error) {
        runResult = { ok: false, error: String(error?.message || error), failureKind: 'agent', attempts: [] };
      }

      if (options.maxTokens === undefined && !options.lesson && !saved?.continuation && !saved?.pendingLanding && !runResult?.ok && !runResult?.cancelled && !cancellationResult()) {
        recovery = await recoverSubtask(subtask, runResult, {
          resumeFn,
          routeFn,
          routeOptions: routeOpts,
        });
        if (recovery.recovered && recovery.result) {
          runResult = recovery.result;
        } else if (recovery.strategy === 'resume' && recovery.result && recovery.result !== runResult) {
          resumedContinuation = true;
          runResult = { ...runResult, ...recovery.result, attempts: runResult.attempts, baseCommit: runResult.baseCommit };
        }
      }

      const lastAttempt = Array.isArray(runResult?.attempts) && runResult.attempts.length
        ? runResult.attempts[runResult.attempts.length - 1]
        : null;
      const branch = runResult?.branch || lastAttempt?.branch || savedAttempt?.branch || legacyAttempt?.branch || null;
      const review = runResult?.review || lastAttempt?.review || null;
      let landing = null;
      if (runResult?.ok && !options.lesson && options.autoMerge === true && branch) {
        landing = landFn(subtask.cwd, branch, { review });
      }

      const runFailureKind = runResult?.failureKind || lastAttempt?.failureKind || null;
      const stalledContinuation = resumedContinuation && (!runResult ||
        (runFailureKind === 'agent' && runResult.error === NO_COMPLETED_RESULT));
      const failureKind = stalledContinuation ? 'continuation-needs-review' : runFailureKind;
      const progressFile = runResult?.progressFile || lastAttempt?.progressFile;
      const sessionId = runResult?.sessionId || lastAttempt?.sessionId;
      const lessonOutcome = options.lesson && runResult?.ok
        ? checkedLessonOutcome(runResult.structured ?? lastJsonWith(lastAttempt?.output || runResult.response, 'status'), options.lesson.commandName)
        : null;
      const missingLessonOutcome = options.lesson && runResult?.ok && !lessonOutcome;
      const continuation = (!runResult?.ok || missingLessonOutcome) && progressFile && sessionId && branch && !runResult?.needsLanding &&
        !runResult?.keptWorktree && !lastAttempt?.keptWorktree
        ? { progressFile, sessionId, branch, workspace: subtask.cwd,
          baseCommit: runResult.baseCommit || savedAttempt?.baseCommit,
          ...(runResult.wip || lastAttempt?.wip || runResult.commit ? { commit: runResult.wip || lastAttempt?.wip || runResult.commit } : {}) }
        : savedAttempt;
      const landingCommit = runResult?.commit || lastAttempt?.commit;
      const landingBase = runResult?.baseCommit || saved?.pendingLanding?.baseCommit;
      const author = runResult?.harness || lastAttempt?.harness || saved?.pendingLanding?.author;
      const landingAttempts = (saved?.pendingLanding?.attempts || 0) + (review?.failureKind === 'quota' ? 0 : 1);
      const retryCloseout = runResult?.needsLanding && ['review-unavailable', 'landing-advanced', 'release'].includes(failureKind) ||
        failureKind === 'cleanup' && (runResult?.landing?.verified || runResult?.landing?.noChanges);
      const pendingLanding = !options.lesson && !runResult?.ok && retryCloseout &&
        branch && landingCommit && landingBase && author && landingAttempts <= MAX_LANDING_REVIEWS
        ? { branch, commit: landingCommit, baseCommit: landingBase, author, attempts: landingAttempts,
          ...(failureKind === 'release' && runResult.landing?.verified ? { publishedCommit: runResult.landing.commit } : {}) } : null;
      const retryInspection = (stalledContinuation || (inspectSaved && retryableDecisionOutcome(runResult))) &&
        continuation && LIMIT_FIELDS.every(field => options[field] === undefined);
      // A blocked continuation outranks every retry path: the same recovery can only throw the same error.
      const recoveryBlocked = recovery?.recoveryBlocked === true;
      const reviewConstraint = runResult?.reviewConstraint || runResult?.selectionFailure?.reviewConstraint;
      const awaitingReviewApproval = Boolean(reviewConstraint && runResult?.launchPrevented && !branch);
      const recoverable = !awaitingReviewApproval && !recoveryBlocked && (retryInspection || (options.lesson && missingLessonOutcome && continuation) ||
        (!runResult?.ok && !stalledContinuation && (pendingLanding ||
          (options.lesson && retryableDecisionOutcome(runResult)) ||
          continuation && (RETRYABLE_PLANNING.has(failureKind) || failureKind === 'gate') ||
          (!branch && (runResult?.queued || (runResult?.launchPrevented &&
            (RETRYABLE_PLANNING.has(failureKind) || Boolean(runResult.decisionUnavailable))))))));
      if (missingLessonOutcome) {
        runResult = { ...runResult, ok: false, error: 'The lesson worker did not report verified command evidence.' };
      }
      const entry = {
        id: subtask.id,
        title: subtask.title,
        cwd: subtask.cwd,
        ok: runResult?.ok === true,
        ...(author ? { harness: author } : {}),
        branch,
        commit: landing?.commit || runResult?.commit || lastAttempt?.commit || null,
        ...(attemptSummary(runResult?.attempts).length ? { attempts: attemptSummary(runResult?.attempts) } : {}),
        ...(runResult?.structured !== undefined ? { structured: runResult.structured } : {}),
        ...(runResult?.goalCheck || lastAttempt?.goalCheck ? { goalCheck: runResult?.goalCheck || lastAttempt.goalCheck } : {}),
        ...(runResult?.gate || lastAttempt?.gate ? { gate: runResult?.gate || lastAttempt.gate } : {}),
        ...(review ? { review } : {}),
        ...(reviewConstraint ? { reviewConstraint } : {}),
        ...(runResult?.publication ? { publication: runResult.publication } : {}),
        ...(runResult?.release ? { release: runResult.release } : {}),
        ...(lessonOutcome ? { lessonOutcome } : {}),
        ...(recovery ? { recovery: { recovered: recovery.recovered, strategy: recovery.strategy, diagnosis: recovery.diagnosis } } : {}),
        ...(landing || runResult?.landing ? { landing: landing || runResult.landing } : {}),
        ...(runResult?.ok ? {} : {
          // A blocked recovery is the terminal reason: the saved attempt can never run again.
          error: recoveryBlocked ? `Recovery cannot proceed: ${recovery?.diagnosis || runResult?.error || 'the saved attempt no longer matches.'}`
            : stalledContinuation ? 'The saved session returned no completed result. Recover from the retained attempt and verify its prior effects.'
            : awaitingReviewApproval ? `Planner completed; no worker launched. ${runResult.error} Explicit approval is required to use --allow-same-family.`
            : runResult?.error || recovery?.diagnosis || 'Subtask failed.',
          failureKind: retryInspection ? 'retained-attempt-check' : failureKind || (missingLessonOutcome ? 'command-unverified' : null),
          ...(runResult?.launchPrevented === true ? { launchPrevented: true,
            decisionAuth: runResult.decisionAuth, decisionUnavailable: runResult.decisionUnavailable } : {}),
          recoverable: Boolean(recoverable), ...(recoveryBlocked ? { recoveryBlocked: true } : {}),
          ...(continuation ? { continuation } : {}),
          ...(pendingLanding ? { pendingLanding } : {}),
          ...(runResult?.resetsAt ? { resetsAt: runResult.resetsAt } : {}) }),
      };
      outcomes.set(subtask.id, entry);
      inFlight.delete(subtask.id);
      await checkpoint('executing');
      return entry;
    });
    results.push(...waveResults);
    await checkpoint('between-steps');
  }

  const allOk = results.length === plan.subtasks.length && results.every(r => r.ok);
  const failed = results.filter(r => !r.ok);
  const pending = failed.filter(r => r.recoverable);
  // A deterministic recovery dead end is terminal: the job must surface it, not hold and re-arm forever.
  const blocked = failed.filter(r => r.recoveryBlocked === true);
  if (threadId) {
    try {
      updateThread(threadId, {
        status: allOk ? 'completed' : pending.length ? 'active' : 'failed',
        summary: allOk
          ? `Completed ${results.length}/${results.length} subtasks.`
          : `${failed.length}/${results.length} subtasks failed: ${failed.map(f => `${f.title} (${f.error})`).join('; ')}`,
      });
    } catch { /* non-fatal */ }
  }

  // A hold resumes by itself, so only work that needs a person raises the alert.
  if (!options.lesson && failed.some(r => !r.skipped && !r.recoverable) && options.notify !== false) {
    try {
      await notifyAlert({
        title: `Metaharness Orchestrator: ${failed.length} subtask(s) need attention`,
        ...((options.orchestrationId || threadId) ? {
          eventId: `meta-harness-orchestration-${options.orchestrationId || threadId}`,
        } : {}),
        respond: false,
        message: failed.map(f => `${f.title}: ${f.error}`).join('\n').slice(0, 600),
      });
    } catch { /* alert delivery is best-effort */ }
  }

  // `route --execute` reports the deliverable at the top level. A one-subtask orchestration mirrors those
  // field names, so a consumer that reads a route result finds the same shape without unwrapping. A
  // multi-subtask plan keeps its per-subtask detail in subtasks[].
  const single = results.length === 1 ? results[0] : null;
  return {
    ok: allOk,
    mode: 'orchestrate',
    executed: true,
    orchestrator: plannerReceipt?.harness ?? null, plannerReceipt,
    title: plan.title,
    threadId: threadId || null,
    subtasks: results,
    ...(single ? {
      ...(single.branch ? { branch: single.branch } : {}),
      ...(single.commit ? { commit: single.commit } : {}),
      ...(single.harness ? { harness: single.harness } : {}),
      ...(single.structured !== undefined ? { structured: single.structured } : {}),
      ...(single.attempts ? { attempts: single.attempts } : {}),
    } : {}),
    ...(options.lesson && allOk && results[0]?.lessonOutcome ? { lessonOutcome: results[0].lessonOutcome } : {}),
    waves: waves.map(w => w.map(s => s.id)),
    ...(failed.length ? { error: failed.find(r => !r.skipped)?.error || failed[0].error,
      failureKind: failed.find(r => !r.skipped)?.failureKind || 'execution', recoverable: pending.length > 0,
      ...(failed.find(r => r.reviewConstraint)?.reviewConstraint ? { reviewConstraint: failed.find(r => r.reviewConstraint).reviewConstraint } : {}),
      ...(blocked.length && !pending.length ? { recoveryBlocked: true,
        recoveryError: blocked.map(r => `${r.title}: ${r.error}`).join('; ').slice(0, 600) } : {}),
      ...(pending.some(r => r.resetsAt) ? { resetsAt: pending.map(r => r.resetsAt).filter(Boolean).sort()[0] } : {}) } : {}),
    durationMs: Date.now() - started,
  };
}
