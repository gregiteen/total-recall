/**
 * Multi-agent coordination.
 * Pipeline: Explorer -> Architect -> Implementer -> Verifier. Writing happens only on a dedicated
 * branch in its own worktree, and the Verifier inspects that exact commit from a different model
 * family. Nothing merges into the operator's branch; the branch is the deliverable.
 */
import { recordRunReceipt } from './learner.mjs';
import { classifyTaskComplexity, synthesizeOneWayValve } from '../capability/index.mjs';
import { notifyAlert } from './alerts.mjs';
import { dispatchWithReceipt } from './dispatch.mjs';
import { orchestratorMarker, runInOrchestratorContext, isOrchestratorContext } from './submission-guard.mjs';
import { readMetaharnessConfiguration, routingProfiles } from './configuration.mjs';
import { queueIncludedJob } from './usage-queue.mjs';
import { resolvePool, localExecutionNode } from './pool.mjs';
import { createThread, appendThreadTurn, updateThread } from './threads.mjs';
import { closeOutJob } from './closeout.mjs';
import { isGitRepo, isDirty, headCommit, createWorktree, removeWorktree, commitAll, diffBetween, linkDependencies, deleteBranch } from './worktree.mjs';
import { lastJsonWith } from './json-reply.mjs';
import { runQualityGate } from './gate.mjs';
import { forwardRemoteOperation } from './remote-operation.mjs';
import { cancellationResult } from './worker.mjs';
import { sessionOptions } from './session/run.mjs';
import { routeTask } from './router.mjs';
import { createModelValidator, filterPoolByModel } from './model-selection.mjs';

const OPEN_THREADS = new Set();
const MAX_BLUEPRINT = 20000;
const PROVIDER_REFUSALS = new Set(['quota', 'auth', 'not-ready', 'model', 'admission-unavailable']);
const STAGE_GOALS = {
  Explorer: 'Return evidence-backed findings for the Architect, including the relevant files, symbols, interfaces and any requested read-only research. Identify any evidence that could not be obtained and the reason. Leave architecture and implementation to later stages.',
  Architect: 'Deliver an actionable blueprint, the affected files or interfaces, and the checks that will verify the task. Include dependencies and open decisions. Leave implementation to the Implementer.',
  Verifier: 'Independently inspect the supplied commit against the blueprint and task. Report PASS or FAIL with concrete findings in the requested format. An evidence-backed FAIL is a completed verification.',
};
/** Implementation is the long stage: a 15-minute session fallback stopped real implementers mid-change (2026-12-01). */
export const IMPLEMENTER_TIMEOUT_MS = 3600000;
export const STAGE_TIMEOUT_MS = 900000;
export function stageTimeoutMs(role, override) {
  if (override !== undefined) return override;
  return role === 'Implementer' ? IMPLEMENTER_TIMEOUT_MS : STAGE_TIMEOUT_MS;
}
/** A stopped pipeline must not leave its thread reading as active. */
export function failOpenThreads(summary = 'The run was stopped before it finished.') {
  for (const id of OPEN_THREADS) { try { updateThread(id, { status: 'failed', summary }); } catch { /* the thread store reports its own failure */ } }
  OPEN_THREADS.clear();
}

export function assignPipelineRoles(pool = [], options = {}, profiles = {}) {
  const findById = id => {
    const harness = pool.find(h => h.id === id);
    if (!harness) throw new Error(`Selected harness ${id} is not ready for this task`);
    return harness;
  };
  const configured = pairs => (pairs || []).flatMap(pair => {
    const harness = pool.find(row => row.id === pair.harness);
    return harness ? [{ ...harness, model: pair.model }] : [];
  });
  const regular = configured(profiles.default);
  const orchestrator = options.orchestrator ? findById(options.orchestrator) : regular[0] || null;
  const explorer = options.explorer ? findById(options.explorer) : regular[0] || null;
  const architect = options.architect ? findById(options.architect) : orchestrator;
  const compatible = options.modelCompatible;
  const reviewers = configured(profiles.review);
  const finalReviewer = options.verifier || options.reviewer;
  const pinnedReviewer = finalReviewer ? findById(finalReviewer) : null;
  const reviewerChoices = pinnedReviewer ? [pinnedReviewer] : reviewers;
  const writers = regular.filter(writer => (!compatible || compatible.includes(writer.id)) &&
    (options.model === undefined || writer.model === options.model));
  const implementer = options.implementer ? findById(options.implementer) :
    writers.find(writer => reviewerChoices.some(reviewer => reviewer.family !== writer.family)) || writers[0] || null;
  if (compatible && implementer && !compatible.includes(implementer.id)) throw new Error(`Selected implementer ${implementer.id} cannot run model ${options.model}`);
  const verifier = pinnedReviewer || reviewers.find(reviewer => reviewer.family !== implementer?.family) || null;
  return { orchestrator, explorer, architect, implementer, verifier,
    heterogeneousFamilies: Boolean(verifier && implementer) && verifier.family !== implementer.family };
}

