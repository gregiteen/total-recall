import { listPlugins } from './list.mjs';
import { installPlugin } from './install.mjs';
import { removePlugin, sharePlugin } from './remove.mjs';
import { listAvailable, listPeers, searchPlugins } from './search.mjs';
import { createPlugin } from './create.mjs';
import { vendorPlugin, listProjectBricks } from './vendor.mjs';
import { manageProjectPluginCopies } from './copies.mjs';
import { managePluginLicense, monetizePlugin, publishPluginToStore } from './monetization.mjs';
import { getPlugin, getPluginMonetization, globalPluginsDir, projectPluginsDir } from '../../core/plugin-loader.mjs';
import { describePlugin, pruneReplacementArchives, replacementArchiveDir } from '../../core/plugin-store.mjs';
import { buildPluginCatalogWithProviders, compactPluginCatalog } from '../../core/plugin-catalog.mjs';
import { setPluginActive } from '../../core/plugin-activation.mjs';
import { detectProjectBrain } from '../../core/brain-locate.mjs';

function printHelp() {
  console.log(`
🔌 Total Recall — Plugin Management System

Plugins customize Total Recall for a particular use: they add SSSS memory
categories, compiled context, CLI commands and scheduled tasks. They are shared
directly with other users using hash-pinned HTTPS links, or between your own
nodes over the mesh. There is no central catalog.

Usage:
  npx total-recall plugin <command> [options]

Commands:
  import <source> --output <fresh-vault>
                            Passively import plugin formats into validated SSSS. Use
                            import --help for inspect, export, compose and invoke.
  list                      Installed plugins with source, sharing and shared default gaps
  library [--plugin ID]      Installed CLI operations (--compact for inventory JSON, --json for full metadata)
  chunks [query]            Search installed SSSS UI chunks and validate owner files
  connection <id>           Owner-reported provider connection from cached evidence only
                            (--brain global|project:ID, --json); never probes or reads credentials
  refresh                   Rebuild installed command inventories and instruction surfaces
  copies [dir] [--apply]    Audit repository copies of shared defaults and shadow links. --apply
                            deletes bundled matches, unlinks shadows (on/off records are kept)
                            and removes install records of plugins installed nowhere.
                            Add --archive-stale to preserve older differing copies, and
                            --drop-repo-only to delete plugins that exist only in the repository.
  replacements [--prune] [--keep N] [--project] [--json]
                            Copies kept by install --replace (default: shared folder). Reports
                            the space; --prune keeps the newest N per plugin (default 1) and
                            drops node_modules from the kept ones
  on <id> / off <id>         Enable/disable host execution for this repository alone
                              --all-repos   Change the shared setting for every repository
                              --clear       Drop this repository's override; follow the shared setting
  on-use <id>                Activate when deliberately opened or used in this repository
  available [query]         Plugins bundled with this Total Recall package
  peers [query]             Plugins your mesh peers share (queried live)
  search <query>            Search bundled plugins and mesh peers
                              --use-case <use>  Only plugins declaring this use case
                              --json            Machine-readable output
  install <source>          Install a plugin. <source> is one of:
                              <id>                a bundled plugin
                              peer:<host>/<id>    a plugin shared by a mesh peer
                              <share-link>        a public HTTPS link with a SHA-256 pin
                              <git-url>           a git repository with plugin.json
                              <path>              a local directory
                              --link, -l    Symlink a local directory instead of copying
                              --commit SHA  Require the exact 40-character Git commit; do not auto-update
                              --reviewed-installed-sha256 SHA  Manual same-origin Git replacement only; require --replace and --commit, verify current portable hash and retain prior source
                              --replace     Replace an install, retain previous source and restore on failure
                            Every plugin installs into the shared folder for all repositories;
                            a repository switches it with 'plugin on|off <id>'.
  update [--check] [--json]  Update plugins whose recorded git repo, mesh peer or source
                            directory moved ahead. Use --check to preview.
                            Git installs of bundled plugin IDs require a manual update.
                            A linked git checkout fast-forwards only when it is clean,
                            follows the upstream default branch, and is only behind.
   share <id>                Offer an installed plugin by direct link and mesh
  unshare <id>              Stop offering it
  publish <id>              Publish plugin to the Store and lock release (--no-lock)
  monetize <id>             Configure plugin pricing, period, and payout recipient
  remove <id>               Uninstall from the shared folder
  license <id> [cmd]        Check or activate plugin license (status, activate, checkout, verify)
  info <id>                 Manifest, provenance, hash and task history
  vendor <source> [dir]     Add a plugin to this project as a brick (default bricks/<id>); the
                            project then owns the code. <source>: bundled id, git URL or path.
                            --with-requires also adds missing bundled required bricks
  bricks [--json]           List this project's bricks and whether each was modified locally
  create <id>               Create a new empty plugin
                              --name <name>         Human-readable plugin name
                              --description <desc>  What it is for
                              --use-case <use>      Use case it serves (repeatable)
                              --category <cat>      Declare an SSSS memory category
                              --with-cli            CLI handler is now generated by default
                              --managed-lifecycle   Require complete SSSS, Project Manager and quality provisioning, even with --no-install
                              --with-generator      Generate context generator
                              --with-ui             Include owner UI authoring instructions
                              --with-task           Declare a selected-node scheduled task
                              --task-command <cmd>  Task CLI subcommand (requires --with-task)
                              --task-schedule <cron> Five-field local-time schedule
                              --task-intent <text>   Human description of the task
                              --github              Create and verify private GitHub repo and origin
                              --public              Explicit public visibility (requires --github)
                              --global, -g          Create machine-wide

Examples:
  npx total-recall plugin available --use-case software-development
  npx total-recall plugin install git
  npx total-recall plugin share git
  npx total-recall plugin peers
  npx total-recall plugin install peer:mac-mini/git
  npx total-recall plugin create reading-list --use-case research --with-cli
`);
}

