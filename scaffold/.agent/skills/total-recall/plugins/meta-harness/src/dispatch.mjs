/** One path for every agent run: contain it if needed, dispatch it, classify the outcome, write its receipt. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { executeOnNode } from './executor.mjs';
import { classifyFailure, INCLUDED_BILLING, READ_ONLY_ADAPTERS, cancellationResult, readClaudeAccountModels } from './worker.mjs';
import { codexModelRefusal } from './codex-models.mjs';
import { recordRunReceipt } from './learner.mjs';
import { isGitRepo, createWorktree, removeWorktree, commitAll, deleteBranch, gitPointerProblem, headCommit, isDirtySource } from './worktree.mjs';
import { closeOutJob } from './closeout.mjs';
import { sweepAfterJob } from './job-branches.mjs';
import { randomUUID } from 'node:crypto';
import { allowedOpenRouterBinding, INCLUDED_AGENTS, includedAdmission, openRouterAdmission, readIncludedPolicy } from './included-usage.mjs';
import { queueIncludedJob } from './usage-queue.mjs';
import { createModelValidator } from './model-selection.mjs';
import { ensureAgyCatalog } from './model-catalog.mjs';
import { enforceVelocityCircuitBreaker } from './alerts.mjs';
import { roleModelRefusal, routingProfileName } from './model-policy.mjs';
import { readMetaharnessConfiguration, routingProfiles, sharedSubmissionRefusal } from './configuration.mjs';
import { commandPermissions } from './dispatch-request.mjs';
import { publisherInputs } from './publisher-inputs.mjs';
import { applicationInputs } from './application-inputs.mjs';
import { ORCHESTRATION_COMMAND, SUBMISSION_BYPASS, requireDispatchAdmission } from './submission-guard.mjs';

export function allowsIncludedDispatch(agent, policy) {
  return policy.enabled && INCLUDED_AGENTS.includes(agent) && !Object.hasOwn(policy.openRouter ?? {}, agent);
}

async function findIncludedRoute(request) {
  const { routeTask } = await import('./router.mjs');
  return routeTask(request.prompt, { cwd: request.cwd, role: request.role, permissions: request.permissions, includedUsageOnly: true });
}

export async function dispatchWithReceipt(request, { dispatchFn, reviewFn, node = request.node || 'local', role, complexityScore, escalatedFrom, includedUsageOnly = false,
  record = recordRunReceipt, replay, retryId, manageWrites = false, validateModel, usagePolicy = readIncludedPolicy, admit = includedAdmission,
  admitOpenRouter = openRouterAdmission, enforceBreaker = enforceVelocityCircuitBreaker, includedRoute = findIncludedRoute,
  configuration, selection, exactModel, publisherScratch = false, applicationScratch = false, retainOnly = false, expectedBase, verifyReservation, orchestratorMarker: marker } = {}) {
  const started = Date.now();
  // Metaharness orchestrates every job. A submission without the module-private orchestrator marker is a
  // direct bypass; the shared guard refuses it at the tool layer with a distinct failureKind and names the command.
  if (!requireDispatchAdmission(marker)) {
    return { ok: false, failureKind: SUBMISSION_BYPASS, launchPrevented: true, operatorAction: ORCHESTRATION_COMMAND,
      error: `Metaharness is the only entry point for job submissions. Submit this work with \`${ORCHESTRATION_COMMAND}\`; dispatchWithReceipt is internal to the orchestrator.`,
      agent: request.agent, exitCode: null, durationMs: Date.now() - started };
  }
  const held = await sharedSubmissionRefusal();
  if (held) return held;
  if (cancellationResult()) return cancellationResult();
  if (request.permissions?.read === false) {
    request = { ...request, permissions: commandPermissions(request.permissions) };
  }
  const stageRole = request.role || role;
  if (routingProfileName(stageRole) !== 'default') {
    const profiles = routingProfiles((configuration ?? await readMetaharnessConfiguration()).routingProfiles);
    const refusal = roleModelRefusal(request.agent, request.model, stageRole, profiles) ||
      (request.fallbackModel !== undefined && roleModelRefusal(request.agent, request.fallbackModel, stageRole, profiles));
    if (refusal) return { ok: false, failureKind: 'model', error: refusal, launchPrevented: true };
  }
  const selected = selection?.stateHash ? {
    stateHash: selection.stateHash, decisionId: selection.decisionId ?? null,
    decisionModel: selection.decisionModel ?? null, harness: selection.harness, model: selection.model,
    ...(selection.decisionReceipt ? { decisionReceipt: selection.decisionReceipt } : {}),
  } : null;
  if (selected && (selected.harness !== request.agent || selected.model !== request.model)) {
    return { ok: false, failureKind: 'decision', error: 'Dispatch must use the exact selected harness and model.', launchPrevented: true };
  }
  if (selected && request.fallbackModel !== undefined) {
    return { ok: false, failureKind: 'decision', error: 'A Decision-selected run cannot specify a fallback model.', launchPrevented: true };
  }
  const admittedModel = selected?.model ?? exactModel;
  const requiresExactModel = admittedModel !== undefined;
  const selectedOpenRouter = Boolean(selected && selection.billing?.mode === 'openrouter');
  // Normal operator/coding dispatches are never stopped by the background token breaker; only autonomous internal reasoning is gated here.
  if (request.internalReasoning) {
    try { await enforceBreaker({ kind: 'reasoning' }); } catch (error) {
      return { ok: false, agent: request.agent, failureKind: 'circuit-breaker', error: error.message, launchPrevented: true, exitCode: null, durationMs: Date.now() - started };
    }
  }
  if (request.agent === 'codex' && request.model === undefined && node === 'local') {
    const refused = codexModelRefusal();
    if (refused) return { ok: false, agent: request.agent, failureKind: 'model', error: refused, launchPrevented: true, exitCode: null, durationMs: Date.now() - started };
  }
  // A model this harness must not or cannot run is refused before launch; it says nothing about the harness, so no receipt.
  const checkClaudeAccount = requiresExactModel && request.agent === 'claude' && node === 'local' && !validateModel;
  if (request.model !== undefined && !checkClaudeAccount && !selectedOpenRouter &&
      request.agent !== 'dsh') {
    const agy = request.agent === 'agy' && node === 'local';
    const catalog = !validateModel && agy ? await ensureAgyCatalog() : null;
    const check = (validateModel || createModelValidator({
      local: node === 'local', exact: requiresExactModel || agy, ...(catalog ? { catalog: () => catalog } : {}),
    }))(request.agent, request.model);
    // Ollama rechecks its live model list in the native worker immediately before starting.
    if (!check.ok || (requiresExactModel && check.source === 'unverified' && request.agent !== 'ollama')) {
      return { ok: false, agent: request.agent, failureKind: 'model', error: check.reason || check.note || 'Exact model support is no longer verified.',
        modelCheck: check, launchPrevented: true, exitCode: null, durationMs: Date.now() - started };
    }
  }
  // A harness that cannot be told not to write does read-only work in a checkout that is thrown away.
  const contain = node === 'local' && request.permissions?.write !== true && !READ_ONLY_ADAPTERS.includes(request.agent) && request.isolated !== true;
  const gitWorkspace = node === 'local' && (contain || (manageWrites && request.permissions?.write === true)) && isGitRepo(request.cwd);
  const ownWrites = manageWrites && gitWorkspace && request.permissions?.write === true;
  if (request.backgroundKey && request.permissions?.write === true && !ownWrites) {
    return { ok: false, failureKind: 'workspace', error: 'Keyed background writes require an isolated Git workspace.', launchPrevented: true };
  }
  if (expectedBase !== undefined && (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(expectedBase) ||
      !ownWrites || !retainOnly || typeof verifyReservation !== 'function')) {
    return { ok: false, failureKind: 'workspace', launchPrevented: true, error: 'A pinned repair requires a verified retained local write reservation.' };
  }
  const checkReservation = async (checkout) => {
    if (expectedBase === undefined) return true;
    try {
      return await verifyReservation() === true && headCommit(request.cwd) === expectedBase &&
        (!checkout || headCommit(checkout) === expectedBase) && requireDispatchAdmission(marker);
    } catch { return false; }
  };
  const reservationRefusal = () => ({ ok: false, failureKind: 'workspace', launchPrevented: true,
    error: 'The reserved repair changed before launch; inspect and reserve the exact revision again.' });
  let scratch = null, branch = null, baseCommit, result, billingMode = null, launchPrevented = false;
  try {
    let effective = requiresExactModel ? { ...request, exactModel: admittedModel } : request;
    const policy = await usagePolicy();
    const openRouter = Object.hasOwn(policy.openRouter ?? {}, request.agent);
    const planOnly = request.includedPlanOnly === true;
    const binding = policy.openRouter?.[request.agent];
    if ((selectedOpenRouter || openRouter || (policy.enabled && ['dsh', 'pi'].includes(request.agent))) &&
        (!policy.enabled || node !== 'local' || !allowedOpenRouterBinding(request.agent, binding) ||
          (request.model !== undefined && request.model !== binding.model) || request.fallbackModel !== undefined)) {
      result = { ok: false, failureKind: 'billing-policy', error: 'OpenRouter requires DSH and the exact model configured in the Auth binding.' };
      launchPrevented = true;
    } else if (includedUsageOnly && (node !== 'local' || !allowsIncludedDispatch(request.agent, policy))) {
      result = { ok: false, failureKind: 'billing-policy', error: 'This job requires included usage on its execution node.' };
      launchPrevented = true;
    } else if (planOnly && (!policy.enabled || node !== 'local' || openRouter)) {
      result = { ok: false, failureKind: 'billing-policy', error: 'This reasoning task requires a verified local included plan.' };
      launchPrevented = true;
    } else if (policy.enabled && node === 'local') {
      billingMode = openRouter ? 'openrouter' : 'included';
      let admission;
      if (openRouter && !selectedOpenRouter) {
        const plan = await includedRoute({ ...request, role });
        if (plan.ok || plan.candidates?.length || plan.failureKind !== 'not-ready') {
          admission = { ok: false, failureKind: 'billing-policy', error: 'An available included route takes precedence over DSH OpenRouter use.' };
        }
      }
      admission ??= openRouter ? await admitOpenRouter(request.agent, policy)
        : await admit(request.agent, request.cwd, planOnly ? { ...policy, claude: undefined } : policy, { model: request.model });
      if (!admission.ok) {
        result = { ...admission, agent: request.agent, exitCode: null };
        launchPrevented = true;
      } else effective = { ...effective, [INCLUDED_BILLING]: { key: admission.key, claudePlan: admission.claudePlan, claudeToken: admission.claudeToken, openRouter: admission.openRouter, agy: admission.agy } };
    }
    if (checkClaudeAccount && !result) {
      const inventory = await readClaudeAccountModels({ cwd: request.cwd, admission: effective[INCLUDED_BILLING] });
      if (!inventory.ids.includes(request.model)) {
        result = { ok: false, failureKind: 'model', error: inventory.error || 'Exact model is absent from the current Claude Code account list.', exitCode: null };
        launchPrevented = true;
      }
    }
    result = cancellationResult() || result;
    if (!result && expectedBase !== undefined && !await checkReservation()) {
      result = reservationRefusal();
      launchPrevented = true;
    }
    if (!result) {
      if (publisherScratch) publisherInputs(request.cwd, request.agent);
      if (applicationScratch) applicationInputs(request.cwd);
      if (contain || ownWrites) {
        branch = ownWrites ? `meta-harness/dispatch-${randomUUID()}` : null;
        if (branch) baseCommit = expectedBase ?? headCommit(request.cwd);
        const prefix = ownWrites ? 'meta-harness-dispatch-' : 'meta-harness-readonly-';
        scratch = gitWorkspace ? createWorktree(request.cwd, { ...(branch ? { branch, ref: baseCommit } : {}), prefix })
          : fs.mkdtempSync(path.join(os.tmpdir(), prefix));
        if (publisherScratch && contain) publisherInputs(request.cwd, request.agent, scratch);
        if (applicationScratch && contain) applicationInputs(request.cwd, scratch);
        effective = { ...effective, ...(branch ? { branch } : {}), cwd: scratch, contextCwd: request.contextCwd || request.cwd, isolated: true };
      }
      if (expectedBase !== undefined && !await checkReservation(scratch)) {
        result = reservationRefusal();
        launchPrevented = true;
      } else {
        const holdBeforeLaunch = await sharedSubmissionRefusal();
        if (holdBeforeLaunch) {
          result = holdBeforeLaunch;
          launchPrevented = true;
        } else {
          result = dispatchFn ? await dispatchFn(effective) : await executeOnNode(node, { ...effective, operation: 'dispatch' });
        }
      }
      if (requiresExactModel && result.ok && result.model && result.model !== admittedModel && ['codex', 'claude'].includes(request.agent)) {
        result = { ...result, ok: false, failureKind: 'model', error: `The runtime reported ${result.model} for selected model ${admittedModel}.` };
      }
      if (cancellationResult()) result = { ...result, ...cancellationResult() };
      if (contain) result = { ...result, readOnly: gitWorkspace ? 'disposable-checkout' : 'disposable-workspace' };
    }
  } catch (error) {
    const message = String(error?.message || error);
    launchPrevented ||= error?.code === 'NOT_READY';
    result = { ok: false, error: message, agent: request.agent, ...(error?.code === 'NOT_READY' ? { failureKind: 'not-ready' } : classifyFailure(message)),
      ...(error?.bootstrapFailed ? { bootstrapFailed: true } : {}) };
  } finally {
    if (scratch) {
      let keep = false;
      try {
        if (branch && launchPrevented && expectedBase !== undefined) {
          // No repair worker ran. Never commit or remove a checkout that acquired
          // unexpected work while the reservation was being revalidated.
          if (headCommit(scratch) !== baseCommit || isDirtySource(scratch)) {
            keep = true;
            result = { ...result, branch, baseCommit, keptWorktree: scratch, needsReview: true };
          }
        } else if (branch) {
          const commit = commitAll(scratch, result?.cancelled ? 'meta-harness: unfinished cancelled dispatch' : 'meta-harness: dispatch changes') || headCommit(scratch);
          if (result?.ok || commit !== baseCommit) result = { ...result, branch, baseCommit, ...(result?.ok ? { commit } : { wip: commit }) };
          else if (result?.sessionId) result = { ...result, branch };
          else deleteBranch(request.cwd, branch);
        }
      } catch (error) {
        // A refused commit must leave the checkout available for recovery, without running status there.
        if (!gitPointerProblem(scratch)) throw error;
        keep = true;
        result = { ...result, ok: false, failureKind: 'security', error: String(error.message), branch, keptWorktree: scratch };
      } finally {
        if (!keep) {
          if (gitWorkspace) removeWorktree(request.cwd, scratch);
          else fs.rmSync(scratch, { recursive: true, force: true });
          if (branch && !result?.branch) deleteBranch(request.cwd, branch);
          if (branch && !result?.ok && !(launchPrevented && expectedBase !== undefined)) sweepAfterJob(request.cwd);
        }
      }
    }
  }
  if (ownWrites && branch && result.ok && !retainOnly) {
    const closeout = await closeOutJob({ cwd: request.cwd, branch, baseCommit, commit: result.commit, author: request.agent,
      task: request.contextTask || request.prompt, evidence: { goalCheck: result.goalCheck }, dispatchFn, reviewFn,
      allowUnknownAuth: request.allowUnknownAuth === true, includedUsageOnly: includedUsageOnly || request.includedPlanOnly === true, retryId });
    result = { ...result, ...closeout };
  }
  const durationMs = Date.now() - started;
  if (result.execution?.receiptOwner === 'destination' && result.receiptId) return { ...result, durationMs };
  if (result.execution?.remote && (result.queued || result.launchPrevented)) return { ...result, durationMs };
  if (billingMode === 'included' && result.failureKind === 'quota') {
    if (retryId) result = { ...result, needsReview: !launchPrevented && request.permissions?.write === true };
    // Internal reasoning is an attempt within the caller's durable task.
    else if (!request.internalReasoning && request.queueIfExhausted !== false) {
      try {
        const job = await queueIncludedJob(request, result, { role, replay, launchPrevented, includedUsageOnly });
        result = { ...result, queued: true, queueId: job.id, needsReview: job.needsReview };
      } catch (error) {
        result = { ...result, queueError: error.message };
      }
    }
  }
  if (launchPrevented) {
    // Record a new provider refusal, never a refusal derived from the existing wall.
    if ((result.failureKind === 'quota' || result.failureKind === 'auth') && !result.fromWall) {
      try { await record({ harness: request.agent, model: request.model ?? null, ...(result.bucket ? { bucket: result.bucket } : {}),
        role, task: String(request.contextTask || request.prompt || '').slice(0, 200), success: false,
        failureKind: result.failureKind, billingMode, error: result.error, resetsAt: result.resetsAt || null,
        ...(selected ? { selection: selected } : {}) }); } catch { /* bookkeeping must not hide the refusal */ }
    }
    return { ...result, launchPrevented, durationMs };
  }
  // A finished run keeps its result: the worktree and any cost are real even when bookkeeping fails.
  let receipt, receiptError;
  try {
    receipt = await record({
    harness: request.agent, role, node, task: request.contextTask || request.prompt, complexityScore,
    sessionId: result.sessionId, jobId: request.jobId ?? retryId,
      billingMode,
    model: result.model ?? request.model ?? null, exitCode: result.exitCode ?? null, finishedReason: result.finishedReason ?? null,
    ...(selected ? { selection: selected } : {}),
      tools: result.toolResults,
    success: result.ok === true, durationMs, failureKind: result.ok ? null : result.failureKind || 'agent',
    error: result.ok ? null : result.error, resetsAt: result.resetsAt, escalatedFrom,
    });
  } catch (error) { receiptError = String(error?.message || error); }
  return { ...result, durationMs, ...(billingMode ? { billingMode } : {}), ...(receipt?.id ? { receiptId: receipt.id } : {}), ...(receiptError ? { receiptError } : {}) };
}
