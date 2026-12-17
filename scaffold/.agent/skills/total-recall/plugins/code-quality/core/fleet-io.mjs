import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';
import { pathToFileURL } from 'node:url';
import { hostRoot } from './host.mjs';

const exec = promisify(execFile);

const native = file => import(pathToFileURL(path.join(hostRoot(), 'src/core', file)));

export async function qualityLog(message, meta, level = 'info') {
  const { logger } = await native('logger.mjs');
  logger.log('code-quality', level, message, meta);
}

export async function gateRunStore(directory) {
  const { PluginStateStore } = await native('plugin-state-store.mjs');
  return new PluginStateStore(path.join(directory, 'gate-runs.jsonl'), 'code-quality');
}

export async function cloudroomReleaseStore(directory) {
  const { PluginStateStore } = await native('plugin-state-store.mjs');
  return new PluginStateStore(path.join(directory, 'cloudroom-release-receipts.jsonl'), 'code-quality');
}

/** Run a fixed owning-plugin operation. Never carry stderr or raw peer data into status. */
export async function trCommand(args, { cwd, timeout = 20_000, input, environment } = {}) {
  const binary = process.env.TOTAL_RECALL_BIN || 'total-recall';
  const script = binary.endsWith('.mjs');
  let exitCode = 0;
  let failure = null;
  let stdout;
  try {
    const child = exec(script ? process.execPath : binary, [...(script ? [binary] : []), ...args],
      { cwd, timeout, killSignal: 'SIGTERM', maxBuffer: 8 * 1024 * 1024, encoding: 'utf8',
        ...(environment ? { env: { ...process.env, ...environment } } : {}) });
    if (input !== undefined) {
      child.child.stdin.on('error', () => {});
      child.child.stdin.end(input);
    }
    ({ stdout } = await child);
  } catch (error) {
    exitCode = Number.isInteger(error.code) ? error.code : 1;
    failure = error.killed ? 'timeout' : Number.isInteger(error.code) ? 'nonzero' : 'unavailable';
    stdout = error.stdout;
  }
  return { exitCode, failure, stdout: stdout || '' };
}

export async function trJson(args, options) {
  const { exitCode, failure, stdout } = await trCommand(args, options);
  let data;
  try { data = JSON.parse(stdout); } catch { data = null; }
  return { exitCode, failure, data };
}

export async function globalFleetStores() {
  const { globalBrainDirFor } = await native('brain-registry.mjs');
  const { PluginStateStore } = await native('plugin-state-store.mjs');
  const directory = path.join(globalBrainDirFor(), 'config', 'code-quality');
  return {
    worktrees: path.join(directory, 'worktrees'),
    repairGates: path.join(directory, 'repair-gates'),
    current: new PluginStateStore(path.join(directory, 'fleet.json'), 'code-quality'),
    events: new PluginStateStore(path.join(directory, 'fleet-events.jsonl'), 'code-quality'),
    repairQueue: new PluginStateStore(path.join(directory, 'repair-queue.json'), 'code-quality'),
    repairStore: id => new PluginStateStore(path.join(directory, 'repairs', `${id}.json`), 'code-quality'),
  };
}
