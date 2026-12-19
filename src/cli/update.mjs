/**
 * total-recall update — check / install total-recall-brain on registered projects.
 *
 * Usage:
 *   npx total-recall update              # check only
 *   npx total-recall update --apply      # install latest where needed
 *   npx total-recall update --apply --force
 *   npx total-recall update --repo /path/to/app
 *   npx total-recall update --install-autopull [--port N] [--no-build]
 */

import {
  runPackageAutoUpdate,
  fetchLatestNpmVersion,
  isPackageAutoUpdateEnabled,
  PACKAGE_NAME,
} from '../core/package-auto-update.mjs';
import { brainDir } from '../core/config.mjs';
import { installAutoPull } from '../core/autopull-install.mjs';
import { updateAllBrains, ensureBrainDefaults, publishedBrainPackageVersions } from '../core/brain-updates.mjs';
import { updateGlobalBrainPackages } from '../core/global-brain-updates.mjs';
import { installHarnessHooks } from '../core/harness-hooks.mjs';
import { automaticUpdateStatus, runAutomaticBrainUpdates } from '../core/automatic-brain-updates.mjs';
import { runningServerStatus } from '../core/running-server.mjs';
import { configureDependencyStorage, dependencyStorageStatus } from '../core/dependency-storage.mjs';

/** @param {string[]} args */
export function parseArgs(args) {
  if (args.includes('--repair-native') && !args.some(a => a === '--help' || a === '-h') &&
      args.some(a => !['--repair-native', '--apply', '--json'].includes(a))) {
    throw new Error('--repair-native accepts only --apply and --json');
  }
  const opts = {
    apply: false,
    force: false,
    dryRun: false,
    help: false,
    repos: [],
    installAutopull: false,
    port: null,
    noBuild: false,
    allBrains: false,
    json: false,
    automatic: false,
    status: false,
    localOnly: false,
    defaults: false,
  };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--help' || a === '-h') opts.help = true;
    else if (a === '--apply' || a === '--install') opts.apply = true;
    else if (a === '--force') opts.force = true;
    else if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--repo' && args[i + 1]) opts.repos.push(args[++i]);
    else if (a === '--install-autopull') opts.installAutopull = true;
    else if (a === '--port' && args[i + 1]) opts.port = Number(args[++i]);
    else if (a === '--no-build') opts.noBuild = true;
    else if (a === '--all-brains') opts.allBrains = true;
    else if (a === '--only-repos') opts.onlyRepos = true;
    else if (a === '--install-missing') opts.installMissing = true;
    else if (a === '--json') opts.json = true;
    else if (a === '--automatic') opts.automatic = true;
    else if (a === '--status') opts.status = true;
    else if (a === '--local-only') opts.localOnly = true;
    else if (a === '--defaults') opts.defaults = true;
    else if (a === '--global-packages') opts.globalPackages = true;
    else if (a === '--repair-native') opts.repairNative = true;
    else if (a === '--dependency-storage') opts.dependencyStorage = true;
    else if (a === '--fast-pnpm-dir') { if (!args[i+1] || args[i+1].startsWith('-')) throw new Error('--fast-pnpm-dir requires a path'); opts.fastPnpm = args[++i]; }
    else if (a === '--clear-fast-pnpm') opts.fastPnpm = null;
    else if (a === '--fast-pnpm-mode') { if (!['frozen','hydrate'].includes(args[i+1])) throw new Error('--fast-pnpm-mode must be frozen or hydrate'); opts.fastPnpmMode=args[++i]; }
    else if (a === '--store-dir') { if (!args[i+1] || args[i+1].startsWith('-')) throw new Error('--store-dir requires a path'); opts.storeDir = args[++i]; }
  }
  if (opts.onlyRepos && (!opts.allBrains || !opts.repos.length || opts.automatic || opts.defaults || opts.globalPackages || opts.dependencyStorage || opts.installAutopull || opts.status)) {
    throw new Error('--only-repos requires --all-brains and at least one --repo; other update modes are incompatible');
  }
  return opts;
}

