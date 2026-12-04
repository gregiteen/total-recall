/**
 * Detached runner for one alert response: asks Metaharness to choose a harness and start the
 * agent and records the exact job for the scheduled reconciler.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import os from 'node:os';
import { pathToFileURL } from 'node:url';
import { PluginStateStore } from './ssss-store.mjs';
import { buildTask, gitRoot, scheduledFailure, saveResponse } from './responder.mjs';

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
    agent, cwd: record.workspace || os.homedir(), prompt: record.task,
    ...(isRepairAlert(record) ? { role: 'repair' } : {}),
    // Alert responses are priority 1: Metaharness drains them ahead of every other queued job.
    priority: 'critical',
    permissions: { read: true, write: record.verified_owner === true && record.allow_verified_deploys === true }, maxTurns: record.max_turns,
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
  if (typeof reply?.error === 'string') return reply.error.slice(0, 300);
  if (typeof reply?.status?.result?.error === 'string') return reply.status.result.error.slice(0, 300);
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

export function observeResponseJob(job, { run = spawnSync, env = process.env, result = true } = {}) {
  const observed = harnessRunner(run, env, 5_000)(result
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
    failureKind: outcome?.failureKind, error: typeof outcome?.error === 'string' ? outcome.error.slice(0, 300)
      : reason('job', observed.result, reply) };
}

export function stopResponseJob(job, { run = spawnSync, env = process.env } = {}) {
  if (!/^[a-z0-9-]{1,120}$/.test(job)) return false;
  const { ok, reply } = harnessRunner(run, env, 5_000)(['cancel', job, '--json']);
  return ok && reply?.ok === true;
}

/** Reserve the exact job before launch so a dead runner can never hide a live job. */
async function start(record, { run, env, settleMs, checkpoint }) {
  const harness = harnessRunner(run, env);
  const cwd = record.workspace || os.homedir();
  const route = harness(['route', 'Investigate and repair the recorded operator alert', '--cwd', cwd,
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
    const job = harness(['dispatch', '--stdin', '--background'], JSON.stringify(dispatchRequest(record, agent, model, backgroundKey)));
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
        watch = observeResponseJob(found.job, { run, env, result: false });
        if (watch.terminal || waited >= settleMs) break;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.min(SETTLE_STEP_MS, settleMs - waited));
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
export async function runResponse(recordPath, { run = spawnSync, env = process.env, settleMs = SETTLE_MS, now = Date.now } = {}) {
  const file = new PluginStateStore(recordPath, 'operator-alerts');
  const pending = file.read(null);
  if (!pending || pending.status !== 'dispatching' || (!pending.incident && typeof pending.task !== 'string')) {
    throw new Error('No pending alert response in this record');
  }
  let record = pending;
  if (pending.incident) {
    const scheduled = scheduledFailure(pending.incident);
    let root = pending.source === 'meta-harness' ? null : gitRoot(pending.cwd);
    if (scheduled) {
      const binary = env.TOTAL_RECALL_BIN || 'total-recall';
      const script = binary.endsWith('.mjs');
      const result = run(script ? process.execPath : binary,
        [...(script ? [binary] : []), 'plugin', 'info', scheduled.id, '--json'],
        { env, encoding: 'utf8', timeout: STEP_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
      const plugin = result.status === 0 && lastJson(result.stdout);
      root = scheduled.id !== 'meta-harness' && plugin?.id === scheduled.id && plugin.valid === true && plugin.linked === true
        ? gitRoot(plugin.source?.ref) : null;
    }
    record = { ...pending, workspace: root || pending.workspace, verified_owner: Boolean(root),
      task: buildTask(pending.incident, { owner: { verified: Boolean(root) }, allowVerifiedDeploys: pending.allow_verified_deploys }) };
    if (pending.previous_job) record.task += `\n\nPrevious response job: ${pending.previous_job}. Read its exact receipt and verify any prior effects before repeating work.`;
  }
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
