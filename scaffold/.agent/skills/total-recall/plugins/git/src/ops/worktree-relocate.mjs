import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { registeredPathState, registeredRepositories } from './_registry.mjs';
import { failure, gitText, output } from './_support.mjs';
import { checkoutContext, gitOperationMarkers, linkedGitDirectory, listWorktrees,
  processSnapshot, useOf, within } from './_worktree-inspection.mjs';
import { namedWorktreePath, physicalPath, worktreePlacement, worktreeRoot } from './worktree-root.mjs';
import { livePluginTargets } from './worktree-sweep.mjs';

function stat(file) {
  try { return lstatSync(file); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

function parentStat(file) {
  return stat(file) ?? parentStat(path.dirname(file));
}

function destination(root, primary, source, reserved) {
  const suffix = createHash('sha256').update(source).digest('hex').slice(0, 12);
  const name = path.basename(source);
  const slug = Array.from(name.replace(/[^\p{L}\p{N}._ -]/gu, '-').replace(/^[. ]+|[. ]+$/g, '')).slice(0, 60).join('');
  for (const candidate of [name, (slug || 'worktree') + '-' + suffix, 'worktree-' + suffix]) {
    let target;
    try { target = namedWorktreePath(root, primary, candidate); }
    catch {
      if (candidate === 'worktree-' + suffix) return null;
      continue;
    }
    if (!stat(target) && !reserved.some(file => within(target, file) && within(file, target))) return target;
  }
  return null;
}

function reasonsFor(tree, local, primary, protectedPaths, processes, target) {
  const reasons = [];
  const inUse = useOf(tree.path, processes);
  if (inUse === true) reasons.push('running process uses the worktree');
  if (inUse === null) reasons.push('cannot verify running processes');
  if (tree.locked) reasons.push('worktree is locked');
  const source = stat(tree.path);
  if (!source) return [...reasons, 'worktree directory is missing'];
  if (!source.isDirectory() || tree.prunable) return [...reasons, 'worktree registration is invalid'];
  if (protectedPaths.some(file => within(tree.path, file))) reasons.push('contains a registered project, another worktree, or a live plugin');
  try {
    const dir = linkedGitDirectory(tree, local);
    const common = gitText(local, ['rev-parse', '--path-format=absolute', '--git-common-dir']).replace(/\n$/, '');
    const markers = gitOperationMarkers(dir).map(item => item.name);
    if (markers.length) reasons.push('Git operation in progress: ' + markers.join(', '));
    if (['packed-refs.lock', 'config.lock', 'shallow.lock'].some(name => stat(path.join(common, name)))) {
      reasons.push('a shared Git lock is present');
    }
  } catch { reasons.push('cannot verify the Git worktree or operation state'); }
  if (target && (within(tree.path, target) || within(primary, target))) reasons.push('destination is inside a checkout');
  if (target && parentStat(path.dirname(target)).dev !== source.dev) reasons.push('source and destination are on different filesystems');
  return reasons;
}

function relocateOne(tree, local, trees, settings) {
  const { root, apply, processes, reserved, protectedPaths } = settings;
  const placement = worktreePlacement(root, tree.path);
  const row = { ...tree, ...placement, repository: trees[0].path, destination: null };
  if (placement.insideRoot === null) return { ...row, action: 'kept', reasons: [placement.placement] };
  if (placement.insideRoot) return { ...row, action: 'kept', reasons: ['inside the worktree root'] };
  const primary = physicalPath(trees[0].path);
  const protections = [...protectedPaths, ...trees.filter(item => item.path !== tree.path).map(item => physicalPath(item.path))];
  const target = destination(root, primary, tree.path, reserved);
  const reasons = reasonsFor(tree, local, primary, protections, processes, target);
  if (target === null) reasons.push('destination is occupied or its path cannot be verified');
  if (reasons.length) return { ...row, destination: target, action: 'kept', reasons };
  reserved.push(target);
  if (!apply) return { ...row, destination: target, action: 'would-move', reasons: [] };
  mkdirSync(path.dirname(target), { recursive: true });
  const currentTrees = listWorktrees(local);
  const current = currentTrees.slice(1).find(item => item.path === tree.path);
  const pending = { ...row, destination: target };
  if (!current || current.branch !== tree.branch || current.head !== tree.head || stat(target)
      || physicalPath(target) !== target) {
    return { ...pending, action: 'kept', reasons: ['worktree registration or destination changed during relocation'] };
  }
  const latest = reasonsFor(current, local, primary, [...protections,
    ...currentTrees.filter(item => item.path !== tree.path).map(item => physicalPath(item.path))],
  processSnapshot({ openFiles: true }), target);
  if (latest.length) return { ...pending, action: 'kept', reasons: latest };
  const move = local.git(['worktree', 'move', '--', tree.path, target], { timeout: 120000 });
  const after = listWorktrees(local);
  const present = after.find(item => item.path === target && item.branch === tree.branch && item.head === tree.head);
  if (move.status === 0 && present && stat(target)?.isDirectory() && !stat(tree.path)) {
    return { ...pending, ...worktreePlacement(root, target), action: 'moved', reasons: [] };
  }
  if (move.status !== 0 && after.some(item => item.path === tree.path) && stat(tree.path) && !stat(target)) {
    const reason = /submodules/i.test(move.stderr ?? '') ? 'Git cannot move an initialized submodule worktree'
      : 'Git refused to move the worktree';
    return { ...pending, action: 'kept', reasons: [reason] };
  }
  return { ...pending, action: 'unverified', reasons: ['could not verify the result of Git worktree move'] };
}

export function relocateWorktrees(ctx, { apply = false } = {}) {
  const { root } = worktreeRoot(ctx);
  const { directories, errors } = registeredRepositories(ctx);
  const worktrees = [];
  const seen = new Set();
  const settings = { root, apply, reserved: [], protectedPaths: [...directories, ...livePluginTargets(ctx)].map(physicalPath),
    processes: processSnapshot({ openFiles: true }) };
  for (const directory of new Set([...directories, ctx.cwd])) {
    try {
      const state = registeredPathState(directory, ctx, { includeBare: true });
      if (state === 'missing') { errors.push({ path: directory, error: 'Registered path does not exist' }); continue; }
      if (state === 'not-a-repository') continue;
      const local = checkoutContext(ctx, directory);
      const common = physicalPath(gitText(local, ['rev-parse', '--path-format=absolute', '--git-common-dir']).replace(/\n$/, ''));
      if (seen.has(common)) continue;
      seen.add(common);
      const trees = listWorktrees(local);
      const owner = checkoutContext(ctx, trees[0].path);
      for (const tree of trees.slice(1)) {
        try { worktrees.push(relocateOne(tree, owner, trees, settings)); }
        catch {
          worktrees.push({ ...tree, ...worktreePlacement(root, tree.path), repository: trees[0].path,
            action: 'unverified', reasons: ['could not verify the relocation state'] });
        }
      }
    } catch { errors.push({ path: directory, error: 'Could not inspect repository worktrees' }); }
  }
  return { ok: !errors.length && !worktrees.some(tree => tree.action === 'unverified'), worktreeRoot: root, apply, worktrees, errors };
}

function run(args, ctx) {
  try {
    const { values: { apply = false } } = parseArgs({ args, options: { apply: { type: 'boolean' } } });
    const report = relocateWorktrees(ctx, { apply });
    const lines = [report.worktreeRoot, ...report.worktrees.map(tree =>
      [tree.action, tree.path, tree.destination && '→ ' + tree.destination, tree.reasons.join(', ')].filter(Boolean).join(' ')),
    ...report.errors.map(error => [error.path, error.error].filter(Boolean).join(' '))];
    output(ctx, report, lines.join('\n'));
    return report.ok ? 0 : 1;
  } catch (error) { return failure(ctx, error); }
}

export const operations = {
  'worktree-relocate': { summary: 'Preview or safely move linked worktrees under the node worktree root',
    usage: 'worktree-relocate [--apply] [--json]', run },
};
