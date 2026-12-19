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
      const dir = path.dirname(target);
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      try {
        const mode = fs.statSync(dir).mode & 0o777;
        if ((mode & 0o077) !== 0) fs.chmodSync(dir, mode & 0o700);
      } catch { /* ignore if unsupported */ }
      write(target);
      try { fs.chmodSync(target, 0o600); } catch { /* ignore if unsupported */ }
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

const projectManagerPath = (root, session, home) => path.join(stateDir(home), `project-manager-${rootKey(root)}-${crypto.createHash('sha256').update(String(session)).digest('hex').slice(0, 16)}.stamp`);

/** Marks that this session used Project Manager for `root` (status, plan, log, verify, ...). */
export function touchProjectManager(root, session, { now = Date.now(), home = os.homedir() } = {}) {
  if (!session) return;
  writeStamp(projectManagerPath(root, session, home), now);
}

/** True when this session has used Project Manager for `root`. */
export function sessionUsedProjectManager(root, session, { home = os.homedir() } = {}) {
  if (!session) return false;
  return readStamp(projectManagerPath(root, session, home)) > 0;
}

const projectDocsPath = (root, session, home) => path.join(stateDir(home), `project-docs-${rootKey(root)}-${crypto.createHash('sha256').update(String(session)).digest('hex').slice(0, 16)}.stamp`);

/** The session has read one of this repository's Project Manager documents. */
export function touchProjectDocs(root, session, { now = Date.now(), home = os.homedir() } = {}) {
  if (!session) return;
  writeStamp(projectDocsPath(root, session, home), now);
}

/** True when this session has read at least one Project Manager document for `root`. */
export function sessionReadProjectDocs(root, session, { home = os.homedir() } = {}) {
  if (!session) return false;
  return readStamp(projectDocsPath(root, session, home)) > 0;
}
