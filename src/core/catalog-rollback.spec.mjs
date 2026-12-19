import { expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { stageHarnessPackage } from '../../scripts/stage-harness-package.mjs';
import { PACKAGE_ROOT } from './plugin-loader.mjs';

// Release rehearsal. Require a separate installed baseline and use the same
// locked dependencies for both archives, as in verify-harness-install.
it.runIf(process.env.TR_REPLAY_CATALOG_ROLLBACK === '1')('restores installed catalog and activation after a packaged upgrade', async () => {
  const binary = process.env.PATH.split(path.delimiter)
    .map(dir => path.join(dir, 'total-recall')).find(file => fs.existsSync(file));
  const baseline = path.resolve(path.dirname(fs.realpathSync(binary)), '..');
  expect(baseline).not.toBe(PACKAGE_ROOT);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-catalog-rollback-'));
  try {
    const project = path.join(root, 'project');
    const home = path.join(root, 'home');
    const active = path.join(root, 'active');
    const env = { HOME: home, PATH: process.env.PATH, TMPDIR: root, npm_config_cache: path.join(root, 'cache') };
    fs.mkdirSync(home);
    const dir = path.join(home, '.agent/skills/total-recall/plugins/catalog-example');
    fs.mkdirSync(dir, { recursive: true });
    fs.mkdirSync(path.join(project, '.agent/skills/total-recall/memory-vault'), { recursive: true });
    const manifest = JSON.stringify({
      id: 'catalog-example', name: 'Example', version: '1.0.0', description: 'Inspect example records',
      cli: { command: 'example', handler: 'cli.mjs', subcommands: [{ name: 'list', effect: 'read', output: 'json', args: [] }] },
      ui: { home: 'home', design_tokens: 'DESIGN.md', elements: [{ id: 'home', kind: 'panel', tag: 'tr-fixture-home', module: 'ui/home.js' }] },
    });
    fs.writeFileSync(path.join(dir, 'plugin.json'), manifest);
    fs.writeFileSync(path.join(dir, 'cli.mjs'), "throw new Error('Discovery executed a handler')");
    const cli = (...args) => execFileSync(process.execPath, [path.join(active, 'bin/total-recall'), ...args],
      { cwd: project, env, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 }).trim();
    const library = () => JSON.parse(cli('plugin', 'library', '--plugin', 'catalog-example', '--json'));
    const help = () => JSON.parse(cli('help', 'example list', '--json'));
    function checkProjection(enabled) {
      const read = file => JSON.parse(fs.readFileSync(path.join(project, '.agent/skills/total-recall/memory-derived', file)));
      const inventory = read('plugin-inventory.json');
      const commands = read('cli-library.json');
      expect(commands.fingerprint).toBe(inventory.fingerprint);
      expect(commands.fingerprint).toBe(library().fingerprint);
      expect(inventory.plugins.find(p => p.id === 'catalog-example').activation.enabled).toBe(enabled);
    }
    async function stage(source, name) {
      const archive = execFileSync('npm', ['pack', '--silent', '--ignore-scripts', '--pack-destination', root],
        { cwd: source, env, encoding: 'utf8' }).trim().split('\n').at(-1);
      await stageHarnessPackage(path.join(root, archive), path.join(PACKAGE_ROOT, 'node_modules'), path.join(root, name));
      return JSON.parse(fs.readFileSync(path.join(source, 'package.json'))).version;
    }
    function select(name, version) {
      fs.symlinkSync(name, active + '.next');
      fs.renameSync(active + '.next', active);
      expect(cli('--version')).toBe('total-recall v' + version);
    }
    const before = await stage(baseline, 'before');
    const after = await stage(PACKAGE_ROOT, 'candidate');
    expect(after).not.toBe(before);
    select('before', before);
    const original = library();
    expect(original.commands[0].command).toBe('total-recall example list');
    cli('plugin', 'off', 'catalog-example');
    const disabled = library();
    expect(disabled.plugins[0].activation.enabled).toBe(false);
    checkProjection(false);
    select('candidate', after);
    expect(library().plugins[0].activation.enabled).toBe(false);
    expect(JSON.parse(cli('plugin', 'library', '--compact', '--plugin', 'catalog-example')).plugins[0].state).toBe('inactive');
    expect(help()).toMatchObject({ matches: [], unavailable: { state: 'inactive' } });
    cli('plugin', 'on', 'catalog-example');
    checkProjection(true);
    expect(help().matches[0]).toMatchObject({ verb: original.commands[0].command, effect: 'read' });
    expect(library().commands[0]).toMatchObject({ command: 'total-recall example list', effect: 'read' });
    cli('plugin', 'off', 'catalog-example');
    checkProjection(false);
    expect(help()).toMatchObject({ matches: [], unavailable: { state: 'inactive' } });
    select('before', before);
    expect(library()).toEqual(disabled);
    cli('plugin', 'off', 'catalog-example');
    checkProjection(false);
    expect(fs.readFileSync(path.join(dir, 'plugin.json'), 'utf8')).toBe(manifest);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 120000);
