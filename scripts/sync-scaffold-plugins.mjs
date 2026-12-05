#!/usr/bin/env node
// Refresh the scaffold's pinned plugin copies and scripts/scaffold-plugins.json
// from each plugin's owner repository beside this one, or its installed copy where there is none. `--check` reports drift and exits 1 without writing.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { findOwnerRepos, syncScaffoldPlugins } from '../src/core/scaffold-plugins.mjs';
import { DEFAULT_PLUGIN_IDS, NPM_DEFAULT_PLUGIN_EXPORTS } from '../src/core/default-plugins.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const lock = JSON.parse(fs.readFileSync(path.join(root, 'scripts', 'scaffold-plugins.json'), 'utf8'));
const args = process.argv.slice(2);
if (args.includes('--help') || args.includes('-h')) {
  console.log(`Usage: npm run sync:scaffold-plugins -- [--plugin <id>] [--source <directory>] [--check]

Sync the selected plugin's public release files into the Core scaffold and update its pinned hash lock.
--source requires --plugin. --check reports drift without writing. Without --plugin, sync all bundled plugins.
`);
} else {
const { values: { plugin, source, check } } = parseArgs({ options: {
  plugin: { type: 'string' }, source: { type: 'string' }, check: { type: 'boolean' },
} });
const bundled = [...new Set([...DEFAULT_PLUGIN_IDS, ...Object.keys(lock).map(k => k.split('/')[0])])]
  .filter(id => !Object.hasOwn(NPM_DEFAULT_PLUGIN_EXPORTS, id));
if (source && !plugin) throw new Error('--source requires --plugin <id>');
if (plugin === 'skill-manager') {
  if (source) throw new Error('Skill Manager must come from the pinned npm artifact');
  const { readScaffoldSkillArtifact } = await import('./scaffold-skill-artifact.mjs');
  readScaffoldSkillArtifact(root);
  console.log('Verified Skill Manager runtime dependency pin');
  process.exit(0);
}
if (plugin && !bundled.includes(plugin)) throw new Error('Unknown scaffold plugin ' + plugin);
const ids = plugin ? [plugin] : bundled;
const owners = findOwnerRepos(root);
const sources = new Map(ids.filter(id => owners.has(id)).map(id => [id, owners.get(id)]));
if (source) sources.set(plugin, path.resolve(source));
for (const id of ids) console.log(`source   ${id}: ${sources.get(id) ? path.relative(root, sources.get(id)) : 'installed copy'}`);
const { changes, files } = syncScaffoldPlugins({ root, ids, write: !check, sources, preserveUnselected: Boolean(plugin) });
for (const c of changes) console.log(`${c.change.padEnd(8)} ${c.file}`);
console.log(`${check ? 'Checked' : 'Synced'} ${ids.join(', ')}: ${files} pinned files, ${changes.length} change(s)${check && changes.length ? ' — run without --check to apply' : ''}`);
if (check && changes.length) process.exitCode = 1;
}
