/**
 * Launch plan P-02 to P-05: a default plugin refreshed by the package is replaced
 * atomically, its record follows what is on disk, a link is owner-managed, and the
 * update check says whether a default matches the bundle this package ships.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { replacePluginAtomic, recoverInterruptedReplace, hashPluginDir } from './plugin-bundle.mjs';
import { ensureRequiredPlugins } from './required-plugins.mjs';
import { installPlugin } from './plugin-distribution.mjs';
import { describePlugin, ensurePluginRecord, patchPluginRecord, readPluginRecord, reconcilePluginRecords, taskPlacement, unplacedTasks } from './plugin-store.mjs';
import { globalPluginsDir, readPluginsDir, listBundledPlugins } from './plugin-loader.mjs';
import { checkPlugin, defaultPackageState } from './plugin-updates.mjs';
import { writeFixturePlugin } from './testing/plugin-fixture.mjs';

let tmp;
let previous;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-refresh-'));
  previous = process.env._TR_TEST_AGENT_DIR;
  process.env._TR_TEST_AGENT_DIR = path.join(tmp, 'home-agent');
});

afterEach(() => {
  if (previous === undefined) delete process.env._TR_TEST_AGENT_DIR; else process.env._TR_TEST_AGENT_DIR = previous;
  fs.rmSync(tmp, { recursive: true, force: true });
});

const sharedBrain = () => path.dirname(globalPluginsDir());
const installed = (id) => readPluginsDir(globalPluginsDir(), 'global').find((p) => p.id === id);
const events = () => {
  const dir = path.join(sharedBrain(), 'memory-vault', '.events');
  if (!fs.existsSync(dir)) return '';
  return fs.readdirSync(dir).filter((f) => f.endsWith('.jsonl')).map((f) => fs.readFileSync(path.join(dir, f), 'utf8')).join('\n');
};

function fixturePair() {
  const plugins = path.join(tmp, 'plugins');
  const dest = path.join(plugins, 'demo');
  fs.mkdirSync(path.join(dest, 'node_modules', 'dep'), { recursive: true });
  fs.writeFileSync(path.join(dest, 'plugin.json'), '{"id":"demo","version":"1.0.0"}');
  fs.writeFileSync(path.join(dest, 'old-only.mjs'), 'old\n');
  fs.writeFileSync(path.join(dest, 'node_modules', 'dep', 'index.js'), 'installed\n');
  const source = path.join(tmp, 'source');
  fs.mkdirSync(path.join(source, 'lib'), { recursive: true });
  fs.writeFileSync(path.join(source, 'plugin.json'), '{"id":"demo","version":"2.0.0"}');
  fs.writeFileSync(path.join(source, 'lib', 'new.mjs'), 'new\n');
  return { plugins, dest, source };
}

describe('atomic replacement of an installed plugin', () => {
  it('replaces the files, keeps installed dependencies and leaves nothing behind', () => {
    const { plugins, dest, source } = fixturePair();
    replacePluginAtomic(source, plugins, 'demo');
    expect(JSON.parse(fs.readFileSync(path.join(dest, 'plugin.json'), 'utf8')).version).toBe('2.0.0');
    expect(fs.existsSync(path.join(dest, 'old-only.mjs'))).toBe(false);
    expect(fs.readFileSync(path.join(dest, 'lib', 'new.mjs'), 'utf8')).toBe('new\n');
    expect(fs.readFileSync(path.join(dest, 'node_modules', 'dep', 'index.js'), 'utf8')).toBe('installed\n');
    expect(fs.readdirSync(plugins)).toEqual(['demo']);
  });

  it('applies the shared exclusions: dotfiles, links and dependencies in the source are not copied', () => {
    const { plugins, dest, source } = fixturePair();
    fs.writeFileSync(path.join(source, '.env'), 'SECRET=1');
    fs.symlinkSync(os.tmpdir(), path.join(source, 'escape'));
    fs.mkdirSync(path.join(source, 'node_modules', 'theirs'), { recursive: true });
    fs.writeFileSync(path.join(source, 'node_modules', 'theirs', 'index.js'), 'theirs\n');
    replacePluginAtomic(source, plugins, 'demo');
    expect(fs.existsSync(path.join(dest, '.env'))).toBe(false);
    expect(fs.lstatSync(path.join(dest, 'escape'), { throwIfNoEntry: false })).toBeUndefined();
    expect(fs.existsSync(path.join(dest, 'node_modules', 'theirs'))).toBe(false);
    expect(fs.existsSync(path.join(dest, 'node_modules', 'dep', 'index.js'))).toBe(true);
  });

  it.each([
    ['the new copy cannot be moved into place', 2],
    ['the dependencies cannot be moved across', 3],
  ])('restores the previous complete copy when %s', (_label, failAt) => {
    const { plugins, dest, source } = fixturePair();
    let calls = 0;
    const rename = (from, to) => {
      calls += 1;
      if (calls === failAt) throw new Error('disk full');
      fs.renameSync(from, to);
    };
    expect(() => replacePluginAtomic(source, plugins, 'demo', { rename })).toThrow('disk full');
    expect(JSON.parse(fs.readFileSync(path.join(dest, 'plugin.json'), 'utf8')).version).toBe('1.0.0');
    expect(fs.readFileSync(path.join(dest, 'old-only.mjs'), 'utf8')).toBe('old\n');
    expect(fs.readFileSync(path.join(dest, 'node_modules', 'dep', 'index.js'), 'utf8')).toBe('installed\n');
    expect(fs.existsSync(path.join(dest, 'lib'))).toBe(false);
    expect(fs.readdirSync(plugins)).toEqual(['demo']);
  });

  it('leaves the installed copy untouched when the source cannot be staged', () => {
    const { plugins, dest, source } = fixturePair();
    fs.rmSync(path.join(source, 'plugin.json'));
    expect(() => replacePluginAtomic(source, plugins, 'demo')).toThrow(/no plugin\.json/);
    expect(fs.readFileSync(path.join(dest, 'old-only.mjs'), 'utf8')).toBe('old\n');
    expect(fs.readdirSync(plugins)).toEqual(['demo']);
  });

  it('refuses to replace a link, which is its owner\'s checkout', () => {
    const { plugins, dest, source } = fixturePair();
    const checkout = path.join(tmp, 'checkout');
    fs.renameSync(dest, checkout);
    fs.symlinkSync(checkout, dest);
    expect(() => replacePluginAtomic(source, plugins, 'demo')).toThrow(/linked/);
    expect(fs.readFileSync(path.join(checkout, 'old-only.mjs'), 'utf8')).toBe('old\n');
  });

  it('moves a copy set aside by an interrupted replacement back when the plugin is missing', () => {
    const { plugins, dest } = fixturePair();
    const aside = path.join(plugins, '.replaced-demo-0a1b2c3d');
    fs.renameSync(dest, aside);
    expect(recoverInterruptedReplace(plugins, 'demo')).toMatchObject({ restored: '.replaced-demo-0a1b2c3d' });
    expect(fs.readFileSync(path.join(dest, 'node_modules', 'dep', 'index.js'), 'utf8')).toBe('installed\n');
  });

  it('keeps a recent set-aside copy another process may be using and removes an old one', () => {
    const { plugins, dest } = fixturePair();
    const recent = path.join(plugins, '.replaced-demo-11111111');
    const old = path.join(plugins, '.replaced-demo-22222222');
    fs.cpSync(dest, recent, { recursive: true });
    fs.cpSync(dest, old, { recursive: true });
    const hourAgo = new Date(Date.now() - 3600_000);
    fs.utimesSync(old, hourAgo, hourAgo);
    const result = recoverInterruptedReplace(plugins, 'demo');
    expect(result).toEqual({ restored: null, removed: ['.replaced-demo-22222222'] });
    expect(fs.existsSync(recent)).toBe(true);
    // Another plugin's set-aside copy is never touched.
    expect(recoverInterruptedReplace(plugins, 'dem').removed).toEqual([]);
  });
});

describe('default plugin refresh by the package', () => {
  it('restores a default left set aside by an interrupted refresh instead of reseeding over it', () => {
    const brain = sharedBrain();
    ensureRequiredPlugins(brain);
    const dir = path.join(brain, 'plugins', 'security');
    fs.appendFileSync(path.join(dir, 'README.md'), '\nlocal note\n');
    fs.renameSync(dir, path.join(brain, 'plugins', '.replaced-security-0a1b2c3d'));
    ensureRequiredPlugins(brain);
    expect(fs.readFileSync(path.join(dir, 'README.md'), 'utf8')).toContain('local note');
  }, 60_000);

  it('reports a refreshed default as unmodified once records are reconciled, with the old hash kept in an event', async () => {
    const brain = sharedBrain();
    ensureRequiredPlugins(brain);
    const dir = path.join(brain, 'plugins', 'security');
    const manifestFile = path.join(dir, 'plugin.json');
    const shippedManifest = fs.readFileSync(manifestFile, 'utf8');
    // An older release is installed and recorded...
    fs.writeFileSync(manifestFile, JSON.stringify({ ...JSON.parse(shippedManifest), version: '0.0.1' }));
    const before = await ensurePluginRecord(installed('security'), { forceRefresh: true });
    // ...then the package refreshes it during bootstrap, where no record can be written.
    ensureRequiredPlugins(brain);
    expect(fs.readFileSync(manifestFile, 'utf8')).toBe(shippedManifest);
    expect(describePlugin(installed('security')).modified_since_install).toBe(true);

    const changes = await reconcilePluginRecords();
    expect(changes).toEqual([expect.objectContaining({ id: 'security', reason: 'package-refresh', previous_sha256: before.sha256, source: { kind: 'bundled', ref: 'security' } })]);
    const after = describePlugin(installed('security'));
    expect(after).toMatchObject({ modified_since_install: false, managed_by: 'package', source: { kind: 'bundled', ref: 'security' } });
    expect(after.installed_sha256).toBe(hashPluginDir(dir).sha256);
    expect(events()).toContain('plugin.refreshed');
    expect(events()).toContain(before.sha256);
    // Nothing left to correct.
    expect(await reconcilePluginRecords()).toEqual([]);
  }, 60_000);

  it('keeps reporting a hand-edited default as modified', async () => {
    const brain = sharedBrain();
    ensureRequiredPlugins(brain);
    await ensurePluginRecord(installed('security'), { forceRefresh: true });
    fs.appendFileSync(path.join(brain, 'plugins', 'security', 'cli.mjs'), '\n// edited in place\n');
    expect(await reconcilePluginRecords()).toEqual([]);
    expect(describePlugin(installed('security')).modified_since_install).toBe(true);
  }, 60_000);

  it('keeps the previous hash in an event when a record is force-refreshed over an edited copy', async () => {
    const source = path.join(tmp, 'copy-src');
    fs.mkdirSync(source);
    writeFixturePlugin(source, { id: 'copy-one', name: 'Copy', version: '0.1.0', description: 'Fixture' });
    const { sha256 } = await installPlugin(source, { projectRoot: tmp, recompile: false });
    fs.writeFileSync(path.join(globalPluginsDir(), 'copy-one', 'edit.txt'), 'edited');
    await ensurePluginRecord(installed('copy-one'), { forceRefresh: true });
    const log = events();
    expect(log).toContain('plugin.refreshed');
    expect(log).toContain('record-refresh');
    expect(log).toContain(sha256);
  });
});

describe('linked plugins are owner-managed', () => {
  it('never reports a link as modified and corrects a record that calls it a copy', async () => {
    const checkout = path.join(tmp, 'dev-checkout');
    fs.mkdirSync(checkout);
    writeFixturePlugin(checkout, { id: 'dev-one', name: 'Dev', version: '0.1.0', description: 'Fixture' });
    await installPlugin(checkout, { projectRoot: tmp, link: true, recompile: false });
    await patchPluginRecord(installed('dev-one'), { source: { kind: 'bundled', ref: 'dev-one' } });
    fs.writeFileSync(path.join(checkout, 'work-in-progress.mjs'), 'uncommitted\n');

    expect(describePlugin(installed('dev-one'))).toMatchObject({ linked: true, modified_since_install: false, managed_by: 'owner' });
    const changes = await reconcilePluginRecords();
    expect(changes).toEqual([expect.objectContaining({ id: 'dev-one', reason: 'linked-checkout', previous_source: { kind: 'bundled', ref: 'dev-one' }, source: { kind: 'link', ref: fs.realpathSync(checkout) } })]);
    expect(readPluginRecord(installed('dev-one')).source).toEqual({ kind: 'link', ref: fs.realpathSync(checkout) });
    expect(fs.readFileSync(path.join(checkout, 'work-in-progress.mjs'), 'utf8')).toBe('uncommitted\n');
    expect(await reconcilePluginRecords()).toEqual([]);
  });
});

describe('scheduled tasks that no node runs', () => {
  it('reports a selected-node task with no node as unplaced until the record names one', async () => {
    const source = path.join(tmp, 'task-src');
    fs.mkdirSync(source);
    writeFixturePlugin(source, {
      id: 'task-one', name: 'Tasks', version: '0.1.0', description: 'Fixture',
      cli: { command: 'task-one', handler: './cli.mjs', subcommands: [{ name: 'check' }, { name: 'sweep' }] },
      tasks: [
        { intent: 'Check', schedule: '*/5 * * * *', command: 'check', placement: 'selected-node' },
        { intent: 'Sweep', schedule: '0 3 * * *', command: 'sweep' },
      ],
    });
    fs.writeFileSync(path.join(source, 'cli.mjs'), 'export default async function run() {}\n');
    await installPlugin(source, { projectRoot: tmp, recompile: false });

    const before = describePlugin(installed('task-one'), tmp);
    expect(before.tasks.map((t) => [t.command, t.placement_state, t.selected_node])).toEqual([['check', 'unplaced', null], ['sweep', 'per-node', null]]);
    expect(unplacedTasks([before])).toEqual([{ plugin: 'task-one', command: 'check', schedule: '*/5 * * * *', intent: 'Check' }]);
    // A switched-off or invalid plugin's tasks are not expected to run, so they are not faults.
    expect(unplacedTasks([{ ...before, activation: { enabled: false } }])).toEqual([]);
    expect(unplacedTasks([{ ...before, valid: false }])).toEqual([]);

    await patchPluginRecord(installed('task-one'), { task_nodes: { check: 'node-a.example' } });
    const after = describePlugin(installed('task-one'), tmp);
    expect(after.tasks[0]).toMatchObject({ placement_state: 'selected', selected_node: 'node-a.example' });
    expect(unplacedTasks([after])).toEqual([]);
  });

  it('treats a blank or malformed node selection as unplaced', () => {
    const task = { command: 'check', placement: 'selected-node' };
    expect(taskPlacement(task, { check: '   ' }).placement_state).toBe('unplaced');
    expect(taskPlacement(task, { check: 7 }).placement_state).toBe('unplaced');
    expect(taskPlacement(task, undefined).placement_state).toBe('unplaced');
    expect(taskPlacement({ command: 'check' }, {})).toEqual({ placement_state: 'per-node', selected_node: null });
  });
});