/** The agent must state a verdict. Silence or an unreadable answer is not a pass. */
export function parseVerification(response) {
  const parsed = lastJsonWith(response, 'verdict');
  const verdict = String(parsed?.verdict).toUpperCase();
  if (['PASS', 'FAIL'].includes(verdict)) return { parsed: true, verdict, findings: Array.isArray(parsed.findings) ? parsed.findings : [] };
  return { parsed: false, verdict: 'UNREADABLE', findings: [] };
}
export function parseVote(response) {
  const parsed = lastJsonWith(response, 'vote');
  const vote = String(parsed?.vote).toUpperCase();
  return ['APPROVE', 'REJECT'].includes(vote) ? { vote, reason: parsed.reason || null } : { vote: 'ABSTAIN', reason: null };
}

const stageOf = (role, harness, permissions, action, extra = {}) => ({ role, harness: harness?.id || null, harnessName: harness?.name || null,
  modelFamily: harness?.family || null, ...(harness?.model ? { model: harness.model } : {}), permissions, action, status: 'planned', output: null, ...extra });
const READ = { read: true, write: false };
const WRITE = { read: true, write: true };

function buildStages(roles, withSubagents) {
  const stages = [];
  if (withSubagents) stages.push(stageOf('Explorer', roles.explorer, READ, 'Find the relevant files, symbols and interfaces.', { contextDigest: null }));
  stages.push(stageOf('Architect', roles.architect, READ, 'Produce the blueprint, file list and verification steps.'));
  stages.push(stageOf('Implementer', roles.implementer, WRITE, 'Write the code and tests on a dedicated branch in its own worktree.'));
  stages.push(stageOf('Verifier', roles.verifier, READ, 'Perform the orchestrator’s final review of the landing commit.', { worktreeIsolated: true, passed: null }));
  return stages;
}

async function holdPipeline(task, options, result, agent) {
  if (options.retryId) return { ...result, queued: true, queueId: options.retryId };
  const controls = {
    ...sessionOptions({ ...options, cwd: options.cwd || process.cwd() }), execute: true,
  };
  for (const key of ['mode', 'orchestrator', 'explorer', 'architect', 'implementer', 'verifier', 'reviewer', 'branch',
    'subagents', 'gate', 'autoReview', 'allowSameFamily', 'model', 'timeoutMs']) {
    if (options[key] !== undefined) controls[key] = options[key];
  }
  if (options.gateOptions?.tier) controls.gateOptions = { tier: options.gateOptions.tier };
  try {
    const job = await queueIncludedJob({ agent, cwd: options.cwd || process.cwd(), prompt: task }, result, {
      role: 'Coordinate', launchPrevented: true, replay: { kind: 'coordinate', controls },
    });
    return { ...result, queued: true, queueId: job.id };
  } catch (error) {
    return { ...result, queueError: error.message };
  }
}

