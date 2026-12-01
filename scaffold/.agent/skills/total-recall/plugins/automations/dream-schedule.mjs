import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';
import { FileLeaseStore } from '@gregiteen/ssss-cli/leases';
import { minuteSlot } from './scheduler.mjs';

const CYCLE_SLICE_MS = 420_000;
const BRAIN_TIMEOUT_MS = 90_000;
const GLOBAL_BRAIN_TIMEOUT_MS = 240_000;
const OUTPUT_LIMIT = 256 * 1024;
const CYCLE_VERSION = 2;
const workerFile = fileURLToPath(import.meta.url);

function runBrain(brain, packageRoot, timeoutMs) {
  return new Promise(resolve => {
    const child = spawn(process.execPath, [workerFile, '--brain-worker'], {
      detached: process.platform !== 'win32', stdio: ['pipe', 'pipe', 'ignore'],
    });
    let output = '';
    let stopped = null;
    const stop = reason => {
      stopped ||= reason;
      try { if (process.platform === 'win32') child.kill('SIGKILL'); else process.kill(-child.pid, 'SIGKILL'); } catch { /* already stopped */ }
    };
    const timer = setTimeout(() => stop('Brain Dream timed out'), timeoutMs);
    child.stdout.setEncoding('utf8').on('data', chunk => {
      if (output.length + chunk.length > OUTPUT_LIMIT) stop('Brain Dream output exceeded limit');
      else output += chunk;
    });
    child.stdin.on('error', () => {});
    child.on('error', error => { stopped = error.message; });
    child.on('close', () => {
      clearTimeout(timer);
      if (stopped) { resolve({ ok: false, error: stopped }); return; }
      try { resolve(JSON.parse(output.trim().split('\n').at(-1))); }
      catch { resolve({ ok: false, error: 'Brain Dream returned no valid outcome' }); }
    });
    child.stdin.end(JSON.stringify({ brain, packageRoot }));
  });
}

/** Advance a saved local cycle. Each brain is checkpointed and given two attempts. */
export async function advanceDreamCycle({ targets, store, run, clock = Date.now, timeoutFor = () => BRAIN_TIMEOUT_MS }) {
  const started = clock();
  const day = minuteSlot(new Date(started)).slice(0, 10);
  const saved = store.read(null);
  if (saved?.completedOn === day) return { ok: true, status: 'idle' };
  const records = saved && !saved.completedOn ? saved.records : {};
  if (saved && !saved.completedOn && saved.version !== CYCLE_VERSION) {
    for (const [brainDir, record] of Object.entries(records)) if (!record.ok) delete records[brainDir];
  }
  const pending = () => targets.filter(brain => !records[brain.brainDir]?.ok && (records[brain.brainDir]?.attempts || 0) < 2);
  for (const brain of pending().sort((a, b) => (records[a.brainDir]?.attempts || 0) - (records[b.brainDir]?.attempts || 0))) {
    const timeoutMs = timeoutFor(brain);
    if (clock() - started + timeoutMs > CYCLE_SLICE_MS) break;
    const result = await run(brain, timeoutMs);
    records[brain.brainDir] = {
      ok: result?.ok === true, attempts: (records[brain.brainDir]?.attempts || 0) + 1,
      ...(result?.ok === true ? {} : { error: String(result?.error || 'Brain Dream failed').slice(0, 300) }),
    };
    store.write({ version: CYCLE_VERSION, records });
  }
  const remaining = pending().length;
  const failed = targets.filter(brain => records[brain.brainDir]?.ok === false && records[brain.brainDir].attempts === 2)
    .map(brain => ({ brain: brain.root, error: records[brain.brainDir].error }));
  const progress = { total: targets.length, remaining, succeeded: targets.length - remaining - failed.length, failed };
  if (remaining) return { ok: true, status: 'in-progress', ...progress };
  store.write({ version: CYCLE_VERSION, records, completedOn: day });
  return { ok: failed.length === 0, status: failed.length ? 'failed' : 'success', ...progress };
}

export async function runScheduledDream(packageRoot) {
  if (!packageRoot) throw new Error('Scheduled Dream requires the Total Recall host');
  const load = file => import(pathToFileURL(path.join(packageRoot, 'src', file)).href);
  const [{ discoverDreamBrains }, { PluginStateStore }, { getGlobalBrainDir }] = await Promise.all([
    load('cli/dream.mjs'), load('core/plugin-state-store.mjs'), load('cli/agent-dir.mjs'),
  ]);
  const targets = discoverDreamBrains();
  const stateDir = path.join(getGlobalBrainDir(), 'plugin-state', 'automations');
  const store = new PluginStateStore(path.join(stateDir, 'scheduled-dream.json'), 'automations');
  const leases = new FileLeaseStore(path.join(stateDir, 'dream-leases'));
  const lease = await leases.acquire({ workspace_id: 'local', target: 'dream', principal_id: 'automations', operation_id: 'scheduled-dream' }, 600_000);
  try {
    return await advanceDreamCycle({ targets, store, run: (brain, timeoutMs) => runBrain(brain, packageRoot, timeoutMs),
      timeoutFor: brain => brain === targets[0] ? GLOBAL_BRAIN_TIMEOUT_MS : BRAIN_TIMEOUT_MS });
  }
  finally { await leases.release(lease); }
}

if (process.argv[1] === workerFile && process.argv[2] === '--brain-worker') {
  let input = '';
  for await (const chunk of process.stdin) {
    input += chunk;
    if (input.length > OUTPUT_LIMIT) throw new Error('Brain request exceeds limit');
  }
  const { brain, packageRoot } = JSON.parse(input);
  let result;
  try {
    const { runDreamCycle } = await import(pathToFileURL(path.join(packageRoot, 'src/core/dream.mjs')).href);
    const outcome = await runDreamCycle({ ...brain, scheduled: true });
    result = outcome?.status === 'success' ? { ok: true } : { ok: false, error: outcome?.errors?.join('; ') };
  } catch (error) {
    result = { ok: false, error: error.message };
  }
  await new Promise(resolve => process.stdout.write(`${JSON.stringify(result)}\n`, resolve));
  process.exit(result.ok ? 0 : 1);
}
