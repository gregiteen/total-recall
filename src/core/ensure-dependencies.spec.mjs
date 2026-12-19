// @vitest-environment node
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { brainUpdateLockPath } from './brain-update-lock.mjs';
import { ensureDependencies, runInstall, DEFAULT_INSTALL_TIMEOUT_MS, DEFAULT_WORKSPACE_INSTALL_TIMEOUT_MS, MAX_INSTALL_TIMEOUT_MS, pnpmSharedTreeMatchesLock, pnpmProjectTreeMatchesLock } from './ensure-dependencies.mjs';

describe('ensureDependencies', () => {
  let root, run;
  const file = name => path.join(root, name);
  const write = (name, body) => fs.writeFileSync(file(name), typeof body === 'string' ? body : JSON.stringify(body));
  const marker = () => file('node_modules/.total-recall-install.json');
  const ensure = options => ensureDependencies(root, { reason: 'fixture', run, diskPressure: () => null, ...options });
  const locked = (name = 'package-lock.json', packageManager) => {
    write('package.json', { name: 'dependency-fixture', version: '1.0.0', ...(packageManager ? { packageManager } : {}) });
    write(name, 'lock version one');
  };
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'tr dependencies '));
    vi.stubEnv('XDG_CONFIG_HOME', path.join(root, '.xdg-config'));
    run = vi.fn(async () => {
      fs.mkdirSync(file('node_modules'), { recursive: true });
      return { exitCode: 0 };
    });
  });
  afterEach(() => { vi.unstubAllEnvs(); fs.rmSync(root, { recursive: true, force: true }); });

  it('skips repositories without a lockfile and creates nothing', async () => {
    expect(await ensure()).toMatchObject({ ok: true, status: 'skipped', trigger: 'no-lockfile' });
    expect(fs.readdirSync(root)).toEqual([]);
    expect(run).not.toHaveBeenCalled();
  });
  it('installs missing dependencies with the frozen command and writes a marker', async () => {
    locked();
    expect(await ensure()).toMatchObject({ ok: true, status: 'installed', trigger: 'missing', reason: 'fixture', manager: 'npm' });
    expect(run).toHaveBeenCalledWith('npm', ['ci'], { cwd: fs.realpathSync(root), timeoutMs: DEFAULT_INSTALL_TIMEOUT_MS });
    expect(JSON.parse(fs.readFileSync(marker(), 'utf8'))).toMatchObject({ version: 1, manager: 'npm', lockfile: 'package-lock.json', lockHash: expect.stringMatching(/^[a-f0-9]{64}$/), lockMtimeMs: fs.statSync(file('package-lock.json')).mtimeMs });
  });
  it('refuses to modify a dependency tree when another updater holds the owner lock', async () => {
    locked();
    const lock = brainUpdateLockPath(fs.realpathSync(root));
    fs.writeFileSync(lock, String(process.pid), { flag: 'wx' });
    try {
      expect(await ensure()).toMatchObject({ ok: false, error: expect.stringContaining('still holds') });
      expect(run).not.toHaveBeenCalled();
      expect(fs.readFileSync(lock, 'utf8')).toBe(String(process.pid));
    } finally { fs.unlinkSync(lock); }
    expect((await ensure()).ok).toBe(true);
  });

  it('preserves the existing tree and marker when disk pressure blocks a changed lockfile', async () => {
    locked();
    await ensure();
    const prior = fs.readFileSync(marker(), 'utf8');
    write('package-lock.json', 'changed');
    expect(await ensure({ diskPressure: () => ({ reason: 'disk-pressure' }) }))
      .toMatchObject({ ok: false, trigger: 'disk-pressure' });
    expect(run).toHaveBeenCalledTimes(1);
    expect(fs.readFileSync(marker(), 'utf8')).toBe(prior);
    expect(fs.existsSync(brainUpdateLockPath(fs.realpathSync(root)))).toBe(false);
  });

  it('does not reinstall a current install', async () => {
    locked();
    await ensure();
    expect(await ensure()).toMatchObject({ ok: true, status: 'current' });
    expect(run).toHaveBeenCalledTimes(1);
  });
  it('reinstalls after node_modules is removed', async () => {
    locked();
    await ensure();
    fs.rmSync(file('node_modules'), { recursive: true });
    expect(await ensure()).toMatchObject({ status: 'installed', trigger: 'missing' });
    expect(run).toHaveBeenCalledTimes(2);
  });
  it.each(['missing', 'invalid'])('preserves an existing legacy directory with a %s marker', async kind => {
    locked();
    fs.mkdirSync(file('node_modules'));
    if (kind === 'invalid') fs.writeFileSync(marker(), '{bad json');
    expect(await ensure()).toMatchObject({ ok: false, trigger: 'atomic-repair-unavailable' });
    expect(run).not.toHaveBeenCalled();
    expect(fs.existsSync(file('node_modules'))).toBe(true);
  });
  it('preserves legacy dependencies when only the lockfile mtime changes', async () => {
    locked();
    await ensure();
    const next = new Date(Date.now() + 5000);
    fs.utimesSync(file('package-lock.json'), next, next);
    expect(await ensure()).toMatchObject({ ok: false, trigger: 'atomic-repair-unavailable' });
    expect(run).toHaveBeenCalledTimes(1);
  });
  it('preserves legacy dependencies when the hash changes even if the mtime is restored', async () => {
    locked();
    const fixed = new Date('2026-01-01T00:00:00Z');
    fs.utimesSync(file('package-lock.json'), fixed, fixed);
    await ensure();
    write('package-lock.json', 'lock version two');
    fs.utimesSync(file('package-lock.json'), fixed, fixed);
    expect(fs.statSync(file('package-lock.json')).mtimeMs).toBe(JSON.parse(fs.readFileSync(marker(), 'utf8')).lockMtimeMs);
    expect(await ensure()).toMatchObject({ ok: false, trigger: 'atomic-repair-unavailable' });
    expect(run).toHaveBeenCalledTimes(1);
  });
  it.each([
    ['npm-shrinkwrap.json', undefined, 'npm', ['ci']],
    ['pnpm-lock.yaml', undefined, 'pnpm', ['install', '--frozen-lockfile']],
    ['yarn.lock', 'yarn@1.22.22', 'yarn', ['install', '--frozen-lockfile']],
    ['yarn.lock', 'yarn@4.0.0', 'yarn', ['install', '--immutable']],
    ['bun.lock', undefined, 'bun', ['install', '--frozen-lockfile']],
    ['bun.lockb', undefined, 'bun', ['install', '--frozen-lockfile']],
  ])('detects %s (%s)', async (name, declared, manager, args) => {
    locked(name, declared);
    expect((await ensure()).ok).toBe(true);
    expect(run).toHaveBeenCalledWith(manager, args, expect.objectContaining({ cwd: fs.realpathSync(root) }));
  });
  it('recognizes modern Yarn from lockfile metadata and supports PnP installs', async () => {
    locked('yarn.lock');
    write('yarn.lock', '__metadata:\n  version: 8\n');
    run.mockImplementation(async () => { write('.pnp.cjs', 'fixture'); return { exitCode: 0 }; });
    expect((await ensure()).status).toBe('installed');
    expect(run).toHaveBeenCalledWith('yarn', ['install', '--immutable'], expect.anything());
    expect(fs.existsSync(file('node_modules'))).toBe(false);
    expect((await ensure()).status).toBe('current');
    fs.rmSync(file('.pnp.cjs'));
    expect(await ensure()).toMatchObject({ ok: false, trigger: 'atomic-repair-unavailable' });
    expect(run).toHaveBeenCalledTimes(1);
  });
  it.each([
    ['package-lock.json', undefined, 'node_modules'],
    ['pnpm-lock.yaml', 'pnpm@10.0.0', 'node_modules'],
    ['yarn.lock', 'yarn@1.22.22', 'node_modules'],
    ['yarn.lock', 'yarn@4.0.0', '.pnp.cjs'],
    ['bun.lock', 'bun@1.3.0', 'node_modules'],
  ])('does not run a destructive legacy repair for %s', async (lock, manager, artifact) => {
    locked(lock, manager);
    if (artifact === 'node_modules') {
      fs.mkdirSync(file(artifact));
      write('node_modules/precious.txt', 'preserve');
    } else write(artifact, 'preserve');
    const result = await ensure();
    expect(result).toMatchObject({ ok: false, trigger: 'atomic-repair-unavailable', atomic: false });
    expect(run).not.toHaveBeenCalled();
    expect(fs.readFileSync(file(artifact === 'node_modules' ? 'node_modules/precious.txt' : artifact), 'utf8')).toBe('preserve');
  });
  it('recognizes a verified pnpm shared projection without invoking the installer, then refuses a broken link',async()=>{
    const manifest={name:'dependency-fixture',version:'1.0.0',packageManager:'pnpm@12.4.1',dependencies:{dep:'1.2.3'}};
    write('package.json',manifest);
    write('pnpm-workspace.yaml','nodeLinker: isolated\nvirtualStoreType: global\npackageImportMethod: auto\n');
    const lock='lockfileVersion: "9.0"\nimporters:\n  .:\n    dependencies:\n      dep:\n        specifier: 1.2.3\n        version: 1.2.3\n';
    write('pnpm-lock.yaml',lock);
    const store=file('test-store/v11'), target=path.join(store,'links','dep','node_modules','dep');
    fs.mkdirSync(target,{recursive:true});
    fs.writeFileSync(path.join(target,'package.json'),JSON.stringify({name:'dep',version:'1.2.3'}));
    fs.mkdirSync(file('node_modules/.pnpm'),{recursive:true});
    fs.symlinkSync(target,file('node_modules/dep'),'dir');
    write('node_modules/.pnpm/lock.yaml',lock);
    write('node_modules/.modules.yaml',{packageManager:'pnpm@12.4.1',nodeLinker:'isolated',storeDir:store,virtualStoreDir:path.join(store,'links'),included:{dependencies:true,devDependencies:true,optionalDependencies:true},pendingBuilds:[]});
    expect(await pnpmSharedTreeMatchesLock(root,manifest,()=>({configured:false}))).toBe(true);
    // Native pnpm 12 strips its separate package-manager document from the installed lock.
    write('pnpm-lock.yaml','---\nlockfileVersion: "9.0"\nimporters:\n  .:\n    configDependencies: {}\n    packageManagerDependencies:\n      pnpm:\n        specifier: 12.4.1\n        version: 12.4.1\n---\n'+lock);
    expect(await pnpmSharedTreeMatchesLock(root,manifest,()=>({configured:false}))).toBe(true);
    write('node_modules/.pnpm/lock.yaml',lock+'packages:\n  changed@1.0.0:\n    resolution: {integrity: changed}\n');
    expect(await pnpmSharedTreeMatchesLock(root,manifest,()=>({configured:false}))).toBe(false);
    write('node_modules/.pnpm/lock.yaml',lock);
    expect(await ensure()).toMatchObject({status:'current',trigger:'pnpm-shared-tree-record'});
    expect(run).not.toHaveBeenCalled();
    fs.unlinkSync(file('node_modules/dep'));
    expect(await ensure()).toMatchObject({ok:false,trigger:'atomic-repair-unavailable'});
    expect(run).not.toHaveBeenCalled();
  });
  it('recognizes native project-store workspace metadata and checks every importer link',async()=>{
    const manifest={name:'fixture',version:'1.0.0',packageManager:'pnpm@12.29.0',dependencies:{dep:'^1.0.0'}};
    write('package.json',manifest);
    write('pnpm-workspace.yaml','packages:\n  - apps/*\n  - packages/*\nvirtualStoreType: project\noverrides:\n  dep: 1.2.3\n');
    const lock='lockfileVersion: "9.0"\noverrides:\n  dep: 1.2.3\nimporters:\n  .:\n    dependencies:\n      dep:\n        specifier: 1.2.3\n        version: 1.2.3\n  apps/web:\n    dependencies:\n      lib:\n        specifier: workspace:*\n        version: link:../../packages/lib\n  packages/lib: {}\n';
    fs.mkdirSync(file('apps/web/node_modules'),{recursive:true});
    fs.mkdirSync(file('packages/lib'),{recursive:true});
    write('apps/web/package.json',{name:'web',dependencies:{lib:'workspace:*'}});
    write('packages/lib/package.json',{name:'lib',version:'1.0.0'});
    const store=file('store/v11'), target=file('node_modules/.pnpm/dep@1.2.3/node_modules/dep');
    fs.mkdirSync(store,{recursive:true});
    fs.mkdirSync(target,{recursive:true});
    fs.writeFileSync(path.join(target,'package.json'),JSON.stringify({name:'dep',version:'1.2.3'}));
    fs.symlinkSync(target,file('node_modules/dep'),'dir');
    fs.symlinkSync(file('packages/lib'),file('apps/web/node_modules/lib'),'dir');
    write('pnpm-lock.yaml',lock);
    write('node_modules/.pnpm/lock.yaml',lock);
    const metadata={packageManager:'pnpm@12.29.0',nodeLinker:'isolated',storeDir:store,virtualStoreDir:'.pnpm',included:{dependencies:true,devDependencies:true,optionalDependencies:true},pendingBuilds:[],allowBuilds:{}};
    write('node_modules/.modules.yaml',metadata);
    const failure=vi.fn();
    const check=()=>pnpmProjectTreeMatchesLock(root,manifest,()=>({configured:false}),failure);
    expect(await check()).toBe(true);
    expect(fs.existsSync(file('packages/lib/node_modules'))).toBe(false);
    expect(failure).not.toHaveBeenCalled();
    fs.unlinkSync(file('node_modules/.modules.yaml'));
    expect(await check()).toBe(false);
    expect(failure).toHaveBeenLastCalledWith({reason:'missing-installed-metadata',phase:'installed-metadata'});
    write('node_modules/.modules.yaml',metadata);
    expect(await ensure()).toMatchObject({ok:true,status:'current',trigger:'pnpm-project-tree-record'});
    expect(run).not.toHaveBeenCalled();
    fs.unlinkSync(file('apps/web/node_modules/lib'));
    expect(await check()).toBe(false);
    expect(failure).toHaveBeenLastCalledWith({reason:'missing-or-invalid-package-link',phase:'importer',importer:'apps/web',field:'dependencies',package:'lib'});
    fs.symlinkSync(file('packages/lib'),file('apps/web/node_modules/lib'),'dir');
    // A pending build the workspace policy explicitly allows counts as stale.
    write('pnpm-workspace.yaml','packages:\n  - apps/*\n  - packages/*\nvirtualStoreType: project\noverrides:\n  dep: 1.2.3\nallowBuilds:\n  dep: true\n');
    write('node_modules/.modules.yaml',{...metadata,pendingBuilds:['dep'],allowBuilds:{dep:true}});
    expect(await check()).toBe(false);
    expect(failure).toHaveBeenLastCalledWith({reason:'pending-builds',phase:'installed-metadata',count:1});
    expect(await pnpmProjectTreeMatchesLock(root,manifest,()=>({configured:false}),()=>{throw new Error('diagnostic callback');})).toBe(false);
    // A pending build the workspace policy does not allow (unlisted) is expected to stay unbuilt;
    // pnpm lists it under pendingBuilds too and it must not mark the tree stale.
    write('pnpm-workspace.yaml','packages:\n  - apps/*\n  - packages/*\nvirtualStoreType: project\noverrides:\n  dep: 1.2.3\n');
    write('node_modules/.modules.yaml',{...metadata,pendingBuilds:['dep']});
    expect(await check()).toBe(true);
    write('node_modules/.modules.yaml',metadata);
    write('node_modules/.pnpm/lock.yaml',lock+'\nsettings:\n  changed: true\n');
    expect(await check()).toBe(false);
    expect(failure).toHaveBeenLastCalledWith({reason:'installed-lock-mismatch',phase:'lock-graph',sections:['settings']});
    write('node_modules/.pnpm/lock.yaml',lock);
    const missingSpecifier=lock.replace('        specifier: 1.2.3\n','');
    write('pnpm-lock.yaml',missingSpecifier);
    write('node_modules/.pnpm/lock.yaml',missingSpecifier);
    expect(await check()).toBe(false);
    write('pnpm-lock.yaml',lock);
    write('node_modules/.pnpm/lock.yaml',lock);
    fs.writeFileSync(path.join(target,'package.json'),JSON.stringify({name:'dep',version:'1.2.4'}));
    expect(await check()).toBe(false);
    fs.writeFileSync(path.join(target,'package.json'),JSON.stringify({name:'dep',version:'1.2.3'}));
    fs.mkdirSync(file('apps/extra'));
    write('apps/extra/package.json',{name:'extra'});
    expect(await check()).toBe(false);
    expect(await ensure()).toMatchObject({ok:false,trigger:'workspace-lock-mismatch'});
    expect(run).not.toHaveBeenCalled();
  });
  it('verifies a configured global pnpm workspace, nested members and importer-relative overrides',async()=>{
    const manifest={name:'fixture',version:'1.0.0',packageManager:'pnpm@12.29.0',workspaces:['packages/*/*'],dependencies:{dep:'1.2.3'}};
    write('package.json',manifest);
    write('pnpm-workspace.yaml','packages: [packages/*/*]\noverrides:\n  lib: link:packages/vendor/lib\n');
    fs.mkdirSync(file('packages/client/web/node_modules'),{recursive:true});
    fs.mkdirSync(file('packages/vendor/lib'),{recursive:true});
    write('packages/client/web/package.json',{name:'web',dependencies:{lib:'workspace:*'},devDependencies:{lib:'workspace:*'}});
    write('packages/vendor/lib/package.json',{name:'lib',version:'1.0.0'});
    const lock='lockfileVersion: "9.0"\noverrides:\n  lib: link:packages/vendor/lib\nimporters:\n  .:\n    dependencies:\n      dep:\n        specifier: 1.2.3\n        version: 1.2.3\n  packages/client/web:\n    dependencies:\n      lib:\n        specifier: link:../../vendor/lib\n        version: link:../../vendor/lib\n  packages/vendor/lib: {}\n';
    const store=file('store/v11'), target=path.join(store,'links','dep','node_modules','dep');
    fs.mkdirSync(target,{recursive:true});
    fs.writeFileSync(path.join(target,'package.json'),JSON.stringify({name:'dep',version:'1.2.3'}));
    fs.mkdirSync(file('node_modules/.pnpm'),{recursive:true});
    fs.symlinkSync(target,file('node_modules/dep'),'dir');
    fs.symlinkSync(file('packages/vendor/lib'),file('packages/client/web/node_modules/lib'),'dir');
    write('pnpm-lock.yaml',lock);write('node_modules/.pnpm/lock.yaml',lock);
    const metadata={packageManager:manifest.packageManager,nodeLinker:'isolated',storeDir:store,virtualStoreDir:path.join(store,'links'),included:{dependencies:true,devDependencies:true,optionalDependencies:true},pendingBuilds:[],allowBuilds:{}};
    write('node_modules/.modules.yaml',metadata);
    const check=()=>pnpmProjectTreeMatchesLock(root,manifest,()=>({configured:true,pnpm:file('store')}));
    expect(await check()).toBe(true);
    expect(await pnpmProjectTreeMatchesLock(root,manifest,()=>({configured:false}))).toBe(false);
    write('packages/client/web/package.json',{name:'web',dependencies:{lib:'workspace:*'},devDependencies:{lib:'workspace:~'}});
    expect(await check()).toBe(false);
    write('packages/client/web/package.json',{name:'web',dependencies:{lib:'workspace:*'},devDependencies:{lib:'workspace:*'}});
    fs.unlinkSync(file('packages/client/web/node_modules/lib'));
    expect(await check()).toBe(false);
  });
  it('recognizes only declared auto-installed peers and exact v-prefixed package versions in a project store',async()=>{
    const manifest={name:'fixture',version:'1.0.0',packageManager:'pnpm@12.29.0',peerDependencies:{dep:'^1.0.0'}};
    write('package.json',manifest);
    write('pnpm-workspace.yaml','packages:\n  - packages/*\nvirtualStoreType: project\n');
    fs.mkdirSync(file('packages/lib'),{recursive:true});
    write('packages/lib/package.json',{name:'lib',version:'1.0.0'});
    const lock='lockfileVersion: "9.0"\nsettings:\n  autoInstallPeers: true\nimporters:\n  .:\n    dependencies:\n      dep:\n        specifier: ^1.0.0\n        version: 1.2.3\n  packages/lib: {}\n';
    const store=file('ssd-cache/v11'), other=file('external-cache'), target=file('node_modules/.pnpm/dep@1.2.3/node_modules/dep');
    fs.mkdirSync(store,{recursive:true});fs.mkdirSync(other,{recursive:true});fs.mkdirSync(target,{recursive:true});
    fs.writeFileSync(path.join(target,'package.json'),JSON.stringify({name:'dep',version:'v1.2.3'}));
    fs.symlinkSync(target,file('node_modules/dep'),'dir');
    write('pnpm-lock.yaml',lock);write('node_modules/.pnpm/lock.yaml',lock);
    write('node_modules/.modules.yaml',{packageManager:'pnpm@12.29.0',nodeLinker:'isolated',storeDir:store,virtualStoreDir:'.pnpm',included:{dependencies:true,devDependencies:true,optionalDependencies:true},pendingBuilds:[],allowBuilds:{}});
    const check=m=>pnpmProjectTreeMatchesLock(root,m,()=>({configured:true,pnpm:other}));
    expect(await check(manifest)).toBe(true);
    expect(await check({...manifest,peerDependencies:{}})).toBe(false);
    expect(await check({...manifest,peerDependencies:{dep:'^2.0.0'}})).toBe(false);
    fs.writeFileSync(path.join(target,'package.json'),JSON.stringify({name:'dep',version:'v1.2.4'}));
    expect(await check(manifest)).toBe(false);
  });
  it('refuses an unverified workspace even if its root has no install tree', async () => {
    locked('pnpm-lock.yaml', 'pnpm@10.0.0');
    write('pnpm-workspace.yaml', 'packages: [frontend]');
    fs.mkdirSync(file('frontend/node_modules'), { recursive: true });
    write('frontend/node_modules/precious.txt', 'preserve');
    expect(await ensure()).toMatchObject({ ok: false, trigger: 'atomic-repair-unavailable' });
    expect(run).not.toHaveBeenCalled();
    expect(fs.readFileSync(file('frontend/node_modules/precious.txt'), 'utf8')).toBe('preserve');
  });
  it('rejects ambiguous managers and a declared manager without its lockfile', async () => {
    locked();
    write('pnpm-lock.yaml', 'pnpm lock');
    expect(await ensure()).toMatchObject({ ok: false, status: 'failed', error: expect.stringContaining('package manager') });
    write('package.json', { packageManager: 'yarn@4.0.0' });
    expect((await ensure()).ok).toBe(false);
    expect(run).not.toHaveBeenCalled();
  });
  it('uses the declared manager when several managers have lockfiles', async () => {
    locked('package-lock.json', 'pnpm@10.0.0');
    write('pnpm-lock.yaml', 'pnpm lock');
    expect(await ensure()).toMatchObject({ ok: true, manager: 'pnpm', lockfile: 'pnpm-lock.yaml' });
  });
  it('uses npm shrinkwrap before package-lock', async () => {
    locked();
    write('npm-shrinkwrap.json', 'shrinkwrap');
    expect(await ensure()).toMatchObject({ ok: true, lockfile: 'npm-shrinkwrap.json' });
  });
  it.each([
    { exitCode: 7, output: 'fixture install failed' },
    { exitCode: null, timedOut: true },
    { exitCode: null, error: 'spawn ENOENT' },
  ])('reports a failed fresh install without a marker: %j', async failure => {
    locked();
    run.mockResolvedValue(failure);
    expect(await ensure({ timeoutMs: 100 })).toMatchObject({ ok: false, status: 'failed', ...failure, error: expect.any(String) });
    expect(fs.existsSync(marker())).toBe(false);
    run.mockResolvedValue({ exitCode: 0 });
    expect((await ensure()).status).toBe('installed');
  });
  it('returns filesystem and runner exceptions as failures', async () => {
    locked();
    run.mockRejectedValue(new Error('runner rejected'));
    expect(await ensure()).toMatchObject({ ok: false, error: 'runner rejected' });
    write('package.json', '{invalid');
    expect((await ensure()).ok).toBe(false);
    expect((await ensureDependencies(file('absent'))).ok).toBe(false);
  });
  it('does not certify an install if its lockfile changes during the install', async () => {
    locked();
    run.mockImplementation(async () => { write('package-lock.json', 'raced'); return { exitCode: 0 }; });
    expect(await ensure()).toMatchObject({ ok: false, error: expect.stringContaining('changed during install') });
    expect(fs.existsSync(marker())).toBe(false);
  });
  it.each([0, -1, 1.5, MAX_INSTALL_TIMEOUT_MS + 1, NaN])('rejects an invalid timeout (%s)', async timeoutMs => {
    locked();
    expect((await ensure({ timeoutMs })).ok).toBe(false);
    expect(run).not.toHaveBeenCalled();
  });
  it('shares an in-flight install, then rechecks the install on the next call', async () => {
    locked();
    let finish;
    run.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    const first = ensure();
    const second = ensure();
    finish({ exitCode: 0 });
    expect(await first).toEqual(await second);
    expect((await ensure()).status).toBe('current');
    expect(run).toHaveBeenCalledTimes(1);
  });

  const executable = source => {
    fs.mkdirSync(file('bin'));
    fs.symlinkSync(process.execPath, file('bin/node'));
    fs.writeFileSync(file('bin/npm'), `#!/usr/bin/env node\n${source}`, { mode: 0o700 });
    vi.stubEnv('PATH', file('bin'));
  };
  it('bounds a real silent fixture process and reports the inactivity limit', async () => {
    locked();
    executable('setInterval(() => {}, 1000);');
    const result = await ensureDependencies(root, { timeoutMs: 100, diskPressure: () => null });
    expect(result).toMatchObject({ ok: false, status: 'failed', timedOut: true, timeoutKind: 'no-output' });
    expect(result.durationMs).toBeLessThan(5000);
    expect(fs.existsSync(marker())).toBe(false);
  });
  it('lets a real installer finish beyond the original silence window while output arrives', async () => {
    locked();
    executable('const timer = setInterval(() => console.log("progress"), 100); setTimeout(() => clearInterval(timer), 1500);');
    const result = await ensureDependencies(root, { timeoutMs: 1000, diskPressure: () => null });
    expect(result).toMatchObject({ ok: true, status: 'installed' });
    expect(result.durationMs).toBeGreaterThan(1000);
    expect(fs.existsSync(marker())).toBe(true);
  });
  it('terminates a real active installer on capacity pressure, independent of output', async () => {
    locked();
    executable('setInterval(() => console.log("progress"), 100);');
    const result=await runInstall('npm',['ci'],{cwd:root,timeoutMs:5000,checkCapacity:()=>({reason:'disk-pressure'})});
    expect(result).toMatchObject({timeoutKind:'capacity',error:expect.stringContaining('disk-pressure')});
    expect(result.exitCode).not.toBe(0);
    expect(fs.existsSync(marker())).toBe(false);
  });
  it('still terminates a noisy installer at the total-duration ceiling', async () => {
    locked();
    executable('setInterval(() => console.log("noise"), 50);');
    const result = await ensureDependencies(root, { timeoutMs: 500, diskPressure: () => null });
    expect(result).toMatchObject({ ok: false, timedOut: true, timeoutKind: 'total-duration' });
    expect(fs.existsSync(marker())).toBe(false);
  });
  it('uses a longer default inactivity budget for native pnpm workspace restoration', async () => {
    write('package.json', {name:'fixture', packageManager:'pnpm@12.29.0'});
    write('pnpm-workspace.yaml', 'packages: [packages/*]\nvirtualStoreType: project\n');
    fs.mkdirSync(file('packages/lib'), {recursive:true});
    write('packages/lib/package.json', {name:'lib', version:'1.0.0'});
    write('pnpm-lock.yaml', 'lockfileVersion: "9.0"\nimporters:\n  .: {}\n  packages/lib: {}\n');
    run.mockResolvedValue({exitCode:9});
    expect(await ensure()).toMatchObject({ok:false, exitCode:9});
    expect(run).toHaveBeenCalledWith('pnpm', ['install','--frozen-lockfile'], expect.objectContaining({timeoutMs:DEFAULT_WORKSPACE_INSTALL_TIMEOUT_MS}));
  });
  it('handles a missing executable without an unhandled error event', async () => {
    locked();
    vi.stubEnv('PATH', root);
    expect(await ensureDependencies(root, { diskPressure: () => null })).toMatchObject({ ok: false, error: expect.stringContaining('ENOENT') });
  });
  it('caps child output and reports the actual exit code', async () => {
    locked();
    executable('console.log("x".repeat(100000)); process.exitCode = 9;');
    const result = await ensureDependencies(root, { diskPressure: () => null });
    expect(result).toMatchObject({ ok: false, exitCode: 9 });
    expect(result.output.length).toBe(65536);
    expect(result.installerDiagnostics).toMatchObject({outputBytes:100001,elapsedMs:expect.any(Number),lastOutputAgeMs:expect.any(Number)});
  });
});