async function runPipeline(task, poolInfo, options) {
  const started = Date.now();
  const pool = poolInfo.ready;
  const cwd = options.cwd || process.cwd();
  const execute = options.execute === true;
  const roles = execute ? {} : assignPipelineRoles(pool, options,
    routingProfiles((options.configuration ?? await readMetaharnessConfiguration()).routingProfiles));
  const withSubagents = options.subagents !== false;
  const stages = execute || roles.orchestrator ? buildStages(roles, withSubagents) : [];
  if (options.model !== undefined) for (const item of stages) if (item.role === 'Implementer') item.model = options.model;
  const base = { mode: 'pipeline', task, ...modelFields(options), orchestrator: options.orchestrator || roles.orchestrator?.id || null,
    executedLive: execute, excluded: poolInfo.excluded, heterogeneousFamiliesVerified: roles.heterogeneousFamilies ?? false, stages };

  if (!execute) {
    const blockers = [];
    if (!roles.orchestrator) blockers.push('No configured default route can take work right now.');
    else if (!roles.implementer) blockers.push('No configured Implementer route can take this work.');
    else if (!roles.heterogeneousFamilies) blockers.push('No configured independent Verifier can take this work.');
    return { ...base, ok: blockers.length === 0, threadId: null, blockers };
  }
  if (options.allowSameFamily !== true && new Set(pool.map(harness => harness.family)).size === 1) {
    throw new Error('Refusing to run: only one model family is available, so no independent Verifier exists. Pass --allow-same-family to accept self-review.');
  }
  if (!isGitRepo(cwd)) throw new Error('A pipeline writes on its own branch, so it must run inside a git repository');
  const pins = { Explorer: options.explorer, Architect: options.architect || options.orchestrator,
    Implementer: options.implementer, Verifier: options.verifier || options.reviewer };
  for (const pin of Object.values(pins).filter(Boolean)) {
    if (!pool.some(harness => harness.id === pin) && !poolInfo.excluded.some(row => row.harness === pin && row.failureKind === 'quota')) {
      throw new Error(`Selected harness ${pin} is not ready for this task`);
    }
  }
  const complexity = classifyTaskComplexity(task);
  // Validate the repository before creating lifecycle state: an unborn repository has no usable base.
  const baseCommit = headCommit(cwd);
  const warnings = isDirty(cwd) ? ['The working tree has uncommitted changes; the branch starts from the last commit and does not include them.'] : [];
  const thread = createThread({ title: task.slice(0, 80), task, platform: options.orchestrator || 'meta-harness', status: 'active' });
  OPEN_THREADS.add(thread.id);
  const branch = options.branch || `meta-harness/${thread.id}`;
  const unavailable = new Map();
  let author = null, executedLive = false;
  const run = async (stage, prompt, { workdir = cwd, context: stageContext } = {}) => {
    stage.status = 'running';
    const writing = stage.role === 'Implementer';
    const verifying = stage.role === 'Verifier';
    const tried = new Set();
    const timeoutMs = stageTimeoutMs(stage.role, options.timeoutMs);
    const goal = writing ? options.goal || task.slice(0, 4000) : STAGE_GOALS[stage.role];
    stage.attempts = [];
    let result, requiresIncludedUsage = false;
    for (let index = 0; index < pool.length; index += 1) {
      const pin = !tried.size && !unavailable.has(pins[stage.role]) ? pins[stage.role] : undefined;
      const route = await routeTask(task, {
        ...options, agent: undefined, cwd, model: writing ? options.model : undefined, goal,
        role: stage.role, permissions: stage.permissions, timeoutMs, requiredHarness: pin,
        includedUsageOnly: requiresIncludedUsage || options.includedUsageOnly === true,
        excludeHarnesses: [...new Set([...unavailable.keys(), ...tried])],
        independentFrom: verifying && options.allowSameFamily !== true ? author.id : undefined,
        requireIndependentVerifier: writing && options.allowSameFamily !== true, verifierHarness: pins.Verifier,
        stageContext: { ...stageContext, priorAttempt: result ? { harness: stage.harness, model: stage.attempts.at(-1)?.model ?? null,
          error: result.error, failureKind: result.failureKind } : null },
      });
      if (!route.ok) {
        if (route.deferred) {
          stage.harness ||= route.deferred.harness;
          result = { ok: false, failureKind: 'quota', error: route.deferred.reason, resetsAt: route.deferred.resetsAt, launchPrevented: true };
        } else if (!result || route.failureKind === 'decision') {
          result = { ok: false, failureKind: route.failureKind, error: route.error, launchPrevented: true };
        }
        break;
      }
      const harness = route.selected;
      requiresIncludedUsage ||= route.requiresIncludedUsage === true;
      tried.add(harness);
      Object.assign(stage, { harness, harnessName: route.selectedName, modelFamily: route.selectedFamily, model: route.model });
      const context = stage.attempts.length && writing ? '\n\nA prior provider lost access. Inspect and continue any work in this checkout.' : '';
      result = await dispatchWithReceipt({ agent: harness, model: route.model, node: 'local', cwd: workdir, contextCwd: cwd, contextTask: task, prompt: prompt + context,
        ...sessionOptions({ ...options, cwd }), timeoutMs, goal,
        permissions: stage.permissions, allowUnknownAuth: options.allowUnknownAuth === true, queueIfExhausted: false },
      { dispatchFn: options.dispatchFn, validateModel: options.modelValidator, admit: options.admit, configuration: options.configuration,
        usagePolicy: options.policy ? async () => options.policy : undefined, selection: route,
        includedUsageOnly: route.requiresIncludedUsage === true, role: stage.role, complexityScore: complexity.score,
        orchestratorMarker: options.orchestratorMarker ?? orchestratorMarker() });
      executedLive ||= result.launchPrevented !== true;
      stage.attempts.push({ harness, model: route.model, observedModel: result.model ?? null, receiptId: result.receiptId ?? null,
        stateHash: route.stateHash, decisionId: route.decisionId, decisionModel: route.decisionModel,
        node: result.execution?.node || 'local', sessionId: result.sessionId ?? null, exitCode: result.exitCode ?? null,
        ok: result.ok, failureKind: result.failureKind, error: result.error, resetsAt: result.resetsAt, launchPrevented: result.launchPrevented });
      appendThreadTurn(thread.id, { role: stage.role.toLowerCase(), agent: harness, content: result.error || result.response || '' });
      const readOnlyIncomplete = !writing && result.failureKind === 'agent' && result.error === 'Agent returned no completed result.';
      if (result.ok || result.cancelled || (!readOnlyIncomplete && !PROVIDER_REFUSALS.has(result.failureKind))) break;
      if (result.failureKind === 'admission-unavailable' && stage.attempts.some(attempt => !attempt.launchPrevented)) break;
      if (result.failureKind !== 'model') unavailable.set(harness, result);
    }
    result ||= { ok: false, failureKind: 'not-ready', error: verifying ? 'No independent verifier is available.' : 'No eligible provider can run this stage.', launchPrevented: true };
    if (result.resetsAt !== undefined) stage.resetsAt = result.resetsAt;
    // A stage whose provider was never launched did not fail: it never ran. Only reached here with
    // no attempt on the record, so it is skipped, matching what finish() already does for stages
    // left planned. Marking it failed made "no independent verifier is available" read as a stage
    // failure and failed test/coordinator.test.mjs:112.
    stage.status = result.cancelled ? 'cancelled'
      : result.ok ? 'completed'
      : stage.attempts.length === 0 ? 'skipped'
      : 'failed';
    stage.output = result.ok ? result.response || null : result.error || result.response || 'Provider failed without reporting a reason.';
    for (const key of ['goalCheck', 'structured', 'sessionId', 'progressFile', 'usage']) if (result[key] !== undefined) stage[key] = result[key];
    stage.failureKind = result.ok ? undefined : result.failureKind || 'agent';
    return result;
  };

  let ok = true, commit = null, implementerDir = null, gate = null, wip = false, closeout;
  const stage = role => stages.find(item => item.role === role);
  try {
    let digest = '';
    if (withSubagents) {
      const explorer = await run(stage('Explorer'), `[ROLE: EXPLORER]\nDo not change any file. Gather evidence, sources and read-only audit findings for the Architect. Find the files, symbols and interfaces relevant to this task. Later phases own the design, implementation and final verification.\nTask:\n${task}`);
      if (!explorer.ok) { ok = false; return finish(); }
      digest = synthesizeOneWayValve(explorer.response, { maxChars: 2000 });
      stage('Explorer').contextDigest = digest;
    }
    const architect = await run(stage('Architect'), `[ROLE: ARCHITECT]\nDo not change any file. Task:\n${task}\n\nExplorer digest:\n${digest || 'None.'}\n\nProduce a concise blueprint, the files to change, and how to verify the result.`, { context: { explorerDigest: digest } });
    if (!architect.ok) { ok = false; return finish(); }
    const blueprint = architect.response.length > MAX_BLUEPRINT ? `${architect.response.slice(0, MAX_BLUEPRINT)}\n[Blueprint shortened to ${MAX_BLUEPRINT} characters.]` : architect.response;

    implementerDir = createWorktree(cwd, { branch, ref: baseCommit });
    const implementer = await run(stage('Implementer'), `[ROLE: IMPLEMENTER]\nWork only in this checkout. Implement the task and its tests. Do not commit; the harness commits your changes.\nTask:\n${task}\n\nBlueprint:\n${blueprint}`, { workdir: implementerDir, context: { blueprint } });
    if (!implementer.ok) {
      // A failed stage after real edits (a goal check, a timeout) must not discard them: keep them on the branch.
      ok = false;
      commit = commitAll(implementerDir, `meta-harness: unfinished implementer work (${implementer.failureKind || 'failed'})\n\n${task.slice(0, 200)}`) || null;
      wip = Boolean(commit);
      return finish();
    }
    author = { id: stage('Implementer').harness, family: stage('Implementer').modelFamily };
    commit = commitAll(implementerDir, `meta-harness: ${task.slice(0, 60)}\n\nImplementer: ${author.id}`);
    if (!commit) commit = headCommit(implementerDir);
    stage('Implementer').commit = commit;
    updateThread(thread.id, { branch, worktreePath: null });

    if (options.gate) {
      linkDependencies(cwd, implementerDir);
      gate = await (options.gateFn || runQualityGate)(implementerDir, options.gateOptions);
      if (cancellationResult()) { ok = false; return finish(); }
      if (!gate.passed) { ok = false; Object.assign(stage('Verifier'), { status: 'skipped', failureKind: 'gate', output: `Quality gate did not pass: ${gate.summary}` }); return finish(); }
    }

    const review = async ({ target }) => {
      const [base, candidate] = target.split('...');
      const diff = diffBetween(cwd, base, candidate);
      const verifyDir = createWorktree(cwd, { ref: candidate, prefix: 'meta-harness-verify-' });
      try {
        const verification = await run(stage('Verifier'), `[ROLE: INDEPENDENT VERIFIER]\nYou are the orchestrator's final reviewer. Do not change any file. Run the checks you can and audit candidate ${candidate} for this task:\n${task}\n\nBlueprint:\n${blueprint}\n\nDiff${diff.length > 30000 ? ' (first 30000 characters; read the rest from this checkout)' : ''}:\n${diff.slice(0, 30000)}\n\nEnd your reply with exactly one JSON object: {"verdict":"PASS"|"FAIL","findings":["..."]}`, { workdir: verifyDir, context: { blueprint, candidateCommit: candidate, changedBytes: Buffer.byteLength(diff), author } });
        const parsed = verification.ok ? parseVerification(verification.response) : { parsed: false, verdict: 'NOT_RUN', findings: [] };
        const passed = parsed.verdict === 'PASS';
        const verifier = stage('Verifier');
        const summary = verification.ok ? `Verifier verdict: ${parsed.verdict}${parsed.findings.length ? ` (${parsed.findings.join('; ')})` : ''}` : verifier.output;
        Object.assign(verifier, { commit: candidate, verdict: parsed.verdict, findings: parsed.findings, passed });
        if (!passed && verification.ok) Object.assign(verifier, { status: 'failed', failureKind: 'verification', output: summary });
        const findings = parsed.findings.filter(finding => finding && typeof finding === 'object');
        return { ok: verification.ok, review: { reviewer: verifier.harness, parsed: parsed.parsed, verdict: passed ? 'APPROVE' : 'REQUEST_CHANGES', summary, findings } };
      } finally { removeWorktree(cwd, verifyDir); }
    };

    // Operational work still requires the final verdict even though it has no patch to publish.
    if (commit === baseCommit && (await review({ target: `${baseCommit}...${commit}` })).review.verdict !== 'APPROVE') {
      ok = false;
      return finish();
    }

    removeWorktree(cwd, implementerDir);
    implementerDir = null;
    closeout = await closeOutJob({ cwd, branch, baseCommit, commit, author: author.id, task, reviewFn: review });
    ok = closeout.ok === true;
    return finish();
  } catch (error) {
    // An infrastructure failure (git, a refused commit) must still close the thread and report.
    ok = false;
    const current = stages.find(item => ['running', 'planned'].includes(item.status));
    if (current) Object.assign(current, { status: 'failed', failureKind: 'process', output: String(error.message) });
    return finish();
  } finally {
    removeWorktree(cwd, implementerDir);
    if (implementerDir && !wip && (!commit || (!ok && !cancellationResult()))) deleteBranch(cwd, branch);
  }

  function finish() {
    const cancelled = cancellationResult();
    if (cancelled) {
      ok = false;
      if (implementerDir) commit = commitAll(implementerDir, 'meta-harness: unfinished pipeline from a cancelled job') || commit;
    }
    return (async () => {
      for (const item of stages) if (item.status === 'planned') item.status = 'skipped';
      OPEN_THREADS.delete(thread.id);
      const failed = stages.find(item => item.failureKind || item.status === 'failed');
      const failureKind = failed?.failureKind || closeout?.failureKind || 'pipeline';
      const error = failed?.output || closeout?.error || 'Pipeline did not complete.';
      // Replay only before a write-capable stage ran, and never reset a consumed job limit.
      const bounded = ['maxTurns', 'maxTokens', 'maxBudgetUsd'].some(key => options[key] !== undefined);
      const canHold = !cancelled && !commit && (!executedLive || !bounded) &&
        !stage('Implementer')?.attempts?.some(attempt => !attempt.launchPrevented) &&
        ['quota', 'circuit-breaker'].includes(failureKind);
      const resets = failed?.attempts?.map(attempt => attempt.resetsAt).filter(at => Number.isFinite(Date.parse(at))).sort();
      const hold = canHold ? await holdPipeline(task, options, { failureKind, error, resetsAt: failed?.resetsAt || resets?.[0] }, failed?.harness) : {};
      const kept = (ok || cancelled || wip || closeout) && commit;
      updateThread(thread.id, { status: ok ? 'completed' : 'failed', branch: kept ? branch : null, commit, baseCommit,
        ...(hold.queued ? { summary: `Waiting for capacity (queue ${hold.queueId})` } : {}) });
      const pipelineId = options.retryId || thread.id;
      const alert = cancelled || hold.queued ? null : await (options.notify || notifyAlert)({
        title: ok ? 'Metaharness: pipeline passed' : 'Metaharness: pipeline failed',
        message: ok ? `Pipeline ${pipelineId} passed.` : `Pipeline ${pipelineId}, ${failed?.role || 'coordination'}: ${failureKind}. ${error.replace(/\s+/g, ' ').slice(0, 300)}`,
        severity: ok ? 'info' : 'critical',
        eventId: `meta-harness-pipeline-${pipelineId}-${ok ? 'passed' : 'failed'}`,
        respond: false,
      });
      return { ...base, ...closeout, ok, executedLive, launchPrevented: !executedLive, ...(!ok && !cancelled ? { failureKind, error, failedStage: failed?.role || null } : {}), ...hold, ...cancelled,
        heterogeneousFamiliesVerified: ok && stage('Verifier').modelFamily !== author?.family,
        goalCheck: stage('Implementer')?.goalCheck, structured: stage('Implementer')?.structured,
        sessionId: stage('Implementer')?.sessionId, progressFile: stage('Implementer')?.progressFile,
        threadId: thread.id, branch: kept ? branch : null, commit, baseCommit, ...(wip ? { wip: true } : {}), gate, warnings, durationMs: Date.now() - started, alert };
    })();
  }
}

