/** Isolated git checkouts for writing and verifying agents. Nothing here merges into the operator's branch. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { claimWorkspaces } from './workspace-ownership.mjs';
import { resolveScratchDir } from './paths.mjs';

const SECRET_FILE = /^(\.env(\..*)?|.*\.(pem|key|p12|pfx)|secrets\.enc|id_(rsa|ed25519|ecdsa)|credentials(\.json)?)$/i;
const git = (cwd, args, timeout = 30000, options) => {
  assertGitPointer(cwd, options);
  // A background read must not take the operator's index lock (git: GIT_OPTIONAL_LOCKS). Commands that write the index still lock it.
  return spawnSync('git', args, { cwd, encoding: 'utf8', timeout, maxBuffer: 64 * 1024 * 1024, input: options?.input,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' } });
};
export { git as runWorktreeGit };
function must(cwd, args, what, options) {
  const result = git(cwd, args, 30000, options);
  if (result.status !== 0) throw new Error(`${what} failed: ${String(result.stderr || result.error || '').trim().slice(0, 300)}`);
  return result.stdout.trim();
}
export const isGitRepo = cwd => git(cwd, ['rev-parse', '--is-inside-work-tree']).status === 0;
export const headCommit = cwd => must(cwd, ['rev-parse', 'HEAD'], 'Reading HEAD');
const COMPILED_SURFACES = new Set([
  '.cursorrules',
  '.cursor/rules/total-recall.mdc',
  'AGENTS.md',
  'CLAUDE.md',
  'GEMINI.md',
  'INSTRUCTIONS.md',
]);
export const isDirty = cwd => must(cwd, ['status', '--porcelain'], 'Checking the working tree').length > 0;
export function isDirtySource(cwd) {
  const out = must(cwd, ['status', '--porcelain'], 'Checking the working tree');
  if (!out) return false;
  return out.split('\n').some(line => {
    const file = line.slice(3).trim().replace(/^"|"$/g, '');
    return file && !COMPILED_SURFACES.has(file);
  });
}
export const diffBetween = (cwd, base, head) => must(cwd, ['diff', `${base}...${head}`], 'Reading the diff');

/** Checkouts this process created and has not removed, so termination can clean them up. */
const ACTIVE_WORKTREES = new Map();
const WORKTREE_REMOVAL = { recursive: true, force: true, maxRetries: 5 };

/** `branch` creates a new branch from `ref`. Without it, the checkout is detached at `ref` (read-only use). */
export function createWorktree(cwd, { branch, ref = 'HEAD', prefix = 'meta-harness-', existingBranch = false } = {}) {
  const directory = fs.mkdtempSync(path.join(resolveScratchDir(), prefix));
  let release;
  try { release = claimWorkspaces([cwd, directory]); }
  catch (error) {
    fs.rmSync(directory, WORKTREE_REMOVAL);
    throw error;
  }
  let registered = false;
  try {
    const args = branch ? existingBranch ? ['worktree', 'add', directory, branch] : ['worktree', 'add', '-b', branch, directory, ref] : ['worktree', 'add', '--detach', directory, ref];
    const result = git(cwd, args, 120000);
    if (result.status !== 0) {
      throw new Error(`Creating a worktree failed: ${String(result.stderr || result.error || '').trim().slice(0, 300)}`);
    }
    registered = true;
    ACTIVE_WORKTREES.set(directory, { cwd, branch: branch || null, base: headCommit(directory), release });
    seedMandatorySkills(cwd, directory);
    linkPrivatePlans(cwd, directory);
    return directory;
  } catch (error) {
    try {
      if (registered) removeWorktree(cwd, directory);
      else fs.rmSync(directory, WORKTREE_REMOVAL);
    } finally { release(); }
    throw error;
  }
}
/**
 * Plans in docs/projects are private and untracked in public repositories, so a checkout lacks them
 * and an agent would start a duplicate plan (A-116). Link the one real plan folder in; never commit it.
 */
