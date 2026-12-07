import { spawnSync } from 'node:child_process';
import { lstatSync, readdirSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { gitText } from './_support.mjs';

export const HOUR_MS = 60 * 60 * 1000;
const OID = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const REPO_ENV = [
  'GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE', 'GIT_PREFIX',
  'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_SHALLOW_FILE',
  'GIT_NAMESPACE', 'GIT_QUARANTINE_PATH', 'GIT_REPLACE_REF_BASE',
];

export function checkoutContext(ctx, directory) {
  const env = { ...ctx.env, LC_ALL: 'C', GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0',
    GIT_NO_REPLACE_OBJECTS: '1', GIT_GRAFT_FILE: '/dev/null' };
  for (const key of REPO_ENV) delete env[key];
  const rootContext = ctx.rootContext ?? ctx;
  return { ...ctx, cwd: directory, env, rootContext,
    git: (args, options) => rootContext.git(['-C', directory, ...args], { env, timeout: 20000, ...options }) };
}

export function parseLinkedWorktrees(text) {
  return text.split('\0\0').filter(Boolean).map(record => {
    const fields = Object.fromEntries(record.split('\0').filter(Boolean).map(row => {
      const space = row.indexOf(' ');
      return space === -1 ? [row, true] : [row.slice(0, space), row.slice(space + 1)];
    }));
    if (typeof fields.worktree !== 'string' || !path.isAbsolute(fields.worktree)) throw new Error('Git worktree list returned an invalid path');
    const branchRef = typeof fields.branch === 'string' && fields.branch.startsWith('refs/heads/') ? fields.branch : null;
    return { path: fields.worktree, head: typeof fields.HEAD === 'string' && OID.test(fields.HEAD) ? fields.HEAD : null,
      branch: branchRef?.slice('refs/heads/'.length) ?? null, branchRef, locked: Boolean(fields.locked),
      prunable: Boolean(fields.prunable) };
  });
}

export function listWorktrees(local) {
  return parseLinkedWorktrees(gitText(local, ['worktree', 'list', '--porcelain', '-z']));
}

function canonical(file) {
  try { return realpathSync(file); } catch { return file; }
}

function comparable(file) {
  const resolved = file.replace(/^\/private(?=\/(?:var|tmp)\/)/, '');
  return process.platform === 'darwin' ? resolved.toLowerCase() : resolved;
}

export function within(parent, child) {
  const base = comparable(parent);
  const target = comparable(child);
  return target === base || target.startsWith(base + path.sep);
}

/** Capture paths only for matching. Process arguments may contain credentials. */
export function processSnapshot({ openFiles = false } = {}) {
  const options = { encoding: 'utf8', timeout: 15000, maxBuffer: 16 * 1024 * 1024 };
  const ps = spawnSync('ps', ['-ww', '-axo', 'pid=,command='], options);
  if (ps.status !== 0) return null;
  const own = new Set([process.pid, process.ppid]);
  const commands = ps.stdout.split('\n').flatMap(line => {
    const row = /^\s*(\d+)\s+(.*)$/.exec(line);
    return row && !own.has(Number(row[1])) ? [comparable(row[2])] : [];
  });
  let workingDirectories;
  if (process.platform === 'linux') {
    workingDirectories = [];
    try {
      for (const pid of readdirSync('/proc').filter(name => /^\d+$/.test(name))) {
        try { workingDirectories.push(realpathSync(`/proc/${pid}/cwd`)); }
        catch (error) {
          // Kernel threads and processes that exited have no cwd. When
          // procfs hides a live user process, fall back to the OS cwd report.
          if (error.code === 'EACCES' || error.code === 'EPERM') {
            workingDirectories = null;
            break;
          }
        }
      }
    } catch { workingDirectories = null; }
  }
  if (!workingDirectories || openFiles) {
    const lsof = spawnSync('lsof', ['-nP', ...(openFiles ? [] : ['-d', 'cwd']), '-F0n'], options);
    if (lsof.status !== 0 || !lsof.stdout) return null;
    workingDirectories = lsof.stdout.split('\0').flatMap(field => field.startsWith('n/') ? [field.slice(1)] : []);
    if (!workingDirectories.length) return null;
  }
  return { commands, workingDirectories: [...workingDirectories.map(canonical), canonical(process.cwd())] };
}

export function useOf(directory, processes) {
  if (!processes) return null;
  const paths = [...new Set([directory, canonical(directory)])];
  return paths.some(file => {
    if (processes.workingDirectories.some(cwd => within(file, cwd))) return true;
    const target = comparable(file);
    return processes.commands.some(command => {
      // ps on macOS may retain either side of the /private alias.
      for (const alias of [target, `/private${target}`]) {
        let offset = command.indexOf(alias);
        while (offset !== -1) {
          const next = command[offset + alias.length];
          if (next === undefined || /[\s/"'`):,;\]}]/.test(next)) return true;
          offset = command.indexOf(alias, offset + alias.length);
        }
      }
      return false;
    });
  });
}

export function linkedGitDirectory(tree, owner) {
  const work = checkoutContext(owner, tree.path);
  const top = canonical(gitText(work, ['rev-parse', '--show-toplevel']).replace(/\n$/, ''));
  const actual = canonical(gitText(work, ['rev-parse', '--absolute-git-dir']).replace(/\n$/, ''));
  const common = canonical(gitText(owner, ['rev-parse', '--path-format=absolute', '--git-common-dir']).replace(/\n$/, ''));
  if (top !== canonical(tree.path) || !within(path.join(common, 'worktrees'), actual)) {
    throw new Error('Path no longer points to the linked checkout');
  }
  return actual;
}

export function gitOperationMarkers(gitDir) {
  return ['MERGE_HEAD', 'MERGE_AUTOSTASH', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'REBASE_HEAD',
    'BISECT_START', 'rebase-apply', 'rebase-merge', 'sequencer', 'index.lock', 'HEAD.lock'].flatMap(name => {
    try { return [{ name, mtimeMs: lstatSync(path.join(gitDir, name)).mtimeMs }]; }
    catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  });
}

function filesystemState(root, first) {
  if (lstatSync(path.dirname(root)).dev !== first.dev) throw new Error('Worktree root is a mounted filesystem');
  const directories = [root];
  let sizeBytes = 0, lastChangeMs = 0;
  let nestedGitPath;
  const add = stat => {
    sizeBytes += typeof stat.blocks === 'number' ? stat.blocks * 512 : stat.size;
    lastChangeMs = Math.max(lastChangeMs, stat.mtimeMs, stat.ctimeMs);
  };
  add(first);
  while (directories.length) {
    const dir = directories.pop();
    for (const entry of readdirSync(dir)) {
      const file = path.join(dir, entry);
      const stat = lstatSync(file);
      if (stat.dev !== first.dev) throw new Error('Worktree contains a mounted filesystem');
      if (dir !== root && entry.toLowerCase() === '.git') nestedGitPath ??= path.relative(root, file);
      add(stat);
      if (stat.isDirectory()) directories.push(file);
    }
  }
  return { sizeBytes, lastChangeMs, createdMs: first.birthtimeMs > 0 ? first.birthtimeMs : null,
    ...(nestedGitPath ? { nestedGitPath } : {}) };
}

function statusEntries(text) {
  const entries = [];
  const fields = text.split('\0').filter(Boolean);
  for (let i = 0; i < fields.length; i++) {
    const status = fields[i].slice(0, 2);
    const file = fields[i].slice(3);
    const source = /[RC]/.test(status) ? fields[++i] : null;
    entries.push({ status, path: file, ...(source ? { source } : {}) });
  }
  return entries;
}

export function inspectTree(tree, local, base, processes, { ignored = false, details = false } = {}) {
  const result = { ...tree, exists: null, inUse: useOf(tree.path, processes), uncommitted: null, untracked: null,
    unmergedCommits: null, lastCommitAt: null, lastCommitMs: null, sizeBytes: null, lastChangeAt: null,
    lastChangeMs: null, createdMs: null, errors: [] };
  const measure = (label, get) => {
    try { return get(); } catch { result.errors.push(label); return null; }
  };
  const stat = measure('cannot inspect worktree path', () => {
    try { return lstatSync(tree.path); }
    catch (error) { if (error.code === 'ENOENT') return false; throw error; }
  });
  if (stat !== null) result.exists = Boolean(stat);
  if (tree.head && !/^0+$/.test(tree.head)) {
    result.lastCommitMs = measure('cannot read last commit time', () => {
      const time = gitText(local, ['show', '-s', '--format=%ct', tree.head, '--']).trim();
      if (!/^-?\d+$/.test(time)) throw new Error('No commit timestamp');
      return Number(time) * 1000;
    });
    if (result.lastCommitMs !== null) result.lastCommitAt = new Date(result.lastCommitMs).toISOString();
    if (base?.length) {
      const command = details ? ['log', '--format=%H%x00%s'] : ['rev-list', '--count'];
      const commits = measure('cannot compare worktree with the default branch', () =>
        gitText(local, [...command, tree.head, '--not', ...base, '--']).trimEnd());
      if (commits !== null) {
        if (details) {
          result.commits = commits.split('\n').filter(Boolean).map(row => {
            const separator = row.indexOf('\0');
            return { oid: row.slice(0, separator), subject: row.slice(separator + 1) };
          });
          result.unmergedCommits = result.commits.length;
        } else result.unmergedCommits = Number(commits);
      }
    }
  }
  if (!stat) return result;
  if (!stat.isDirectory()) {
    result.errors.push('worktree path is not a directory');
    return result;
  }
  const work = checkoutContext(local, tree.path);
  const status = measure('cannot read worktree status', () => {
    linkedGitDirectory(tree, local);
    return statusEntries(gitText(work, ['-c', 'core.fsmonitor=false', 'status', '--porcelain=v1', '-z',
      '--untracked-files=all', '--ignore-submodules=none', ...(ignored ? ['--ignored=matching'] : [])]));
  });
  if (status) {
    const changes = status.filter(entry => entry.status !== '!!');
    result.uncommitted = changes.length;
    result.untracked = changes.filter(entry => entry.status === '??').length;
    if (ignored) {
      result.ignoredPaths = status.filter(entry => entry.status === '!!').map(entry => entry.path);
      result.ignored = result.ignoredPaths.length;
    }
    if (details) result.changes = changes;
  }
  const files = measure('cannot read worktree size or file activity', () => filesystemState(tree.path, stat));
  if (files) {
    Object.assign(result, files);
    result.lastChangeAt = new Date(files.lastChangeMs).toISOString();
  }
  return result;
}
