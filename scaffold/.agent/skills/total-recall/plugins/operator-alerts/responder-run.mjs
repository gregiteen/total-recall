/**
 * Detached runner for one alert response: asks Metaharness to choose a harness and start the
 * agent and records the exact job for the scheduled reconciler.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { pressureEvent, pressureWorkspace } from './pressure-response.mjs';
import { nativeHostRoot, PluginStateStore } from './ssss-store.mjs';
import { buildTask, saveResponse } from './responder.mjs';
import { parseSourceContext, safeAlertText, verifyLocalOwner } from './source-context.mjs';

const STEP_TIMEOUT_MS = 120_000;
const SETTLE_MS = 45_000;
const SETTLE_STEP_MS = 5_000;
const MAX_HARNESSES = 3;
const TERMINAL = new Set(['failed', 'cancelled', 'completed', 'succeeded', 'done', 'finished', 'interrupted']);
const RESOLUTION_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['resolution', 'summary', 'evidence'],
  properties: {
    resolution: { type: 'string', enum: ['resolved', 'blocked', 'retry'] },
    summary: { type: 'string', minLength: 1, maxLength: 500 },
    evidence: { type: 'array', maxItems: 8, items: { type: 'string', minLength: 1, maxLength: 500 } },
  },
};

/** System Monitor alerts are repair jobs: Metaharness runs them only on Claude Opus or Codex gpt-6.2-sol. */
export const isRepairAlert = record => record?.source === 'system-monitor';

/** Metaharness owns the choice of harness and the run. The task goes in on stdin, never on a command line. */
export function dispatchRequest(record, agent, model, backgroundKey) {
  return {
    agent, cwd: record.workspace, prompt: record.task,
    ...(isRepairAlert(record) ? { role: 'repair' } : {}),
    // Metaharness drains critical alerts immediately after mission work.
    priority: 'critical',
    permissions: { read: true, write: !record.pressure && record.verified_owner === true && record.allow_verified_deploys === true }, maxTurns: record.max_turns,
    ...(model ? { model } : {}),
    ...(backgroundKey ? { backgroundKey } : {}),
    ...(!record.decision_reply ? { resultSchema: RESOLUTION_SCHEMA } : {}),
    ...(record.max_tokens ? { maxTokens: record.max_tokens } : {}),
    ...(record.max_budget_usd ? { maxBudgetUsd: record.max_budget_usd } : {}),
  };
}

function lastJson(text) {
  for (const line of String(text || '').trim().split('\n').reverse()) {
    try { const value = JSON.parse(line); if (value && typeof value === 'object') return value; } catch { /* not the result line */ }
  }
  return null;
}

// Fixed or owner-reported reasons only: raw command output can carry private data.
function reason(step, result, reply) {
  if (result.error?.code === 'ETIMEDOUT') return `Metaharness ${step} did not answer in time`;
  if (typeof reply?.error === 'string') return safeAlertText(reply.error, 300);
  if (typeof reply?.status?.result?.error === 'string') return safeAlertText(reply.status.result.error, 300);
  return `Metaharness ${step} exited ${result.status ?? 'without a status'}`;
}

function harnessRunner(run, env, timeout = STEP_TIMEOUT_MS) {
  const binary = env.TOTAL_RECALL_BIN || 'total-recall';
  const script = binary.endsWith('.mjs');
  return (args, input) => {
    const result = run(script ? process.execPath : binary, [...(script ? [binary] : []), 'meta-harness', ...args], {
      env, input, encoding: 'utf8', timeout, maxBuffer: 16 * 1024 * 1024, stdio: ['pipe', 'pipe', 'pipe'],
    });
    return { result, reply: lastJson(result.stdout), ok: !result.error && result.status === 0 };
  };
}

const shellWord = value => "'" + value.replaceAll("'", "'\\''") + "'";

async function loadMesh() {
  const { loadPluginModule } = await import(pathToFileURL(path.join(nativeHostRoot, 'src/core/plugin-runtime.mjs')).href);
  return loadPluginModule('mesh', 'mesh');
}

async function meshRunner(node, args, input, timeoutMs = STEP_TIMEOUT_MS) {
  try {
    const mesh = await loadMesh();
    const reply = await mesh.execMeshCommand(node, ['exec', 'total-recall', ...args.map(shellWord)].join(' '), { input, timeoutMs });
    return { ok: reply.success, result: { status: reply.success ? 0 : reply.exitCode }, reply: lastJson(reply.stdout) };
  } catch { return { ok: false, result: { error: { code: 'MESH_UNAVAILABLE' } }, reply: null }; }
}

export function ownerRequest(alert) {
  return { source: safeAlertText(alert.source, 64), title: safeAlertText(alert.title, 500),
    eventId: safeAlertText(alert.eventId, 256), sourceContext: parseSourceContext(alert.sourceContext) };
}