function printHelp() {
  console.log(`
  total-recall update — Auto-download ${PACKAGE_NAME} for registered projects

  Roots: project-registry + TR_SYNC_REPOS + --repo (never hardcodes product paths)

  Usage:
    total-recall update                 Report status (dry)
    total-recall update --apply         npm install latest where behind
    total-recall update --apply --force Ignore throttle / disabled flag
    total-recall update --repo <path>   Include extra root (repeatable)
    total-recall update --dependency-storage [--store-dir <mounted-directory> --apply]
        Inspect or configure host-local package caches on a separate volume.
        With --apply, --fast-pnpm-dir <existing-local-store> selects an SSD cache for native workspace restoration.
        --fast-pnpm-mode frozen (default) uses the read-only offline cache; hydrate fetches missing locked content with capacity protection. --clear-fast-pnpm restores the default.
    total-recall update --repair-native [--apply] [--json]
        Check the installed Core native dependencies. With --apply, replace only
        failed, approved dependencies at their installed versions.
    total-recall update --global-packages --apply
        Stage, verify and atomically exchange this node's installed CLI packages.
    total-recall update --all-brains    Plan SSSS + Total Recall updates, including plugins/nested packages
    total-recall update --all-brains --apply [--install-missing] [--json]
        Pin the same published versions, use npm/pnpm, replace shared dependency
        links with independent local installs, and verify every resolved version.
        A checkout with no node_modules keeps none: only its pin is updated.
        --install-missing installs those trees too (never done automatically).
        --only-repos --repo <path> restricts the update to explicit workspace roots;
        skips global plugin provisioning and harness hook refresh.
        A plugin checkout linked into a brain but not registered as a project is
        only installed here: its dev dependencies are skipped (it runs under the
        shared install) and its runtime ones update with --omit=dev, without
        writing package.json or the lockfile. Register it to develop it here.
    total-recall update --automatic [--json]
        Daemon maintenance: update both packages, ensure defaults, update every
        installed plugin from its recorded source and refresh surfaces. Where a
        per-user service (LaunchAgent, systemd user unit) runs the server from
        the global install, also restart a stale server and verify /health.
        When this run installed a release newer than the running code, that release
        refreshes the defaults with its own code (update --defaults) in the same pass.
    total-recall update --defaults [--repo <path>] [--json]
        Refresh the shared default plugins from this release's bundled copies (a
        linked owner checkout is left alone) and provision every registered brain.
        Exit 1 when any brain fails.
    total-recall update --status [--json]
        Read the actual last automatic maintenance report without starting work.
        Reports live shared default plugin gaps and the version served by this host.

  This brain's own checkout (git):
    total-recall update --install-autopull [--port N] [--no-build] [--dry-run]
        Every 5 minutes fast-forward this checkout to origin/main, install and
        rebuild what changed, restart the brain and verify /health reports the
        new version (scripts/auto-pull.sh). Refused where systemd serves the
        checkout, because a restart there has a gap: use total-recall deploy. macOS: LaunchAgent
        com.totalrecall.autopull; Linux: crontab. A dev checkout (other branch,
        uncommitted or unpushed work) is never touched. --no-build: never build
        the dashboard on this host (laptops).

  Env:
    TR_AUTO_UPDATE_PACKAGE=0   Disable daemon cron auto-update (default: on)
    TR_SERVER_AUTO_RESTART=0   Report a stale server instead of restarting it (default: on)
    TR_SYNC_REPOS=/a:/b       Extra project roots

  Source monorepos named ${PACKAGE_NAME} are skipped (use git, not npm into self).
`);
}

