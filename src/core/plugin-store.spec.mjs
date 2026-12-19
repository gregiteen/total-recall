import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';

// R-37: a plugin install compiles with embeddings ON, so no spec may allow that
// compile to call a network provider. These seams return deterministic offline
// builders; the lexical fallback and provider-degradation paths are covered by
// their own specs. This is dependency injection, never a kill switch.
vi.mock('./embeddings.mjs', async importOriginal => ({
  ...await importOriginal(),
  buildEmbeddingsIndex: vi.fn(async (nodes, derivedDir) => ({ built: 0, skipped: nodes.length, failed: 0, derivedDir })),
}));
vi.mock('./cli-semantic-index.mjs', async importOriginal => ({
  ...await importOriginal(),
  buildCliSemanticIndex: vi.fn(async () => ({ total: 0, built: 0, skipped: 0, failed: 0 })),
}));

import {
  installPlugin,
  uninstallPlugin,
  setPluginShared,
  deployPluginToStore,
  listInstalledPlugins,
  listAvailableBundled,
  listSharedPlugins,
  packSharedPlugin,
  packPublicPlugin,
  patchPluginRecord
} from './plugin-distribution.mjs';
import { ensurePluginRecord, installPluginDependencies, pruneReplacementArchives, replacementArchiveDir, reconcileBundledDefaultRecords, readPluginRecord as readStoreRecord } from './plugin-store.mjs';
import { projectPluginsDir, globalPluginsDir, listBundledPlugins, discoverPlugins } from './plugin-loader.mjs';
import { writeFixturePlugin } from './testing/plugin-fixture.mjs';
import * as pluginOperations from './ssss-operation-service.mjs';
import { createHash } from 'node:crypto';
import { hashPluginDir, packPlugin } from './plugin-bundle.mjs';

const FORBIDDEN = /rating|review|install_?count|download|verified|stars?\b/i;

// Every install lands in the shared folder; its records live in the shared brain's vault.
function sharedVaultFile(...rest) {
  return path.join(path.dirname(globalPluginsDir()), 'memory-vault', ...rest);
}

function readEvents() {
  const dir = sharedVaultFile('.events');
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir)
    .filter(f => f.endsWith('.jsonl'))
    .flatMap(f => fs.readFileSync(path.join(dir, f), 'utf8').split('\n').filter(Boolean))
    .join('\n');
}

