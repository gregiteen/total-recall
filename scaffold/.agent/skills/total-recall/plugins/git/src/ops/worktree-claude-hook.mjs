import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { failure, gitText } from './_support.mjs';
import { checkoutContext, listWorktrees } from './_worktree-inspection.mjs';
import { namedWorktreePath, operations as gitWorktrees, physicalPath, worktreeRoot } from './worktree-root.mjs';
import { removeLandedWorktree } from './worktree-sweep.mjs';

const PREFIX = 'worktree-';

function hookInput(event) {
  let input;
  try { input = JSON.parse(readFileSync(0, 'utf8')); }
  catch { throw new Error('Claude Code did not supply valid hook input'); }
  if (input?.hook_event_name !== event) throw new Error('Unexpected Claude Code hook event');
  return input;
}

function checkoutName(label) {
  if (typeof label !== 'string' || !label.trim()) throw new Error('Claude Code did not supply a worktree name');
  if (/^[a-z0-9_-]{1,70}$/i.test(label)) return PREFIX + label;
  return PREFIX + createHash('sha256').update(label).digest('hex').slice(0, 32);
}

function create(ctx) {
  const input = hookInput('WorktreeCreate');
  const name = checkoutName(input.name);
  const trees = listWorktrees(ctx);
  const target = namedWorktreePath(worktreeRoot(ctx).root, trees[0].path, name);
  const existing = trees.slice(1).find(tree => tree.path === target && tree.branch === name && !tree.prunable);
  if (existing) {
    const top = gitText(checkoutContext(ctx, target), ['rev-parse', '--show-toplevel']).replace(/\n$/, '');
    if (physicalPath(top) !== target) throw new Error('Claude Code worktree registration could not be verified');
    console.log(target);
    return 0;
  }
  const saved = ctx.git(['show-ref', '--verify', '--quiet', 'refs/heads/' + name]);
  if (saved.status === 0) return gitWorktrees['worktree-create'].run([name, '--existing-branch', name], { ...ctx, json: false });
  if (saved.status !== 1) throw new Error('Cannot check the Claude Code worktree branch');
  const reference = ctx.git(['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD']);
  const base = reference.status === 0 ? reference.stdout.trim() : 'HEAD';
  return gitWorktrees['worktree-create'].run([name, '--base', base, '--branch', name], { ...ctx, json: false });
}

function remove(ctx) {
  const { worktree_path: requested } = hookInput('WorktreeRemove');
  if (typeof requested !== 'string' || !path.isAbsolute(requested)) throw new Error('Claude Code did not supply a worktree path');
  const target = physicalPath(requested);
  const local = checkoutContext(ctx, target);
  const [primary, ...trees] = listWorktrees(local);
  const name = path.basename(target);
  if (!name.startsWith(PREFIX) || target !== namedWorktreePath(worktreeRoot(ctx).root, primary.path, name)
      || !trees.some(tree => tree.path === target && tree.branch === name)) {
    throw new Error('Refusing to remove a checkout outside the Claude Code worktree contract');
  }
  const result = removeLandedWorktree(checkoutContext(ctx, primary.path), target);
  if (!result.removed) throw new Error(result.reason);
  return 0;
}

async function run(args, ctx) {
  try {
    if (args.length === 1 && args[0] === 'create') return await create(ctx);
    if (args.length === 1 && args[0] === 'remove') return remove(ctx);
    throw new Error('Use worktree-claude-hook create|remove with a Claude Code hook event on stdin');
  } catch (error) { return failure({ ...ctx, json: false }, error); }
}

export const operations = {
  'worktree-claude-hook': { summary: 'Handle Claude Code worktree hooks using the node root',
    usage: 'worktree-claude-hook create|remove', run },
};