async function configuredSeats(task, mode, options, explicit) {
  if (explicit) return explicit.map(harness => ({ harness, model: options.model }));
  const profiles = routingProfiles((options.configuration ?? await readMetaharnessConfiguration()).routingProfiles);
  const approvedPairs = profiles[mode] ?? [];
  if (!approvedPairs.length) return [];
  const route = await routeTask(task, { ...options, agent: undefined, approvedPairs });
  const eligible = route.candidates ?? [];
  const harnesses = new Set();
  return approvedPairs.filter(pair => eligible.some(candidate => candidate.harness === pair.harness && candidate.model === pair.model) &&
    !harnesses.has(pair.harness) && harnesses.add(pair.harness));
}

async function runCouncil(task, poolInfo, options) {
  const seats = await configuredSeats(task, 'council', options, options.harnesses);
  // One seat per family for an independent vote.
  const familyByHarness = new Map(poolInfo.ready.map(({ id, family }) => [id, family]));
  const families = new Set();
  const admitted = seats.filter(({ harness }) => {
    const family = familyByHarness.get(harness) || harness;
    return !families.has(family) && families.add(family);
  });
  if (options.execute !== true) return { ok: admitted.length > 0, mode: 'council', task, ...modelFields(options), executedLive: false, consensus: 'planned', excluded: poolInfo.excluded,
    votes: admitted.map(({ harness }) => ({ harness, status: 'planned' })) };
  if (!admitted.length) throw new Error('No configured council seat can take work.');
  const cwd = options.cwd || process.cwd();
  const votes = await Promise.all(admitted.map(async ({ harness, model }) => {
    const result = await dispatchWithReceipt({ agent: harness, node: 'local', cwd, contextTask: task, ...sessionOptions({ ...options, cwd }), ...(model !== undefined ? { model } : {}), prompt: `[ROLE: COUNCIL MEMBER]\nDo not change any file. Assess this proposal, with its trade-offs and risks:\n${task}\n\nEnd your reply with exactly one JSON object: {"vote":"APPROVE"|"REJECT","reason":"..."}`, permissions: READ, allowUnknownAuth: options.allowUnknownAuth === true }, { dispatchFn: options.dispatchFn, role: 'Council', orchestratorMarker: options.orchestratorMarker ?? orchestratorMarker() });
    return { harness, ok: result.ok === true, failureKind: result.failureKind, ...(result.ok ? parseVote(result.response) : { vote: 'ABSTAIN', reason: null, error: result.error }),
      ...(result.queueId ? { queueId: result.queueId } : {}), feedback: result.response || null };
  }));
  const count = vote => votes.filter(item => item.vote === vote).length;
  const majority = votes.length / 2;
  const consensus = count('APPROVE') > majority ? 'approved' : count('REJECT') > majority ? 'rejected' : 'no-consensus';
  const limited = votes.some(item => item.failureKind === 'limit');
  return { ok: !limited && votes.some(item => item.ok), ...(limited ? { failureKind: 'limit' } : {}), ...cancellationResult(), mode: 'council', task, ...modelFields(options), executedLive: true, consensus, excluded: poolInfo.excluded, votes };
}