describe('plugin-store', () => {
  let tmp;
  let projA;
  let projB;
  let prevAgentDir;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-store-'));
    prevAgentDir = process.env._TR_TEST_AGENT_DIR;
    process.env._TR_TEST_AGENT_DIR = path.join(tmp, 'home-agent');
    projA = path.join(tmp, 'A');
    projB = path.join(tmp, 'B');
    fs.mkdirSync(path.join(projA, '.agent'), { recursive: true });
    fs.mkdirSync(path.join(projB, '.agent'), { recursive: true });
  });

  afterEach(() => {
    if (prevAgentDir === undefined) delete process.env._TR_TEST_AGENT_DIR;
    else process.env._TR_TEST_AGENT_DIR = prevAgentDir;
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const noOpInstallDependencies = async () => ({ installed: false, reason: 'injected' });
  // A non-bundled plugin for share/peer/public/uninstall flows: bundled plugins are
  // protected from removal, so these mechanics use a fixture installed from a path.
  const installFixture = async (id, projectRoot = projA) => {
    const src = path.join(tmp, `fixture-${id}`);
    if (!fs.existsSync(src)) { fs.mkdirSync(src, { recursive: true }); writeFixturePlugin(src, { id, name: `Fixture ${id}`, version: '1.0.0', description: 'Fixture' }, { fs, path }); }
    return installPlugin(src, { projectRoot, installDependencies: noOpInstallDependencies });
  };

  it('every bundled plugin installs on a clean project', async () => {
    const ids = listBundledPlugins().map(p => p.id);
    expect(ids.length).toBeGreaterThan(0);
    // Real npm dependency installation is covered by `installPluginDependencies` and single-plugin tests below;
    // inject a no-op here so installing all 12+ bundled plugins does not spawn 12 cold `npm install` processes.
    for (let i = 0; i < ids.length; i++) {
      const id = ids[i];
      const res = await installPlugin(id, { projectRoot: projA, recompile: i === ids.length - 1, installDependencies: noOpInstallDependencies });
      expect(res.source.kind).toBe('bundled');
      expect(fs.existsSync(path.join(globalPluginsDir(), id, 'plugin.json'))).toBe(true);
      expect(fs.existsSync(path.join(projectPluginsDir(projA), id))).toBe(false);
    }
    expect(listAvailableBundled(projA).every(p => p.installed)).toBe(true);
  }, 120_000); // Includes a clean install of every bundle and rebuilds their command catalogs.

  it('installs bundled Storage into clean shared state, runs its real handler and rolls back a failed upgrade', async () => {
    const bundled = listBundledPlugins().find(p => p.id === 'storage');
    expect(bundled?.valid).toBe(true);
    const options = { projectRoot: projA, recompile: false, installDependencies: noOpInstallDependencies };
    const initial = await installPlugin('storage', options);
    const installedDir = path.join(globalPluginsDir(), 'storage');
    expect(initial.source.kind).toBe('bundled');
    expect(fs.lstatSync(installedDir).isSymbolicLink()).toBe(false);
    expect(fs.existsSync(path.join(projectPluginsDir(projA), 'storage'))).toBe(false);
    for (const file of ['cli.mjs', 'ui/home.js', 'DESIGN.md', 'storage.registry.lock.json', 'skills/storage/SKILL.md']) {
      expect(fs.readFileSync(path.join(installedDir, file))).toEqual(fs.readFileSync(path.join(bundled.dir, file)));
    }
    for (const file of ['.agent', 'docs', 'test', 'node_modules', 'secrets.enc']) expect(fs.existsSync(path.join(installedDir,file))).toBe(false);
    const { runPluginCommand } = await import('./plugin-runner.mjs');
    const installed = discoverPlugins(projA).find(p=>p.id==='storage');
    expect(installed.dir).toBe(installedDir);
    const status = await runPluginCommand(installed, {subcommand:'status',args:['--json'],cwd:projA,projectRoot:projA});
    expect(status.exitCode).toBe(0);
    expect(JSON.parse(status.stdout)).toMatchObject({plugin:'storage',cleanup:false,restore:false});
    expect(installed.manifest.tasks || []).toHaveLength(0);
    const next = path.join(tmp, 'storage-upgrade');
    fs.cpSync(bundled.dir, next, {recursive:true});
    const manifest = JSON.parse(fs.readFileSync(path.join(next,'plugin.json'),'utf8'));
    const previousVersion = manifest.version;
    manifest.version = '99.0.0';
    fs.writeFileSync(path.join(next,'plugin.json'),JSON.stringify(manifest));
    const nativeRename = fs.renameSync;
    const rename = vi.spyOn(fs,'renameSync').mockImplementation((from,to)=>{
      if(to===installedDir && path.basename(path.dirname(from)).startsWith('.install-')) throw new Error('storage fixture promotion failed');
      return nativeRename(from,to);
    });
    try {
      await expect(installPlugin(next,{...options,replace:true})).rejects.toThrow('storage fixture promotion failed');
    } finally { rename.mockRestore(); }
    const restored = discoverPlugins(projA).find(p=>p.id==='storage');
    expect(restored.manifest.version).toBe(previousVersion);
    expect(readStoreRecord(restored)).toMatchObject({version:previousVersion,sha256:initial.sha256});
    const upgraded = await installPlugin(next,{...options,replace:true});
    expect(discoverPlugins(projA).find(p=>p.id==='storage').manifest.version).toBe('99.0.0');
    expect(fs.existsSync(upgraded.previousDirectory)).toBe(true);
    const rolledBack = await installPlugin('storage',{...options,replace:true});
    expect(discoverPlugins(projA).find(p=>p.id==='storage').manifest.version).toBe(previousVersion);
    expect(rolledBack.sha256).toBe(initial.sha256);
  }, 60000);

  it('refuses a repository install; every repository resolves the shared folder', async () => {
    const id = 'git';
    await expect(installPlugin(id, { projectRoot: projB, project: true })).rejects.toThrow(/only in the shared folder.*plugin on\|off/);
    expect(fs.existsSync(path.join(projectPluginsDir(projB), id))).toBe(false);
    await installPlugin(id, { projectRoot: projA, installDependencies: noOpInstallDependencies });
    expect(listInstalledPlugins(projB).map(p => [p.id, p.scope])).toContainEqual([id, 'global']);
  });

  it('serves the plugin inventory without hashing each installed tree', () => {
    const dir = path.join(globalPluginsDir(), 'fast-fixture');
    fs.mkdirSync(dir, { recursive: true });
    writeFixturePlugin(dir, { id: 'fast-fixture', name: 'Fast fixture', version: '1.0.0' });
    const [plugin] = listInstalledPlugins(projA, { includeCurrentHash: false })
      .filter(entry => entry.id === 'fast-fixture');
    expect(plugin).toMatchObject({ sha256: null, hash_state: 'not-read', modified_since_install: null, file_count: null, size_bytes: null });
  });

  it('discovers nothing from a repository plugin folder', async () => {
    const dir = path.join(projectPluginsDir(projA), 'stray');
    fs.mkdirSync(dir, { recursive: true });
    writeFixturePlugin(dir, { id: 'stray', name: 'Stray', version: '0.1.0', description: 'Left in a repository' }, { fs, path });
    expect(discoverPlugins(projA).map(p => p.id)).not.toContain('stray');
  });

  it('writes a plugin_record and an installed event through the Core Contract', async () => {
    const res = await installPlugin('git', { projectRoot: projA, installDependencies: noOpInstallDependencies });
    const record = fs.readFileSync(sharedVaultFile('system', 'plugins', 'git.md'), 'utf8');
    expect(record).toContain('type: plugin_record');
    expect(record).toContain(`sha256: ${res.sha256}`);
    expect(record).toContain('kind: bundled');
    expect(readEvents()).toContain('plugin.installed');
  });

  it('describes installed plugins with verifiable facts only', async () => {
    await installPlugin('code-quality', { projectRoot: projA, installDependencies: noOpInstallDependencies });
    const [p] = listInstalledPlugins(projA);
    expect(p).toMatchObject({ id: 'code-quality', core: true, scope: 'global', shared: false, modified_since_install: false });
    expect(p.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(Object.keys(p).filter(k => FORBIDDEN.test(k))).toEqual([]);
  });

  it('flags a plugin whose files changed since install', async () => {
    await installPlugin('git', { projectRoot: projA, installDependencies: noOpInstallDependencies });
    fs.appendFileSync(path.join(globalPluginsDir(), 'git', 'README.md'), '\nlocal edit\n');
    expect(listInstalledPlugins(projA)[0].modified_since_install).toBe(true);
  });

  it('shares only what the owner marks shared', async () => {
    await installPlugin('git', { projectRoot: projA, installDependencies: noOpInstallDependencies });
    await installPlugin('code-quality', { projectRoot: projA, installDependencies: noOpInstallDependencies });
    expect(listSharedPlugins(projA)).toEqual([]);
    expect(packSharedPlugin('git', projA)).toBeNull();
    expect(packPublicPlugin('git', projA)).toBeNull();

    await setPluginShared('git', true, { projectRoot: projA });
    expect(listSharedPlugins(projA).map(p => p.id)).toEqual(['git']);
    expect(packPublicPlugin('git', projA)?.id).toBe('git');
    expect(readEvents()).toContain('plugin.shared');

    await setPluginShared('git', false, { projectRoot: projA });
    expect(listSharedPlugins(projA)).toEqual([]);
    expect(packPublicPlugin('git', projA)).toBeNull();
  });

  it('withdraws Store deployment and both sharing flags without unlocking or uninstalling', async () => {
    await installPlugin('git', { projectRoot: projA, installDependencies: noOpInstallDependencies });
    const published = await deployPluginToStore('git', { projectRoot: projA });
    expect(published).toMatchObject({ store_deployed: true, shared: true, locked: true });
    const withdrawn = await setPluginShared('git', false, { projectRoot: projA });
    expect(withdrawn).toMatchObject({ store_deployed: false, shared: false, mesh_shared: false, locked: true });
    expect(packPublicPlugin('git', projA)).toBeNull();
    expect(packSharedPlugin('git', projA)).toBeNull();
    expect(listSharedPlugins(projA)).toEqual([]);
    const reshared = await setPluginShared('git', true, { projectRoot: projA });
    expect(reshared).toMatchObject({ shared: true, store_deployed: false, locked: true });
  }, 30000);

  it('does not publish a legacy mesh-only share', async () => {
    await installPlugin('git', { projectRoot: projA, installDependencies: noOpInstallDependencies });
    const plugin = listInstalledPlugins(projA)[0];
    const discovered = (await import('./plugin-loader.mjs')).discoverPlugins(projA)[0];
    await patchPluginRecord(discovered, { shared: true });
    expect(listSharedPlugins(projA).map(p => p.id)).toEqual([plugin.id]);
    expect(packPublicPlugin(plugin.id, projA)).toBeNull();
  });

  it('installs from a mesh peer, verifying the content hash', async () => {
    await installFixture('peer-fixture', projA);
    await setPluginShared('peer-fixture', true, { projectRoot: projA });
    const listing = { plugins: listSharedPlugins(projA).map(({ _plugin, ...rest }) => rest) };
    const bundle = packSharedPlugin('peer-fixture', projA);
    // One shared folder per machine: clear it so this machine receives the peer's copy.
    await uninstallPlugin('peer-fixture', { projectRoot: projA });
    const peerDeps = {
      peers: [{ hostname: 'node-a', ip: '100.64.0.5', online: true }],
      authorization: 'Bearer t',
      fetchImpl: async (url) => ({
        ok: true,
        status: 200,
        json: async () => listing,
        text: async () => JSON.stringify(bundle)
      })
    };

    const res = await installPlugin('peer:node-a/peer-fixture', { projectRoot: projB, peerDeps, installDependencies: noOpInstallDependencies });
    expect(res.source).toEqual({ kind: 'peer', ref: 'peer:node-a/peer-fixture', peer_hostname: 'node-a' });
    expect(res.sha256).toBe(listing.plugins[0].sha256);
    expect(listInstalledPlugins(projB)[0].shared).toBe(false);
  });

  it('installs from a public share link only when its content hash matches', async () => {
    await installFixture('public-fixture', projA);
    await setPluginShared('public-fixture', true, { projectRoot: projA });
    const bundle = packSharedPlugin('public-fixture', projA);
    const source = `https://plugins.example.com/api/public/plugins/public-fixture/bundle#sha256=${bundle.sha256}`;
    vi.stubEnv('TR_PUBLIC_BASE_URL', 'https://plugins.example.com');
    expect(listInstalledPlugins(projA).find(plugin => plugin.id === 'public-fixture').share_url).toBe(source);
    vi.unstubAllEnvs();
    await uninstallPlugin('public-fixture', { projectRoot: projA });
    const publicDeps = {
      lookup: async () => [{ address: '8.8.8.8' }],
      request: (_url, _options, callback) => {
        const request = new EventEmitter();
        request.end = () => {
          const response = Readable.from([Buffer.from(JSON.stringify(bundle))]);
          response.statusCode = 200;
          callback(response);
        };
        request.destroy = (error) => request.emit('error', error);
        return request;
      }
    };
    const result = await installPlugin(source, { projectRoot: projB, publicDeps, installDependencies: noOpInstallDependencies });
    expect(result.source.kind).toBe('public');
    expect(result.sha256).toBe(bundle.sha256);
    expect(listInstalledPlugins(projB).find(plugin => plugin.id === 'public-fixture').share_url).toBe(source);
    await uninstallPlugin('public-fixture', { projectRoot: projB });

    await expect(installPlugin(source.replace(bundle.sha256, '0'.repeat(64)), { projectRoot: projB, publicDeps })).rejects.toThrow(/does not match the advertised/);
    expect(fs.existsSync(path.join(globalPluginsDir(), 'public-fixture'))).toBe(false);
  }, 60000);

  it('admits only the verified portable peer inventory before and after dependency installation', async () => {
    const source = path.join(tmp, 'receiver-fixture');
    fs.mkdirSync(source);
    const manifest = writeFixturePlugin(source, { id: 'receiver-fixture', name: 'Receiver fixture', version: '1.0.0', description: 'Fixture' }, { fs, path });
    fs.writeFileSync(path.join(source, 'package.json'), JSON.stringify({ name: manifest.id, version: manifest.version, files: ['plugin.json', 'ui/'] }));
    const clean = packPlugin(source, manifest);
    const dest = path.join(globalPluginsDir(), manifest.id);
    const peerDeps = bundle => ({
      peers: [{ hostname: 'node-a', ip: '100.64.0.5', online: true }],
      authorization: 'Bearer fixture',
      fetchImpl: async () => ({ ok: true, status: 200,
        json: async () => ({ plugins: [{ id: manifest.id, name: manifest.name, version: manifest.version, sha256: bundle.sha256 }] }),
        text: async () => JSON.stringify(bundle) })
    });
    const received = (file) => {
      const files = [...clean.files, { path: file, mode: 0o644, data_b64: Buffer.from('fixture').toString('base64') }]
        .sort((a,b) => a.path < b.path ? -1 : 1);
      const hash = createHash('sha256');
      for (const e of files) {
        const bytes = Buffer.from(e.data_b64, 'base64');
        hash.update(e.path).update('\0').update(String(bytes.length)).update('\0').update(bytes);
      }
      return { ...clean, files, sha256: hash.digest('hex') };
    };
    const address = 'peer:node-a/' + manifest.id;
    const deps = vi.fn(noOpInstallDependencies);
    for (const file of ['docs/projects/internal.md','credentials.json','undeclared.txt']) {
      const bundle = received(file);
      await expect(installPlugin(address, { projectRoot: projA, peerDeps: peerDeps(bundle), installDependencies: deps, recompile: false }))
        .rejects.toThrow(/private file|portable inventory/);
      expect(fs.existsSync(dest)).toBe(false);
    }
    expect(deps).not.toHaveBeenCalled();
    const options = { projectRoot: projA, peerDeps: peerDeps(clean), recompile: false };
    await expect(installPlugin(address, { ...options, installDependencies: async candidate => {
      fs.writeFileSync(path.join(candidate, 'ui/home.js'), 'changed');
      return { installed: true };
    }})).rejects.toThrow(/changed during dependency installation/);
    expect(fs.existsSync(dest)).toBe(false);
    const accepted = await installPlugin(address, { ...options, installDependencies: deps });
    expect(accepted.sha256).toBe(clean.sha256);
    expect(hashPluginDir(dest).sha256).toBe(clean.sha256);
  }, 30000);

  it('rejects a tampered peer bundle and writes nothing', async () => {
    await installFixture('tamper-fixture', projA);
    await setPluginShared('tamper-fixture', true, { projectRoot: projA });
    const listing = { plugins: listSharedPlugins(projA).map(({ _plugin, ...rest }) => rest) };
    const bundle = packSharedPlugin('tamper-fixture', projA);
    bundle.files[0].data_b64 = Buffer.from('tampered').toString('base64');
    await uninstallPlugin('tamper-fixture', { projectRoot: projA });
    const peerDeps = {
      peers: [{ hostname: 'node-a', ip: '100.64.0.5', online: true }],
      authorization: 'Bearer t',
      fetchImpl: async () => ({ ok: true, status: 200, json: async () => listing, text: async () => JSON.stringify(bundle) })
    };

    await expect(installPlugin('peer:node-a/tamper-fixture', { projectRoot: projB, peerDeps })).rejects.toThrow(/hash mismatch/);
    expect(fs.existsSync(path.join(globalPluginsDir(), 'tamper-fixture'))).toBe(false);
    expect(fs.existsSync(projectPluginsDir(projB))).toBe(false);
  });

  it('installs globally and removes cleanly with its record', async () => {
    await installFixture('global-fixture', projA);
    expect(fs.existsSync(path.join(globalPluginsDir(), 'global-fixture'))).toBe(true);
    expect(listInstalledPlugins(projB).filter(p => p.id === 'global-fixture').map(p => [p.id, p.scope])).toEqual([['global-fixture', 'global']]);

    await uninstallPlugin('global-fixture', { projectRoot: projB, global: true });
    expect(fs.existsSync(path.join(globalPluginsDir(), 'global-fixture'))).toBe(false);
    const globalRecord = path.join(path.dirname(globalPluginsDir()), 'memory-vault', 'system', 'plugins', 'global-fixture.md');
    expect(fs.existsSync(globalRecord)).toBe(false);
  });

  it('links a local directory and refuses duplicates', async () => {
    const src = path.join(tmp, 'my-plugin');
    fs.mkdirSync(src);
    writeFixturePlugin(src, { id: 'my-plugin', name: 'Mine', version: '0.1.0', description: 'Local plugin' }, { fs, path });
    const res = await installPlugin(src, { projectRoot: projA, link: true });
    expect(res.source.kind).toBe('link');
    expect(fs.lstatSync(path.join(globalPluginsDir(), 'my-plugin')).isSymbolicLink()).toBe(true);
    await expect(installPlugin(src, { projectRoot: projA })).rejects.toThrow(/already installed/);
  });

  it('explains an unknown source instead of guessing', async () => {
    await expect(installPlugin('no-such-plugin', { projectRoot: projA })).rejects.toThrow(/No bundled plugin, share link, peer source, git URL or directory/);
  });

  it('replaces source explicitly, retaining original files and operator configuration',async()=>{
    const source=path.join(tmp,'replacement');fs.mkdirSync(source);
    writeFixturePlugin(source,{id:'replacement',name:'Replacement',version:'0.1.0',description:'Fixture'},{fs,path});
    fs.writeFileSync(path.join(source,'content.txt'),'first');
    await installPlugin(source,{projectRoot:projA});
    const plugin=discoverPlugins(projA).find(plugin=>plugin.id==='replacement');
    await patchPluginRecord(plugin,{configuration:{preserved:true}});
    fs.writeFileSync(path.join(source,'content.txt'),'second');
    const result=await installPlugin(source,{projectRoot:projA,replace:true});
    expect(fs.readFileSync(path.join(result.previousDirectory,'content.txt'),'utf8')).toBe('first');
    expect(fs.readFileSync(path.join(result.plugin.dir,'content.txt'),'utf8')).toBe('second');
    const {readPluginRecord}=await import('./plugin-store.mjs');
    expect(readPluginRecord(discoverPlugins(projA).find(plugin=>plugin.id==='replacement')).configuration).toEqual({preserved:true});
  });

  it('keeps one dependency-free copy per plugin however many times it is replaced', async () => {
    const source = path.join(tmp, 'churn'); fs.mkdirSync(source);
    writeFixturePlugin(source, { id: 'churn', name: 'Churn', version: '0.1.0', description: 'Fixture' }, { fs, path });
    await installPlugin(source, { projectRoot: projA });
    let last;
    for (const n of [1, 2, 3, 4]) {
      // The installed copy carries dependencies, as a real install does.
      const installed = path.join(globalPluginsDir(), 'churn');
      fs.mkdirSync(path.join(installed, 'node_modules', 'dep'), { recursive: true });
      fs.writeFileSync(path.join(installed, 'node_modules', 'dep', 'big.bin'), 'x'.repeat(1000));
      fs.writeFileSync(path.join(source, 'content.txt'), `v${n}`);
      last = await installPlugin(source, { projectRoot: projA, replace: true });
    }
    const archive = replacementArchiveDir(globalPluginsDir());
    const left = fs.readdirSync(archive).filter((name) => name.startsWith('churn-'));
    expect(left).toEqual([path.basename(last.previousDirectory)]);
    expect(fs.readFileSync(path.join(last.previousDirectory, 'content.txt'), 'utf8')).toBe('v3');
    expect(fs.existsSync(path.join(last.previousDirectory, 'node_modules'))).toBe(false);
  });

  it('prunes existing archives on request, preferring the named copy and reporting without --apply', () => {
    const archive = path.join(tmp, 'archive');
    const make = (name, ageMs) => {
      const dir = path.join(archive, name);
      fs.mkdirSync(path.join(dir, 'node_modules'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'node_modules', 'f'), 'y'.repeat(500));
      const t = new Date(Date.now() - ageMs); fs.utimesSync(dir, t, t);
      return name;
    };
    const old = make('alpha-11111111-1111-4111-8111-111111111111', 1000);
    const newer = make('alpha-22222222-2222-4222-8222-222222222222', 10);
    const beta = make('beta-tool-33333333-3333-4333-8333-333333333333', 50);
    fs.mkdirSync(path.join(archive, 'not-an-archive'));

    const report = pruneReplacementArchives(archive, { apply: false });
    expect(report.removed).toEqual([old]);
    expect(report.kept.sort()).toEqual([beta, newer].sort());
    expect(report.bytesFreed).toBeGreaterThan(0);
    expect(fs.existsSync(path.join(archive, old))).toBe(true);

    const preferred = pruneReplacementArchives(archive, { id: 'alpha', prefer: old });
    expect(preferred.kept).toEqual([old]);
    expect(fs.existsSync(path.join(archive, newer))).toBe(false);
    expect(fs.existsSync(path.join(archive, old, 'node_modules'))).toBe(false);
    expect(fs.existsSync(path.join(archive, beta, 'node_modules'))).toBe(true);
    expect(fs.existsSync(path.join(archive, 'not-an-archive'))).toBe(true);
  });

  it('explicitly relinks a recorded dangling checkout without replacing live links', async () => {
    const oldCheckout = path.join(tmp, 'old-relink');
    const newCheckout = path.join(tmp, 'new-relink');
    fs.mkdirSync(oldCheckout);
    writeFixturePlugin(oldCheckout, { id: 'relink-test', name: 'Relink test', version: '1.0.0', description: 'Fixture' }, { fs, path });
    await installPlugin(oldCheckout, { projectRoot: projA, link: true, recompile: false });
    fs.renameSync(oldCheckout, newCheckout);
    const linkPath = path.join(globalPluginsDir(), 'relink-test');
    expect(fs.existsSync(linkPath)).toBe(false);
    expect(fs.lstatSync(linkPath).isSymbolicLink()).toBe(true);
    await expect(installPlugin(newCheckout, { projectRoot: projA, link: true, recompile: false })).rejects.toThrow(/already installed/);
    await expect(installPlugin(newCheckout, { projectRoot: projA, replace: true, recompile: false })).rejects.toThrow(/linked checkout/);
    const result = await installPlugin(newCheckout, { projectRoot: projA, link: true, replace: true, recompile: false });
    expect(fs.readlinkSync(linkPath)).toBe(newCheckout);
    expect(fs.readlinkSync(result.previousDirectory)).toBe(oldCheckout);
    expect(fs.existsSync(path.join(newCheckout, 'plugin.json'))).toBe(true);
    await expect(installPlugin(newCheckout, { projectRoot: projA, link: true, replace: true, recompile: false })).rejects.toThrow(/linked checkout/);
  });

  it("refuses to replace a linked install and preserves its checkout", async () => {
    const checkout = path.join(tmp, 'checkout', 'linked');
    fs.mkdirSync(checkout, { recursive: true });
    writeFixturePlugin(checkout, { id: 'linked', name: 'Linked', version: '0.1.0', description: 'Fixture' }, { fs, path });
    fs.mkdirSync(path.join(checkout, 'node_modules', 'dep'), { recursive: true });
    fs.writeFileSync(path.join(checkout, 'node_modules', 'dep', 'index.js'), 'module.exports = 1;');
    await installPlugin(checkout, { projectRoot: projA, link: true });
    const copy = path.join(tmp, 'copy', 'linked');
    fs.mkdirSync(copy, { recursive: true });
    writeFixturePlugin(copy, { id: 'linked', name: 'Linked', version: '0.2.0', description: 'Fixture' }, { fs, path });
    await expect(installPlugin(copy, { projectRoot: projA, replace: true }))
      .rejects.toThrow(/linked checkout/);
    expect(fs.readlinkSync(path.join(globalPluginsDir(), 'linked'))).toBe(checkout);
    expect(fs.readFileSync(path.join(checkout, 'node_modules', 'dep', 'index.js'), 'utf8')).toBe('module.exports = 1;');
    expect(fs.existsSync(path.join(checkout, 'plugin.json'))).toBe(true);
  });

  it('upgrades an unchanged pre-allowlist install and refuses edits to historical extras', async () => {
    const source = path.join(tmp, 'legacy-receipt');
    fs.mkdirSync(source);
    const manifest = { id: 'legacy-receipt', name: 'Legacy receipt', version: '1.0.0', description: 'Fixture' };
    writeFixturePlugin(source, manifest, { fs, path });
    fs.writeFileSync(path.join(source, 'package.json'), JSON.stringify({ name: 'legacy-receipt', version: '1.0.0', files: ['plugin.json', 'ui/'] }));
    const options = { projectRoot: projA, recompile: false, installDependencies: noOpInstallDependencies };
    const initial = await installPlugin(source, options);
    const installed = initial.plugin.dir;
    const oldExtra = path.join(installed, 'docs/projects/internal.md');
    fs.mkdirSync(path.dirname(oldExtra), { recursive: true });
    fs.writeFileSync(oldExtra, 'historical evidence');
    const hash = createHash('sha256');
    for (const rel of ['docs/projects/internal.md', 'package.json', 'plugin.json', 'ui/DESIGN.md', 'ui/home.js']) {
      const bytes = fs.readFileSync(path.join(installed, rel));
      hash.update(rel).update('\0').update(String(bytes.length)).update('\0').update(bytes);
    }
    const previousSha = hash.digest('hex');
    await patchPluginRecord(discoverPlugins(projA).find(p => p.id === manifest.id), { sha256: previousSha });
    expect(hashPluginDir(installed).sha256).not.toBe(previousSha);
    writeFixturePlugin(source, { ...manifest, version: '1.1.0' }, { fs, path });
    fs.writeFileSync(path.join(source, 'package.json'), JSON.stringify({ name: 'legacy-receipt', version: '1.1.0', files: ['plugin.json', 'ui/'] }));
    fs.writeFileSync(oldExtra, 'changed evidence');
    await expect(installPlugin(source, { ...options, replace: true })).rejects.toThrow(/local changes/);
    expect(fs.readFileSync(oldExtra, 'utf8')).toBe('changed evidence');
    fs.writeFileSync(oldExtra, 'historical evidence');
    const upgraded = await installPlugin(source, { ...options, replace: true });
    expect(upgraded.plugin.version).toBe('1.1.0');
    expect(fs.existsSync(oldExtra)).toBe(false);
    expect(fs.readFileSync(path.join(upgraded.previousDirectory, 'docs/projects/internal.md'), 'utf8')).toBe('historical evidence');
    expect(upgraded.sha256).toBe(hashPluginDir(installed).sha256);
  }, 30000);

  it('restores the previous directory and record when staging cannot be promoted', async () => {
    const source = path.join(tmp, 'rollback');
    fs.mkdirSync(source);
    const manifest = { id: 'rollback', name: 'Rollback', version: '1.0.0', description: 'Fixture' };
    writeFixturePlugin(source, manifest, { fs, path });
    const previous = await installPlugin(source, { projectRoot: projA, recompile: false });
    writeFixturePlugin(source, { ...manifest, version: '1.1.0' }, { fs, path });

    const nativeRename = fs.renameSync;
    const rename = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (to === previous.plugin.dir && path.basename(path.dirname(from)).startsWith('.install-')) {
        throw new Error('fixture promotion failed');
      }
      return nativeRename(from, to);
    });
    try {
      await expect(installPlugin(source, { projectRoot: projA, replace: true, recompile: false }))
        .rejects.toThrow('fixture promotion failed');
    } finally {
      rename.mockRestore();
    }
    const installed = discoverPlugins(projA).find(plugin => plugin.id === 'rollback');
    expect(installed.manifest.version).toBe('1.0.0');
    expect(readStoreRecord(installed)).toMatchObject({ version: '1.0.0', sha256: previous.sha256 });
    expect(fs.readdirSync(replacementArchiveDir(globalPluginsDir()))).toEqual([]);
  });

  it('restores the previous record when the install event fails after record write', async () => {
    const source = path.join(tmp, 'record-rollback');
    fs.mkdirSync(source);
    const manifest = { id: 'record-rollback', name: 'Record rollback', version: '1.0.0', description: 'Fixture' };
    writeFixturePlugin(source, manifest, { fs, path });
    const options = { projectRoot: projA, recompile: false };
    const previous = await installPlugin(source, options);
    const installed = () => discoverPlugins(projA).find(plugin => plugin.id === manifest.id);
    const previousRecord = readStoreRecord(installed());
    writeFixturePlugin(source, { ...manifest, version: '1.1.0' }, { fs, path });

    const event = vi.spyOn(pluginOperations, 'appendVfsEvent').mockRejectedValueOnce(new Error('fixture event failed'));
    try {
      await expect(installPlugin(source, { ...options, replace: true })).rejects.toThrow('fixture event failed');
    } finally {
      event.mockRestore();
    }
    expect(installed().manifest.version).toBe(previous.plugin.version);
    expect(readStoreRecord(installed())).toEqual(previousRecord);
  });

  it('prunes an archived link by removing the link, never what it points at', () => {
    const archive = path.join(tmp, 'archive-links');
    fs.mkdirSync(archive, { recursive: true });
    const target = path.join(tmp, 'owner-checkout');
    fs.mkdirSync(path.join(target, 'node_modules', 'dep'), { recursive: true });
    fs.writeFileSync(path.join(target, 'node_modules', 'dep', 'big.bin'), 'z'.repeat(800));
    const older = 'gamma-44444444-4444-4444-8444-444444444444';
    const newer = 'gamma-55555555-5555-4555-8555-555555555555';
    fs.symlinkSync(target, path.join(archive, older));
    fs.symlinkSync(target, path.join(archive, newer));
    const past = new Date(Date.now() - 5000);
    fs.lutimesSync(path.join(archive, older), past, past);

    const report = pruneReplacementArchives(archive, { id: 'gamma', prefer: newer });
    expect(report).toMatchObject({ kept: [newer], removed: [older], stripped: [], bytesFreed: 0 });
    expect(fs.lstatSync(path.join(archive, older), { throwIfNoEntry: false })).toBeUndefined();
    expect(fs.readFileSync(path.join(target, 'node_modules', 'dep', 'big.bin'), 'utf8')).toHaveLength(800);
  });

  // The default refresh copies bundled files outside the store, so the record
  // kept an older source and hash and `plugin info` called the plugin changed.
  it('records a default the bundled package wrote as bundled', async () => {
    const bundle = path.join(tmp, 'bundle');
    const source = path.join(bundle, 'fixture-default');
    fs.mkdirSync(source, { recursive: true });
    writeFixturePlugin(source, { id: 'fixture-default', name: 'Fixture default', version: '1.0.0', description: 'Fixture' }, { fs, path });
    await installPlugin(source, { projectRoot: projA });
    const record = () => readStoreRecord(discoverPlugins(projA).find((plugin) => plugin.id === 'fixture-default'));
    expect(record().source.kind).toBe('local');

    expect(await reconcileBundledDefaultRecords({ sourceDir: bundle, ids: ['fixture-default'] })).toEqual(['fixture-default']);
    expect(record()).toMatchObject({ source: { kind: 'bundled', ref: 'fixture-default' }, version: '1.0.0' });
    expect(await reconcileBundledDefaultRecords({ sourceDir: bundle, ids: ['fixture-default'] })).toEqual([]);
  });

  it('never blesses a default whose tree differs from the bundle, or a link', async () => {
    const bundle = path.join(tmp, 'bundle-2');
    for (const id of ['fixture-edited', 'fixture-linked']) {
      fs.mkdirSync(path.join(bundle, id), { recursive: true });
      writeFixturePlugin(path.join(bundle, id), { id, name: id, version: '1.0.0', description: 'Fixture' }, { fs, path });
    }
    await installPlugin(path.join(bundle, 'fixture-edited'), { projectRoot: projA });
    fs.writeFileSync(path.join(globalPluginsDir(), 'fixture-edited', 'local-change.txt'), 'edited here');
    await installPlugin(path.join(bundle, 'fixture-linked'), { projectRoot: projA, link: true });

    expect(await reconcileBundledDefaultRecords({ sourceDir: bundle, ids: ['fixture-edited', 'fixture-linked'] })).toEqual([]);
    const find = (id) => readStoreRecord(discoverPlugins(projA).find((plugin) => plugin.id === id));
    expect(find('fixture-edited').source.kind).toBe('local');
    expect(find('fixture-linked').source.kind).toBe('link');
  });

  it('keeps the record of a bundled scaffold plugin out of the shipped package', async () => {
    const scaffoldDir = path.join(tmp, 'package', 'scaffold', '.agent', 'skills', 'total-recall', 'plugins');
    fs.mkdirSync(path.join(scaffoldDir, 'bundled-one'), { recursive: true });
    const manifest = { id: 'bundled-one', name: 'Bundled', version: '0.1.0', description: 'Bundled plugin' };
    fs.writeFileSync(path.join(scaffoldDir, 'bundled-one', 'plugin.json'), JSON.stringify(manifest));
    await ensurePluginRecord({ id: 'bundled-one', manifest, scope: 'scaffold', valid: true,
      dir: path.join(scaffoldDir, 'bundled-one'), pluginsDir: scaffoldDir });
    expect(fs.existsSync(path.join(tmp, 'package', 'scaffold', '.agent', 'skills', 'total-recall', 'memory-vault'))).toBe(false);
    expect(fs.existsSync(path.join(tmp, 'home-agent', 'skills', 'total-recall', 'memory-vault', 'system', 'plugins', 'bundled-one.md'))).toBe(true);
  });
});

