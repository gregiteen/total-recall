import { randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { hostModule } from './executor.mjs';
import { offloadBrief } from './fleet-placement.mjs';
import { requestRoutingSelection } from './routing-decision.mjs';
import { cancellationResult, classifyFailure, createProgress } from './worker.mjs';
import { jobPaths } from './control.mjs';
import { readMetaharnessConfiguration, routingProfiles } from './configuration.mjs';

const harnesses = { codex: 'codex', claude: 'claude-code' };
const terminal = new Set(['completed', 'failed', 'cancelled', 'interrupted']);
const retryableAdmission = new Set(['quota', 'auth', 'model', 'not-ready', 'billing-policy']);

async function configuredClient() {
  const { loadPluginModule } = await hostModule('plugin-runtime');
  const { createHostClient } = await loadPluginModule('cloudroom', 'host-client', { activeRequired: true });
  return createHostClient();
}

async function selectSandboxRoute(task, { approvedPairs }) {
  const profiles = routingProfiles((await readMetaharnessConfiguration()).routingProfiles);
  const policySelection = profiles.cloudroom?.find(pair => approvedPairs.some(approved =>
    approved.harness === pair.harness && approved.model === pair.model));
  const state = {
    task: { brief: task },
    stage: { role: 'Read-only sandbox analysis' },
    constraints: { node: 'cloudroom', includedUsageOnly: true, permissions: { read: true, write: false } },
    harnesses: Object.keys(harnesses).map(harness => ({
      harness,
      eligibleModels: approvedPairs.filter(pair => pair.harness === harness).map(({ model }) => ({
        id: model, support: 'Verified Cloudroom Core account and capabilities',
      })),
    })),
  };
  const result = await requestRoutingSelection(state, { policySelection: policySelection &&
    { ...policySelection, reason: 'Selected the first admitted pair in the configured Cloudroom profile.' } });
  return { ...result, selected: result.harness, requiresIncludedUsage: result.ok === true };
}

async function sandboxAdmission(suppliedClient) {
  let client, ready, caps;
  try {
    client = suppliedClient || await configuredClient();
    [ready, caps] = await Promise.all([client.getReady(), client.getCapabilities()]);
  } catch (error) {
    return { ok: false, failureKind: 'not-ready', launchPrevented: true, error: error.message };
  }
  if (!ready.ready || caps.direct_workspaces !== true || caps.command_guard !== true) {
    return { ok: false, failureKind: 'not-ready', launchPrevented: true,
      error: 'The sandbox needs a ready Core with direct workspaces and the command guard.' };
  }
  const inventory = Array.isArray(caps.harnesses) ? caps.harnesses : [];
  const accounts = await Promise.all(Object.entries(harnesses).map(async ([harness, external]) => {
    const entry = inventory.find(candidate => candidate.id === external);
    const unavailable = reason => ({ harness, reason, pairs: [] });
    if (!entry || caps[`${harness}_auth`] !== true) return unavailable('authentication-capability-unavailable');
    let account;
    try { account = await client.getAccountStatus(harness); }
    catch { return unavailable('account-probe-unavailable'); }
    const publicValue = value => typeof value === 'string' && /^[a-z0-9 _-]{1,32}$/i.test(value) ? value : null;
    const admission = { harness, state: publicValue(account?.state), plan: publicValue(account?.plan),
      reportedPlanType: publicValue(account?.planType ?? account?.plan_type),
      reportedAuthMode: publicValue(account?.authMode ?? account?.auth_mode) };
    const pairs = (entry.models || []).flatMap(({ model }) =>
      typeof model === 'string' && model.trim() && (harness !== 'claude' || model.startsWith('claude-')) ? [{ harness, model }] : []);
    if (account?.state === 'limited') return { ...admission, reason: 'quota-limited', pairs: [] };
    if (account?.state !== 'connected') return { ...admission, reason: 'account-not-connected', pairs: [] };
    if (!/^(?:plus|pro|prolite|proheavy|max(?:\s?(?:5x|20x))?|team|business|enterprise|edu)$/i.test(account.plan || '')) {
      return { ...admission, reason: 'subscription-plan-unverified', pairs: [] };
    }
    return { ...admission, reason: pairs.length ? null : 'no-exact-models', pairs };
  }));
  return { ok: true, client, accounts: accounts.map(({ pairs, ...account }) => ({ ...account, exactModels: pairs.length })),
    approvedPairs: accounts.flatMap(account => account.pairs) };
}

export async function readSandboxCapacity() {
  const { client, approvedPairs, ...result } = await sandboxAdmission();
  return { ...result, observedAt: new Date().toISOString(), ...(approvedPairs ? { eligiblePairs: approvedPairs.length } : {}) };
}

export async function placeSandboxJob(task, { sandbox }, { jobId, client: suppliedClient, route = selectSandboxRoute, quotaHolds = {},
  cancelled = cancellationResult, pause = wait,
  progress = jobId ? createProgress({ file: jobPaths(jobId).events, harness: 'orchestrate', startFields: { mirror: true } }) : null,
} = {}) {
  const admission = await sandboxAdmission(suppliedClient);
  if (!admission.ok) return admission;
  const { client, accounts } = admission;
  let { approvedPairs } = admission;
  const now = Date.now();
  const resetTimes = approvedPairs.map(pair => quotaHolds[pair.harness]).filter(at => Date.parse(at) > now).sort();
  approvedPairs = approvedPairs.filter(pair => !(Date.parse(quotaHolds[pair.harness]) > now));
  if (!approvedPairs.length) {
    if (resetTimes.length) return { ok: false, failureKind: 'quota', launchPrevented: true,
      resetsAt: resetTimes[0], error: 'No other Cloudroom subscription is eligible while an account is at its limit.', accounts };
    if (accounts.some(account => account.reason === 'account-probe-unavailable')) {
      return { ok: false, failureKind: 'not-ready', launchPrevented: true, error: 'Cloudroom could not verify its subscription accounts.' };
    }
    if (accounts.some(account => account.reason === 'quota-limited')) {
      return { ok: false, failureKind: 'quota', launchPrevented: true,
        error: 'Cloudroom subscription accounts are quota-limited.', accounts };
    }
    return { ok: false, failureKind: 'billing-policy', error: 'No sandbox harness proved a connected subscription and an exact model inventory.', accounts };
  }
  const prompt = offloadBrief(task);
  if (Buffer.byteLength(prompt) > 32768) return { ok: false, failureKind: 'brief', error: 'The sandbox brief exceeds 32,768 bytes.' };
  const attempts = [];
  while (approvedPairs.length) {
    if (cancelled()) return cancelled();
    const selection = await route(task, { approvedPairs, availableHarnesses: [...new Set(approvedPairs.map(pair => pair.harness))],
      includedUsageOnly: true, permissions: { read: true, write: false } });
    const pair = approvedPairs.find(({ harness, model }) => harness === selection.selected && model === selection.model);
    if (!selection.ok || !pair || selection.requiresIncludedUsage !== true) {
      return { ok: false, failureKind: selection.failureKind || selection.deferred?.failureKind || 'not-ready',
        launchPrevented: !attempts.length, resetsAt: selection.deferred?.resetsAt ?? null,
        ...(selection.decisionUnavailable ? { decisionUnavailable: true } : {}),
        error: selection.error || 'No sandbox model passed subscription admission.', attempts };
    }
    const result = await runSandboxAttempt(client, sandbox, pair, prompt, { cancelled, pause, progress });
    const outcome = { ...result, ...pair, decisionId: selection.decisionId ?? null };
    attempts.push(outcome);
    if (outcome.ok || outcome.cancelled || !retryableAdmission.has(outcome.failureKind) ||
        !['closed', 'absent'].includes(outcome.cleanup)) return { ...outcome, attempts };

    // Account exhaustion cannot be cleared by selecting another model on the same subscription.
    approvedPairs = approvedPairs.filter(candidate => outcome.failureKind === 'model'
      ? candidate.model !== pair.model || candidate.harness !== pair.harness : candidate.harness !== pair.harness);
  }
  const resetsAt = attempts.map(attempt => attempt.resetsAt).filter(at => Number.isFinite(Date.parse(at))).sort()[0];
  return { ...(attempts.findLast(attempt => attempt.failureKind === 'quota') || attempts.at(-1)), resetsAt, attempts, accounts };
}

async function runSandboxAttempt(client, sandbox, pair, prompt, { cancelled, pause, progress }) {
  const nonce = randomUUID().replaceAll('-', '');
  const startId = `mh-start-${nonce}`;
  const promptId = `mh-prompt-${nonce}`;
  const workspace = `mh-${nonce}`;
  const execution = { node: 'cloudroom', workspace, sessionId: `cr_${startId}`, remote: true };
  if (cancelled()) return cancelled();

  let creating = true;
  let result;
  try {
    const accepted = await client.createSession({ requestId: startId, harness: harnesses[pair.harness], model: pair.model,
      workspace, workspaceName: sandbox, commandGuard: true,
      systemPrompt: 'Use only the information supplied in the prompt. Return text without calling tools, reading files, changing files or executing commands.' });
    if (accepted?.session_id !== execution.sessionId) throw new Error('Sandbox start returned an unexpected session ID.');
    creating = false;
    progress?.event({ kind: 'placement', text: 'Sandbox accepted job', ...execution });
    if (cancelled()) result = cancelled();
    else {
      await client.sendPrompt(execution.sessionId, { requestId: promptId, text: prompt });
      result = await followPrompt(client, execution.sessionId, promptId, { pause, cancelled, progress });
    }
  } catch (error) {
    const failureKind = creating ? {
      codex_usage_limit: 'quota', codex_auth_required: 'auth', claude_auth_required: 'auth',
      model_catalog_unavailable: 'not-ready', invalid_model: 'model',
    }[error.code] || (error.status === 429 ? 'quota' : null) : null;
    result = { ok: false, ...(failureKind === 'quota' ? classifyFailure(error.message) : {}),
      failureKind: failureKind || 'transport', error: error.message };
  }
  let cleanup;
  // An unanswered request may have created a session. Always reconcile its exact ID.
  try {
    await client.closeSession(execution.sessionId, { requestId: `mh-close-${nonce}` });
    const deadline = Date.now() + 20000;
    for (;;) {
      const status = await client.getSession(execution.sessionId);
      if ((status.session || status).state === 'closed') {
        cleanup = 'closed';
        break;
      }
      if (Date.now() >= deadline) throw new Error('The sandbox session did not confirm closure.');
      await pause(500);
    }
  } catch (error) {
    cleanup = error.status === 404 ? 'absent' : error.message;
    if (result.ok) result = { ...result, ok: false, failureKind: 'cleanup', error: cleanup };
  }
  return { ...result, execution, cleanup };
}

async function followPrompt(client, session, request, { pause, cancelled, progress }) {
  let after = 0;
  let turnId;
  const completedText = [];
  const deltaText = [];
  for (;;) {
    if (cancelled()) return cancelled();
    const page = await client.getEvents(session, { after });
    const records = page.events || page.records;
    if (!Array.isArray(records)) throw new Error('Invalid sandbox event page.');
    let outcome;
    for (const event of records) {
      if (!Number.isSafeInteger(event.sequence) || event.sequence <= after) throw new Error('Invalid sandbox event sequence.');
      after = event.sequence;
      const data = event.data || {};
      if (event.kind === 'state' && ['failed', 'closed', 'process_lost'].includes(data.state)) {
        return { ok: false, failureKind: 'agent', error: `Sandbox session entered ${data.state}.` };
      }
      if (event.kind === 'secret_request') return { ok: false, failureKind: 'security', error: 'Sandbox job requested a credential.' };
      if (event.kind === 'model_fallback') return { ok: false, failureKind: 'model', error: 'Sandbox provider switched away from the selected model.' };
      // Codex Core native events can omit request_id; bind them to the
      // exact turn recorded by the matching prompt's running state.
      if (event.kind === 'state' && data.request_id === request && typeof data.turn_id === 'string') {
        turnId = data.turn_id;
      }
      const native = data.value;
      const matched = data.request_id === request ||
        (data.request_id == null && turnId && native?.turnId === turnId);
      if (!matched) continue;
      if (event.kind === 'usage_limited') return { ok: false, failureKind: 'quota', error: 'Sandbox subscription usage is exhausted.',
        ...(Number.isFinite(data.resets_at_ms) ? { resetsAt: new Date(data.resets_at_ms).toISOString() } : {}) };
      const item = data.item || native?.item;
      if (['item_started', 'item_completed'].includes(event.kind) &&
          /tool|command|mcp|filechange|websearch|imageview|collabagent/i.test(data.item_type || item?.type || '')) {
        return { ok: false, failureKind: 'security', error: 'Sandbox job attempted a tool operation.' };
      }
      if (event.kind === 'item_completed' && data.item_type === 'text' && typeof data.text === 'string') completedText.push(data.text);
      else if (event.kind === 'item_completed' && item?.type === 'agentMessage' && typeof item.text === 'string') completedText.push(item.text);
      if (event.kind === 'text_delta' && typeof data.delta === 'string') deltaText.push(data.delta);
      if (event.kind === 'receipt' && terminal.has(data.state)) outcome = data;
      progress?.event({ kind: 'sandbox-event', sequence: after, text: event.kind });
    }
    if (outcome) {
      if (outcome.state !== 'completed') {
        const error = outcome.error || `Sandbox prompt ${outcome.state}.`;
        return { ok: false, error, ...classifyFailure(error) };
      }
      const response = (completedText.length ? completedText.join('\n') : deltaText.join('')).trim();
      if (!response) return { ok: false, failureKind: 'agent', error: 'Sandbox completed without a recorded text result.' };
      return { ok: true, response, providerReceipt: { request, sequence: after, state: 'completed' } };
    }
    if (records.length < 256) await pause(1000);
  }
}
