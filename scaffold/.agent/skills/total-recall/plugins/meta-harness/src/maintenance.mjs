/** Run each maintenance owner even when another owner fails. The daemon records the result. */
import { setupIntegrations } from './setup.mjs';
import { runDocumentationCommand } from './documentation-authority.mjs';

export async function maintainIntegrations(options = {}, owners = {}) {
  const steps = {
    setup: owners.setup || (() => setupIntegrations()),
    gates: owners.gates || (async () => (await import('./gate-adapters/index.mjs')).installAll()),
    docs: owners.docs || (() => runDocumentationCommand('maintenance', options)),
    jobs: owners.jobs || (async () => (await import('./jobs.mjs')).pruneJobs()),
    orphans: owners.orphans || (async () => {
      try {
        const { reconcileQueueJobs } = await import('./usage-queue.mjs');
        const rows = await reconcileQueueJobs();
        return { ok: true, reconciled: Array.isArray(rows) ? rows.length : 0 };
      } catch (error) {
        return { ok: true, skipped: true, note: error.message };
      }
    }),
    worktrees: owners.worktrees || (async () => {
      const { pruneAbandonedWorktrees } = await import('./worktree.mjs');
      return pruneAbandonedWorktrees({ dryRun: options.dryRun === true });
    }),
  };
  const result = {};
  for (const [name, execute] of Object.entries(steps)) {
    try { result[name] = await execute(); }
    catch (error) { result[name] = { ok: false, error: error.message }; }
  }
  return { ...result, ok: Object.values(result).every(step => step?.ok === true) };
}