async function runRace(task, poolInfo, options) {
  const seats = await configuredSeats(task, 'race', options, options.candidates);
  if (options.execute !== true) return { ok: seats.length > 1, mode: 'race', task, ...modelFields(options), executedLive: false, excluded: poolInfo.excluded, candidates: seats.map(({ harness }) => ({ harness, status: 'planned' })) };
  if (seats.length < 2) throw new Error('A race needs at least two harnesses that can take work');
  if (!options.gate) return { ok: false, mode: 'race', task, executedLive: false, verification: 'unverified', gateApplied: false, error: 'A race requires a deterministic quality gate before any candidate can win.' };
  const cwd = options.cwd || process.cwd();
  if (!isGitRepo(cwd)) throw new Error('A race writes on separate branches, so it must run inside a git repository');
  const baseCommit = headCommit(cwd);
  const id = `race-${Date.now().toString(36)}`;
  const entries = await Promise.all(seats.map(async ({ harness, model }) => {
    const branch = `meta-harness/${id}-${harness}`;
    let directory;
    let keep = false;
    try {
      const started = Date.now();
      directory = createWorktree(cwd, { branch, ref: baseCommit });
      const result = await dispatchWithReceipt({ agent: harness, node: 'local', cwd: directory, contextCwd: cwd, contextTask: task, ...sessionOptions({ ...options, cwd }), goal: options.goal || task.slice(0, 4000), ...(model !== undefined ? { model } : {}), prompt: `[ROLE: IMPLEMENTER]\nWork only in this checkout. Implement the task and its tests. Do not commit.\nTask:\n${task}`, permissions: WRITE, allowUnknownAuth: options.allowUnknownAuth === true }, { dispatchFn: options.dispatchFn, role: 'Race', orchestratorMarker: options.orchestratorMarker ?? orchestratorMarker() });
      const commit = result.ok || result.cancelled ? commitAll(directory, `meta-harness race: ${task.slice(0, 60)}\n\nAgent: ${harness}`) || headCommit(directory) : null;
      if (result.cancelled) {
        keep = Boolean(commit);
        return { ...result, harness, branch: keep ? branch : null, wip: commit };
      }
      if (result.ok && options.gate) linkDependencies(cwd, directory);
      const gate = result.ok ? await (options.gateFn || runQualityGate)(directory, options.gateOptions) : null;
      if (cancellationResult()) {
        keep = Boolean(commit);
        return { ...cancellationResult(), harness, branch: keep ? branch : null, commit };
      }
      keep = result.ok === true && gate?.passed === true;
      return { harness, branch: keep ? branch : null, commit: keep ? commit : null, ok: keep, gate, goalCheck: result.goalCheck, structured: result.structured, failureKind: result.failureKind, completedAt: Date.now(), durationMs: Date.now() - started, error: result.ok ? keep ? undefined : 'The quality gate failed' : result.error,
        ...(result.queueId ? { queueId: result.queueId } : {}) };
    } catch (error) {
      return { harness, branch: null, commit: null, ok: false, gate: null, durationMs: null, error: String(error.message) };
    } finally {
      removeWorktree(cwd, directory);
      if (!keep) deleteBranch(cwd, branch);
    }
  }));
  const finishers = entries.filter(entry => entry.ok).sort((a, b) => a.completedAt - b.completedAt);
  const limited = entries.some(item => item.failureKind === 'limit');
  const winner = limited ? null : finishers[0];
  const closeout = winner && await closeOutJob({ cwd, branch: winner.branch, baseCommit, commit: winner.commit, author: winner.harness, task,
    evidence: { gate: winner.gate, goalCheck: winner.goalCheck }, superseded: finishers.slice(1),
    dispatchFn: options.dispatchFn, reviewFn: options.reviewFn, reviewer: options.reviewer,
    allowUnknownAuth: options.allowUnknownAuth === true, availableHarnesses: options.availableHarnesses });
  return { ok: Boolean(closeout?.ok), ...(limited ? { failureKind: 'limit' } : {}), ...closeout, ...cancellationResult(), mode: 'race', task,
    ...modelFields(options), executedLive: true, gateApplied: true, verification: winner ? 'passed' : 'failed',
    winner: winner?.harness || null, branch: winner?.branch || null, commit: winner?.commit || null, baseCommit, excluded: poolInfo.excluded, candidates: entries };
}

