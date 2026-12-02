/**
 * Detached runner for one alert response: asks Metaharness to choose a harness and start the
 * agent, confirms the job survived its start, then records the job or the failure. Started by responder.mjs with the record file as its only argument.
 */
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { PluginStateStore } from './ssss-store.mjs';
import { buildTask, gitRoot, scheduledFailure, RESPONDER_SOURCE } from './responder.mjs';

const STEP_TIMEOUT_MS = 120_000;
const SETTLE_MS = 45_000;
const SETTLE_STEP_MS = 5_000;
const MAX_HARNESSES = 3;
const FINISHED = new Set(['failed', 'cancelled', 'completed', 'succeeded', 'done']);

/** Metaharness owns the choice of harness and the run. The task goes in on stdin, never on a command line. */
export function dispatchRequest(record, agent) {
  return {
    agent, cwd: record.workspace || os.homedir(), prompt: record.task,
    permissions: { read: true, write: record.verified_owner ?? true }, maxTurns: record.max_turns,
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

/** Choose a harness, start the agent in the background, and confirm the job survives its start. */
function start(record, { run, env, settleMs }) {
  const binary = env.TOTAL_RECALL_BIN || 'total-recall';
  const script = binary.endsWith('.mjs');
  const harness = (args, input) => {
    const result = run(script ? process.execPath : binary, [...(script ? [binary] : []), 'meta-harness', ...args], {
      env, input, encoding: 'utf8', timeout: STEP_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024, stdio: ['pipe', 'pipe', 'pipe'],
    });
    return { result, reply: lastJson(result.stdout), ok: !result.error && result.status === 0 };
  };
  const cwd = record.workspace || os.homedir();
  const route = harness(['route', 'Investigate and repair the recorded operator alert', '--cwd', cwd, '--json']);
  // Metaharness ranks the harnesses it may use; the next one is tried when a run dies at its start.
  const ranked = [route.reply?.selected, ...(Array.isArray(route.reply?.candidates) ? route.reply.candidates.map((c) => c?.harness) : [])];
  const agents = [...new Set(ranked.filter((name) => typeof name === 'string' && name))].slice(0, MAX_HARNESSES);
  if (!route.ok || !agents.length) return { error: route.ok ? 'Metaharness selected no harness for this alert' : reason('route', route.result, route.reply) };
  const tried = [];
  let last;
  for (const agent of agents) {
    const job = harness(['dispatch', '--stdin', '--background'], JSON.stringify(dispatchRequest(record, agent)));
    if (!job.ok || job.reply?.ok === false || typeof job.reply?.job !== 'string') {
      last = { agent, error: reason('dispatch', job.result, job.reply) };
    } else {
      // A background start only proves a process was created. A run refused by its provider or at
      // admission fails within the first seconds, so watch it through that window before calling it started.
      let state = 'unknown', watch = null;
      for (let waited = 0; ; waited += SETTLE_STEP_MS) {
        watch = harness(['watch', job.reply.job, '--tail', '1']);
        state = typeof watch.reply?.status?.state === 'string' ? watch.reply.status.state : 'unknown';
        if (FINISHED.has(state) || waited >= settleMs) break;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.min(SETTLE_STEP_MS, settleMs - waited));
      }
      const found = { agent, job: job.reply.job, log: job.reply.log || null };
      if (state !== 'failed' && state !== 'cancelled') return { ...found, state, ...(tried.length ? { tried } : {}) };
      last = { ...found, error: reason('agent', watch.result, watch.reply) };
    }
    tried.push({ agent: last.agent, error: last.error });
  }
  return { ...last, tried };
}

/**
 * @returns {Promise<object>} the updated record
 */
export async function runResponse(recordPath, { run = spawnSync, env = process.env, notify = null, settleMs = SETTLE_MS } = {}) {
  const file = new PluginStateStore(recordPath, 'operator-alerts');
  const pending = file.read(null);
  if (!pending || pending.status !== 'dispatching' || (!pending.incident && typeof pending.task !== 'string')) {
    throw new Error('No pending alert response in this record');
  }
  let record = pending;
  if (pending.incident) {
    const scheduled = scheduledFailure(pending.incident);
    let root = gitRoot(pending.cwd);
    if (scheduled) {
      const binary = env.TOTAL_RECALL_BIN || 'total-recall';
      const script = binary.endsWith('.mjs');
      const result = run(script ? process.execPath : binary,
        [...(script ? [binary] : []), 'plugin', 'info', scheduled.id, '--json'],
        { env, encoding: 'utf8', timeout: STEP_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
      const plugin = result.status === 0 && lastJson(result.stdout);
      root = plugin?.id === scheduled.id && plugin.valid === true && plugin.linked === true
        ? gitRoot(plugin.source?.ref) : null;
    }
    record = { ...pending, workspace: root || pending.workspace, verified_owner: Boolean(root),
      task: buildTask(pending.incident, { owner: { verified: Boolean(root) }, allowVerifiedDeploys: pending.allow_verified_deploys }) };
  }
  const started = start(record, { run, env, settleMs });
  const at = new Date().toISOString();
  const { task, incident, ...summary } = record;
  const outcome = started.error
    ? { ...summary, ...started, status: 'failed', failed_at: at }
    : { ...summary, ...started, status: 'dispatched', dispatched_at: at };
  file.write({ ...outcome, task });
  new PluginStateStore(path.join(path.dirname(path.dirname(recordPath)), 'responder.jsonl'), 'operator-alerts').append(outcome);
  if (started.error && !record.decision_reply) {
    const send = notify || (await import('./notify-core.mjs')).sendNotification;
    await send({
      title: `No agent started for: ${record.title}`.slice(0, 120),
      message: `${outcome.error}. This alert needs you. Details: total-recall alerts responder log`,
      eventId: `alert-responder-failed-${record.key.slice(0, 16)}-${at.slice(0, 10)}`,
      source: RESPONDER_SOURCE, respond: false,
    });
  }
  return outcome;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runResponse(process.argv[2]).then((r) => { process.exitCode = r.status === 'dispatched' ? 0 : 1; })
    .catch((error) => { console.error(error.message); process.exitCode = 1; });
}