export async function run(argv = []) {
  let args = argv;
  if (Array.isArray(args) && args[0]?.endsWith('node')) {
    args = args.slice(2);
  }
  if (args[0] === 'plugin' || args[0] === 'plugins') {
    args = args.slice(1);
  }

  const command = args[0];
  const rest = args.slice(1);
  if (command === 'import') {
    const { runPluginImport } = await import('./import.mjs');
    return runPluginImport(rest);
  }
  if (command === 'refresh') {
    if (rest.includes('--help') || rest.includes('-h')) {
      console.log('Usage: total-recall plugin refresh [--global]');
      return;
    }
    const { recompileAfterPluginMutation, reconcileBundledDefaultRecords } = await import('../../core/plugin-store.mjs');
    // Defaults the bundled package wrote outside the store get true records first,
    // so the inventories compiled next describe what is installed.
    let records;
    try { records = { ok: true, updated: await reconcileBundledDefaultRecords() }; }
    catch (error) { records = { ok: false, error: error.message }; }
    const result = await recompileAfterPluginMutation(process.cwd(), rest.includes('--global'));
    const { setupInstalledPlugins } = await import('../../core/plugin-setup.mjs');
    const setup = result.ok ? await setupInstalledPlugins() : {ok:false,results:[]};
    console.log(JSON.stringify({...result,records,setup,ok:result.ok && setup.ok && records.ok}));
    if (!result.ok || !setup.ok || !records.ok) process.exitCode = 1;
    return;
  }
  if (['on', 'off', 'on-use'].includes(command)) {
    if (rest.includes('--help') || rest.includes('-h')) {
      console.log(`Usage: total-recall plugin ${command} <id>${command === 'on-use' ? ' [--json]' : command === 'on' ? ' [--all-repos|--clear] [--json]' : ' [--all-repos] [--json]'}`);
      return;
    }
    const projectRoot = detectProjectBrain(process.cwd())?.projectRoot ?? null;
    const id = rest.find(argument => !argument.startsWith('-'));
    if (!id) throw new Error(`Usage: total-recall plugin ${command} <id> [--all-repos|--clear]`);
    const flags = rest.filter(argument => argument.startsWith('-'));
    if (command === 'on-use' && flags.some(flag => flag !== '--json')) throw new Error('Use on-use for one repository without --all-repos or --clear.');
    const unknown = flags.find(flag => !['--all-repos', '--clear', '--json'].includes(flag));
    if (unknown) throw new Error(`Unsupported plugin ${command} option: ${unknown}`);
    if (flags.includes('--all-repos') && flags.includes('--clear')) throw new Error('Choose --all-repos or --clear, not both');
    if (!projectRoot && !flags.includes('--all-repos')) throw new Error('Repository brain required for repository activation. Use --all-repos for an explicit shared setting.');
    if (flags.includes('--clear')) {
      if (command === 'off') throw new Error('--clear removes a repository override; use it with on, not off');
      const cleared = await setPluginActive(id, true, { clear: true, projectRoot });
      const activation = cleared.activation || {};
      console.log(flags.includes('--json') ? JSON.stringify(cleared)
        : `♻️  ${id} follows the shared setting again in this repository (${activation.state || 'unknown'})`);
      if (!cleared.compilation.ok) process.exitCode = 1;
      return;
    }
    const result = await setPluginActive(id, command === 'on-use' ? command : command === 'on', { projectRoot, scope: flags.includes('--all-repos') ? 'shared' : 'project' });
    const activation = result.activation || {};
    if (flags.includes('--json')) console.log(JSON.stringify(result));
    else if (command === 'on-use') console.log(`${id} will activate on use in this repository.`);
    else {
      console.log(`${command === 'on' ? '✅' : '⛔'} ${id} ${command === 'on' ? 'enabled' : 'disabled'} for ${result.scope === 'shared' ? 'every repository' : 'this repository'} (${activation.state || 'unknown'})`);
      if (result.cleanup?.state === 'archived') console.log('Repository plugin state archived.');
      if (result.cleanup?.state === 'restored') console.log('Repository plugin state restored.');
      if (result.cleanup?.ok === false) console.error(`Cleanup pending. ${result.cleanup.error}`);
    }
    if (!result.compilation.ok || result.cleanup?.ok === false) process.exitCode = 1;
    return;
  }

  if (command === 'connection') {
    const { runPluginConnection } = await import('./connection.mjs');
    return runPluginConnection(rest);
  }

  if (command === 'chunks') {
    const { runPluginChunks } = await import('./chunks.mjs');
    return runPluginChunks(rest);
  }

  if (rest.includes('--help') || rest.includes('-h')) {
    printHelp();
    return;
  }

  if (command === 'replacements') {
    const keepAt = rest.indexOf('--keep');
    const keep = keepAt === -1 ? 1 : Number(rest[keepAt + 1]);
    if (!Number.isInteger(keep) || keep < 0) {
      console.error('Usage: total-recall plugin replacements [--prune] [--keep N] [--project] [--json]');
      process.exitCode = 1;
      return;
    }
    const dir = replacementArchiveDir(rest.includes('--project') ? projectPluginsDir(process.cwd()) : globalPluginsDir());
    const apply = rest.includes('--prune');
    const r = pruneReplacementArchives(dir, { keep, apply });
    if (rest.includes('--json')) { console.log(JSON.stringify({ ...r, applied: apply }, null, 2)); return; }
    const gb = (r.bytesFreed / 1073741824).toFixed(2);
    console.log(`\n  ${r.archiveDir}`);
    console.log(`  ${r.kept.length + r.removed.length} retained cop${r.kept.length + r.removed.length === 1 ? 'y' : 'ies'}; keeping ${r.kept.length}, ${apply ? 'removed' : 'would remove'} ${r.removed.length}, ${apply ? 'stripped' : 'would strip'} node_modules from ${r.stripped.length}`);
    console.log(`  ${apply ? 'Freed' : 'Would free'} ${gb} GB${apply ? '' : ' — run with --prune to apply'}\n`);
    return;
  }

  if (command === 'copies' || command === 'duplicates') {
    await manageProjectPluginCopies(rest);
    return;
  }

  if (command === 'available' || command === 'bundled') {
    await listAvailable(rest);
    return;
  }

  if (command === 'peers' || command === 'mesh') {
    await listPeers(rest);
    return;
  }

  if (command === 'search' || command === 'find') {
    await searchPlugins(rest);
    return;
  }

  if (command === 'share' || command === 'unshare') {
    await sharePlugin(rest, command === 'share');
    return;
  }

  if (command === 'create' || command === 'new' || command === 'init' || command === 'scaffold') {
    await createPlugin(rest);
    return;
  }

  if (command === 'bricks') {
    listProjectBricks(rest);
    return;
  }

  if (command === 'vendor' || command === 'add-brick') {
    await vendorPlugin(rest);
    return;
  }

  if (!command || command === 'list') {
    await listPlugins(rest);
    return;
  }

  if (command === 'library') {
    const catalog = await buildPluginCatalogWithProviders(process.cwd());
    const index = rest.indexOf('--plugin');
    if (index >= 0) {
      const id = rest[index + 1];
      if (!id || !catalog.plugins.some(plugin => plugin.id === id)) throw new Error('Selected plugin is not installed');
      catalog.plugins = catalog.plugins.filter(plugin => plugin.id === id);
      catalog.commands = catalog.commands.filter(entry => entry.plugin === id);
      if (Array.isArray(catalog.capabilities)) {
        catalog.capabilities = catalog.capabilities.filter(entry => entry.plugin === id);
      }
    }
    if (rest.includes('--compact')) console.log(JSON.stringify(compactPluginCatalog(catalog, index >= 0 ? rest[index + 1] : undefined)));
    else if (rest.includes('--json')) console.log(JSON.stringify(catalog));
    else for (const entry of catalog.commands) console.log(`${entry.command} [${entry.effect || 'undeclared effect'}] — ${entry.description}`);
    return;
  }

  if (command === 'install' || command === 'add') {
    await installPlugin(rest);
    return;
  }

  if (command === 'update' || command === 'upgrade') {
    const { updateInstalledPlugins } = await import('../../core/plugin-updates.mjs');
    const { recompileAfterPluginMutation } = await import('../../core/plugin-store.mjs');
    // Only the shared plugin folder is maintained; repos switch shared plugins on and off.
    const report = await updateInstalledPlugins({ roots: [(await import('node:os')).homedir()], dryRun: rest.includes('--check') });
    if (report.updated > 0) await recompileAfterPluginMutation(process.cwd(), true);
    if (rest.includes('--json')) console.log(JSON.stringify(report, null, 2));
    else {
      const mark = { updated: '⬆️ ', 'linked-updated': '⬆️ ', current: '✅', behind: '⏳', 'linked-behind': '⏳', failed: '❌', linked: '🔗', pinned: '📌', package: '📦', unmanaged: '⚠️ ' };
      for (const row of report.results) console.log(`${mark[row.status] || '•'} ${row.id || row.root} ${row.status}${row.version ? ` v${row.version}` : ''}${row.behind ? ` (${row.behind} commit${row.behind === 1 ? '' : 's'})` : ''}${row.reason && row.reason !== 'up to date' ? ` — ${row.reason}` : ''}${row.error ? ` — ${row.error}` : ''}`);
      console.log(`\n${report.updated} updated, ${report.failed} failed, ${report.unmanaged} with no install source`);
    }
    if (report.failed) process.exitCode = 1;
    return;
  }

  if (command === 'remove' || command === 'rm' || command === 'uninstall') {
    await removePlugin(rest);
    return;
  }

  if (command === 'publish' || command === 'deploy-store') {
    await publishPluginToStore(rest);
    return;
  }

  if (command === 'monetize') {
    await monetizePlugin(rest);
    return;
  }

  if (command === 'license' || command === 'lic') {
    await managePluginLicense(rest);
    return;
  }

  if (command === 'info' || command === 'show') {
    const id = rest.find(a => !a.startsWith('-'));
    if (!id) {
      console.error('❌ Error: Missing plugin ID. Usage: total-recall plugin info <id>');
      process.exit(1);
    }
    const plugin = getPlugin(id, process.cwd());
    if (!plugin) {
      console.error(`❌ Plugin '${id}' is not installed. See: npx total-recall plugin available`);
      process.exit(1);
    }
    const d = describePlugin(plugin);
    if (rest.includes('--json')) {
      console.log(JSON.stringify({ ...d, manifest: plugin.manifest }, null, 2));
      return;
    }

    const src = d.source.kind === 'peer' ? `peer ${d.source.peer_hostname} (${d.source.ref})` : `${d.source.kind} (${d.source.ref})`;
    console.log(`\n🔌 Plugin: ${d.name}`);
    console.log(`   ID:          ${d.id}`);
    console.log(`   Version:     v${d.version}`);
    console.log(`   Description: ${d.description || '—'}`);
    if (d.use_cases.length) console.log(`   Use cases:   ${d.use_cases.join(', ')}`);
    console.log(`   Scope:       ${d.scope}${d.linked ? ' (symlinked)' : ''}`);
    console.log(`   Directory:   ${d.dir}`);
    console.log(`   Source:      ${src}`);
    console.log(`   Installed:   ${d.installed_at || 'unknown (no install record)'}`);
    console.log(`   sha256:      ${d.sha256 || '—'}${d.modified_since_install ? '  (changed since install)' : ''}`);
    console.log(`   Shared:      ${d.shared ? 'yes' : 'no'}`);
    if (d.share_url) console.log(`   Share link:  ${d.share_url}`);
    console.log(`   Valid:       ${d.valid ? '✅ Yes' : '❌ No'}`);
    for (const e of d.errors) console.log(`     - ${e}`);
    for (const w of d.warnings || []) console.log(`   ⚠️  ${w}`);

    if (plugin.manifest?.monetization) {
      const mon = getPluginMonetization(plugin);
      console.log(`   Monetization: Model: ${mon.model} (${mon.priceFormatted})`);
      if (mon.license_key_secret) console.log(`   License Secret: ${mon.license_key_secret}`);
      if (mon.checkout_url) console.log(`   Checkout:    ${mon.checkout_url}`);
    }

    if (d.cli?.command) console.log(`   CLI Command: total-recall ${d.cli.command}`);
    if (d.categories.length > 0) {
      console.log(`   SSSS Categories:`);
      for (const c of d.categories) console.log(`     - ${c.name} (${c.node_type || 'memory'}): ${c.description || ''}`);
    }
    if (d.tasks.length > 0) {
      console.log(`   Scheduled Tasks:`);
      for (const t of d.tasks) {
        console.log(`     - [${t.schedule}] ${t.command} — ${t.intent} (last run: ${t.last_run || 'not yet'})`);
      }
    }
    console.log();
    return;
  }

  if (command === '--help' || command === '-h' || command === 'help') {
    printHelp();
    return;
  }

  console.error(`❌ Unknown plugin command: '${command}'`);
  printHelp();
  process.exit(1);
}

export default run;
