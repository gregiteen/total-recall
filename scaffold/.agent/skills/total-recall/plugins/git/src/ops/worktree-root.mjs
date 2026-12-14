import { lstatSync, mkdirSync, realpathSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { listWorktrees, within } from './_worktree-inspection.mjs';
import { failure, gitText, invocation, output } from './_support.mjs';

const ROOT_KEY = 'totalrecall.worktreeRoot';
const EXTERNAL_KEY = 'totalrecall.worktreeRequireExternal';

/** Resolve new paths as well as existing ones. A dangling symlink is not a new path. */
export function physicalPath(file) {
  try { return realpathSync(file); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  try { lstatSync(file); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return path.join(physicalPath(path.dirname(file)), path.basename(file));
  }
  throw new Error('Worktree path contains an unresolved symlink');
}

export function worktreeRoot(ctx) {
  const result = ctx.git(['config', '--global', '--no-includes', '--null', '--path', '--get', ROOT_KEY]);
  if (result.error || ![0, 1].includes(result.status)) throw new Error('Cannot read the global worktree root setting');
  const configured = result.status === 0 ? result.stdout.replace(/\0$/, '') : '';
  if (result.status === 0 && !path.isAbsolute(configured)) {
    throw new Error('Set totalrecall.worktreeRoot to an absolute directory');
  }
  const root = physicalPath(path.resolve(configured || path.join(os.homedir(), '.worktrees')));
  if (root === path.parse(root).root) throw new Error('The worktree root must be a dedicated directory');
  try {
    if (!lstatSync(root).isDirectory()) throw new Error('The worktree root is not a directory');
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  const external = ctx.git(['config', '--global', '--no-includes', '--bool', '--get', EXTERNAL_KEY]);
  if (external.error || ![0, 1].includes(external.status)) throw new Error('Cannot read the external worktree requirement');
  if (external.status === 0 && external.stdout.trim() === 'true') {
    if (!configured) throw new Error('An external worktree root must be explicitly configured');
    try {
      if (!statSync(root).isDirectory() || statSync(root).dev === statSync(os.homedir()).dev) throw new Error('not external');
    } catch { throw new Error('External worktree volume is unavailable; refusing to use internal storage'); }
    return { root, source: ROOT_KEY, requireExternal: true };
  }
  return { root, source: configured ? ROOT_KEY : 'default' };
}

export function worktreePlacement(root, file, linked = true) {
  let insideRoot;
  try { insideRoot = below(root, physicalPath(file)); }
  catch { insideRoot = null; }
  const placement = !linked ? 'primary checkout' : insideRoot === null ? 'worktree root location could not be verified'
    : insideRoot ? 'inside the worktree root' : 'outside the worktree root';
  return { insideRoot, placement };
}

function below(root, file) {
  const relative = path.relative(root, file);
  return relative !== '' && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

function validName(name) {
  return Boolean(name && /^[\p{L}\p{N}_-][\p{L}\p{N}._ -]*$/u.test(name) && !/[ .]$/.test(name));
}

export function namedWorktreePath(root, primary, name) {
  if (!validName(name)) throw new Error('Supply a worktree name without directory separators or trailing spaces or dots');
  const repository = path.basename(primary);
  if (!repository || repository === '.' || repository === '..') throw new Error('Cannot derive the primary checkout name');
  const parent = path.join(root, repository);
  const target = path.join(parent, name);
  if (physicalPath(target) !== target || !below(root, target) || within(primary, target)) {
    throw new Error('The worktree destination escapes the root layout or is inside the primary checkout');
  }
  return target;
}

function create(args, ctx) {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: {
    base: { type: 'string' }, branch: { type: 'string' }, 'existing-branch': { type: 'string' },
  } });
  const existing = values['existing-branch'];
  if (positionals.length !== 1) throw new Error('Supply exactly one worktree name');
  if (existing !== undefined && (values.branch !== undefined || values.base !== undefined)) {
    throw new Error('--existing-branch cannot be combined with --branch or --base');
  }
  const [primary] = listWorktrees(ctx);
  if (!primary) throw new Error('Cannot identify the primary checkout');
  const { root, requireExternal } = worktreeRoot(ctx);
  const target = namedWorktreePath(root, primary.path, positionals[0]);
  const branch = existing ?? values.branch;
  if (branch !== undefined && (!branch || branch.startsWith('-')
    || ctx.git(['check-ref-format', 'refs/heads/' + branch]).status !== 0)) throw new Error('Invalid worktree branch');
  if (existing !== undefined) gitText(ctx, ['show-ref', '--verify', 'refs/heads/' + existing]);
  const ref = existing ?? gitText(ctx, ['rev-parse', '--verify', '--end-of-options', (values.base ?? 'HEAD') + '^{commit}']).trim();
  if (requireExternal) {
    worktreeRoot(ctx);
    try { mkdirSync(path.dirname(target)); } catch (error) { if (error.code !== 'EEXIST') throw error; }
    worktreeRoot(ctx);
  } else mkdirSync(path.dirname(target), { recursive: true });
  if (namedWorktreePath(root, primary.path, positionals[0]) !== target) throw new Error('Worktree destination changed');
  const flags = values.branch !== undefined ? ['-b', values.branch] : existing === undefined ? ['--detach'] : [];
  gitText(ctx, ['worktree', 'add', ...flags, '--', target, ref], { timeout: 120000 });
  const head = gitText(ctx, ['-C', target, 'rev-parse', '--verify', 'HEAD']).trim();
  output(ctx, { ok: true, path: target, head, detached: branch === undefined }, target);
  return 0;
}

function rootOperation(args, ctx) {
  if (args.length) throw new Error('Use worktree-root [--json]');
  const result = worktreeRoot(ctx);
  output(ctx, { ok: true, ...result }, result.root);
  return 0;
}

const run = operation => (args, ctx) => {
  try { return operation(args, ctx); } catch (error) { return failure(ctx, error); }
};

export const operations = {
  'worktree-root': { summary: 'Print the node worktree root', usage: 'worktree-root [--json]', run: run(rootOperation) },
  'worktree-create': { summary: 'Create a named checkout under the node worktree root',
    usage: 'worktree-create <name> [--base <ref>] [--branch <new-branch> | --existing-branch <branch>] [--json]', run: run(create) },
};

const GIT_ADD_FLAGS = /^(?:-[dfq]+|--(?:no-)?(?:checkout|detach|guess-remote|lock|orphan|track|quiet|force|relative-paths)|--no-reason|--(?:reason|track)=.*)$/;

function addPathIndex(args) {
  let target = -1;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--') return target === -1 ? i + 1 : target;
    if (arg === '-h' || arg === '--help') return -1;
    const shortBranch = /^-[dfq]*[bB](.*)$/.exec(arg);
    if (arg === '--reason' || shortBranch && !shortBranch[1]) { i++; continue; }
    if (shortBranch) continue;
    if (!arg.startsWith('-')) { if (target === -1) target = i; continue; }
    if (!GIT_ADD_FLAGS.test(arg)) throw new Error('Cannot verify arguments for git worktree add');
  }
  return target;
}

function gitDirectory(cwd, prefix) {
  for (let i = 0; i < prefix.length; i++) {
    const arg = prefix[i];
    if (arg === '-C') {
      if (prefix[i + 1]) cwd = physicalPath(path.resolve(cwd, prefix[i + 1]));
      i++;
    } else if (arg.startsWith('-C') && arg.length > 2) {
      cwd = physicalPath(path.resolve(cwd, arg.slice(2)));
    } else if (['-c', '--git-dir', '--work-tree', '--namespace', '--config-env'].includes(arg)) i++;
  }
  return cwd;
}

export const guards = [{
  name: 'shared worktree root',
  before(args, ctx) {
    const call = invocation(args, ctx);
    if (call.command !== 'worktree' || call.args[0] !== 'add') return;
    const help = 'Use total-recall git worktree-create <name>.';
    try {
      const addArgs = call.args.slice(1);
      const index = addPathIndex(addArgs);
      if (index < 0 || index >= addArgs.length) return;
      const { root } = worktreeRoot(ctx);
      const target = physicalPath(path.resolve(gitDirectory(ctx.cwd, call.prefix), addArgs[index]));
      if (!below(root, target)) return { refuse: 'Destination is outside the worktree root. ' + help };
      addArgs[index] = target;
      return { args: [...call.prefix, 'worktree', 'add', ...addArgs] };
    } catch (error) { return { refuse: error.message + '. ' + help }; }
  },
}];
