import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
vi.mock('./plugin-loader.mjs', async importOriginal => ({ ...await importOriginal(), discoverPlugins: () => [] }));
vi.mock('./logger.mjs', () => ({ logger: { info() {}, warn() {}, debug() {} } }));
vi.mock('./config.mjs', () => ({ brainDir: '/tmp/brain-update-test', ROOT: '/tmp/brain-update-test' }));
vi.mock('./autopull-install.mjs', () => ({ installAutoPull: vi.fn() }));
import { updateAllBrains, brainInstallOwner, brainUpdateLockPath, acquireBrainUpdateLock, discoverBrainConsumers, ensureBrainDefaults } from './brain-updates.mjs';
import { parseArgs } from '../cli/update.mjs';

describe('uniform brain updates', () => {
  let tmp;
  const versions = { 'total-recall-brain': '3.39.1', '@gregiteen/ssss-cli': '0.11.0' };
  function manifest(root, pkg) {
    fs.mkdirSync(root, { recursive: true });
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify(pkg));
    return root;
  }
  function installed(root, key, version) {
    const dir = path.join(root, 'node_modules', key);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: key, version }));
  }
  function execWithInstall(install = () => ({ status: 0 })) {
    return vi.fn((cmd, args, options) => args[0] === 'view'
      ? { status: 0, stdout: versions[args[1]] } : install(cmd, args, options));
  }
  const run = (roots, exec, extra = {}) => updateAllBrains({ roots, plugins: [], exec, ...extra });
  beforeEach(() => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'brain-updates-')));
    vi.spyOn(os, 'homedir').mockReturnValue(tmp);
    vi.stubEnv('HOME', tmp);
    vi.stubEnv('XDG_CONFIG_HOME', path.join(tmp, '.config'));
    delete process.env.TR_SYNC_REPOS;
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); fs.rmSync(tmp, { recursive: true, force: true }); });

  it('restricts scoped updates to explicit workspace roots and preserves unrelated pins', async () => {
    const selected = manifest(path.join(tmp, 'selected'), { dependencies: { 'total-recall-brain': '3.39.0' } });
    const unrelated = manifest(path.join(tmp, 'unrelated'), { dependencies: { 'total-recall-brain': '3.39.0' } });
    vi.stubEnv('TR_SYNC_REPOS', unrelated);
    const before = fs.readFileSync(path.join(unrelated, 'package.json'), 'utf8');
    const exec = execWithInstall((cmd, args, { cwd }) => {
      expect(cwd).toBe(selected);
      expect(args).toContain('--package-lock-only');
      return { status: 0 };
    });
    const plan = await run([selected], exec, { onlyRepos: true });
    expect(plan.results).toMatchObject([{ root: selected, status: 'not_installed', pin_update_required: true }]);
    const applied = await run([selected], exec, { onlyRepos: true, dryRun: false });
    expect(applied).toMatchObject({ updated: 1, failed: 0, results: [{
      status: 'updated', pin_update_required: false, install_mode: 'pins_only',
      packages: [{ previous_declared: '3.39.0', declared: '3.39.1', installed: null }],
    }] });
    expect(fs.readFileSync(path.join(unrelated, 'package.json'), 'utf8')).toBe(before);
    expect(fs.existsSync(path.join(selected, 'node_modules'))).toBe(false);
  });

  it('rejects a nested scope whose package manager owns a parent workspace', async () => {
    const root = manifest(path.join(tmp, 'workspace'), { packageManager: 'pnpm@10.0.0', workspaces: ['apps/*'] });
    const nested = manifest(path.join(root, 'apps/a'), { dependencies: { 'total-recall-brain': '3.39.0' } });
    const exec = execWithInstall();
    expect(await run([nested], exec, { onlyRepos: true, dryRun: false })).toMatchObject({
      failed: 1, updated: 0, results: [{ error: expect.stringContaining('outside the explicit repository scope') }],
    });
    expect(exec.mock.calls.every(([, args]) => args[0] === 'view')).toBe(true);
  });

  it('preserves a native pnpm workspace tree before an unsafe fleet install can run', async () => {
    const root = manifest(path.join(tmp, 'workspace'), { packageManager: 'pnpm@12.29.0', dependencies: { 'total-recall-brain': '3.39.0' } });
    const workspace = path.join(root, 'pnpm-workspace.yaml');
    fs.writeFileSync(workspace, 'packages:\n  - apps/*\n');
    const lock = path.join(root, 'pnpm-lock.yaml');
    fs.writeFileSync(lock, 'lockfileVersion: "9.0"\n');
    installed(root, 'total-recall-brain', '3.39.0');
    const tree = path.join(root, 'node_modules', '.pnpm');
    fs.mkdirSync(tree);
    const marker = path.join(tree, 'existing-package');
    fs.writeFileSync(marker, 'preserve');
    const before = fs.readFileSync(path.join(root, 'package.json'), 'utf8');
    const exec = execWithInstall(() => { fs.rmSync(tree, { recursive: true, force: true }); return { status: 1 }; });
    const result = await run([root], exec, { dryRun: false });
    expect(result).toMatchObject({ failed: 1, updated: 0, results: [{ error: expect.stringContaining('verified staged dependency replacement') }] });
    expect(exec.mock.calls.some(([, args]) => args[0] === 'install')).toBe(false);
    expect(fs.readFileSync(marker, 'utf8')).toBe('preserve');
    expect(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).toBe(before);
    expect(fs.readFileSync(lock, 'utf8')).toBe('lockfileVersion: "9.0"\n');
    expect(fs.existsSync(brainUpdateLockPath(root))).toBe(false);
  });

  it.each([true,false])('stages native workspace fleet install and preserves live bytes until verified: %s', async success => {
    const key='total-recall-brain';
    const root=manifest(path.join(tmp,'native'),{name:'fixture',packageManager:'pnpm@12.29.0',dependencies:{[key]:'3.39.0'}});
    manifest(path.join(root,'apps/a'),{name:'a'});
    fs.writeFileSync(path.join(root,'pnpm-workspace.yaml'),'virtualStoreType: project\npackages: [apps/*]\n');
    const store=path.join(tmp,'store/v11');fs.mkdirSync(store,{recursive:true});
    const makeTree=(dir,version)=>{
      const slot=path.join(dir,'node_modules/.pnpm',key+'@'+version,'node_modules',key);
      fs.mkdirSync(slot,{recursive:true});fs.writeFileSync(path.join(slot,'package.json'),JSON.stringify({name:key,version}));
      fs.symlinkSync(path.relative(path.join(dir,'node_modules'),slot),path.join(dir,'node_modules',key));
      const lock=`lockfileVersion: '9.0'\nimporters:\n  .:\n    dependencies:\n      ${key}:\n        specifier: ${version}\n        version: ${version}\n  apps/a: {}\n`;
      fs.writeFileSync(path.join(dir,'pnpm-lock.yaml'),lock);
      fs.writeFileSync(path.join(dir,'node_modules/.pnpm/lock.yaml'),lock);
      fs.writeFileSync(path.join(dir,'node_modules/.modules.yaml'),JSON.stringify({packageManager:'pnpm@12.29.0',nodeLinker:'isolated',storeDir:store,virtualStoreDir:'.pnpm',included:{dependencies:true,devDependencies:true,optionalDependencies:true},pendingBuilds:[]}));
    };
    makeTree(root,'3.39.0');
    const before=fs.readFileSync(path.join(root,'package.json'),'utf8');
    const exec=execWithInstall((cmd,args,{cwd})=>{
      if(args[0]==='config')return {status:0,stdout:'"project"'};
      expect(args[0]).toBe('install');expect(cwd).not.toBe(root);
      expect(fs.readFileSync(path.join(root,'package.json'),'utf8')).toBe(before);
      makeTree(cwd,'3.39.1');
      return {status:success?0:1,stderr:success?'':'fixture failure'};
    });
    const result=await run([root],exec,{dryRun:false,diskPressure:()=>null});
    expect(result).toMatchObject(success?{updated:1,failed:0,results:[{install_mode:'staged_install',packages:[{installed:'3.39.1'}]}]}:{updated:0,failed:1});
    expect(JSON.parse(fs.readFileSync(path.join(root,'package.json'))).dependencies[key]).toBe(success?'3.39.1':'3.39.0');
    expect(JSON.parse(fs.readFileSync(path.join(root,'node_modules',key,'package.json'))).version).toBe(success?'3.39.1':'3.39.0');
    expect(exec.mock.calls.some(([,args])=>args[0]==='install')).toBe(true);
  });

  it('requires explicit roots for the scoped CLI mode', () => {
    expect(() => parseArgs(['--all-brains', '--only-repos'])).toThrow('--only-repos requires');
    expect(() => parseArgs(['--all-brains', '--only-repos', '--repo', '/fixture', '--automatic'])).toThrow('--only-repos requires');
    expect(parseArgs(['--all-brains', '--only-repos', '--repo', '/fixture'])).toMatchObject({ onlyRepos: true, repos: ['/fixture'] });
  });

  it('plans aliases and nested consumers without writing or installing', async () => {
    const root = manifest(path.join(tmp, 'app'), { dependencies: { '@ssss/cli': 'github:example/engine#old' } });
    const nested = manifest(path.join(root, 'runtime'), { devDependencies: { 'total-recall-brain': '^3.35.0' } });
    const before = fs.readFileSync(path.join(root, 'package.json'), 'utf8');
    const exec = execWithInstall();
    const result = await run([root, nested], exec);
    expect(result.consumer_count).toBe(2);
    expect(result.not_installed).toBe(2);
    expect(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).toBe(before);
    expect(exec.mock.calls.every(([, args]) => args[0] === 'view')).toBe(true);
    expect(fs.existsSync(path.join(root, '.total-recall-update.lock'))).toBe(false);
  });

  it('provisions every registered brain and the selected one, reporting a failure without throwing', () => {
    const app = path.join(tmp, 'app');
    fs.mkdirSync(path.join(app, '.agent', 'skills', 'total-recall'), { recursive: true });
    const bare = path.join(tmp, 'bare');
    fs.mkdirSync(bare);
    const selected = path.join(tmp, 'selected');
    const ensure = vi.fn((brain) => { if (brain === selected) throw new Error('Required bundled auth plugin is missing'); });
    const report = ensureBrainDefaults({ roots: [app, bare], brainDir: selected }, { ensure });
    expect(ensure.mock.calls.map(([brain]) => brain)).toEqual([path.join(app, '.agent', 'skills', 'total-recall'), selected]);
    expect(report).toEqual({ failed: 1, results: [
      { root: app, status: 'ready' },
      { root: selected, status: 'failed', error: 'Required bundled auth plugin is missing' },
    ] });
  });

  it('never treats a brain package source checkout as a consumer, but still finds consumers inside it', () => {
    // The cloud server runs from a Total Recall checkout; rewriting its SSSS pin left it
    // dirty and the release runner refused to move it.
    const source = manifest(path.join(tmp, 'total-recall'), { name: 'total-recall-brain', dependencies: { '@ssss/cli': 'npm:@gregiteen/ssss-cli@0.10.0' } });
    const nested = manifest(path.join(source, 'examples/app'), { dependencies: { 'total-recall-brain': '3.39.0' } });
    expect(discoverBrainConsumers([source]).map(({ root }) => fs.realpathSync(root))).toEqual([fs.realpathSync(nested)]);
  });

  describe('superseded plugin release snapshots', () => {
    const pkg = { devDependencies: { 'total-recall-brain': '3.0.0' }, dependencies: { '@gregiteen/ssss-cli': '0.14.0' } };
    function fixture() {
      const root = manifest(path.join(tmp, 'app'), {});
      const snapshot = manifest(path.join(root, '.agent/skills/total-recall/plugin-releases/x/0.1.0-abc/plugin'), pkg);
      const plugin = manifest(path.join(root, '.agent/skills/total-recall/plugins/y'), pkg);
      fs.writeFileSync(path.join(plugin, 'plugin.json'), '{}');
      return { root, snapshot, plugin };
    }

    it('skips them unless their real path is an explicit root', () => {
      const { root, snapshot, plugin } = fixture();
      const found = discoverBrainConsumers([root]);
      expect(found.map(({ root: r }) => r)).toEqual([plugin]);
      expect(found.some(({ root: r }) => r === snapshot)).toBe(false);
      const explicit = discoverBrainConsumers([root, snapshot]).find(consumer => consumer.root === snapshot);
      expect(explicit.runtimeOnly).toBe(false);
      expect(explicit.deps.map(dep => dep.section)).toEqual(['dependencies', 'devDependencies']);
    });

    it('keeps an installed-folder plugin as a runtime-only consumer', () => {
      const { root, plugin } = fixture();
      const found = discoverBrainConsumers([root]).find(consumer => consumer.root === plugin);
      expect(found.runtimeOnly).toBe(true);
      expect(found.deps).toMatchObject([
        { section: 'dependencies', key: '@gregiteen/ssss-cli', declared: '0.14.0' },
      ]);
    });

    it('still discovers one that is an active linked plugin', () => {
      const { root, snapshot } = fixture();
      // Finding the active plugin must not process its archived ancestors or siblings.
      const archive = manifest(path.dirname(snapshot), pkg);
      manifest(path.join(archive, 'orphan'), pkg);
      // Mirror updateAllBrains: installed plugins are pushed into the roots as well.
      const found = discoverBrainConsumers([root, snapshot], { installedPlugins: new Set([snapshot]) });
      expect(found.map(({ root: r }) => r)).toContain(snapshot);
      expect(found.some(consumer => consumer.root === archive || consumer.root === path.join(archive, 'orphan'))).toBe(false);
      expect(found.find(consumer => consumer.root === snapshot)).toMatchObject({
        runtimeOnly: true,
        deps: [{ section: 'dependencies', key: '@gregiteen/ssss-cli', declared: '0.14.0' }],
      });
    });
  });

  it('excludes managed scaffold assets without hiding real nested consumers', () => {
    const root = manifest(path.join(tmp, 'app'), {});
    const dependency = { dependencies: { '@gregiteen/ssss-cli': '0.11.0' } };
    const managed = manifest(path.join(root, '.agent/skills/total-recall/scaffolds/ssss'), dependency);
    const nested = manifest(path.join(root, 'scaffolds/real-app'), dependency);
    expect(discoverBrainConsumers([root, managed]).map(({ root }) => root)).toEqual([nested]);
  });

  it('fails a registered brain with missing auth even when packages need no update', async () => {
    const root = manifest(path.join(tmp, 'missing-auth'), {});
    fs.mkdirSync(path.join(root, '.agent/skills/total-recall'), { recursive: true });
    const result = await run([root], execWithInstall());
    expect(result.failed).toBe(1);
    expect(result.results[0].error).toMatch(/auth plugin/);
  });

  it('pins aliases in their original section and verifies the actual install', async () => {
    const root = manifest(path.join(tmp, 'app'), { devDependencies: { '@ssss/cli': '^0.10.1' } });
    installed(root, '@ssss/cli', '0.10.1');
    const exec = execWithInstall(() => { installed(root, '@ssss/cli', '0.11.0'); return { status: 0 }; });
    const result = await run([root], exec, { dryRun: false });
    expect(result.updated).toBe(1);
    expect(JSON.parse(fs.readFileSync(path.join(root, 'package.json')))).toEqual({ devDependencies: { '@ssss/cli': 'npm:@gregiteen/ssss-cli@0.11.0' } });
    expect(result.results[0]).toMatchObject({ install_mode: 'install', pin_update_required: false,
      packages: [{ installed: '0.11.0', declared: 'npm:@gregiteen/ssss-cli@0.11.0', previous_declared: '^0.10.1' }] });
  });

  it('moves an @ssss/cli override together with the dependency it shadows', async () => {
    // Plugins declare the engine twice: as a dependency and as an override for the alias that
    // total-recall-brain uses. Moving only the dependency left each plugin asking for two versions.
    const root = manifest(path.join(tmp, 'plugin'), {
      dependencies: { '@gregiteen/ssss-cli': '0.10.1' },
      overrides: { '@ssss/cli': 'npm:@gregiteen/ssss-cli@0.10.1', unrelated: '1.0.0' },
    });
    installed(root, '@gregiteen/ssss-cli', '0.10.1');
    const exec = execWithInstall(() => { installed(root, '@gregiteen/ssss-cli', '0.11.0'); return { status: 0 }; });
    const result = await run([root], exec, { dryRun: false });
    expect(result.updated).toBe(1);
    expect(JSON.parse(fs.readFileSync(path.join(root, 'package.json')))).toEqual({
      dependencies: { '@gregiteen/ssss-cli': '0.11.0' },
      overrides: { '@ssss/cli': 'npm:@gregiteen/ssss-cli@0.11.0', unrelated: '1.0.0' },
    });
  });

  it('updates a consumer whose only lagging pin is the override', async () => {
    const root = manifest(path.join(tmp, 'plugin'), {
      dependencies: { '@gregiteen/ssss-cli': '0.11.0' },
      overrides: { '@ssss/cli': 'npm:@gregiteen/ssss-cli@0.10.1' },
    });
    installed(root, '@gregiteen/ssss-cli', '0.11.0');
    const result = await run([root], execWithInstall(), { dryRun: false });
    expect(result.updated).toBe(1);
    expect(JSON.parse(fs.readFileSync(path.join(root, 'package.json'))).overrides['@ssss/cli']).toBe('npm:@gregiteen/ssss-cli@0.11.0');
  });

  describe('dev dependencies under automatic maintenance', () => {
    const installArgs = (exec) => exec.mock.calls.filter(([, args]) => args[0] === 'install');

    it('never lets NODE_ENV=production strip a full consumer', async () => {
      vi.stubEnv('NODE_ENV', 'production');
      vi.stubEnv('npm_config_omit', 'dev');
      try {
        const root = manifest(path.join(tmp, 'app'), { devDependencies: { 'total-recall-brain': '3.39.0' } });
        installed(root, 'total-recall-brain', '3.39.0');
        const exec = execWithInstall(() => { installed(root, 'total-recall-brain', '3.39.1'); return { status: 0 }; });
        const result = await run([root], exec, { dryRun: false });
        expect(result.updated).toBe(1);
        const [[, args, options]] = installArgs(exec);
        expect(args).not.toContain('--omit=dev');
        expect(args).not.toContain('--package-lock-only');
        expect(options.env.NODE_ENV).toBeUndefined();
        expect(options.env.npm_config_omit).toBeUndefined();
        expect(options.env.PATH).toBe(process.env.PATH);
      } finally { vi.unstubAllEnvs(); }
    });

    it.each(['dependencies', 'devDependencies'])('reports pinned missing %s and installs it only with installMissing', async section => {
      const root = manifest(path.join(tmp, 'app'), { [section]: { '@gregiteen/ssss-cli': '0.11.0' } });
      const exec = execWithInstall(() => { installed(root, '@gregiteen/ssss-cli', '0.11.0'); return { status: 0 }; });
      const before = fs.readFileSync(path.join(root, 'package.json'), 'utf8');
      const preview = await run([root], exec);
      expect(preview.not_installed).toBe(1);
      expect(preview.up_to_date).toBe(0);
      expect(preview.would_update).toBe(0);
      expect(preview.results[0].status).toBe('not_installed');
      expect(installArgs(exec)).toEqual([]);
      expect(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).toBe(before);
      // Automatic maintenance keeps the checkout as found: nothing installed, still reported.
      const kept = await run([root], exec, { dryRun: false });
      expect(kept.failed).toBe(0);
      expect(kept.results[0].status).toBe('not_installed');
      expect(installArgs(exec)).toEqual([]);
      expect(fs.existsSync(path.join(root, 'node_modules'))).toBe(false);
      const applied = await run([root], exec, { dryRun: false, installMissing: true });
      expect(applied.failed).toBe(0);
      expect(applied.updated).toBe(1);
      expect(applied.results[0].packages[0].installed).toBe('0.11.0');
      expect(installArgs(exec)[0][1]).not.toContain('--package-lock-only');
      expect((await run([root], exec)).results[0].status).toBe('up_to_date');
    });

    it('never reinstalls a tree into a checkout that has none, and keeps its lagging pin current', async () => {
      // A checkout whose node_modules were reclaimed for disk space stays without them.
      const root = manifest(path.join(tmp, 'app'), { dependencies: { 'total-recall-brain': '3.39.0' } });
      const exec = execWithInstall();
      const result = await run([root], exec, { dryRun: false });
      expect(result.failed).toBe(0);
      expect(result.updated).toBe(1);
      const [[, args]] = installArgs(exec);
      expect(args).toContain('--package-lock-only');
      expect(fs.existsSync(path.join(root, 'node_modules'))).toBe(false);
      expect(JSON.parse(fs.readFileSync(path.join(root, 'package.json'))).dependencies['total-recall-brain']).toBe('3.39.1');
    });

    it('never runs a lockfile-only update over an existing tree (2026-11-12)', async () => {
      // npm's lockfile-only mode rewrites node_modules/.package-lock.json without installing,
      // so a lagging pin over a current tree left 21 plugins reporting versions they never had.
      const root = manifest(path.join(tmp, 'app'), { dependencies: { 'total-recall-brain': '^3.39.0' } });
      installed(root, 'total-recall-brain', '3.39.1');
      const exec = execWithInstall();
      const result = await run([root], exec, { dryRun: false });
      expect(result.failed).toBe(0);
      expect(result.updated).toBe(1);
      const [[, args]] = installArgs(exec);
      expect(args).not.toContain('--package-lock-only');
      expect(JSON.parse(fs.readFileSync(path.join(root, 'package.json'))).dependencies['total-recall-brain']).toBe('3.39.1');
    });

    it('still installs a package missing from an existing tree', async () => {
      const root = manifest(path.join(tmp, 'app'), { dependencies: { 'total-recall-brain': '3.39.1' } });
      installed(root, 'left-pad', '1.3.0');
      const exec = execWithInstall(() => { installed(root, 'total-recall-brain', '3.39.1'); return { status: 0 }; });
      const result = await run([root], exec, { dryRun: false });
      expect(installArgs(exec)[0][1]).not.toContain('--package-lock-only');
      expect(result.updated).toBe(1);
    });

    it('reports a current installed package as up_to_date without installing', async () => {
      const root = manifest(path.join(tmp, 'app'), { dependencies: { '@gregiteen/ssss-cli': '0.11.0' } });
      installed(root, '@gregiteen/ssss-cli', '0.11.0');
      const exec = execWithInstall();
      const result = await run([root], exec);
      expect(result.up_to_date).toBe(1);
      expect(result.not_installed).toBe(0);
      expect(result.results[0].status).toBe('up_to_date');
      expect(installArgs(exec)).toEqual([]);
    });

    it('fails verification when a missing package does not arrive', async () => {
      const root = manifest(path.join(tmp, 'app'), { dependencies: { 'total-recall-brain': '3.39.1' } });
      const exec = execWithInstall();
      const result = await run([root], exec, { dryRun: false, installMissing: true });
      expect(installArgs(exec)[0][1]).not.toContain('--package-lock-only');
      expect(result.failed).toBe(1);
    });
  });

  it('migrates a shared dependency link without changing its former target', async () => {
    const shared = manifest(path.join(tmp, 'shared'), {});
    installed(shared, 'total-recall-brain', '3.39.1');
    const root = manifest(path.join(tmp, 'app'), { dependencies: { 'total-recall-brain': '3.39.1' } });
    fs.symlinkSync(path.join(shared, 'node_modules'), path.join(root, 'node_modules'), 'dir');
    const exec = execWithInstall(() => { installed(root, 'total-recall-brain', '3.39.1'); return { status: 0 }; });
    const result = await run([root], exec, { dryRun: false });
    expect(result.updated).toBe(1);
    expect(fs.lstatSync(path.join(root, 'node_modules')).isSymbolicLink()).toBe(false);
    expect(JSON.parse(fs.readFileSync(path.join(shared, 'node_modules/total-recall-brain/package.json'))).version).toBe('3.39.1');
  });

  it('keeps a compatible shared tree during automatic maintenance', async () => {
    const shared = manifest(path.join(tmp, 'shared'), {});
    installed(shared, 'total-recall-brain', '3.39.1');
    const root = manifest(path.join(tmp, 'app'), { dependencies: { 'total-recall-brain': '3.39.1' } });
    const modules = path.join(root, 'node_modules');
    fs.symlinkSync(path.join(shared, 'node_modules'), modules, 'dir');
    const exec = execWithInstall();
    const result = await run([root], exec, { dryRun: false, automatic: true });
    expect(result.results).toMatchObject([{ status: 'shared_install' }]);
    expect(fs.readlinkSync(modules)).toBe(path.join(shared, 'node_modules'));
    expect(exec.mock.calls.every(([, args]) => args[0] === 'view')).toBe(true);
  });

  it('defers an automatic install into a stub before writing its pins or invoking npm', async () => {
    const root = manifest(path.join(tmp, 'app'), { dependencies: { 'total-recall-brain': '3.38.0' } });
    const modules = path.join(root, 'node_modules');
    fs.mkdirSync(modules);
    const before = fs.readFileSync(path.join(root, 'package.json'), 'utf8');
    const exec = execWithInstall();
    const diskPressure = vi.fn(() => ({ reason: 'disk-pressure' }));
    const result = await run([root], exec, { dryRun: false, automatic: true, diskPressure });
    expect(diskPressure).toHaveBeenCalledWith(root);
    expect(result).toMatchObject({ deferred: 1, results: [{ status: 'deferred', reason: 'disk-pressure' }] });
    expect(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).toBe(before);
    expect(fs.readdirSync(modules)).toEqual([]);
    expect(exec.mock.calls.every(([, args]) => args[0] === 'view')).toBe(true);
  });

  it('restores links, manifests and locks on failure and continues other repos', async () => {
    const shared = path.join(tmp, 'shared'); fs.mkdirSync(shared);
    const bad = manifest(path.join(tmp, 'bad'), { dependencies: { 'total-recall-brain': '^3.35.0' } });
    const good = manifest(path.join(tmp, 'good'), { dependencies: { 'total-recall-brain': '^3.35.0' } });
    fs.symlinkSync(shared, path.join(bad, 'node_modules'), 'dir');
    const before = fs.readFileSync(path.join(bad, 'package.json'), 'utf8');
    const exec = execWithInstall((cmd, args, { cwd }) => {
      if (cwd === bad) { fs.writeFileSync(path.join(bad, 'package-lock.json'), '{}'); return { status: 1, stderr: 'network down' }; }
      installed(good, 'total-recall-brain', '3.39.1'); return { status: 0 };
    });
    const result = await run([bad, good], exec, { dryRun: false });
    expect(result.failed).toBe(1); expect(result.updated).toBe(1);
    expect(fs.readFileSync(path.join(bad, 'package.json'), 'utf8')).toBe(before);
    expect(fs.readlinkSync(path.join(bad, 'node_modules'))).toBe(shared);
    expect(fs.existsSync(path.join(bad, 'package-lock.json'))).toBe(false);
    expect(fs.existsSync(path.join(bad, '.total-recall-update.lock'))).toBe(false);
  });

  it('does not call an unchanged installed version successful merely because npm exited zero', async () => {
    const root = manifest(path.join(tmp, 'app'), { dependencies: { '@gregiteen/ssss-cli': '0.10.1' } });
    installed(root, '@gregiteen/ssss-cli', '0.10.1');
    const result = await run([root], execWithInstall(), { dryRun: false });
    expect(result.failed).toBe(1); expect(result.updated).toBe(0);
    expect(result.results[0].error).toMatch(/verification failed/);
  });

  it('installs a pnpm workspace once for nested consumers', async () => {
    const root = manifest(path.join(tmp, 'workspace'), { packageManager: 'pnpm@10.0.0', workspaces: ['apps/*'] });
    const a = manifest(path.join(root, 'apps/a'), { dependencies: { '@ssss/cli': '0.10.1' } });
    const b = manifest(path.join(root, 'apps/b'), { dependencies: { '@gregiteen/ssss-cli': '0.10.1' } });
    const exec = execWithInstall((cmd, args, { cwd, env }) => {
      expect(cmd).toBe('pnpm'); expect(cwd).toBe(root);
      expect(env.CI).toBe('true');
      installed(root, '@ssss/cli', '0.11.0'); installed(root, '@gregiteen/ssss-cli', '0.11.0'); return { status: 0 };
    });
    expect(brainInstallOwner(a)).toEqual({ owner: root, manager: 'pnpm' });
    expect((await run([root], exec, { dryRun: false })).updated).toBe(2);
    expect(exec.mock.calls.filter(([, args]) => args[0] === 'install')).toHaveLength(1);
    expect(fs.existsSync(path.join(b, '.total-recall-update.lock'))).toBe(false);
  });

  it.each([false, true])('updates workspace overrides transactionally (failed=%s)', async failed => {
    const root = manifest(path.join(tmp, 'workspace'), { packageManager: 'pnpm@12.0.0', devDependencies: { '@gregiteen/ssss-cli': '0.11.0' } });
    const file = path.join(root, 'pnpm-workspace.yaml');
    const original = '# keep owner policy\noverrides:\n  "@ssss/cli": "npm:@gregiteen/ssss-cli@0.10.1"\n  unrelated: 1.2.3\nminimumReleaseAge: 1440\n';
    fs.writeFileSync(file, original);
    const exec = execWithInstall((cmd, args, { cwd }) => {
      expect(cmd).toBe('pnpm'); expect(cwd).toBe(root);
      const changed = fs.readFileSync(file, 'utf8');
      expect(changed).toContain('npm:@gregiteen/ssss-cli@0.11.0');
      expect(changed).toContain('# keep owner policy');
      expect(changed).toContain('unrelated: 1.2.3');
      expect(changed).toContain('minimumReleaseAge: 1440');
      return failed ? { status: 1, stderr: 'fixture failure' } : { status: 0 };
    });
    await run([root], exec);
    expect(fs.readFileSync(file, 'utf8')).toBe(original);
    const result = await run([root], exec, { dryRun: false });
    expect(result.failed).toBe(failed ? 1 : 0);
    expect(result.updated).toBe(failed ? 0 : 1);
    if (failed) expect(fs.readFileSync(file, 'utf8')).toBe(original);
    else expect(fs.readFileSync(file, 'utf8')).toContain('npm:@gregiteen/ssss-cli@0.11.0');
  });

  it('does not restore absent pnpm dev dependencies into a partial workspace', async () => {
    const root = manifest(path.join(tmp, 'partial'), { packageManager: 'pnpm@12.0.0', devDependencies: { 'total-recall-brain': '3.39.0' } });
    installed(root, 'unrelated', '1.0.0');
    const exec = execWithInstall((cmd, args) => {
      expect(args).toEqual(['install', '--no-frozen-lockfile', '--lockfile-only', '--ignore-scripts']);
      return { status: 0 };
    });
    expect(await run([root], exec, { dryRun: false })).toMatchObject({ updated: 1, failed: 0 });
    expect(fs.existsSync(path.join(root, 'node_modules/total-recall-brain'))).toBe(false);
    expect(fs.existsSync(path.join(root, 'node_modules/unrelated/package.json'))).toBe(true);
  });

  it('treats an empty pnpm node_modules directory as an absent tree', async () => {
    const root = manifest(path.join(tmp, 'empty'), { packageManager: 'pnpm@12.0.0', dependencies: { '@gregiteen/ssss-cli': '0.10.1' } });
    fs.mkdirSync(path.join(root, 'node_modules'));
    const exec = execWithInstall((cmd, args) => {
      expect(args).toContain('--lockfile-only'); return { status: 0 };
    });
    expect(await run([root], exec, { dryRun: false })).toMatchObject({ updated: 1, failed: 0 });
    expect(fs.readdirSync(path.join(root, 'node_modules'))).toEqual([]);
  });

  describe('pnpm global virtual store', () => {
    const name = 'total-recall-brain';
    const current = versions[name];
    const old = '3.39.0';
    const store = () => path.join(tmp, 'store', 'v11');
    const links = () => path.join(store(), 'links');
    const hash = 'a'.repeat(64);

    function record(owner, storeDir = store(), virtualStoreDir = links()) {
      const modules = path.join(owner, 'node_modules');
      fs.mkdirSync(storeDir, { recursive: true });
      fs.mkdirSync(modules, { recursive: true });
      fs.writeFileSync(path.join(modules, '.modules.yaml'), JSON.stringify({
        packageManager: 'pnpm@11.28.5', nodeLinker: 'isolated', storeDir,
        virtualStoreDir: path.relative(modules, virtualStoreDir),
      }));
    }

    function project(root, key, version, { dir = links(), pkg = name, graph = hash } = {}) {
      const slot = path.join(dir, pkg.startsWith('@') ? pkg : `@/${pkg}`, version, graph);
      installed(slot, pkg, version);
      const link = path.join(root, 'node_modules', key);
      fs.mkdirSync(path.dirname(link), { recursive: true });
      fs.rmSync(link, { force: true });
      fs.symlinkSync(path.relative(path.dirname(link), path.join(slot, 'node_modules', pkg)), link, 'dir');
      return link;
    }

    function cacheManifest(storeDir, link) {
      const manifest = fs.readFileSync(path.join(link, 'package.json'));
      const hash = createHash('sha512').update(manifest).digest('hex');
      const dir = path.join(storeDir, 'files', hash.slice(0, 2));
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, hash.slice(2)), manifest);
    }

    function pnpm(install, config = { virtualStoreType: 'global' }) {
      return execWithInstall((cmd, args, options) => {
        expect(cmd).toBe('pnpm');
        if (args[0] === 'config') return { status: 0, stdout: JSON.stringify(config[args[2]]) || '' };
        if (args[0] === 'store') return { status: 0, stdout: store() + '\n' };
        if (args[0] === 'install' && install) return install(options.cwd, args, options.env);
        throw new Error(`Unexpected pnpm command: ${args.join(' ')}`);
      });
    }

    it('reports two current consumers of the same physical package without installing', async () => {
      const roots = ['one', 'two'].map(dir => manifest(path.join(tmp, dir), {
        packageManager: 'pnpm@11.28.5', devDependencies: { [name]: current },
      }));
      const paths = roots.map(root => {
        record(root);
        return fs.realpathSync(project(root, name, current));
      });
      expect(paths[0]).toBe(paths[1]);
      const exec = pnpm();
      expect(await run(roots, exec)).toMatchObject({ up_to_date: 2, would_update: 0, failed: 0 });
      expect(exec.mock.calls.some(([, args]) => args[0] === 'install')).toBe(false);
    });

    it('verifies an updated scoped alias in a nested workspace consumer', async () => {
      const owner = manifest(path.join(tmp, 'workspace'), { packageManager: 'pnpm@10.28.0', workspaces: ['apps/*'] });
      const pkg = '@gregiteen/ssss-cli';
      const key = '@ssss/cli';
      const dir = path.join(tmp, 'shared');
      const root = manifest(path.join(owner, 'apps/app'), { dependencies: { [key]: `npm:${pkg}@0.10.1` } });
      record(owner, store(), dir);
      const link = project(root, key, '0.10.1', { dir, pkg });
      const exec = pnpm((cwd, args) => {
        expect(cwd).toBe(owner);
        expect(args).toEqual(['install', '--no-frozen-lockfile']);
        project(root, key, versions[pkg], { dir, pkg });
        return { status: 0 };
      }, { enableGlobalVirtualStore: true, virtualStoreDir: '../shared' });
      expect(await run([owner], exec)).toMatchObject({ would_update: 1, failed: 0 });
      expect(await run([owner], exec, { dryRun: false })).toMatchObject({
        updated: 1, failed: 0, results: [{ packages: [{ installed: versions[pkg] }] }],
      });
      expect(fs.realpathSync(link)).toBe(path.join(dir, pkg, versions[pkg], hash, 'node_modules', pkg));
      expect(JSON.parse(fs.readFileSync(path.join(root, 'package.json'))).dependencies[key]).toBe(`npm:${pkg}@${versions[pkg]}`);
    });

    it.each([
      ['foreign link', { dir: 'foreign' }, false, /outside.*selected global virtual store/],
      ['forged store record', { dir: 'foreign' }, true, /storeDir.*pnpm store path/],
      ['malformed graph directory', { graph: 'fabricated' }, false, /package layout/],
      ['wrong package name', { pkg: 'fake-brain' }, false, /package layout/],
    ])('flags a %s during dry run', async (_label, options, forged, error) => {
      const root = manifest(path.join(tmp, 'app'), { packageManager: 'pnpm@11.28.5', devDependencies: { [name]: current } });
      const selected = path.join(tmp, 'foreign');
      fs.mkdirSync(links(), { recursive: true });
      record(root, forged ? selected : store(), forged ? selected : links());
      project(root, name, current, { ...options, dir: options.dir && selected });
      const exec = pnpm();
      const result = await run([root], exec);
      expect(result).toMatchObject({ failed: 1, up_to_date: 0, results: [{ status: 'failed' }] });
      expect(result.results[0].error).toMatch(error);
      expect(exec.mock.calls.some(([, args]) => args[0] === 'install')).toBe(false);
    });

    it('rejects forged virtualStoreDir metadata even when storeDir is correct', async () => {
      const root = manifest(path.join(tmp, 'app'), { packageManager: 'pnpm@11.28.5', devDependencies: { [name]: current } });
      const foreign = path.join(tmp, 'foreign');
      fs.mkdirSync(links(), { recursive: true });
      record(root, store(), foreign);
      project(root, name, current, { dir: foreign });
      const result = await run([root], pnpm());
      expect(result).toMatchObject({ failed: 1, results: [{ error: expect.stringMatching(/virtualStoreDir does not match/) }] });
    });

    it('requires the effective global mode even for a correctly shaped store entry', async () => {
      const root = manifest(path.join(tmp, 'app'), { packageManager: 'pnpm@11.28.5', devDependencies: { [name]: current } });
      record(root);
      project(root, name, current);
      const result = await run([root], pnpm(undefined, { virtualStoreType: 'project', enableGlobalVirtualStore: true }));
      expect(result).toMatchObject({ failed: 1, results: [{ error: expect.stringMatching(/not selected a global virtual store/) }] });
    });

    it('continues to accept a normal project virtual store without probing pnpm', async () => {
      const root = manifest(path.join(tmp, 'app'), { packageManager: 'pnpm@11.28.5', devDependencies: { [name]: current } });
      const slot = path.join(root, 'node_modules', '.pnpm', `${name}@${current}`);
      installed(slot, name, current);
      fs.symlinkSync(path.join('.pnpm', `${name}@${current}`, 'node_modules', name), path.join(root, 'node_modules', name), 'dir');
      const exec = execWithInstall();
      expect(await run([root], exec)).toMatchObject({ up_to_date: 1, failed: 0 });
      expect(exec.mock.calls.every(([cmd]) => cmd === 'npm')).toBe(true);
    });

    it.each(['foreign', 'redirected', 'redirected inside the store'])('fails apply and restores pins and lock when pnpm reports success with a %s target', async invalid => {
      const root = manifest(path.join(tmp, 'app'), { packageManager: 'pnpm@11.28.5', devDependencies: { [name]: old } });
      const file = path.join(root, 'package.json');
      const before = fs.readFileSync(file, 'utf8');
      const lock = path.join(root, 'pnpm-lock.yaml');
      fs.writeFileSync(lock, 'lockfileVersion: "9.0"\n');
      record(root);
      project(root, name, old);
      const exec = pnpm(() => {
        const inside = invalid === 'redirected inside the store';
        const selected = inside ? links() : path.join(tmp, 'foreign');
        const graph = inside ? 'b'.repeat(64) : hash;
        const link = project(root, name, current, { dir: selected, graph });
        if (invalid !== 'foreign') {
          const versionDir = path.join(links(), '@', name, current);
          fs.mkdirSync(versionDir, { recursive: true });
          fs.symlinkSync(path.join(selected, '@', name, current, graph), path.join(versionDir, hash), 'dir');
          fs.unlinkSync(link);
          fs.symlinkSync(path.join(versionDir, hash, 'node_modules', name), link, 'dir');
        }
        fs.writeFileSync(lock, 'updated lock');
        return { status: 0 };
      });
      const result = await run([root], exec, { dryRun: false });
      expect(result).toMatchObject({ failed: 1, updated: 0 });
      expect(result.results[0].error).toMatch(invalid === 'redirected inside the store'
        ? /verification failed.*does not directly target/
        : /verification failed.*outside.*virtual store/);
      expect(fs.readFileSync(file, 'utf8')).toBe(before);
      expect(fs.readFileSync(lock, 'utf8')).toBe('lockfileVersion: "9.0"\n');
    });

    it('rejects symlinked modules metadata in a currently selected store', async () => {
      const root = manifest(path.join(tmp, 'app'), { packageManager: 'pnpm@11.28.5', devDependencies: { [name]: current } });
      record(root);
      project(root, name, current);
      const metadata = path.join(root, 'node_modules/.modules.yaml');
      const foreign = path.join(tmp, 'metadata.yaml');
      fs.renameSync(metadata, foreign);
      fs.symlinkSync(foreign, metadata);
      const result = await run([root], pnpm());
      expect(result).toMatchObject({ failed: 1, results: [{ error: expect.stringMatching(/regular node_modules\/.modules.yaml/) }] });
    });

    it('treats an ancestor-only package as absent and changes just the pin and lock', async () => {
      installed(tmp, name, current);
      const root = manifest(path.join(tmp, 'app'), { packageManager: 'pnpm@11.28.5', devDependencies: { [name]: old } });
      const exec = pnpm((cwd, args, env) => {
        expect(cwd).toBe(root);
        expect(env.CI).toBe('true');
        expect(args).toEqual(['install', '--no-frozen-lockfile', '--lockfile-only', '--ignore-scripts']);
        return { status: 0 };
      });
      expect(await run([root], exec)).toMatchObject({ not_installed: 1, failed: 0, results: [{ packages: [{ installed: null }] }] });
      expect(await run([root], exec, { dryRun: false })).toMatchObject({
        updated: 1, failed: 0, results: [{ packages: [{ installed: null }] }],
      });
      expect(fs.existsSync(path.join(root, 'node_modules'))).toBe(false);
      expect(JSON.parse(fs.readFileSync(path.join(root, 'package.json'))).devDependencies[name]).toBe(current);
    });

    it('installs into the owner when an ancestor-only resolution has explicit install authorization', async () => {
      installed(tmp, name, current);
      const root = manifest(path.join(tmp, 'app'), { packageManager: 'pnpm@10.28.0', devDependencies: { [name]: current } });
      const exec = pnpm((cwd, args) => {
        expect(args).toEqual(['install', '--no-frozen-lockfile']);
        installed(cwd, name, current);
        return { status: 0 };
      });
      expect(await run([root], exec, { dryRun: false, installMissing: true })).toMatchObject({ failed: 0, updated: 1 });
    });

    it('rejects a dangling direct link even when an ancestor has the package', async () => {
      installed(tmp, name, current);
      const root = manifest(path.join(tmp, 'app'), { packageManager: 'pnpm@11.28.5', devDependencies: { [name]: current } });
      fs.mkdirSync(path.join(root, 'node_modules'));
      fs.symlinkSync('../foreign', path.join(root, 'node_modules', name));
      expect(await run([root], pnpm())).toMatchObject({
        failed: 1, results: [{ error: expect.stringMatching(/linked package manifest is missing/) }],
      });
    });

    it.each(['store', 'mode'])('migrates from a verified previous %s and verifies the new projection', async change => {
      const root = manifest(path.join(tmp, 'app'), { packageManager: 'pnpm@11.28.5', devDependencies: { [name]: current } });
      const priorStore = path.join(tmp, 'previous', 'v11');
      const priorLinks = path.join(priorStore, 'links');
      record(root, priorStore, priorLinks);
      const link = project(root, name, current, { dir: priorLinks });
      cacheManifest(priorStore, link);
      const exec = pnpm((cwd, args, env) => {
        expect(args).toEqual(['install', '--no-frozen-lockfile']);
        expect(env.CI).toBe('true');
        if (change === 'store') {
          record(cwd);
          project(cwd, name, current);
        } else {
          fs.unlinkSync(link);
          installed(cwd, name, current);
        }
        return { status: 0 };
      }, { virtualStoreType: change === 'store' ? 'global' : 'project' });
      expect(await run([root], exec)).toMatchObject({ would_update: 1, up_to_date: 0, failed: 0 });
      expect(exec.mock.calls.some(([, args]) => args[0] === 'install')).toBe(false);
      expect(await run([root], exec, { dryRun: false })).toMatchObject({ updated: 1, failed: 0 });
    });

    it('requires the selected global projection when migrating out of a project virtual store', async () => {
      const root = manifest(path.join(tmp, 'app'), { packageManager: 'pnpm@11.28.5', devDependencies: { [name]: current } });
      const dir = path.join(root, 'node_modules/.pnpm');
      const slot = path.join(dir, `${name}@${current}`);
      installed(slot, name, current);
      const link = path.join(root, 'node_modules', name);
      fs.symlinkSync(path.relative(path.dirname(link), path.join(slot, 'node_modules', name)), link);
      record(root, store(), dir);
      expect(await run([root], pnpm())).toMatchObject({ would_update: 1, failed: 0 });
      expect(await run([root], pnpm(() => ({ status: 0 })), { dryRun: false })).toMatchObject({
        updated: 0, failed: 1, results: [{ error: expect.stringMatching(/verification failed.*virtualStoreDir does not match/) }],
      });
      const exec = pnpm(cwd => { record(cwd); project(cwd, name, current); return { status: 0 }; });
      expect(await run([root], exec, { dryRun: false })).toMatchObject({ updated: 1, failed: 0 });
    });

    it.each([null, '../global-override'])('uses only the global override %s in explicit global mode', async override => {
      const root = manifest(path.join(tmp, 'app'), { packageManager: 'pnpm@11.28.5', devDependencies: { [name]: current } });
      const dir = override === null ? links() : path.resolve(root, override);
      record(root, store(), dir);
      project(root, name, current, { dir });
      const exec = pnpm(undefined, { virtualStoreType: 'global', globalVirtualStoreDir: override, virtualStoreDir: '../project-store' });
      expect(await run([root], exec)).toMatchObject({ up_to_date: 1, failed: 0 });
      expect(exec.mock.calls.some(([, args]) => args[2] === 'virtualStoreDir')).toBe(false);
    });

    it.each(['', ' ', 'one\ntwo', 3, true, []])('rejects the invalid global directory override %j', async override => {
      const root = manifest(path.join(tmp, 'app'), { packageManager: 'pnpm@11.28.5', devDependencies: { [name]: current } });
      record(root);
      project(root, name, current);
      const exec = pnpm(undefined, { virtualStoreType: 'global', globalVirtualStoreDir: override });
      expect(await run([root], exec)).toMatchObject({
        failed: 1, results: [{ error: expect.stringMatching(/globalVirtualStoreDir must be a non-empty single-line path/) }],
      });
    });

    it('reuses the current shared package when only its declared pin changes', async () => {
      const root = manifest(path.join(tmp, 'app'), { packageManager: 'pnpm@11.28.5', devDependencies: { [name]: `^${current}` } });
      record(root);
      const link = project(root, name, current);
      const target = fs.realpathSync(link);
      const exec = pnpm((cwd, args) => {
        expect(args).toEqual(['install', '--no-frozen-lockfile']);
        expect(fs.realpathSync(link)).toBe(target);
        expect(JSON.parse(fs.readFileSync(path.join(cwd, 'package.json'))).devDependencies[name]).toBe(current);
        return { status: 0 };
      });
      expect(await run([root], exec, { dryRun: false })).toMatchObject({ updated: 1, failed: 0 });
      expect(fs.realpathSync(link)).toBe(target);
    });
  });

  it('refuses preview downgrades and respects another updater lock', async () => {
    const root = manifest(path.join(tmp, 'app'), { dependencies: { 'total-recall-brain': '3.40.0' } });
    installed(root, 'total-recall-brain', '3.40.0');
    const exec = execWithInstall();
    expect((await run([root], exec, { dryRun: false })).failed).toBe(1);
    installed(root, 'total-recall-brain', '3.35.0');
    fs.writeFileSync(brainUpdateLockPath(root), 'another owner');
    expect((await run([root], exec, { dryRun: false, lockWaitMs: 0 })).failed).toBe(1);
    expect(fs.readFileSync(brainUpdateLockPath(root), 'utf8')).toBe('another owner');
    fs.unlinkSync(brainUpdateLockPath(root));
    expect(exec.mock.calls.every(([, args]) => args[0] === 'view')).toBe(true);
  });

  it.each(['manifest', 'installed', 'workspace'])('rejects concurrent %s changes after planning without rolling them back', async change => {
    const root = manifest(path.join(tmp, 'app'), { dependencies: { 'total-recall-brain': '3.35.0' } });
    installed(root, 'total-recall-brain', '3.35.0');
    const file = path.join(root, 'package.json');
    const workspace = path.join(root, 'pnpm-workspace.yaml');
    const originalOpen = fs.openSync.bind(fs);
    const lock = brainUpdateLockPath(root);
    let changed = false;
    vi.spyOn(fs, 'openSync').mockImplementation((name, ...args) => {
      const fd = originalOpen(name, ...args);
      if (!changed && name === lock && args[0] === 'wx') {
        changed = true;
        if (change === 'manifest') fs.writeFileSync(file, JSON.stringify({ dependencies: { 'total-recall-brain': '3.40.0' } }));
        if (change === 'installed') installed(root, 'total-recall-brain', '3.40.0');
        if (change === 'workspace') fs.writeFileSync(workspace, 'packages: []\n');
      }
      return fd;
    });
    const exec = execWithInstall();
    const result = await run([root], exec, { onlyRepos: true, dryRun: false });
    expect(changed).toBe(true);
    expect(result).toMatchObject({ failed: 1, updated: 0, results: [{ error: expect.stringContaining('replan update') }] });
    expect(exec.mock.calls.every(([, args]) => args[0] === 'view')).toBe(true);
    if (change === 'manifest') expect(JSON.parse(fs.readFileSync(file, 'utf8')).dependencies['total-recall-brain']).toBe('3.40.0');
    if (change === 'installed') expect(JSON.parse(fs.readFileSync(path.join(root, 'node_modules/total-recall-brain/package.json'), 'utf8')).version).toBe('3.40.0');
    if (change === 'workspace') expect(fs.readFileSync(workspace, 'utf8')).toBe('packages: []\n');
    expect(fs.existsSync(lock)).toBe(false);
  });

  it('rejects invalid manifests, unsupported managers and unavailable release metadata', async () => {
    const root = manifest(path.join(tmp, 'app'), { packageManager: 'yarn@4.0.0', dependencies: { 'total-recall-brain': '*' } });
    expect((await run([root], execWithInstall())).failed).toBe(1);
    fs.writeFileSync(path.join(root, 'package.json'), '{bad');
    expect((await run([root], execWithInstall())).failed).toBe(1);
    const failed = await run([], () => ({ status: 1 }));
    expect(failed.reason).toMatch(/npm-view-failed/); expect(failed.failed).toBe(1);
  });

  it('exposes explicit all-brains, apply and machine-readable CLI flags', () => {
    expect(parseArgs(['--all-brains', '--apply', '--json', '--repo', tmp])).toMatchObject({ allBrains: true, apply: true, json: true, repos: [tmp] });
  });

  it('reports missing and malformed roots while still planning valid brains', async () => {
    const bad = manifest(path.join(tmp, 'bad'), {});
    fs.writeFileSync(path.join(bad, 'package.json'), '{');
    const good = manifest(path.join(tmp, 'good'), { dependencies: { 'total-recall-brain': '3.35.0' } });
    const result = await run([bad, good, path.join(tmp, 'missing')], execWithInstall());
    expect(result.failed).toBe(2);
    expect(result.not_installed).toBe(1);
    expect(result.results.find(row => row.root === good).status).toBe('not_installed');
  });

  it('descends into .agent so plugin installs are updated too', async () => {
    // A plugin that runs `npm install` keeps its own node_modules under
    // <repo>/.agent/skills/total-recall/plugins/<id>. Skipping every dot
    // directory left those copies stranded on an old release: a full
    // propagation reported success while three plugin installs stayed behind.
    const pluginRoot = path.join(tmp, 'repo', '.agent', 'skills', 'total-recall', 'plugins', 'mesh');
    manifest(pluginRoot, { name: 'tr-plugin-mesh', dependencies: { 'total-recall-brain': '3.32.0' } });
    installed(pluginRoot, 'total-recall-brain', '3.32.0');
    const result = await run([path.join(tmp, 'repo')], execWithInstall());
    const row = result.results.find(r => r.root === pluginRoot);
    expect(row, 'plugin install under .agent was not discovered').toBeTruthy();
    expect(row.status).toBe('would_update');
  });

  it('ignores devDependencies of a plugin copied into a shared plugin folder', async () => {
    // Shared installs omit dev dependencies on purpose, so a devDependency there
    // can never be "installed" and must not count as a failing consumer.
    const pluginRoot = path.join(tmp, 'repo3', '.agent', 'skills', 'total-recall', 'plugins', 'marketing');
    manifest(pluginRoot, { name: 'tr-plugin-marketing', devDependencies: { 'total-recall-brain': '3.39.1' } });
    fs.writeFileSync(path.join(pluginRoot, 'plugin.json'), JSON.stringify({ id: 'marketing' }));
    const source = manifest(path.join(tmp, 'repo3', 'tr-plugin-marketing'), { name: 'tr-plugin-marketing', devDependencies: { 'total-recall-brain': '3.39.1' } });
    fs.writeFileSync(path.join(source, 'plugin.json'), JSON.stringify({ id: 'marketing' }));
    const result = await run([path.join(tmp, 'repo3')], execWithInstall());
    expect(result.results.find(r => r.root === pluginRoot)).toBeFalsy();
    // The plugin's own checkout still maintains its dev toolchain.
    expect(result.results.find(r => r.root === source)).toBeTruthy();
  });

  describe('plugin checkouts linked into a brain but not registered as projects', () => {
    const linked = dir => ({ id: path.basename(dir), linked: true, valid: true, scope: 'global', dir });
    function checkout(name, pkg) {
      const root = manifest(path.join(tmp, 'plugins', name), { name, ...pkg });
      fs.writeFileSync(path.join(root, 'package-lock.json'), '{"lockfileVersion":3}');
      return root;
    }
    const tracked = root => ['package.json', 'package-lock.json'].map(name => fs.readFileSync(path.join(root, name), 'utf8'));
    const installs = exec => exec.mock.calls.filter(([, args]) => args[0] !== 'view');

    it('never installs a brain copy for a dev dependency, and reports the shared install', async () => {
      const root = checkout('tr-plugin-maps', { devDependencies: { 'total-recall-brain': '3.1.0' } });
      const before = tracked(root);
      const exec = execWithInstall();
      const result = await run([], exec, { dryRun: false, plugins: [linked(root)] });
      expect(installs(exec)).toEqual([]);
      expect(tracked(root)).toEqual(before);
      expect(fs.existsSync(path.join(root, 'node_modules'))).toBe(false);
      const row = result.results.find(r => r.root === root);
      expect(row.status).toBe('shared_install');
      expect(row.packages[0]).toMatchObject({ key: 'total-recall-brain', declared: '3.1.0', latest: '3.39.1' });
      expect(result.shared_install).toBe(1);
      expect(result.failed).toBe(0);
    });

    it('updates a runtime dependency without dev dependencies or writing tracked files', async () => {
      const root = checkout('tr-plugin-text', { dependencies: { '@gregiteen/ssss-cli': '0.10.0' }, devDependencies: { 'total-recall-brain': '3.1.0' } });
      installed(root, '@gregiteen/ssss-cli', '0.10.0');
      const before = tracked(root);
      const exec = execWithInstall((cmd, args, options) => { installed(options.cwd, '@gregiteen/ssss-cli', '0.11.0'); return { status: 0 }; });
      const result = await run([], exec, { dryRun: false, plugins: [linked(root)] });
      const [[manager, args, options]] = installs(exec);
      expect(manager).toBe('npm');
      expect(options.cwd).toBe(root);
      expect(args).toEqual(expect.arrayContaining(['--omit=dev', '--no-save', '@gregiteen/ssss-cli@0.11.0']));
      expect(args.join(' ')).not.toContain('total-recall-brain');
      expect(tracked(root)).toEqual(before);
      const row = result.results.find(r => r.root === root);
      expect(row.status).toBe('updated');
      expect(row.packages.map(p => p.package)).toEqual(['@gregiteen/ssss-cli']);
    });

    it('fails when the installed runtime dependency does not match the release', async () => {
      const root = checkout('tr-plugin-text', { dependencies: { '@gregiteen/ssss-cli': '0.10.0' } });
      installed(root, '@gregiteen/ssss-cli', '0.10.0');
      const result = await run([], execWithInstall(), { dryRun: false, plugins: [linked(root)] });
      expect(result.results.find(r => r.root === root).status).toBe('failed');
      expect(result.failed).toBe(1);
    });

    it('leaves a current runtime dependency alone even when its pin is older', async () => {
      const root = checkout('tr-plugin-text', { dependencies: { '@gregiteen/ssss-cli': '0.10.0' } });
      installed(root, '@gregiteen/ssss-cli', '0.11.0');
      const exec = execWithInstall();
      const result = await run([], exec, { dryRun: false, plugins: [linked(root)] });
      expect(installs(exec)).toEqual([]);
      expect(result.results.find(r => r.root === root).status).toBe('up_to_date');
    });

    it('keeps the dev toolchain of a linked checkout that is registered as a project', async () => {
      const root = checkout('tr-plugin-maps', { devDependencies: { 'total-recall-brain': '3.1.0' } });
      const exec = execWithInstall((cmd, args, options) => { installed(options.cwd, 'total-recall-brain', '3.39.1'); return { status: 0 }; });
      const result = await run([root], exec, { dryRun: false, plugins: [linked(root)] });
      expect(installs(exec)[0][1]).not.toContain('--omit=dev');
      expect(JSON.parse(tracked(root)[0]).devDependencies['total-recall-brain']).toBe('3.39.1');
      expect(result.results.find(r => r.root === root).status).toBe('updated');
    });
  });

  it('never updates archived plugin copies under memory-derived', async () => {
    const archive = manifest(path.join(tmp, 'brain', 'memory-derived', 'plugin-replacements', 'auth-1'), { name: 'tr-plugin-auth', devDependencies: { 'total-recall-brain': '3.1.0' } });
    fs.writeFileSync(path.join(archive, 'plugin.json'), JSON.stringify({ id: 'auth' }));
    const result = await run([path.join(tmp, 'brain')], execWithInstall());
    expect(result.results.find(r => r.root === archive)).toBeFalsy();
  });

  it('still skips other dot directories such as .git', async () => {
    // Only .agent is exempt; walking every dot directory would descend into
    // .git and cost far more than it finds.
    const gitDir = path.join(tmp, 'repo2', '.git', 'hooks');
    manifest(gitDir, { name: 'git-hooks', dependencies: { 'total-recall-brain': '3.39.1' } });
    installed(gitDir, 'total-recall-brain', '3.39.1');
    const result = await run([path.join(tmp, 'repo2')], execWithInstall());
    expect(result.results.find(r => r.root === gitDir)).toBeFalsy();
  });
});

