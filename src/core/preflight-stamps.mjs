/** Lightweight preflight bookkeeping used by read-only CLI commands. */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * The nearest agent or Git worktree root, with symlinks resolved. A checkout
 * without its own skills still keeps its own receipt.
 */
export function findRoot(cwd = process.cwd()) {
  const resolve = (p) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
  const start = resolve(cwd);
  const home = resolve(os.homedir());
  const skills = resolve(path.join(home, '.agent', 'skills'));
  if (start === skills || start.startsWith(skills + path.sep)) return home;
  let dir = start;
  for (let i = 0; i < 40; i += 1) {
    if (fs.existsSync(path.join(dir, '.agent')) || fs.existsSync(path.join(dir, '.git'))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return start;
}

export const rootKey = (root) => crypto.createHash('sha256').update(root).digest('hex').slice(0, 16);
export const stateDir = (home) => path.join(home, '.agent', 'tr-preflight');

/**
 * Stamps and the decision log are bookkeeping: they never decide anything, so a write that
 * fails must never reach the gate, which denies on any error. A hook can run inside a
 * harness's sandbox that refuses writes to the home folder, so they fall back to the temp
 * folder, and readers look in both.
 */
export const fallbackFile = (file) => {
  const owner = crypto.createHash('sha256').update(path.dirname(file)).digest('hex').slice(0, 12);
  return path.join(os.tmpdir(), `tr-preflight-${owner}`, path.basename(file));
};

/** @returns {string|null} where it was written, or null when nowhere would take it */
export function writeBookkeeping(file, write) {
  for (const target of [file, fallbackFile(file)]) {
    try {
      fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
      write(target);
      return target;
    } catch { /* try the next place */ }
  }
  return null;
}

export const writeStamp = (file, now) => writeBookkeeping(file, (target) => fs.writeFileSync(target, String(now), { mode: 0o600 }));

export function readStamp(file) {
  let latest = 0;
  for (const target of [file, fallbackFile(file)]) {
    try { latest = Math.max(latest, Number(fs.readFileSync(target, 'utf8')) || 0); } catch { /* not written here */ }
  }
  return latest;
}

export const consultPath = (root, home = os.homedir()) => path.join(stateDir(home), `consult-${rootKey(root)}.stamp`);

/** Marks that Total Recall was consulted just now; read by the repository-sweep policy. */
export function touchConsult(root, { now = Date.now(), home = os.homedir() } = {}) {
  writeStamp(consultPath(root, home), now);
}

export function lastConsultMs(root, { home = os.homedir() } = {}) {
  return readStamp(consultPath(root, home));
}