describe('installPluginDependencies', () => {
  let root;
  let binDir;
  let markerFile;
  let originalPath;

  function writeFakeNpm({ fail = false } = {}) {
    const script = [
      '#!/bin/sh',
      'if [ "$1" = "--version" ]; then echo "10.0.0"; exit 0; fi',
      `echo "$*" > "${markerFile}"`,
      fail ? 'exit 1' : 'mkdir -p node_modules && exit 0'
    ].join('\n');
    fs.writeFileSync(path.join(binDir, 'npm'), script, { mode: 0o755 });
  }

  function writePlugin(pkg) {
    const dir = fs.mkdtempSync(path.join(root, 'plugin-'));
    if (pkg !== null) fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify(pkg));
    return dir;
  }

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-plugin-deps-'));
    binDir = path.join(root, 'bin');
    fs.mkdirSync(binDir, { recursive: true });
    markerFile = path.join(root, 'npm-args.txt');
    originalPath = process.env.PATH;
    process.env.PATH = `${binDir}${path.delimiter}${originalPath}`;
  });

  afterEach(() => {
    process.env.PATH = originalPath;
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('reports a plugin that ships no package.json', async () => {
    const dir = writePlugin(null);
    await expect(installPluginDependencies(dir, 'no-pkg'))
      .resolves.toEqual({ installed: false, reason: 'no package.json' });
  });

  it('reports a plugin that declares no dependencies', async () => {
    const dir = writePlugin({ name: 'x', version: '1.0.0', dependencies: {} });
    await expect(installPluginDependencies(dir, 'no-deps'))
      .resolves.toEqual({ installed: false, reason: 'no dependencies declared' });
  });

  it('installs declared dependencies inside the plugin directory', async () => {
    writeFakeNpm();
    const dir = writePlugin({ name: 'x', version: '1.0.0', dependencies: { yaml: '^2.9.0' } });

    const result = await installPluginDependencies(dir, 'with-deps');

    expect(result.installed).toBe(true);
    expect(result.packages).toEqual(['yaml']);
    const args = fs.readFileSync(markerFile, 'utf8');
    expect(args).toContain('install');
    expect(args).toContain('--omit=dev');
    expect(args).toContain('--no-save');
    expect(args).toContain('--ignore-scripts');
  });

  it('throws when the dependency install fails', async () => {
    writeFakeNpm({ fail: true });
    const dir = writePlugin({ name: 'x', version: '1.0.0', dependencies: { yaml: '^2.9.0' } });

    await expect(installPluginDependencies(dir, 'fails'))
      .rejects.toThrow(/dependencies \(yaml\) failed to install/);
  });

  it('skips with a reason when npm is unavailable', async () => {
    process.env.PATH = '';
    const dir = writePlugin({ name: 'x', version: '1.0.0', dependencies: { yaml: '^2.9.0' } });

    await expect(installPluginDependencies(dir, 'no-npm'))
      .resolves.toEqual({ installed: false, reason: 'npm unavailable' });
  });
});