describe('default plugins in the update check', () => {
  it('says whether an installed default matches the bundle this package ships', async () => {
    const brain = sharedBrain();
    ensureRequiredPlugins(brain);
    const shipped = listBundledPlugins().find((p) => p.id === 'security');
    const current = describePlugin(installed('security'));
    expect(await checkPlugin(current)).toEqual({ status: 'package', package_state: 'current', package_version: shipped.manifest.version });

    const dir = path.join(brain, 'plugins', 'security');
    fs.appendFileSync(path.join(dir, 'cli.mjs'), '\n// edited in place\n');
    expect(defaultPackageState(describePlugin(installed('security')))).toMatchObject({ package_state: 'differs' });

    const manifestFile = path.join(dir, 'plugin.json');
    const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
    fs.writeFileSync(manifestFile, JSON.stringify({ ...manifest, version: '0.0.1' }));
    expect(await checkPlugin(describePlugin(installed('security')))).toMatchObject({ status: 'package', package_state: 'behind' });
    fs.writeFileSync(manifestFile, JSON.stringify({ ...manifest, version: '9999.0.0' }));
    expect(defaultPackageState(describePlugin(installed('security')))).toMatchObject({ package_state: 'ahead' });
  }, 60_000);

  it('reports unknown when the package ships no such plugin', () => {
    expect(defaultPackageState({ id: 'security', version: '1.0.0', sha256: 'x', dir: tmp }, () => [])).toEqual({ package_state: 'unknown' });
  });
});