export default async function update(args = []) {
  const opts = parseArgs(args);
  if (opts.help) {
    printHelp();
    return;
  }

  if (opts.dependencyStorage || opts.storeDir || opts.fastPnpm !== undefined || opts.fastPnpmMode !== undefined) {
    if (!opts.dependencyStorage || opts.automatic || opts.allBrains || opts.globalPackages || opts.defaults || opts.status || opts.repos.length || opts.installAutopull || (opts.apply && (!opts.storeDir || opts.dryRun)) || (opts.storeDir && !opts.apply)) throw new Error('Use --dependency-storage alone for status, or --dependency-storage --store-dir <path> --apply to configure');
    if ((opts.fastPnpm !== undefined || opts.fastPnpmMode !== undefined) && !opts.apply) throw new Error('Fast pnpm configuration requires --apply');
    const report = opts.apply ? configureDependencyStorage(opts.storeDir, {fastPnpm:opts.fastPnpm,fastPnpmMode:opts.fastPnpmMode}) : dependencyStorageStatus();
    console.log(JSON.stringify(report,null,2));
    return report;
  }

  if(opts.status){
    const status=automaticUpdateStatus(brainDir);
    status.server=await runningServerStatus({brainDir,latest:status.last?.versions?.['total-recall-brain']});
    console.log(JSON.stringify(status,null,2));
    return status;
  }
  if (opts.repairNative) {
    const report = updateGlobalBrainPackages({ nativeOnly: true, apply: opts.apply, brainDir });
    console.log(JSON.stringify(report, null, 2));
    if (report.failed || report.results.some(row => row.status === 'needs_repair')) process.exitCode = 1;
    return report;
  }
  if (opts.globalPackages) {
    if (!opts.apply || opts.dryRun || opts.defaults || opts.automatic || opts.allBrains || opts.repos.length) {
      throw new Error('--global-packages requires --apply and can only update the local global install');
    }
    const report = updateGlobalBrainPackages({ versions: publishedBrainPackageVersions(), brainDir });
    console.log(JSON.stringify(report, null, 2));
    if (report.failed) process.exitCode = 1;
    return report;
  }
  if (opts.defaults) {
    const report = ensureBrainDefaults({ brainDir, roots: opts.repos });
    // The refresh writes plugin files without the plugin store; make the records true.
    try {
      const { reconcileBundledDefaultRecords } = await import('../core/plugin-store.mjs');
      report.records = await reconcileBundledDefaultRecords();
    } catch (error) {
      report.results.push({ root: 'default plugin records', status: 'failed', error: error.message });
      report.failed += 1;
    }
    if (opts.json) console.log(JSON.stringify(report, null, 2));
    else {
      console.log(`\n  Default plugins: ${report.results.length - report.failed} brain(s) ready, ${report.failed} failed`);
      for (const row of report.results) console.log(`    ${row.status === 'ready' ? '✓' : '✗'} ${row.root}${row.error ? `: ${row.error}` : ''}`);
      console.log('');
    }
    if (report.failed) process.exitCode = 1;
    return report;
  }
  if(opts.automatic){
    const report=await runAutomaticBrainUpdates({brainDir,force:opts.force,fleet:!opts.localOnly});
    console.log(JSON.stringify(report,null,2));
    if(report.failed)process.exitCode=1;
    return report;
  }

  if (opts.allBrains) {
    const summary = await updateAllBrains({ brainDir, roots: opts.repos,
      dryRun: !opts.apply || opts.dryRun, ensureDefaults: !opts.onlyRepos, onlyRepos: opts.onlyRepos, installMissing: opts.installMissing === true });
    if (summary.failed) process.exitCode = 1;
    if (opts.apply && !opts.dryRun && !opts.onlyRepos) {
      const hooks = await installHarnessHooks({ log: (line) => { if (!opts.json) console.log(line); } });
      summary.hooks = hooks;
      if (!hooks.ok) process.exitCode = 1;
    }
    if (opts.json) console.log(JSON.stringify(summary, null, 2));
    else {
      console.log(`\n  Uniform brain updates: ${summary.consumer_count || 0} consumers`);
      console.log(`  Missing: ${summary.not_installed || 0}; current: ${summary.up_to_date || 0}; would update: ${summary.would_update || 0}; updated: ${summary.updated || 0}; failed: ${summary.failed || 0}`);
      if (summary.reason) console.log(`  ${summary.reason}`);
      for (const row of summary.results) {
        console.log(`  ${row.root}: ${row.status}`);
        for (const pkg of row.packages || []) console.log(`    ${pkg.key}: ${pkg.installed || 'missing'} → ${pkg.latest}`);
        if (row.error) console.log(`    ${row.error}`);
      }
    }
    return summary;
  }

  if (opts.installAutopull) {
    const result = installAutoPull({ port: opts.port || undefined, noBuild: opts.noBuild, dryRun: opts.dryRun });
    if (opts.dryRun) {
      console.log(JSON.stringify(result, null, 2));
      return;
    }
    const where = result.plistPath ? `LaunchAgent ${result.plistPath}` : `crontab: ${result.cronLine}`;
    console.log(`\n  ✅ Auto-pull installed (${where}), checking port ${result.port} every 5 minutes.`);
    console.log('  Log: ~/.agent/logs/auto-pull.log\n');
    return;
  }

  const latest = fetchLatestNpmVersion();
  console.log(`\n  Package: ${PACKAGE_NAME}`);
  console.log(`  Latest on npm: ${latest || '(unavailable)'}`);
  console.log(`  Auto-update (daemon): ${isPackageAutoUpdateEnabled() ? 'enabled' : 'disabled'}`);

  const dryRun = !opts.apply || opts.dryRun;
  const summary = await runPackageAutoUpdate({
    brainDir,
    roots: opts.repos.length ? opts.repos : undefined,
    dryRun,
    force: opts.force || opts.apply,
    skipThrottle: opts.apply || opts.force,
    save: true,
  });
  if (summary.failed > 0 || summary.reason === 'npm-view-failed') process.exitCode = 1;

  if (summary.skipped) {
    console.log(`\n  Skipped: ${summary.reason}`);
    if (summary.next_check_in_ms) {
      console.log(`  Next check in ~${Math.ceil(summary.next_check_in_ms / 60000)} min`);
    }
  }

  const results = summary.results || [];
  if (!results.length) {
    console.log('\n  No project roots found. Track repos with:');
    console.log('    npx total-recall skill track /path/to/repo');
    console.log('    # or set TR_SYNC_REPOS\n');
    return;
  }

  console.log(`\n  Projects (${results.length}):`);
  for (const r of results) {
    const inst = r.installed || '—';
    const mark =
      r.status === 'updated' || r.status === 'would_update'
        ? '↑'
        : r.status === 'up_to_date'
          ? '✓'
          : r.status === 'preview_features'
            ? '◇'
          : r.status === 'failed'
            ? '✗'
            : '·';
    console.log(`    ${mark} ${r.name}: ${inst} → ${r.latest || latest}  [${r.status}]`);
    if (r.error) console.log(`        error: ${r.error}`);
  }

  if (dryRun && results.some((r) => r.status === 'would_update')) {
    console.log('\n  Run with --apply to install updates.\n');
  } else {
    console.log('');
  }
}
