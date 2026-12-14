import fs from 'node:fs';
import path from 'node:path';
import { configDir } from './paths.mjs';
import { runProcess } from './worker.mjs';
import { headCommit, runWorktreeGit } from './worktree.mjs';

export function validPlacementRepository(value) {
  if (typeof value !== 'string' || value.length > 2048) return false;
  const safePath = '(?:[A-Za-z0-9][A-Za-z0-9._-]*/)+[A-Za-z0-9][A-Za-z0-9._-]*';
  const host = '[A-Za-z0-9][A-Za-z0-9.-]*';
  return new RegExp(`^(?:https://${host}(?::[0-9]+)?/|ssh://git@${host}(?::[0-9]+)?/|git@${host}:)${safePath}/?$`).test(value);
}

export function placementRepository(cwd) {
  const origin = runWorktreeGit(cwd, ['config', '--local', '--get', 'remote.origin.url']);
  const repository = origin.status === 0 ? origin.stdout.trim() : null;
  return validPlacementRepository(repository) ? repository : null;
}

export function meshCheckoutPath(id) {
  if (!/^request-[a-f0-9]{32}$/.test(id || '')) return null;
  return path.join(configDir(), 'mesh-checkouts', id);
}

/** A not-yet-created managed checkout must measure its actual existing parent filesystem.
 * Only a validated managed checkout may use this pre-provisioning exception. */
export function meshCheckoutDiskPath(id, cwd) {
  const checkout = meshCheckoutPath(id);
  if (!checkout || cwd !== checkout) throw new Error('Invalid managed checkout disk path.');
  let parent = path.dirname(checkout);
  for (;;) {
    const stat = fs.lstatSync(parent, { throwIfNoEntry: false });
    if (stat) {
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Invalid managed checkout parent.');
      return parent;
    }
    const next = path.dirname(parent);
    if (next === parent) throw new Error('Managed checkout filesystem is unavailable.');
    parent = next;
  }
}

/** The peer performs Git setup after reserving capacity and before any planner or worker starts. */
export async function provisionMeshCheckout(id, { repository, revision }, { run = runProcess } = {}) {
  const checkout = meshCheckoutPath(id);
  if (!checkout || !validPlacementRepository(repository) || !/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(revision || '')) {
    throw new Error('Mesh checkout needs a supported Git origin and an exact commit.');
  }
  const root = path.dirname(checkout);
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  if (fs.lstatSync(root).isSymbolicLink() || fs.existsSync(checkout)) throw new Error('The managed checkout path is already in use.');
  const staging = fs.mkdtempSync(path.join(root, `.${id}-`));
  const protocols = (process.env.GIT_ALLOW_PROTOCOL ?? 'https:ssh').split(':').filter(value => ['https', 'ssh'].includes(value));
  const options = { env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_ALLOW_PROTOCOL: protocols.join(':') },
    timeoutMs: 120_000, maxBytes: 64 * 1024 };
  const git = (cwd, args) => run(process.env.TOTAL_RECALL_BIN || 'total-recall', ['git', ...args], { ...options, cwd });
  try {
    const clone = await git(staging, ['clone', '--no-checkout', '--no-recurse-submodules', '--template=', '--', repository, '.']);
    if (clone.exitCode !== 0 || clone.reason) throw new Error('The peer could not clone the Git origin with its configured access.');
    if (runWorktreeGit(staging, ['cat-file', '-e', `${revision}^{commit}`]).status !== 0) {
      const fetched = await git(staging, ['fetch', '--no-tags', '--no-recurse-submodules', 'origin', revision]);
      if (fetched.exitCode !== 0 || fetched.reason) throw new Error('The exact commit is unavailable from the Git origin.');
    }
    const detached = await git(staging, ['checkout', '--detach', revision]);
    if (detached.exitCode !== 0 || detached.reason || headCommit(staging) !== revision) {
      throw new Error('The peer could not verify the exact Git checkout.');
    }
    // The clone collects branch and tag pointers. Only the detached source is local work.
    const branch = runWorktreeGit(staging, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD']).stdout?.trim();
    if (branch?.startsWith('origin/')) {
      const removed = await git(staging, ['update-ref', '-d', `refs/heads/${branch.slice(7)}`]);
      if (removed.exitCode !== 0 || removed.reason) throw new Error('The peer could not isolate the detached checkout.');
    }
    fs.renameSync(staging, checkout);
    return checkout;
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}

/** Keep any checkout that carries a local branch, working-tree edits, or another worktree. */
export function discardUnusedMeshCheckout(id, expected) {
  const checkout = meshCheckoutPath(id);
  if (!checkout || checkout !== expected || !fs.lstatSync(checkout, { throwIfNoEntry: false })?.isDirectory()) return false;
  try {
    const refs = runWorktreeGit(checkout, ['for-each-ref', '--format=%(refname)', 'refs/heads']);
    const files = runWorktreeGit(checkout, ['status', '--porcelain']);
    const worktrees = runWorktreeGit(checkout, ['worktree', 'list', '--porcelain']);
    if (refs.status || files.status || worktrees.status || refs.stdout.trim() || files.stdout.trim() ||
        worktrees.stdout.trim().split('\n\n').length !== 1) return false;
    fs.rmSync(checkout, { recursive: true });
    return true;
  } catch {
    return false;
  }
}
