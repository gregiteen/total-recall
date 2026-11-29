/**
 * total-recall prune — run the brain cache policies now.
 *
 * The daemon runs the same policies (src/core/cache-prune.mjs) at most every six hours.
 * This is the on-demand form, for an operator or for `system-monitor cleanup`. Only the
 * policies' caches are touched: logs over their limit, old snapshots, session logs whose
 * entries are in the vault, and lesson review windows no review still needs.
 */
import { pruneCaches, formatBytes } from '../core/cache-prune.mjs';
import { globalBrainDirFor, listLocalBrains } from '../core/brain-registry.mjs';
import { resolveBrainDir } from './agent-dir.mjs';

const USAGE = `Usage: total-recall prune [--dry-run] [--json] [--global | --all-brains]
  Run the brain cache policies now (the daemon runs them every six hours).
  --dry-run     Report what would be freed; change nothing
  --global      The global brain only
  --all-brains  The global brain and every registered project brain that exists
  Default: the brain for this directory.`;

export function targets(args, { list = listLocalBrains, globalDir = globalBrainDirFor, current = () => resolveBrainDir('auto') } = {}) {
  if (args.includes('--all-brains')) return list().filter(b => b.exists).map(b => b.brainDir);
  if (args.includes('--global')) return [globalDir()];
  return [current()];
}

export default async function prune(args = []) {
  if (args.includes('--help') || args.includes('-h')) { console.log(USAGE); return; }
  const dryRun = args.includes('--dry-run');
  const reports = [];
  for (const brainDir of [...new Set(targets(args))]) {
    try { reports.push({ brainDir, ...pruneCaches({ brainDir, dryRun }) }); }
    catch (error) { reports.push({ brainDir, error: error.message }); process.exitCode = 1; }
  }
  const freed = reports.reduce((sum, r) => sum + (r.freed_bytes || 0), 0);
  if (args.includes('--json')) {
    console.log(JSON.stringify({ ok: !reports.some(r => r.error), dry_run: dryRun, freed_bytes: freed, brains: reports }, null, 2));
    return;
  }
  for (const r of reports) {
    if (r.error) { console.error(`  ✗ ${r.brainDir}: ${r.error}`); continue; }
    const lines = r.results.filter(p => p.removed || p.retained || p.skipped || p.freed_bytes);
    console.log(`  ${r.brainDir}: ${dryRun ? 'would free' : 'freed'} ${formatBytes(r.freed_bytes)} (${r.removed} file(s))`);
    for (const p of lines) {
      console.log(`    ${p.id}: ${formatBytes(p.freed_bytes)}, ${p.removed} removed${p.retained ? `, ${p.retained} kept by its guard` : ''}${p.skipped ? `, ${p.skipped}` : ''}`);
    }
  }
  if (reports.length > 1) console.log(`  Total: ${dryRun ? 'would free' : 'freed'} ${formatBytes(freed)} across ${reports.length} brains`);
}