async function findOwner(alert, preferredNode) {
  if (!preferredNode) {
    const local = verifyLocalOwner(alert);
    if (local) return local;
  }
  const mesh = await loadMesh();
  if (!await mesh.ensureMeshStatus()) return null;
  if (preferredNode && mesh.findMeshNode(preferredNode)?.self) return verifyLocalOwner(alert);
  const peers = mesh.listEnrichedMeshNodes().filter(node => !node.self && node.online && node.access?.ssh_user);
  const target = preferredNode ? mesh.findMeshNode(preferredNode)?.hostname : null;
  const candidates = preferredNode ? peers.filter(node => node.hostname === target) : peers;
  const input = JSON.stringify(ownerRequest(alert));
  const checked = await Promise.all(candidates.map(async node => {
    const { ok, reply } = await meshRunner(node.hostname, ['alerts', 'responder-owner', '--json'], input, 12_000);
    return ok && reply?.ok && typeof reply.owner?.workspace === 'string' && path.isAbsolute(reply.owner.workspace)
      ? { ...reply.owner, node: node.hostname } : null;
  }));
  const matches = checked.filter(Boolean);
  return matches.length === 1 ? matches[0] : null;
}

function jobRunner(node, run, env, timeout = STEP_TIMEOUT_MS) {
  return node ? (args, input) => meshRunner(node, ['meta-harness', ...args], input, timeout) : harnessRunner(run, env, timeout);
}

export async function observeResponseJob(job, { run = spawnSync, env = process.env, result = true, node } = {}) {
  const observed = await jobRunner(node, run, env, 5_000)(result
    ? ['watch', '--result', job, '--tail', '1', '--json']
    : ['watch', job, '--tail', '1']);
  const reply = observed.reply;
  if (reply?.ok === false && reply.error === `No job log matches ${job}`) return { state: 'missing' };
  if (!reply?.status?.state) return { state: 'unknown' };
  const state = reply.status.state;
  const terminal = TERMINAL.has(state) || reply.job?.finished === true;
  if (!terminal && state === 'stalled' && reply.job?.id === job && Array.isArray(reply.waiting)) {
    return { state, lastEventAt: reply.status.last_event_at, waiting: reply.waiting.length };
  }
  if (!terminal) return { state };
  const outcome = reply.outcome ?? reply.status.result;
  return { state, terminal, ok: outcome?.ok ?? reply.job?.ok, structured: outcome?.structured,
    failureKind: outcome?.failureKind, error: typeof outcome?.error === 'string' ? safeAlertText(outcome.error, 300)
      : reason('job', observed.result, reply) };
}

export async function stopResponseJob(job, { run = spawnSync, env = process.env, node } = {}) {
  if (!/^[a-z0-9-]{1,120}$/.test(job)) return false;
  const { ok, reply } = await jobRunner(node, run, env, 15_000)(['cancel', job, '--json']);
  return ok && reply?.ok === true;
}

/** Reserve the exact job before launch so a dead runner can never hide a live job. */
async function start(record, { run, env, settleMs, checkpoint }) {
  const harness = jobRunner(record.execution_node, run, env);
  const route = await harness(['route', 'Investigate and repair the recorded operator alert', '--cwd', record.workspace,
    ...(isRepairAlert(record) ? ['--role', 'repair'] : []), '--json']);
  const ranked = [{ harness: route.reply?.selected, model: route.reply?.model },
    ...(Array.isArray(route.reply?.candidates) ? route.reply.candidates : [])];
  const choices = new Map();
  for (const candidate of ranked) {
    if (candidate?.harness && !choices.has(candidate.harness)) choices.set(candidate.harness, candidate);
  }
  const agents = [...choices.values()];
  const previous = record.previous_agents ?? [];
  agents.sort((a, b) => Number(previous.includes(a.harness)) - Number(previous.includes(b.harness)));
  if (!route.ok || route.reply?.ok === false || !agents.length) return { error: route.ok && route.reply?.ok !== false
    ? 'Metaharness selected no harness for this alert' : reason('route', route.result, route.reply) };
  const tried = [];
  let last;
  for (const { harness: agent, model } of agents.slice(0, MAX_HARNESSES)) {
    const backgroundKey = record.attempt_id
      ? createHash('sha256').update(`${record.attempt_id}:${agent}`).digest('hex').slice(0, 32)
      : undefined;
    const reserved = backgroundKey ? `request-${backgroundKey}` : null;
    await checkpoint({ agent, job: reserved });
    const job = await harness(['dispatch', '--stdin', '--background'], JSON.stringify(dispatchRequest(record, agent, model, backgroundKey)));
    if (job.reply?.held === true && job.reply?.queued === true && typeof job.reply.job === 'string') {
      return { agent, job: job.reply.job, log: job.reply.log ?? null, state: 'queued', ...(tried.length ? { tried } : {}) };
    }
    if (!job.ok || job.reply?.ok === false || typeof job.reply?.job !== 'string') {
      if (reserved && (job.result.error || !job.reply)) {
        return { agent, job: reserved, state: 'unconfirmed' };
      }
      last = { agent, error: reason('dispatch', job.result, job.reply) };
    } else {
      const found = { agent, job: job.reply.job, log: job.reply.log || null };
      await checkpoint(found);
      // A background start only proves a process was created. A run refused by its provider or at
      // admission fails within the first seconds, so watch it through that window before calling it started.
      let watch;
      for (let waited = 0; ; waited += SETTLE_STEP_MS) {
        watch = await observeResponseJob(found.job, { run, env, result: false, node: record.execution_node });
        if (watch.terminal || waited >= settleMs) break;
        await delay(Math.min(SETTLE_STEP_MS, settleMs - waited));
      }
      if (!watch.terminal || watch.ok === true) return { ...found, state: watch.state, ...(tried.length ? { tried } : {}) };
      last = { ...found, error: watch.error };
    }
    tried.push({ agent: last.agent, error: last.error });
  }
  return { ...last, tried };
}