describe('ensureDependencies never wipes a working tree it can trust', () => {
  let root;
  const lockPackages = {
    '': { name: 'fixture', version: '1.0.0' },
    'node_modules/zod': { version: '4.4.3' },
    'node_modules/fsevents': { version: '2.3.3', optional: true },
    'frontend': { name: 'frontend', version: '1.0.0' },
    'node_modules/frontend': { resolved: 'frontend', link: true },
  };
  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tr-npm-tree-')));
    vi.stubEnv('XDG_CONFIG_HOME', path.join(root, '.xdg-config'));
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'fixture', version: '1.0.0', workspaces: ['frontend'] }));
    fs.mkdirSync(path.join(root, 'frontend'));
    fs.writeFileSync(path.join(root, 'frontend', 'package.json'), JSON.stringify({ name: 'frontend', version: '1.0.0' }));
    fs.writeFileSync(path.join(root, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages: lockPackages }));
    fs.mkdirSync(path.join(root, 'node_modules'));
    fs.symlinkSync('../frontend', path.join(root, 'node_modules', 'frontend'));
  });
  afterEach(() => { vi.unstubAllEnvs(); fs.rmSync(root, { recursive: true, force: true }); });
  const hidden = (packages) => fs.writeFileSync(path.join(root, 'node_modules', '.package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages }));
  const onDisk = (name, version, directory = root) => {
    fs.mkdirSync(path.join(directory, 'node_modules', name), { recursive: true });
    fs.writeFileSync(path.join(directory, 'node_modules', name, 'package.json'), JSON.stringify({ name, version }));
  };
  const install = async (_command, _args, { cwd }) => {
    onDisk('zod', '4.4.3', cwd);
    fs.symlinkSync('../frontend', path.join(cwd, 'node_modules', 'frontend'));
    return { exitCode: 0 };
  };

  it('accepts a tree npm installed by hand and writes the marker, without reinstalling', async () => {
    hidden({ 'node_modules/zod': { version: '4.4.3' }, 'node_modules/frontend': { resolved: 'frontend', link: true } });
    onDisk('zod', '4.4.3');
    const run = vi.fn();
    expect(await ensureDependencies(root, { run, diskPressure: () => null })).toMatchObject({ ok: true, status: 'current', trigger: 'npm-tree-record' });
    expect(run).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(root, 'node_modules', '.total-recall-install.json'))).toBe(true);
  });

  it('rechecks actual packages even when a prior install marker still matches', async () => {
    onDisk('zod', '4.4.3');
    const run = vi.fn(install);
    expect((await ensureDependencies(root, { run, diskPressure: () => null })).status).toBe('current');
    expect(run).not.toHaveBeenCalled();
    onDisk('zod', '3.0.0');
    expect((await ensureDependencies(root, { run, diskPressure: () => null })).status).toBe('installed');
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('reinstalls a tree whose versions differ from the lockfile', async () => {
    hidden({ 'node_modules/zod': { version: '3.0.0' } });
    onDisk('zod', '3.0.0');
    const run = vi.fn(install);
    expect(await ensureDependencies(root, { run, diskPressure: () => null })).toMatchObject({ ok: true, status: 'installed' });
    expect(run).toHaveBeenCalledWith('npm', ['ci', '--global=false', '--prefix', expect.any(String)], expect.anything());
  });

  it('never trusts npm\'s tree record over the packages on disk (2026-11-12)', async () => {
    // `npm install --package-lock-only` rewrote the record to the locked version; disk kept the old one.
    hidden({ 'node_modules/zod': { version: '4.4.3' } });
    onDisk('zod', '3.0.0');
    const run = vi.fn(install);
    expect(await ensureDependencies(root, { run, diskPressure: () => null })).toMatchObject({ ok: true, status: 'installed' });
    expect(run).toHaveBeenCalledWith('npm', ['ci', '--global=false', '--prefix', expect.any(String)], expect.anything());
  });

  it('treats a required package missing from disk as stale even when the record lists it', async () => {
    hidden({ 'node_modules/zod': { version: '4.4.3' } });
    const run = vi.fn(install);
    expect(await ensureDependencies(root, { run, diskPressure: () => null })).toMatchObject({ ok: true, status: 'installed' });
  });

  it('never reinstalls the package it runs from, and says how to repair it', async () => {
    hidden({});
    const run = vi.fn();
    const result = await ensureDependencies(root, { run, packageRoot: root });
    expect(result).toMatchObject({ ok: false, status: 'failed', trigger: 'running-package' });
    expect(result.error).toContain("Run 'npm install' there yourself");
    expect(run).not.toHaveBeenCalled();
  });
});