const PLANS = 'docs/projects';
function linkPrivatePlans(cwd, directory) {
  const root = git(cwd, ['rev-parse', '--show-toplevel']).stdout.trim();
  const source = path.join(root, PLANS), target = path.join(directory, PLANS);
  if (!root || !fs.existsSync(source) || fs.existsSync(target)) return;
  if (git(cwd, ['ls-files', '--', PLANS]).stdout.trim()) return;
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.symlinkSync(source, target);
}
/**
 * An agent's own Total Recall preflight needs these two files at the repository root, and they are
 * usually gitignored, so a fresh checkout lacks them and every agent inside it would report itself blocked.
 */
const MANDATORY_SKILLS = ['.agent/skills/total-recall/SKILL.md', '.agent/skills/ssss/SKILL.md'];
function seedMandatorySkills(cwd, directory) {
  const root = git(cwd, ['rev-parse', '--show-toplevel']).stdout.trim();
  for (const file of MANDATORY_SKILLS) {
    const source = path.join(root, file), target = path.join(directory, file);
    if (fs.existsSync(source) && !fs.existsSync(target)) {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.copyFileSync(source, target);
    }
  }
}
/** Gates need dependencies. Link them only for the gate, after the agent has finished, so no agent can write through the link. */
export function linkDependencies(cwd, directory) {
  const modules = path.join(cwd, 'node_modules');
  if (fs.existsSync(modules) && !fs.existsSync(path.join(directory, 'node_modules'))) fs.symlinkSync(modules, path.join(directory, 'node_modules'));
  // The repository's gate configuration is usually gitignored too, and without it the gate could not run here.
  const root = git(cwd, ['rev-parse', '--show-toplevel']).stdout.trim();
  const quality = path.join(root, '.agent/skills/code-quality');
  const target = path.join(directory, '.agent/skills/code-quality');
  if (fs.existsSync(quality) && !fs.existsSync(target)) fs.cpSync(quality, target, { recursive: true, filter: source => !source.includes(`${path.sep}reports`) });
  // Copy gitignored frontend/dist into landing worktrees so dist-freshness gates do not reject clean commits.
  const frontendDist = path.join(root, 'frontend', 'dist');
  const targetDist = path.join(directory, 'frontend', 'dist');
  if (fs.existsSync(frontendDist) && !fs.existsSync(targetDist) && !git(cwd, ['ls-files', '--', 'frontend/dist']).stdout.trim()) {
    fs.cpSync(frontendDist, targetDist, { recursive: true });
  }
}
/**
 * Give an agent's checkout its own dependencies before it starts (A-109). A link would let an
 * agent's `npm install` write into the operator's tree, so the checkout gets a copy-on-write
 * clone of `node_modules` (macOS clonefile, Linux reflink: no extra disk), or, when the operator
 * has none, a frozen install from the lockfile. Returns what it did, for the attempt record.
 */
export function provideDependencies(cwd, directory, { run = spawnSync } = {}) {
  const release = claimWorkspaces([cwd, directory]);
  try { return provisionDependencies(cwd, directory, run); }
  finally { release(); }
}

function provisionDependencies(cwd, directory, run) {
  if (!fs.existsSync(path.join(directory, 'package.json'))) return { action: 'none', reason: 'no package.json' };
  const target = path.join(directory, 'node_modules');
  if (fs.existsSync(target)) return { action: 'present' };
  const modules = path.join(cwd, 'node_modules');
  if (fs.existsSync(modules)) {
    const args = process.platform === 'darwin' ? ['-c', '-R', modules, target] : ['-a', '--reflink=auto', modules, target];
    const copied = run('cp', args, { stdio: 'ignore' });
    if (copied.status === 0) return { action: 'cloned' };
  }
  const lock = [['package-lock.json', 'npm', ['ci', '--no-audit', '--no-fund']], ['pnpm-lock.yaml', 'pnpm', ['install', '--frozen-lockfile']], ['yarn.lock', 'yarn', ['install', '--frozen-lockfile']]]
    .find(([file]) => fs.existsSync(path.join(directory, file)));
  if (!lock) return { action: 'none', reason: 'no lockfile' };
  const installed = run(lock[1], lock[2], { cwd: directory, stdio: 'ignore', timeout: 600000 });
  return installed.status === 0 ? { action: 'installed', manager: lock[1] } : { action: 'failed', manager: lock[1] };
}