/**
 * @returns {Promise<object>} the updated record
 */
export async function runResponse(recordPath, { run = spawnSync, env = process.env, settleMs = SETTLE_MS,
  now = Date.now, resolveOwner = findOwner, resolvePressureWorkspace = pressureWorkspace } = {}) {
  const file = new PluginStateStore(recordPath, 'operator-alerts');
  const pending = file.read(null);
  if (!pending || pending.status !== 'dispatching' || (!pending.incident && typeof pending.task !== 'string')) {
    throw new Error('No pending alert response in this record');
  }
  let record;
  if (pending.incident && pressureEvent(pending.incident)) {
    const workspace = pending.pressure && await resolvePressureWorkspace(pending.workspace);
    if (!workspace) {
      return saveResponse(file, { ...pending, workspace: null, verified_owner: false, status: 'blocked',
        finished_at: new Date(now()).toISOString(), error: 'No registered System Monitor source checkout was verified for this episode' });
    }
    record = { ...pending, workspace, verified_owner: true, allow_verified_deploys: false,
      task: [
        'Diagnose the verified System Monitor pressure episode in the registered System Monitor workspace.',
        'Perform read-only diagnosis with the Total Recall CLI. Read current telemetry and historical samples for the affected node, identify the responsible service if possible, and verify whether pressure has cleared.',
        'The episode identifies an affected machine. It does not authorize code, data, service, or deployment changes.',
        JSON.stringify({ pressure: pending.pressure, incident_id: pending.incident.incidentId,
          source_context: pending.incident.sourceContext }),
        'Return the required structured result with observed evidence. Use resolved only when live telemetry confirms recovery. Use blocked to identify the service and authorization needed for an unresolved condition, or retry for transient missing evidence.',
      ].join('\n\n') };
  } else {
    const origin = pending.incident?.sourceContext?.origin;
    const verifiedOrigin = origin?.verified === true && origin.source === pending.incident.source;
    let owner;
    try { owner = verifiedOrigin && await resolveOwner(pending.incident, pending.repair_node); }
    catch { /* An unavailable registry cannot grant an owner. */ }
    if (!owner) {
      return saveResponse(file, { ...pending, workspace: null, verified_owner: false, status: 'blocked',
        finished_at: new Date(now()).toISOString(), error: verifiedOrigin
          ? 'No unique registered owner checkout was verified on an enrolled node.'
          : 'The alert origin could not be bound to the claimed repair source.' });
    }
    record = { ...pending, workspace: owner.workspace, execution_node: owner.node || null, owner_project: owner.name,
      owner_project_id: owner.projectId, verified_owner: true,
      task: buildTask(pending.incident, { owner: { ...owner, verified: true }, allowVerifiedDeploys: pending.allow_verified_deploys }) };
  }
  if (pending.previous_job) record.task += `\n\nPrevious response job: ${pending.previous_job}. Read its exact receipt and verify any prior effects before repeating work.`;
  const started = await start(record, { run, env, settleMs, checkpoint: async change => {
    record = { ...record, ...change };
    await file.writeInProcess(record);
  } });
  const at = new Date(now()).toISOString();
  const outcome = started.error
    ? { ...record, ...started, job: started.job ?? null, status: 'failed', failed_at: at }
    : { ...record, ...started, status: 'dispatched', dispatched_at: at };
  return saveResponse(file, outcome);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runResponse(process.argv[2]).then((r) => { process.exitCode = r.status === 'dispatched' ? 0 : 1; })
    .catch((error) => { console.error(error.message); process.exitCode = 1; });
}
