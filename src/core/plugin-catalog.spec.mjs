import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// R-37: a plugin install compiles with embeddings ON. This spec asserts catalog
// refresh, not embeddings, so it injects deterministic offline builders instead
// of letting the compile reach a network provider. Dependency injection only —
// never a switch that turns embeddings off.
vi.mock('./embeddings.mjs', async importOriginal => ({
  ...await importOriginal(),
  buildEmbeddingsIndex: vi.fn(async (nodes, derivedDir) => ({ built: 0, skipped: nodes.length, failed: 0, derivedDir })),
}));
vi.mock('./cli-semantic-index.mjs', async importOriginal => ({
  ...await importOriginal(),
  buildCliSemanticIndex: vi.fn(async () => ({ total: 0, built: 0, skipped: 0, failed: 0 })),
}));

import { buildPluginCatalog, refreshPluginCatalog, compactPluginCatalog } from './plugin-catalog.mjs';
import { compileSurface } from './surface.mjs';
import { installPlugin, uninstallPlugin, describePlugin } from './plugin-distribution.mjs';
import { getPlugin } from './plugin-loader.mjs';
import { spawnSync } from 'node:child_process';
import { PACKAGE_ROOT } from './plugin-loader.mjs';

describe('plugin inventory and CLI library lifecycle', () => {
  let root, previous;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-catalog-'));
    previous = { agent: process.env._TR_TEST_AGENT_DIR };
    process.env._TR_TEST_AGENT_DIR = path.join(root, 'global-agent');
    fs.mkdirSync(path.join(root, '.agent'), { recursive: true });
    const config = path.join(root, '.agent/skills/total-recall/config'); fs.mkdirSync(config, { recursive: true });
    fs.writeFileSync(path.join(config, 'clients.json'), JSON.stringify(['codex', 'claude-code', 'antigravity']));
  });
  afterEach(() => {
    for (const [key, value] of [['_TR_TEST_AGENT_DIR', previous.agent]]) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    fs.rmSync(root, { recursive: true, force: true });
  });
  function source() {
    const dir = path.join(root, 'source'); fs.mkdirSync(dir);
    const manifest = { id: 'catalog-example', name: 'Example', version: '1.0.0', description: 'Inspect example records',
      cli: { command: 'example', handler: 'cli.mjs', subcommands: [{ name: 'list', effect: 'read', output: 'json', args: [] }] },
      ui: { home: 'home', design_tokens: 'DESIGN.md', elements: [{ id: 'home', kind: 'panel', tag: 'tr-fixture-home', module: 'ui/home.js' }] } };
    fs.writeFileSync(path.join(dir, 'plugin.json'), JSON.stringify(manifest));
    fs.writeFileSync(path.join(dir, 'cli.mjs'), "throw new Error('Catalog must never execute this handler');");
    return dir;
  }
  const derived = () => path.join(root, '.agent/skills/total-recall/memory-derived');

  it('actual install and removal refresh both derived catalogs and compiled instructions', async () => {
    const result = await installPlugin(source(), { projectRoot: root });
    expect(result.compilation.ok).toBe(true);
    // The installed-grid response must retain the same command contract as detail.
    expect(describePlugin(getPlugin('catalog-example', root)).manifest.cli.subcommands[0]).toMatchObject({ name: 'list', effect: 'read', output: 'json', args: [] });
    const inventory = JSON.parse(fs.readFileSync(path.join(derived(), 'plugin-inventory.json')));
    const library = JSON.parse(fs.readFileSync(path.join(derived(), 'cli-library.json')));
    expect(inventory.plugins.map(p => p.id)).toContain('catalog-example');
    expect(library.commands.find(c => c.name === 'list' && c.plugin === 'catalog-example')).toMatchObject({ command: 'total-recall example list', declarationComplete: true });
    const cli = spawnSync(process.execPath, [path.join(PACKAGE_ROOT, 'bin/total-recall.mjs'), 'plugin', 'library', '--plugin', 'catalog-example', '--json'], { cwd: root, env: process.env, encoding: 'utf8', timeout: 30000 });
    expect(cli.status, cli.stderr).toBe(0);
    expect(JSON.parse(cli.stdout).commands[0].command).toBe('total-recall example list');
    // ODC-R4: the plugin reaches agents through the library above, never as a list in an entry file.
    for (const file of ['AGENTS.md', 'INSTRUCTIONS.md', 'CLAUDE.md', '.agents/rules/AGENTS.md']) {
      const entry = fs.readFileSync(path.join(root, file), 'utf8');
      expect(entry).toContain('total-recall plugin library');
      expect(entry).not.toContain('catalog-example');
    }
    const removed = await uninstallPlugin('catalog-example', { projectRoot: root });
    expect(removed.compilation.ok).toBe(true);
    expect(JSON.parse(fs.readFileSync(path.join(derived(), 'cli-library.json'))).commands.some(c => c.plugin === 'catalog-example')).toBe(false);
  });

  it('manifest edits invalidate compilation even when vault content is unchanged', async () => {
    const installed = await installPlugin(source(), { projectRoot: root });
    const file = path.join(installed.plugin.dir, 'plugin.json');
    const manifest = JSON.parse(fs.readFileSync(file));
    manifest.cli.subcommands.push({ name: 'inspect', effect: 'read' }); fs.writeFileSync(file, JSON.stringify(manifest));
    const result = await compileSurface({ vaultDir: path.join(root, '.agent/skills/total-recall/memory-vault'), skillsDir: path.join(root, '.agent/skills'),
      derivedDir: derived(), instructionsFile: path.join(root, '.agent/INSTRUCTIONS.md'), semantic: false });
    expect(result.skipped).not.toBe(true);
    const library = JSON.parse(fs.readFileSync(path.join(derived(), 'cli-library.json')));
    expect(library.commands.find(c => c.name === 'inspect')).toMatchObject({ declarationComplete: false, args: null, output: null });
  });

  it('invalid manifests stay in the inventory but never expose callable operations', () => {
    const dir = source();
    const fake = [{ id: 'invalid-example', dir, scope: 'project', valid: false, errors: ['invalid manifest'], manifest: { cli: { command: 'invalid', handler: 'cli.mjs', subcommands: [{ name: 'send', effect: 'send' }] } } }];
    const library = buildPluginCatalog(root, { discover: () => fake });
    expect(library.plugins[0].valid).toBe(false); expect(library.commands).toEqual([]);
  });

  it('keeps overrides, empty ownership and incomplete commands visible without exposing full declarations', () => {
    const plugin = { id: 'example', namespace: 'eg', valid: true, callable: true, scope: 'global',
      activation: { enabled: false, overridden: true, source: 'project' },
      declaration: { cli: { alias: 'sample' }, gate: { tasks: ['inspect'], owned_commands: [] } } };
    const catalog = { fingerprint: 'rev', plugins: [plugin, { ...plugin, id: 'bad', valid: false }],
      capabilities: [{ kind: 'composed', name: 'mine', scope: 'project', shadows: ['global'], callable: true }] };
    const view = compactPluginCatalog(catalog);
    expect(view.plugins[0]).toMatchObject({ state: 'inactive', override: 'project', owned: 0, alias: 'sample' });
    expect(view.plugins[0]).not.toHaveProperty('declaration');
    expect(view.plugins[1].state).toBe('invalid');
    expect(view.composed[0]).toMatchObject({ state: 'incomplete', shadows: ['global'], missing: ['description', 'effect'] });
    expect(compactPluginCatalog(catalog, 'example').composed).toEqual([]);
  });

  it.each([
    ['import', 'import("file://TARGET")'],
    ['script', 'spawnSync(process.execPath, ["TARGET", ...args])'],
    ['script', 'spawnSync(args[0], ["-I", "TARGET", args[1]])'],
  ])('detects a stale worktree %s without executing %s', (reason, expression) => {
    const dir = path.join(root, 'commands');
    const target = path.join(root, 'worktrees', 'pilot.mjs');
    fs.mkdirSync(dir);
    fs.mkdirSync(path.dirname(target));
    fs.writeFileSync(path.join(dir, 'pilot.mjs'), '// @description Run pilot\n// @risk write\nexport function run(){ return ' + expression.replace('TARGET', target) + '; }');
    const snapshot = () => compactPluginCatalog(buildPluginCatalog(root, {
      discover: () => [], commandDirs: [{ scope: 'project', dir }],
    }));
    const missing = snapshot();
    expect(missing.composed[0]).toMatchObject({ state: 'incomplete', missing: [reason] });
    expect(JSON.stringify(missing)).not.toContain(target);
    fs.writeFileSync(target, 'throw Error("must never load")');
    const present = snapshot();
    expect(present.fingerprint).not.toBe(missing.fingerprint);
    expect(present.composed[0].state).toBe('callable');
  });

  it('empty catalogs overwrite stale derived entries without importing code', () => {
    fs.mkdirSync(derived(), { recursive: true });
    fs.writeFileSync(path.join(derived(), 'cli-library.json'), '{"stale":true}');
    const catalog = refreshPluginCatalog(derived(), root, { discover: () => [] });
    expect(catalog.commands).toEqual([]);
    expect(JSON.parse(fs.readFileSync(path.join(derived(), 'cli-library.json'))).fingerprint).toBe(catalog.fingerprint);
  });

  it('installed files and record remain accounted for when an instruction surface cannot be written', async () => {
    fs.mkdirSync(path.join(root, 'INSTRUCTIONS.md'));
    const result = await installPlugin(source(), { projectRoot: root });
    expect(result.compilation.ok).toBe(false);
    expect(result.compilation.error).toContain('instruction surface');
    expect(fs.existsSync(path.join(result.plugin.dir, 'plugin.json'))).toBe(true);
    expect(fs.existsSync(path.join(root, 'global-agent/skills/total-recall/memory-vault/system/plugins/catalog-example.md'))).toBe(true);
  });

  it('compiles a linked instruction target without replacing the link or authored wording', async () => {
    const target = path.join(root, 'AGENTS.md');
    fs.writeFileSync(target, '# Authored operating rules\nKeep this wording.\n');
    fs.symlinkSync('AGENTS.md', path.join(root, 'CLAUDE.md'));
    const result = await installPlugin(source(), { projectRoot: root });
    expect(result.compilation.ok).toBe(true);
    expect(fs.lstatSync(path.join(root, 'CLAUDE.md')).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(target, 'utf8')).toContain('Keep this wording.');
    expect(fs.readFileSync(target, 'utf8')).toContain('Total Recall: start here');
    expect(fs.readFileSync(target, 'utf8')).not.toContain('catalog-example');
  });

  it('reports an out-of-project linked instruction target without touching it', async () => {
    const target = `${root}-external.md`;
    fs.writeFileSync(target, '# Separate project instructions\n');
    try {
      fs.symlinkSync(target, path.join(root, 'CLAUDE.md'));
      const result = await installPlugin(source(), { projectRoot: root });
      expect(result.compilation.ok).toBe(false);
      expect(result.compilation.error).toContain('outside the selected project');
      expect(fs.readFileSync(target, 'utf8')).toBe('# Separate project instructions\n');
      expect(fs.lstatSync(path.join(root, 'CLAUDE.md')).isSymbolicLink()).toBe(true);
    } finally { fs.rmSync(target, { force: true }); }
  });
});