export const deleteBranch = (cwd, branch) => git(cwd, ['branch', '-D', branch]).status === 0;
export function removeWorktree(cwd, directory) {
  if (!directory) return;
  const claim = ACTIVE_WORKTREES.get(directory);
  // Inspect registration from the trusted source repository, never from an agent-modified checkout.
  // Git refusal (locked checkout, changed registration, etc.) must never become recursive deletion.
  const report = git(cwd, ['worktree', 'list', '--porcelain', '-z']);
  if (report.status !== 0) throw new Error('Cannot verify worktree registration before removal.');
  const trees = report.stdout.split('\0\0').map(record => record.split('\0').find(line => line.startsWith('worktree '))?.slice(9)).filter(Boolean);
  const canonical = value => { try { return fs.realpathSync(value); } catch { return path.resolve(value); } };
  const target = canonical(directory);
  if (!trees.slice(1).some(tree => canonical(tree) === target)) {
    if (!fs.existsSync(directory)) { ACTIVE_WORKTREES.delete(directory); claim?.release(); return; }
    throw new Error('Refusing to remove an unregistered or primary checkout.');
  }
  if (fs.lstatSync(directory).isSymbolicLink()) throw new Error('Refusing to remove a symlinked checkout.');
  const result = git(cwd, ['worktree', 'remove', '--force', directory], 60000);
  if (result.status !== 0) throw new Error(`Removing a worktree failed: ${String(result.stderr || result.error || '').trim().slice(0, 300)}`);
  // Git removed registration successfully; any residual directory belongs to this checkout only.
  fs.rmSync(directory, WORKTREE_REMOVAL);
  ACTIVE_WORKTREES.delete(directory);
  GIT_POINTERS.delete(path.resolve(directory));
  claim?.release();
}
/**
 * An agent user can write the checkout directory, so it can unlink or replace `<cwd>/.git` even though it
 * cannot write inside it. Record it before such a run; commitAll verifies it before root runs git there,
 * because a planted hook or config (core.hooksPath, core.fsmonitor, filter drivers) would run as root.
 */
const GIT_POINTERS = new Map();
const gitPointerPath = directory => path.join(path.resolve(directory), '.git');
/** Filesystem-only inventory: never enter git metadata or follow workspace symlinks. */
export function gitMetadataEntries(directory) {
  const pending = [path.resolve(directory)], found = [];
  while (pending.length) {
    const cwd = pending.pop();
    const entries = fs.readdirSync(cwd, { withFileTypes: true });
    const dot = entries.find(entry => entry.name === '.git');
    if (dot) found.push({ cwd, metadata: path.join(cwd, '.git'), symlink: dot.isSymbolicLink() });
    const bare = entries.some(entry => entry.name === 'HEAD' && entry.isFile()) &&
      ['objects', 'refs'].every(name => entries.some(entry => entry.name === name && entry.isDirectory()));
    if (bare) { found.push({ cwd, metadata: cwd, symlink: false }); continue; }
    for (const entry of entries) if (entry.name !== '.git' && entry.isDirectory()) pending.push(path.join(cwd, entry.name));
  }
  return found;
}

