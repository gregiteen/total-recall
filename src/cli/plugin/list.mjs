import { listInstalledPlugins, unplacedTasks } from '../../core/plugin-store.mjs';
import { projectPluginsDir, globalPluginsDir } from '../../core/plugin-loader.mjs';
import { findDefaultPluginGaps } from '../../core/required-plugins.mjs';

function stripAnsi(str) {
  return String(str || '').replace(/\x1b\[[0-9;]*m/g, '');
}

function padAnsi(str, targetLen) {
  const visibleLen = stripAnsi(str).length;
  const paddingNeeded = Math.max(0, targetLen - visibleLen);
  return String(str || '') + ' '.repeat(paddingNeeded);
}

function clip(str, len) {
  const s = String(str || '');
  return s.length > len ? s.slice(0, len - 1) + '…' : s;
}

export async function listPlugins(args = []) {
  const isJson = args.includes('--json');
  const plugins = listInstalledPlugins(process.cwd());
  const defaultGaps = findDefaultPluginGaps();
  for (const gap of defaultGaps) {
    const plugin = plugins.find(entry => entry.id === gap.id);
    const installation = { status: gap.status, error: gap.error, repair: 'total-recall update --defaults' };
    if (plugin) plugin.default_installation = installation;
    else plugins.push({
      id: gap.id, core: true, scope: 'global', version: null, valid: false,
      errors: [gap.error], source: { kind: 'bundled' }, default_installation: installation,
    });
  }

  if (isJson) {
    console.log(JSON.stringify(plugins, null, 2));
    return;
  }

  console.log(`\n🔌 Total Recall — Installed Plugins\n`);

  if (plugins.length === 0) {
    console.log(`  No plugins installed in ${projectPluginsDir(process.cwd())}`);
    console.log(`  or globally in ${globalPluginsDir()}.`);
    console.log('  See what you can install: npx total-recall plugin available\n');
    return;
  }

  const cols = [
    ['Plugin ID', 22],
    ['Version', 9],
    ['Scope', 8],
    ['Source', 22],
    ['Shared', 7],
    ['Status', 10]
  ];
  const line = (l, m, r) => l + cols.map(([, w]) => '─'.repeat(w + 2)).join(m) + r;
  const row = (cells) => '│ ' + cells.map((c, i) => padAnsi(c, cols[i][1])).join(' │ ') + ' │';

  console.log(line('┌', '┬', '┐'));
  console.log(row(cols.map(([h]) => h)));
  console.log(line('├', '┼', '┤'));

  for (const p of plugins) {
    // The filesystem decides whether it is a link; an older record may still call it a copy.
    const source = p.linked ? 'link' : p.source.kind === 'peer' ? `peer ${p.source.peer_hostname}` : p.source.kind;
    const status = p.default_installation || !p.valid
      ? `\x1b[31m${p.default_installation?.status || 'invalid'}\x1b[0m`
      : p.modified_since_install ? '\x1b[33mmodified\x1b[0m' : '\x1b[32mok\x1b[0m';
    console.log(row([
      `\x1b[1m${clip(p.id, 22)}\x1b[0m`,
      p.version ? `v${p.version}` : '—',
      p.scope,
      clip(source, 22),
      p.shared ? 'yes' : 'no',
      status
    ]));
  }

  console.log(line('└', '┴', '┘'));

  const invalid = plugins.filter(p => !p.valid && !p.default_installation);
  if (invalid.length > 0) {
    console.log(`\n⚠️  Manifest problems:`);
    for (const inv of invalid) {
      console.log(`  ${inv.id}:`);
      for (const err of inv.errors) console.log(`    - ${err}`);
    }
  }
  const unplaced = unplacedTasks(plugins);
  if (unplaced.length > 0) {
    console.log(`\n⚠️  Scheduled tasks that never run (selected-node task with no node selected):`);
    for (const task of unplaced) console.log(`  ${task.plugin}: ${task.command}  [${task.schedule}]`);
    console.log('  Inspect them with: total-recall automations list --local --source plugin-tasks --state unplaced');
  }
  if (defaultGaps.length) {
    console.log('\n  Shared default plugins need attention:');
    for (const gap of defaultGaps) console.log(`    - ${gap.error}`);
    console.log('  Repair shared defaults with: total-recall update --defaults');
  }
  const modified = plugins.filter(p => p.modified_since_install);
  if (modified.length > 0) {
    console.log(`\nℹ️  Changed on disk since install (content hash differs): ${modified.map(p => p.id).join(', ')}`);
  }

  console.log();
}