const modelFields = options => options.model !== undefined ? { model: options.model, modelSelection: options.modelSelection } : {};

/**
 * The orchestrator's coordination engine. It runs inside the orchestrator context so its stage launches are
 * internal submissions; the operator-facing `coordinate --execute` CLI arm refuses a direct call before here.
 */
export async function coordinateTask(taskDescription, options = {}) {
  if (isOrchestratorContext()) return coordinateTaskInContext(taskDescription, options);
  return runInOrchestratorContext(() => coordinateTaskInContext(taskDescription, options));
}

async function coordinateTaskInContext(taskDescription, options = {}) {
  if (cancellationResult()) return cancellationResult();
  const task = String(taskDescription || '').trim();
  if (!task) throw new Error('Task description is required for coordination');
  const remote = await forwardRemoteOperation('coordinate', task, options);
  if (remote) return remote;
  const mode = options.mode || 'pipeline';
  if (!['pipeline', 'orchestrate', 'council', 'race'].includes(mode)) throw new Error(`Unsupported coordination mode: ${mode}`);
  localExecutionNode(options);
  let poolInfo = await resolvePool(options);
  if (options.model !== undefined && (!options.execute || mode === 'council' || mode === 'race')) {
    // Council and race seats all run the model, so their pool narrows. A pipeline keeps every harness
    // for its other roles and gives the Implementer role to one that can run the model.
    const filtered = filterPoolByModel(poolInfo, options.model, options.modelValidator || createModelValidator());
    options = { ...options, modelSelection: filtered.selection, modelCompatible: filtered.selection.compatible };
    if (mode === 'council' || mode === 'race') poolInfo = filtered.pool;
  }
  const wall = poolInfo.excluded.find(item => item.failureKind === 'quota');
  const pipeline = mode === 'pipeline' || mode === 'orchestrate';
  const minimum = mode === 'race' || (pipeline && options.allowSameFamily !== true) ? 2 : 1;
  if (options.execute === true && wall && poolInfo.ready.length < minimum) {
    const blocked = { ok: false, failureKind: 'quota', error: 'Coordination is waiting for included usage.', resetsAt: wall.resetsAt };
    if (pipeline) return { ...await holdPipeline(task, options, blocked, wall.harness), mode, executedLive: false, launchPrevented: true };
    const job = await queueIncludedJob({ agent: wall.harness, cwd: options.cwd || process.cwd(), prompt: task }, blocked,
      { role: 'Coordinate', launchPrevented: true });
    return { ...blocked, mode, executedLive: false, queued: true, queueId: job.id, needsReview: job.needsReview };
  }
  if (mode === 'council') return runCouncil(task, poolInfo, options);
  if (mode === 'race') return runRace(task, poolInfo, options);
  return runPipeline(task, poolInfo, options);
}
