import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { installPlugin } from './plugin-distribution.mjs';
import { readPluginRecord, reconcileBundledDefaultRecords, reconcilePluginRecords, replacementArchiveDir } from './plugin-store.mjs';
import { discoverPlugins, globalPluginsDir } from './plugin-loader.mjs';
import { updateInstalledPlugins } from './plugin-updates.mjs';
import { ensureRequiredPlugins } from './required-plugins.mjs';
import { hashPluginDir } from './plugin-bundle.mjs';
import { writeFixturePlugin } from './testing/plugin-fixture.mjs';

const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.email=test@example.com', '-c', 'user.name=Test', '-c', 'init.defaultBranch=main', ...args], { cwd, encoding: 'utf8' }).trim();
const cli = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../bin/total-recall.mjs');

describe('automatic plugin updates', () => {
  let tmp;
  let proj;
  let prevAgentDir;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-plugin-updates-'));
    prevAgentDir = process.env._TR_TEST_AGENT_DIR;
    process.env._TR_TEST_AGENT_DIR = path.join(tmp, 'home-agent');
    proj = path.join(tmp, 'app');
    fs.mkdirSync(path.join(proj, '.agent'), { recursive: true });
  });

  afterEach(() => {
    if (prevAgentDir === undefined) delete process.env._TR_TEST_AGENT_DIR;
    else process.env._TR_TEST_AGENT_DIR = prevAgentDir;
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  function gitPlugin(id, version, { packageJson = false } = {}) {
    const work = path.join(tmp, `${id}-work`);
    fs.mkdirSync(work);
    writeFixturePlugin(work, { id, name: id, version, description: 'Fixture' }, { fs, path });
    if (packageJson) fs.writeFileSync(path.join(work, 'package.json'), JSON.stringify({ name: id, version, private: true }));
    git(work, 'init', '-q');
    git(work, 'add', '-A');
    git(work, 'commit', '-q', '-m', version);
    const remote = path.join(tmp, `${id}.git`);
    git(tmp, 'clone', '-q', '--bare', work, remote);
    git(work, 'remote', 'add', 'origin', remote);
    return { work, remote };
  }

  function release(work, id, version, { tag = false } = {}) {
    writeFixturePlugin(work, { id, name: id, version, description: 'Fixture' }, { fs, path });
    git(work, 'commit', '-q', '-am', version);
    const refs = ['HEAD'];
    if (tag) {
      git(work, 'tag', `v${version}`);
      refs.push(`refs/tags/v${version}`);
    }
    git(work, 'push', '-q', 'origin', ...refs);
    return git(work, 'rev-parse', 'HEAD');
  }

  const record = id => readPluginRecord(discoverPlugins(proj).find(plugin => plugin.id === id));

  it('records the installed commit of a git plugin', async () => {
    const { work, remote } = gitPlugin('maps', '0.1.0');
    await installPlugin(remote, { projectRoot: proj, recompile: false });
    expect(record('maps').source).toEqual({ kind: 'git', ref: remote, commit: git(work, 'rev-parse', 'HEAD') });
  });

  it('reinstalls a git plugin when its remote moves ahead, then reports it current', async () => {
    const { work, remote } = gitPlugin('maps', '0.1.0');
    await installPlugin(remote, { projectRoot: proj, recompile: false });
    const head = release(work, 'maps', '0.2.0');

    const first = await updateInstalledPlugins({ roots: [proj] });
    const row = first.results.find(r => r.id === 'maps');
    expect(row).toMatchObject({ status: 'updated', previous_version: '0.1.0', version: '0.2.0', to: head });
    expect(fs.existsSync(row.previous_directory)).toBe(true);
    expect(record('maps').source.commit).toBe(head);
    expect(first.updated).toBe(1);

    const second = await updateInstalledPlugins({ roots: [proj] });
    expect(second.results.find(r => r.id === 'maps')).toMatchObject({ status: 'current', commit: head });
    expect(second.updated).toBe(0);
  });

  it('updates a default plugin from its recorded git remote after tagged releases', async () => {
    const { work, remote } = gitPlugin('git', '2.3.5');
    await installPlugin(remote, { projectRoot: proj, recompile: false });
    const original = record('git').source.commit;
    release(work, 'git', '2.3.6', { tag: true });
    const head = release(work, 'git', '2.3.7', { tag: true });

    const update = (...flags) => JSON.parse(execFileSync(process.execPath, [
      cli, 'plugin', 'update', '--json', ...flags,
    ], {
      cwd: proj,
      env: { ...process.env, HOME: tmp, AGENT_DIR: process.env._TR_TEST_AGENT_DIR },
      encoding: 'utf8',
      timeout: 15_000,
    }));
    const preview = update('--check');
    expect(preview.results).toEqual([expect.objectContaining({
      id: 'git', source: 'git', status: 'behind', version: '2.3.5', from: original, to: head,
    })]);
    expect(record('git').source.commit).toBe(original);

    const applied = update();
    expect(applied).toMatchObject({
      updated: 1, failed: 0,
      results: [{ id: 'git', status: 'updated', previous_version: '2.3.5', version: '2.3.7', to: head }],
    });
    expect(discoverPlugins(proj).find(plugin => plugin.id === 'git').manifest.version).toBe('2.3.7');
    expect(record('git').source).toEqual({ kind: 'git', ref: remote, commit: head });
    expect(update('--check').results[0]).toMatchObject({ id: 'git', status: 'current', commit: head });
  });

  it('automatically updates a behind Git default and archives its previous tree', async () => {
    const { remote, work } = gitPlugin('git', '2.3.5');
    const installed = await installPlugin(remote, { projectRoot: proj, recompile: false });
    const head = release(work, 'git', '2.3.6');

    const report = await updateInstalledPlugins({ roots: [proj], automatic: true });

    expect(report).toMatchObject({
      updated: 1, failed: 0,
      results: [{ id: 'git', status: 'updated', from: installed.source.commit, to: head, version: '2.3.6' }],
    });
    expect(hashPluginDir(report.results[0].previous_directory).sha256).toBe(installed.sha256);
    expect(record('git').source).toEqual({ kind: 'git', ref: remote, commit: head });
  });

  it('reports a current Git default without replacing it or creating an archive', async () => {
    const { remote } = gitPlugin('git', '2.3.5');
    const installed = await installPlugin(remote, { projectRoot: proj, recompile: false });
    const originalInode = fs.statSync(installed.plugin.dir).ino;

    const report = await updateInstalledPlugins({ roots: [proj], automatic: true });
    expect(report).toMatchObject({
      updated: 0, failed: 0,
      results: [{ id: 'git', status: 'current', commit: installed.source.commit }],
    });
    const explicit = await installPlugin(remote, { projectRoot: proj, replace: true, recompile: false });
    expect(explicit).toMatchObject({ unchanged: true, previousDirectory: null });
    expect(fs.statSync(installed.plugin.dir).ino).toBe(originalInode);
    expect(fs.existsSync(replacementArchiveDir(globalPluginsDir()))).toBe(false);
  });

  it('keeps the live Git default if Security rejects the automatic candidate', async () => {
    const { remote, work } = gitPlugin('git', '2.3.5');
    const installed = await installPlugin(remote, { projectRoot: proj, recompile: false });
    fs.writeFileSync(path.join(work, 'scanner-fixture.mjs'), 'const value = eval("1");\n');
    git(work, 'add', 'scanner-fixture.mjs');
    release(work, 'git', '2.3.6');

    const report = await updateInstalledPlugins({ roots: [proj], automatic: true });
    expect(report).toMatchObject({
      updated: 0, failed: 1,
      results: [{ id: 'git', status: 'failed', error: expect.stringContaining('Security blocked') }],
    });
    expect(record('git').source).toEqual(installed.source);
    expect(hashPluginDir(installed.plugin.dir).sha256).toBe(installed.sha256);
  });

  it('refuses to update a behind Git install with local changes', async () => {
    const { remote, work } = gitPlugin('git', '2.3.5');
    const installed = await installPlugin(remote, { projectRoot: proj, recompile: false });
    const edited = path.join(installed.plugin.dir, 'operator-edit.txt');
    fs.writeFileSync(edited, 'keep');
    release(work, 'git', '2.3.6');

    const report = await updateInstalledPlugins({ roots: [proj], automatic: true });
    expect(report).toMatchObject({
      updated: 0, failed: 1,
      results: [{ id: 'git', status: 'failed', error: expect.stringContaining('local changes') }],
    });
    expect(fs.readFileSync(edited, 'utf8')).toBe('keep');
    expect(record('git').source).toEqual(installed.source);
  });

  it('leaves a package-sourced default on the package update path', async () => {
    await installPlugin('git', { projectRoot: proj, recompile: false });
    const report = await updateInstalledPlugins({ roots: [proj] });
    expect(report.updated).toBe(0);
    expect(report.results[0]).toMatchObject({ id: 'git', source: 'bundled', status: 'package' });
  });

  it('preserves the original Git record in both reconciliation paths', async () => {
    const { remote } = gitPlugin('git', '2.3.5');
    const installed = await installPlugin(remote, { projectRoot: proj, recompile: false });
    const bundle = path.join(tmp, 'bundle');
    const bundledCopy = path.join(bundle, 'git');
    fs.mkdirSync(bundledCopy, { recursive: true });
    writeFixturePlugin(bundledCopy, { id: 'git', name: 'git', version: '2.3.5', description: 'Fixture' }, { fs, path });
    const options = { sourceDir: bundle, ids: ['git'] };

    expect(await reconcileBundledDefaultRecords(options)).toEqual([]);
    expect(record('git').source).toEqual(installed.source);

    const next = { id: 'git', name: 'git', version: '2.3.6', description: 'Fixture' };
    writeFixturePlugin(bundledCopy, next, { fs, path });
    writeFixturePlugin(installed.plugin.dir, next, { fs, path });
    const bundled = () => [{ id: 'git', dir: bundledCopy, valid: true }];
    expect(await reconcilePluginRecords({ bundled })).toEqual([]);
    expect(await reconcileBundledDefaultRecords(options)).toEqual([]);
    expect(record('git')).toMatchObject({ version: '2.3.5', sha256: installed.sha256, source: installed.source });
  });

  it('keeps the Git-owned default during bundled provisioning', async () => {
    const { remote } = gitPlugin('git', '0.1.0', { packageJson: true });
    const installed = await installPlugin(remote, { projectRoot: proj, recompile: false });
    const report = ensureRequiredPlugins(path.dirname(globalPluginsDir()));
    expect(report.refreshed).not.toContain('git');
    expect(record('git').source).toEqual(installed.source);
    expect(hashPluginDir(installed.plugin.dir).sha256).toBe(installed.sha256);
  });

  it('upgrades a git install recorded before commits were tracked', async () => {
    const { work, remote } = gitPlugin('maps', '0.1.0');
    await installPlugin(remote, { projectRoot: proj, recompile: false });
    const { patchPluginRecord } = await import('./plugin-store.mjs');
    await patchPluginRecord(discoverPlugins(proj).find(p => p.id === 'maps'), { source: { kind: 'git', ref: remote } });
    const report = await updateInstalledPlugins({ roots: [proj] });
    expect(report.results.find(r => r.id === 'maps')).toMatchObject({ status: 'updated', from: null });
    expect(record('maps').source.commit).toBe(git(work, 'rev-parse', 'HEAD'));
  });

  it('only reports in a dry run', async () => {
    const { work, remote } = gitPlugin('maps', '0.1.0');
    await installPlugin(remote, { projectRoot: proj, recompile: false });
    release(work, 'maps', '0.2.0');
    const report = await updateInstalledPlugins({ roots: [proj], dryRun: true });
    expect(report.results.find(r => r.id === 'maps').status).toBe('behind');
    expect(discoverPlugins(proj).find(p => p.id === 'maps').manifest.version).toBe('0.1.0');
  });

  it('follows a copied local directory and fails loudly when that directory is gone', async () => {
    const source = path.join(tmp, 'local-src');
    fs.mkdirSync(source);
    writeFixturePlugin(source, { id: 'local-one', name: 'Local', version: '0.1.0', description: 'Fixture' }, { fs, path });
    await installPlugin(source, { projectRoot: proj, recompile: false });
    expect((await updateInstalledPlugins({ roots: [proj] })).results.find(r => r.id === 'local-one').status).toBe('current');

    writeFixturePlugin(source, { id: 'local-one', name: 'Local', version: '0.2.0', description: 'Fixture' }, { fs, path });
    expect((await updateInstalledPlugins({ roots: [proj] })).results.find(r => r.id === 'local-one')).toMatchObject({ status: 'updated', version: '0.2.0' });

    fs.rmSync(source, { recursive: true, force: true });
    const report = await updateInstalledPlugins({ roots: [proj] });
    expect(report.results.find(r => r.id === 'local-one')).toMatchObject({ status: 'failed' });
    expect(report.failed).toBe(1);
  });

  it('never replaces a linked dev checkout, even when its record says it was copied', async () => {
    const linkedSrc = path.join(tmp, 'dev-checkout');
    fs.mkdirSync(linkedSrc);
    writeFixturePlugin(linkedSrc, { id: 'dev-one', name: 'Dev', version: '0.1.0', description: 'Fixture' }, { fs, path });
    await installPlugin(linkedSrc, { projectRoot: proj, link: true, recompile: false });
    const { patchPluginRecord } = await import('./plugin-store.mjs');
    await patchPluginRecord(discoverPlugins(proj).find(p => p.id === 'dev-one'), { source: { kind: 'bundled', ref: 'dev-one' } });
    const report = await updateInstalledPlugins({ roots: [proj] });
    expect(report.results.find(r => r.id === 'dev-one').status).toBe('linked');
    expect(fs.lstatSync(path.join(globalPluginsDir(), 'dev-one')).isSymbolicLink()).toBe(true);
  });

  it('reports a copy that records itself as its source as unmanaged, without touching it', async () => {
    const source = path.join(tmp, 'self-src');
    fs.mkdirSync(source);
    writeFixturePlugin(source, { id: 'self-one', name: 'Self', version: '0.1.0', description: 'Fixture' }, { fs, path });
    await installPlugin(source, { projectRoot: proj, recompile: false });
    const installed = discoverPlugins(proj).find(p => p.id === 'self-one');
    const { patchPluginRecord } = await import('./plugin-store.mjs');
    await patchPluginRecord(installed, { source: { kind: 'local', ref: installed.dir } });
    fs.writeFileSync(path.join(installed.dir, 'local-edit.txt'), 'kept');
    const report = await updateInstalledPlugins({ roots: [proj] });
    expect(report.results.find(r => r.id === 'self-one').status).toBe('unmanaged');
    expect(report.unmanaged).toBe(1);
    expect(report.failed).toBe(0);
    expect(fs.readFileSync(path.join(installed.dir, 'local-edit.txt'), 'utf8')).toBe('kept');
  });

  it('leaves linked checkouts to their owner and reports an unreachable git source', async () => {
    const linkedSrc = path.join(tmp, 'linked-src');
    fs.mkdirSync(linkedSrc);
    writeFixturePlugin(linkedSrc, { id: 'linked-one', name: 'Linked', version: '0.1.0', description: 'Fixture' }, { fs, path });
    await installPlugin(linkedSrc, { projectRoot: proj, link: true, recompile: false });
    const { remote } = gitPlugin('maps', '0.1.0');
    await installPlugin(remote, { projectRoot: proj, recompile: false });
    fs.rmSync(remote, { recursive: true, force: true });

    const report = await updateInstalledPlugins({ roots: [proj] });
    expect(report.results.find(r => r.id === 'linked-one').status).toBe('linked');
    expect(report.results.find(r => r.id === 'maps').status).toBe('failed');
    expect(fs.existsSync(path.join(globalPluginsDir(), 'maps', 'plugin.json'))).toBe(true);
  });

  describe('linked git checkouts', () => {
    // The linked folder is a clone that follows the bare remote; `work` publishes new versions to it.
    async function linkedClone(id) {
      const { work, remote } = gitPlugin(id, '0.1.0');
      git(work, 'push', '-q', '-u', 'origin', 'main');
      const clone = path.join(tmp, `${id}-clone`);
      git(tmp, 'clone', '-q', remote, clone);
      await installPlugin(clone, { projectRoot: proj, link: true, recompile: false });
      return { work, remote, clone };
    }
    const head = dir => git(dir, 'rev-parse', 'HEAD');
    const row = (report, id) => report.results.find(r => r.id === id);

    it('fast-forwards a clean checkout that is only behind its upstream', async () => {
      const { work, clone } = await linkedClone('ff-one');
      const from = head(clone);
      const to = release(work, 'ff-one', '0.2.0');
      const report = await updateInstalledPlugins({ roots: [proj] });
      expect(row(report, 'ff-one')).toMatchObject({ status: 'linked-updated', from, to, behind: 1, version: '0.2.0', previous_version: '0.1.0' });
      expect(head(clone)).toBe(to);
      expect(fs.lstatSync(path.join(globalPluginsDir(), 'ff-one')).isSymbolicLink()).toBe(true);
      expect(report.failed).toBe(0);
      expect(report.updated).toBe(1);
    });

    it('reports a behind checkout on a dry run and moves nothing', async () => {
      const { work, clone } = await linkedClone('ff-dry');
      const from = head(clone);
      release(work, 'ff-dry', '0.2.0');
      const report = await updateInstalledPlugins({ roots: [proj], dryRun: true });
      expect(row(report, 'ff-dry')).toMatchObject({ status: 'linked-behind', behind: 1 });
      expect(head(clone)).toBe(from);
    });

    it('reports an up-to-date checkout as linked', async () => {
      await linkedClone('ff-current');
      expect(row(await updateInstalledPlugins({ roots: [proj] }), 'ff-current')).toMatchObject({ status: 'linked', reason: 'up to date' });
    });

    it('leaves a checkout with uncommitted changes alone', async () => {
      const { work, clone } = await linkedClone('ff-dirty');
      const from = head(clone);
      release(work, 'ff-dirty', '0.2.0');
      fs.appendFileSync(path.join(clone, 'plugin.json'), '\n');
      const report = await updateInstalledPlugins({ roots: [proj] });
      expect(row(report, 'ff-dirty')).toMatchObject({ status: 'linked', reason: 'uncommitted changes' });
      expect(head(clone)).toBe(from);
      expect(git(clone, 'status', '--porcelain')).toContain('plugin.json');
    });

    it('leaves a checkout with unpushed commits alone, even when it is also behind', async () => {
      const { work, clone } = await linkedClone('ff-ahead');
      release(work, 'ff-ahead', '0.2.0');
      fs.writeFileSync(path.join(clone, 'local.txt'), 'mine');
      git(clone, 'add', 'local.txt');
      git(clone, 'commit', '-q', '-m', 'local work');
      const mine = head(clone);
      const report = await updateInstalledPlugins({ roots: [proj] });
      expect(row(report, 'ff-ahead')).toMatchObject({ status: 'linked', reason: 'unpushed commits' });
      expect(head(clone)).toBe(mine);
    });

    it('leaves a checkout on another branch alone', async () => {
      const { work, clone } = await linkedClone('ff-branch');
      git(clone, 'checkout', '-q', '-b', 'feature');
      git(clone, 'push', '-q', '-u', 'origin', 'feature');
      const mine = head(clone);
      release(work, 'ff-branch', '0.2.0');
      const report = await updateInstalledPlugins({ roots: [proj] });
      expect(row(report, 'ff-branch')).toMatchObject({ status: 'linked', reason: 'not on the default branch' });
      expect(head(clone)).toBe(mine);
    });

    it('leaves a checkout with no upstream alone', async () => {
      const src = path.join(tmp, 'no-upstream');
      fs.mkdirSync(src);
      writeFixturePlugin(src, { id: 'ff-none', name: 'None', version: '0.1.0', description: 'Fixture' }, { fs, path });
      git(src, 'init', '-q');
      git(src, 'add', '-A');
      git(src, 'commit', '-q', '-m', 'one');
      await installPlugin(src, { projectRoot: proj, link: true, recompile: false });
      expect(row(await updateInstalledPlugins({ roots: [proj] }), 'ff-none')).toMatchObject({ status: 'linked', reason: 'no upstream' });
    });
  });
});