describe('acquireBrainUpdateLock', () => {
  let dir;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-update-lock-')); });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  it('reclaims a lock whose process is gone', () => {
    const lock = path.join(dir, 'a.lock');
    fs.writeFileSync(lock, '999999');
    const fd = acquireBrainUpdateLock(lock, { isAlive: () => false, sleep: () => {} });
    fs.closeSync(fd);
    expect(fs.readFileSync(lock, 'utf8')).toBe(String(process.pid));
  });

  it('waits for a live holder and takes the lock once it is released', () => {
    const lock = path.join(dir, 'b.lock');
    fs.writeFileSync(lock, '4242');
    let waits = 0;
    const fd = acquireBrainUpdateLock(lock, { isAlive: () => true, sleep: () => { if (++waits === 3) fs.unlinkSync(lock); } });
    fs.closeSync(fd);
    expect(waits).toBe(3);
    expect(fs.readFileSync(lock, 'utf8')).toBe(String(process.pid));
  });

  it('gives up with the holder named once the wait runs out', () => {
    const lock = path.join(dir, 'c.lock');
    fs.writeFileSync(lock, '4242');
    expect(() => acquireBrainUpdateLock(lock, { waitMs: 0, isAlive: () => true, sleep: () => {} })).toThrow(/pid 4242/);
  });

  it('treats a fresh empty lock as being taken, not abandoned', () => {
    const lock = path.join(dir, 'd.lock');
    fs.writeFileSync(lock, '');
    expect(() => acquireBrainUpdateLock(lock, { waitMs: 0, sleep: () => {} })).toThrow(/still holds/);
    const old = new Date(Date.now() - 60000); fs.utimesSync(lock, old, old);
    fs.closeSync(acquireBrainUpdateLock(lock, { waitMs: 0, sleep: () => {} }));
  });
});