function snapshotGitPath(dot, lstat) {
  let stat;
  try { stat = lstat(dot); } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return { type: 'missing' };
  }
  if (stat.isSymbolicLink()) throw new Error(`${dot} is a symlink, so it cannot be protected from the agent user.`);
  if (!stat.isDirectory() && !stat.isFile()) throw new Error(`${dot} is not a git directory or pointer file.`);
  return { type: stat.isDirectory() ? 'directory' : 'file', ino: stat.ino, dev: stat.dev,
    ...(stat.isFile() ? { content: fs.readFileSync(dot) } : {}) };
}
export function recordGitPointer(directory, { lstat = fs.lstatSync, protect = [] } = {}) {
  // A second attempt cannot bless metadata that a previous agent already replaced.
  assertGitPointer(directory, { lstat });
  const dot = gitPointerPath(directory);
  const paths = [...new Set([dot, ...protect.map(item => path.resolve(item))])];
  const snapshots = new Map(paths.map(item => [item, snapshotGitPath(item, lstat)]));
  const pointer = snapshots.get(dot);
  GIT_POINTERS.set(path.resolve(directory), { snapshots, entries: new Set(gitMetadataEntries(directory).map(entry => entry.metadata)) });
  return pointer;
}
/** The reason the checkout's `.git` is no longer what was recorded, or null. Directories never recorded are not checked. */
export function gitPointerProblem(directory = process.cwd(), { lstat = fs.lstatSync } = {}) {
  const recorded = GIT_POINTERS.get(path.resolve(directory));
  if (!recorded) return null;
  const { snapshots, entries } = recorded;
  for (const [dot, expected] of snapshots) {
    const problem = gitPathProblem(dot, expected, lstat);
    if (problem) return problem;
    // lstat on the final component alone would follow an agent-replaced ancestor symlink.
    const relative = path.relative(path.resolve(directory), dot);
    if (relative && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)) {
      for (let parent = path.dirname(dot); parent !== path.resolve(directory); parent = path.dirname(parent)) {
        if (lstat(parent).isSymbolicLink()) return `${parent} is now a symlink`;
      }
    }
  }
  // Root git may inspect embedded repos/submodules. Metadata created during the run is untrusted too.
  try {
    for (const entry of gitMetadataEntries(directory)) if (!entries.has(entry.metadata)) return `${entry.metadata} was created`;
  } catch (error) { return `Cannot inspect git metadata in ${directory}: ${error.message}`; }
  return null;
}
function gitPathProblem(dot, expected, lstat) {
  let stat;
  try { stat = lstat(dot); } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return expected.type === 'missing' ? null : `${dot} was removed`;
  }
  if (expected.type === 'missing') return `${dot} was created`;
  if (stat.isSymbolicLink()) return `${dot} is now a symlink`;
  if (stat.uid !== 0) return `${dot} is not owned by root (uid ${stat.uid})`;
  if (stat.ino !== expected.ino || stat.dev !== expected.dev) return `${dot} was replaced`;
  if (expected.type === 'directory') return stat.isDirectory() ? null : `${dot} was replaced`;
  if (!stat.isFile()) return `${dot} was replaced`;
  return fs.readFileSync(dot).equals(expected.content) ? null : `${dot} changed`;
}
function assertGitPointer(directory, options) {
  const problem = gitPointerProblem(directory, options);
  if (problem) throw new Error(`Refusing to run git as root: ${problem} during an agent-user run.`);
}
/** Commit whatever the agent left. Returns the commit, or null when it changed nothing. */
export function commitAll(directory, message, { lstat = fs.lstatSync } = {}) {
  assertGitPointer(directory, { lstat });
  const run = args => git(directory, args, 30000, { lstat });
  const require = (args, what) => must(directory, args, what, { lstat });
  // Stage everything git does not ignore. Naming node_modules in the pathspec fails when it is
  // ignored (A-114), so it is unstaged afterwards instead, for repositories that do not ignore it.
  require(['add', '-A'], 'Staging agent changes');
  run(['rm', '-r', '--cached', '-q', '--ignore-unmatch', '--', 'node_modules']);
  // The linked private plan folder (A-116) is the operator's, never part of the agent's commit.
  try { if (fs.lstatSync(path.join(directory, PLANS)).isSymbolicLink()) run(['rm', '-r', '--cached', '-q', '--ignore-unmatch', '--', PLANS]); } catch { /* no link */ }
  // Seeded skills are scaffolding, not the agent's work. A repository that tracks them keeps normal history.
  for (const file of MANDATORY_SKILLS) if (run(['cat-file', '-e', `HEAD:${file}`]).status !== 0) run(['rm', '--cached', '-q', '--ignore-unmatch', '--', file]);
  if (run(['diff', '--cached', '--quiet']).status === 0) return null;
  const staged = run(['diff', '--cached', '--name-only']).stdout.split('\n').filter(Boolean);
  const secret = staged.filter(file => SECRET_FILE.test(path.basename(file)));
  if (secret.length) throw new Error(`Refusing to commit files that look like credentials: ${secret.join(', ')}`);
  require(['commit', '-m', message], 'Committing agent changes');
  return require(['rev-parse', 'HEAD'], 'Reading HEAD');
}
/** Remove owned checkouts. Cancellation keeps branches that contain work. */
export function removeActiveWorktrees({ preserveChanges = false } = {}) {
  const saved = [];
  for (const [directory, { cwd, branch, base }] of [...ACTIVE_WORKTREES]) {
    let wip = null;
    if (preserveChanges && branch) {
      try { wip = commitAll(directory, 'meta-harness: unfinished work from a cancelled job'); }
      catch (error) {
        // Do not destroy edits if the WIP commit fails (for example, a credential file).
        saved.push({ branch, directory, error: error.message });
        continue;
      }
      if (wip || headCommit(directory) !== base) saved.push({ branch, wip, commit: headCommit(directory) });
    }
    removeWorktree(cwd, directory);
    if (branch && (!preserveChanges || !saved.some(item => item.branch === branch))) deleteBranch(cwd, branch);
  }
  return saved;
}

