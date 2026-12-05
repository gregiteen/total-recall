import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { configDir } from './paths.mjs';

const claimsDir = () => path.join(configDir(), 'workspace-ownership');
const recordName = /^(claim|removal)-(\d+)-[a-f0-9-]{36}\.json$/;
const legacyClaimName = /^(\d+)-[a-f0-9-]{36}\.json$/;
const overlaps = (a, b) => within(a, b) || within(b, a);
const within = (candidate, root) => candidate === root ||
  candidate.startsWith(root.endsWith(path.sep) ? root : root + path.sep);

// These files are host-local interprocess locks. Rename publishes a complete record.
function publish(kind, paths, directory) {
  const file = path.join(directory, `${kind}-${process.pid}-${randomUUID()}.json`);
  const pending = file + '.pending';
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  try {
    fs.writeFileSync(pending, JSON.stringify(paths), { flag: 'wx', mode: 0o600 });
    fs.renameSync(pending, file);
  } finally {
    fs.rmSync(pending, { force: true });
  }
  return () => fs.rmSync(file, { force: true });
}

function isProcessAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code === 'ESRCH') return false;
    if (error.code === 'EPERM') return true;
    throw error;
  }
}

function livePaths(directory, kind, isAlive) {
  let names;
  try { names = fs.readdirSync(directory); }
  catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  const workspaces = new Set();
  for (const name of names) {
    const record = recordName.exec(name);
    const legacy = kind === 'claim' ? legacyClaimName.exec(name) : null;
    const pid = Number(record?.[1] === kind ? record[2] : legacy?.[1]);
    if (!Number.isSafeInteger(pid) || pid < 1 || !isAlive(pid)) continue;
    let contents;
    try { contents = fs.readFileSync(path.join(directory, name), 'utf8'); }
    catch (error) {
      if (error.code === 'ENOENT') continue;
      throw error;
    }
    const paths = JSON.parse(contents);
    if (!Array.isArray(paths) || !paths.length || paths.some(item => typeof item !== 'string' || !path.isAbsolute(item))) {
      throw new Error('Invalid live workspace ownership record');
    }
    for (const workspace of paths) workspaces.add(workspace);
  }
  return [...workspaces].sort();
}

export function workspaceOwnership({ directory = claimsDir(), isAlive = isProcessAlive } = {}) {
  return { ok: true, version: 1, workspaces: livePaths(directory, 'claim', isAlive) };
}

// System Monitor publishes its intent before its final ownership check.
export function beginWorkspaceRemoval(workspace, directory = claimsDir()) {
  return publish('removal', [fs.realpathSync(workspace)], directory);
}

export function claimWorkspaces(workspaces, directory = claimsDir(), { timeoutMs = 5_000 } = {}) {
  const paths = [...new Set(workspaces.map(workspace => fs.realpathSync(workspace)))];
  if (!paths.length) throw new Error('Workspace ownership requires at least one path');
  const release = publish('claim', paths, directory);
  try {
    // Worktree setup is synchronous. Wait only for intersecting live removal intents.
    const signal = new Int32Array(new SharedArrayBuffer(4));
    const deadline = performance.now() + timeoutMs;
    while (livePaths(directory, 'removal', isProcessAlive).some(candidate => paths.some(workspace => overlaps(workspace, candidate)))) {
      const remaining = deadline - performance.now();
      if (remaining <= 0) throw new Error('Timed out waiting for managed workspace cleanup.');
      Atomics.wait(signal, 0, 0, Math.min(100, remaining));
    }
    // Cleanup may have won the race and removed a workspace before the claim became visible.
    for (const workspace of paths) fs.statSync(workspace);
    return release;
  } catch (error) {
    release();
    throw error;
  }
}
