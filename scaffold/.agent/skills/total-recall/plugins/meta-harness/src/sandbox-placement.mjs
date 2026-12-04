import { randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { hostModule } from './executor.mjs';
import { offloadBrief } from './fleet-placement.mjs';
import { requestRoutingSelection } from './routing-decision.mjs';
import { cancellationResult, classifyFailure, createProgress } from './worker.mjs';
import { jobPaths } from './control.mjs';

const harnesses = { codex: 'codex', claude: 'claude-code' };
const terminal = new Set(['completed', 'failed', 'cancelled', 'interrupted']);

async function configuredClient() {
  const { loadPluginModule } = await hostModule('plugin-runtime');
  const { createHostClient } = await loadPluginModule('cloudroom', 'host-client', { activeRequired: true });
  return createHostClient();
}

async function selectSandboxRoute(task, { approvedPairs }) {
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
  const result = await requestRoutingSelection(state);
  return { ...result, selected: result.harness, requiresIncludedUsage: result.ok === true };
}

export async function placeSandboxJob(task, { sandbox }, { jobId, client: suppliedClient, route = selectSandboxRoute,
  cancelled = cancellationResult, pause = wait,
  progress = jobId ? createProgress({ file: jobPaths(jobId).events, harness: 'orchestrate', startFields: { mirror: true } }) : null,
} = {}) {
  const client = suppliedClient || await configuredClient();
  const [ready, caps] = await Promise.all([client.getReady(), client.getCapabilities()]);
  if (!ready.ready || caps.direct_workspaces !== true || caps.command_guard !== true) {
    return { ok: false, failureKind: 'not-ready', error: 'The sandbox needs a ready Core with direct workspaces and the command guard.' };
  }
  const inventory = Array.isArray(caps.harnesses) ? caps.harnesses : [];
  const approvedPairs = (await Promise.all(Object.entries(harnesses).map(async ([harness, external]) => {
    const entry = inventory.find(candidate => candidate.id === external);
    if (!entry || caps[`${harness}_auth`] !== true) return [];
    const account = await client.getAccountStatus(harness);
    if (account.state !== 'connected' || !/^(?:plus|pro|max(?:\s?(?:5x|20x))?|team|business|enterprise|edu)$/i.test(account.plan || '')) return [];
    return (entry.models || []).flatMap(({ model }) =>
      typeof model === 'string' && model.trim() && (harness !== 'claude' || model.startsWith('claude-'))
        ? [{ harness, model }] : []);
  }))).flat();
  if (!approvedPairs.length) {
    return { ok: false, failureKind: 'billing-policy', error: 'No sandbox harness proved a connected subscription and an exact model inventory.' };
  }
  const selection = await route(task, { approvedPairs, availableHarnesses: [...new Set(approvedPairs.map(pair => pair.harness))],
    includedUsageOnly: true, permissions: { read: true, write: false } });
  const pair = approvedPairs.find(({ harness, model }) => harness === selection.selected && model === selection.model);
  if (!selection.ok || !pair || selection.requiresIncludedUsage !== true) {
    return { ok: false, failureKind: selection.failureKind || selection.deferred?.failureKind || 'not-ready',
      resetsAt: selection.deferred?.resetsAt ?? null, error: selection.error || 'No sandbox model passed subscription admission.' };
  }

  const nonce = randomUUID().replaceAll('-', '');
  const startId = `mh-start-${nonce}`;
  const promptId = `mh-prompt-${nonce}`;
  const workspace = `mh-${nonce}`;
  const execution = { node: 'cloudroom', workspace, sessionId: `cr_${startId}`, remote: true };
  const prompt = offloadBrief(task);
  if (Buffer.byteLength(prompt) > 32768) return { ok: false, failureKind: 'brief', error: 'The sandbox brief exceeds 32,768 bytes.' };
  if (cancelled()) return cancelled();

  let needsClose = false;
  let result;
  try {
    needsClose = true;
    const accepted = await client.createSession({ requestId: startId, harness: harnesses[pair.harness], model: pair.model,
      workspace, workspaceName: sandbox, commandGuard: true,
      systemPrompt: 'Use only the information supplied in the prompt. Return text without calling tools, reading files, changing files or executing commands.' });
    if (accepted?.session_id !== execution.sessionId) throw new Error('Sandbox start returned an unexpected session ID.');
    progress?.event({ kind: 'placement', text: 'Sandbox accepted job', ...execution });
    if (cancelled()) result = cancelled();
    else {
      await client.sendPrompt(execution.sessionId, { requestId: promptId, text: prompt });
      result = await followPrompt(client, execution.sessionId, promptId, { pause, cancelled, progress });
    }
  } catch (error) {
    // With no definitive HTTP rejection, the start may have reached Core. Retain its deterministic ID.
    created ||= !error.status;
    result = { ok: false, failureKind: 'transport', error: error.message };
  }
  let cleanup;
  if (needsClose) {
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
  }
  return { ...result, execution, harness: pair.harness, model: pair.model, decisionId: selection.decisionId ?? null, cleanup };
}

async function followPrompt(client, session, request, { pause, cancelled, progress }) {
  let after = 0;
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
      if (data.request_id !== request) continue;
      if (event.kind === 'usage_limited') return { ok: false, failureKind: 'quota', error: 'Sandbox subscription usage is exhausted.',
        ...(Number.isFinite(data.resets_at_ms) ? { resetsAt: new Date(data.resets_at_ms).toISOString() } : {}) };
      if (['item_started', 'item_completed'].includes(event.kind) && /tool|command|mcp/i.test(data.item_type || data.item?.type || '')) {
        return { ok: false, failureKind: 'security', error: 'Sandbox job attempted a tool operation.' };
      }
      if (event.kind === 'item_completed' && data.item_type === 'text' && typeof data.text === 'string') completedText.push(data.text);
      if (event.kind === 'item_completed' && data.item?.type === 'agentMessage' && typeof data.item.text === 'string') completedText.push(data.item.text);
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