/**
 * Scan scratch dir for abandoned `meta-harness-*` temporary worktrees not owned by any live process,
 * remove them cleanly via git worktree remove --force (and prune stale worktree metadata), and return a summary.
 */
export function pruneAbandonedWorktrees({ scratchDir = resolveScratchDir(), dryRun = false, activeDirs = new Set() } = {}) {
  const removed = [];
  const skipped = [];
  const errors = [];
  const reposToPrune = new Set();
  let entries = [];
  try { entries = fs.readdirSync(scratchDir, { withFileTypes: true }); }
  catch (error) {
    if (error.code === 'ENOENT') return { ok: true, removed, skipped, errors };
    return { ok: false, removed, skipped, errors: [{ path: scratchDir, error: error.message }] };
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith('meta-harness-')) continue;
    const directory = path.join(scratchDir, entry.name);
    if (ACTIVE_WORKTREES.has(directory) || activeDirs.has(directory)) {
      skipped.push({ path: directory, reason: 'active' });
      continue;
    }
    let ownerRepo = null;
    try {
      const dotGit = path.join(directory, '.git');
      if (fs.existsSync(dotGit) && fs.statSync(dotGit).isFile()) {
        const content = fs.readFileSync(dotGit, 'utf8');
        const match = /^gitdir:\s*(.+)$/m.exec(content);
        if (match) {
          const gitDir = path.resolve(directory, match[1].trim());
          const worktreesIdx = gitDir.lastIndexOf(`${path.sep}.git${path.sep}worktrees${path.sep}`);
          if (worktreesIdx > 0) ownerRepo = gitDir.slice(0, worktreesIdx);
        }
      }
    } catch { /* best-effort owner detection */ }
    // Only a git worktree is ours to remove. Other `meta-harness-*` temp dirs (test roots, prompt
    // dirs, index/release/doc trees, SSSS gate scratch) share the prefix and may belong to a live
    // process; never delete them here.
    if (!ownerRepo) {
      skipped.push({ path: directory, reason: 'not-a-worktree' });
      continue;
    }
    if (dryRun) {
      removed.push({ path: directory, repo: ownerRepo, dryRun: true });
      continue;
    }
    try {
      if (ownerRepo && fs.existsSync(ownerRepo)) {
        git(ownerRepo, ['worktree', 'remove', '--force', directory], 60000);
        reposToPrune.add(ownerRepo);
      }
      if (fs.existsSync(directory)) {
        fs.rmSync(directory, WORKTREE_REMOVAL);
      }
      removed.push({ path: directory, repo: ownerRepo });
    } catch (error) {
      errors.push({ path: directory, repo: ownerRepo, error: error.message });
    }
  }
  if (!dryRun) {
    for (const repo of reposToPrune) {
      try { git(repo, ['worktree', 'prune'], 30000); } catch { /* best-effort */ }
    }
  }
  return { ok: errors.length === 0, removed, skipped, errors };
}
