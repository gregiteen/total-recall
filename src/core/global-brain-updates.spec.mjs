import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { updateGlobalBrainPackages, findLinkedSourceCheckout, globalProductionServerGuard } from './global-brain-updates.mjs';
import { planServerReplacement } from './server-restart.mjs';

function fakeGlobalRoot() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-global-'));
  const root = path.join(base, 'lib', 'node_modules');
  const checkout = path.join(base, 'src', 'total-recall');
  fs.mkdirSync(root, { recursive: true });
  fs.mkdirSync(path.join(checkout, '.git'), { recursive: true });
  fs.writeFileSync(path.join(checkout, 'package.json'), JSON.stringify({ name: 'total-recall-brain', version: '3.41.1' }));
  return { base, root, checkout };
}

function fakeRegistryMetadata(spec, allowScripts = {}) {
  const split = spec.lastIndexOf('@');
  return { status: 0, stdout: JSON.stringify({ name: spec.slice(0, split), version: spec.slice(split + 1), allowScripts }) };
}

function execFor(root, calls) {
  return (cmd, args) => {
    calls.push([cmd, ...args].join(' '));
    if (args[0] === 'root') return { status: 0, stdout: `${root}\n` };
    if (args[0] === 'view') return fakeRegistryMetadata(args[1]);
    if (args[0] === '--version') return { status: 0, stdout: '12.2.3' };
    return { status: 0, stdout: '' };
  };
}

describe('production systemd package guard', () => {
  const guard = (stdout, status = 0) => globalProductionServerGuard('/opt/lib/node_modules/total-recall-brain', {
    platform: 'linux', systemd: true, exec: () => ({ stdout, status })
  });
  it('rejects the mutable package even when the service is inactive', () => {
    expect(guard('LoadState=loaded\nWorkingDirectory=/opt/lib/node_modules/total-recall-brain\n')).toContain('mutable global Core');
  });
  it('rejects a working directory below the mutable package', () => {
    expect(guard('LoadState=loaded\nWorkingDirectory=/opt/lib/node_modules/total-recall-brain/src\n')).toContain('mutable global Core');
  });
  it('allows a separate deployment or an absent service', () => {
    expect(guard('LoadState=loaded\nWorkingDirectory=/srv/total-recall\n')).toBeNull();
    expect(guard('LoadState=not-found\nWorkingDirectory=\n', 1)).toBeNull();
  });
  it('fails closed if service configuration cannot be verified', () => {
    expect(guard('', 1)).toContain('Cannot verify');
    expect(guard('LoadState=loaded\nWorkingDirectory=\n')).toContain('Cannot verify');
  });
  it('blocks Core staging without invoking npm install', () => {
    const {base, root}=fakeGlobalRoot();
    try {
      const calls=[];
      const result=updateGlobalBrainPackages({versions:{'total-recall-brain':'3.52.28'},exec:execFor(root,calls),guard:()=> 'production service owns package'});
      expect(result.results.find(row=>row.package==='total-recall-brain')).toMatchObject({status:'failed',error:'production service owns package'});
      expect(calls.some(c=>c.includes('install'))).toBe(false);
    } finally {fs.rmSync(base,{recursive:true,force:true});}
  });
});

describe('updateGlobalBrainPackages', () => {
  it('rejects ambiguous registry approvals before installing', () => {
    const { base, root } = fakeGlobalRoot();
    const calls = [];
    try {
      const exec = (cmd, args) => {
        if (args[0] !== 'view') return execFor(root, calls)(cmd, args);
        const record = fakeRegistryMetadata(args[1]).stdout;
        return { status: 0, stdout: '[' + record + ',' + record + ']' };
      };
      const result = updateGlobalBrainPackages({ versions: { 'total-recall-brain': '3.52.33' }, exec });
      expect(result.results[0].error).toMatch(/identity mismatch/);
      expect(calls.some(call => call.startsWith('npm install'))).toBe(false);
    } finally { fs.rmSync(base, { recursive: true, force: true }); }
  });
  it('refuses to install a competing global runtime when npm selects a different prefix', () => {
    const { base, root } = fakeGlobalRoot();
    try {
      const canonical=path.join(root,'total-recall-brain');
      const alternate=path.join(base,'alternate','lib','node_modules');
      fs.mkdirSync(canonical,{recursive:true});
      fs.mkdirSync(alternate,{recursive:true});
      fs.writeFileSync(path.join(canonical,'package.json'),JSON.stringify({name:'total-recall-brain',version:'3.52.25'}));
      const calls=[];
      const result=updateGlobalBrainPackages({versions:{'total-recall-brain':'3.52.26'},runtimeRoot:canonical,exec:execFor(alternate,calls)});
      expect(result.failed).toBe(1);
      expect(result.results[0]).toMatchObject({status:'failed',expectedRoot:fs.realpathSync(root),error:expect.stringContaining('refusing a duplicate install')});
      expect(calls.some(c=>c.includes('install'))).toBe(false);
    } finally { fs.rmSync(base,{recursive:true,force:true}); }
  });

  it('preserves a canonical npm link into a nested Git package during automatic update', () => {
    const {base, root, checkout}=fakeGlobalRoot();
    try {
      const nested=path.join(checkout,'packages','brain');
      fs.mkdirSync(nested,{recursive:true});
      fs.writeFileSync(path.join(nested,'package.json'),JSON.stringify({name:'total-recall-brain',version:'3.41.1'}));
      fs.writeFileSync(path.join(nested,'local-work.txt'),'uncommitted');
      const link=path.join(root,'total-recall-brain');
      fs.symlinkSync(nested,link);
      const calls=[];
      const result=updateGlobalBrainPackages({versions:{'total-recall-brain':'3.41.2'},exec:execFor(root,calls),sourceUpdate:()=>{throw Error('must preserve operator link');}});
      expect(result.results.find(row=>row.package==='total-recall-brain')).toMatchObject({status:'skipped',source:true,linked:true,reason:'linked-git-checkout'});
      expect(calls.some(c=>c.includes('install')&&c.includes('total-recall-brain@'))).toBe(false);
      expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
      expect(fs.readFileSync(path.join(nested,'local-work.txt'),'utf8')).toBe('uncommitted');
    } finally {fs.rmSync(base,{recursive:true,force:true});}
  });

  it('updates a source checkout linked under a legacy name instead of installing over it', () => {
    const { base, root, checkout } = fakeGlobalRoot();
    try {
      fs.symlinkSync(checkout, path.join(root, 'total-recall'));
      expect(findLinkedSourceCheckout(root, 'total-recall-brain')).toBe(fs.realpathSync(checkout));
      const calls = [], sourced = [];
      const result = updateGlobalBrainPackages({
        versions: { 'total-recall-brain': '3.41.2', '@gregiteen/ssss-cli': '0.11.2' },
        exec: execFor(root, calls),
        sourceUpdate: ({ directory }) => { sourced.push(directory); return { ok: true, installed: '3.41.2', commit: 'abc' }; },
      });
      expect(sourced).toEqual([fs.realpathSync(checkout)]);
      const brain = result.results.find((row) => row.package === 'total-recall-brain');
      expect(brain).toMatchObject({ status: 'updated', source: true });
      expect(calls.some((c) => c.includes('install') && c.includes('total-recall-brain@'))).toBe(false);
    } finally { fs.rmSync(base, { recursive: true, force: true }); }
  });

  it('reports a linked checkout a live server runs from as serving, not failed', () => {
    const { base, root, checkout } = fakeGlobalRoot();
    try {
      fs.symlinkSync(checkout, path.join(root, 'total-recall'));
      const result = updateGlobalBrainPackages({
        versions: { 'total-recall-brain': '3.41.2', '@gregiteen/ssss-cli': '0.11.2' },
        exec: execFor(root, []),
        sourceUpdate: () => ({ ok: false, serving: true, error: 'A live server runs from this checkout.' }),
      });
      expect(result.results.find((row) => row.package === 'total-recall-brain')).toMatchObject({ status: 'serving', source: true });
      expect(result.results.find((row) => row.package === 'total-recall-brain').error).toBeUndefined();
    } finally { fs.rmSync(base, { recursive: true, force: true }); }
  });

  it('reports the global root, so a later step can tell what a restart would start', () => {
    const { base, root } = fakeGlobalRoot();
    try {
      const report = updateGlobalBrainPackages({ versions: { 'total-recall-brain': '3.41.2' }, exec: execFor(root, []), sourceUpdate: () => { throw new Error('unexpected'); } });
      expect(report.root).toBe(root);
    } finally { fs.rmSync(base, { recursive: true, force: true }); }
  });

  it('still installs from the registry when no install or source link exists', () => {
    const { base, root } = fakeGlobalRoot();
    try {
      const calls = [];
      updateGlobalBrainPackages({ versions: { 'total-recall-brain': '3.41.2' }, exec: execFor(root, calls), sourceUpdate: () => { throw new Error('unexpected'); } });
      expect(calls.some((c) => c.startsWith('npm install --global') && c.includes('total-recall-brain@3.41.2'))).toBe(true);
    } finally { fs.rmSync(base, { recursive: true, force: true }); }
  });

  it.each(['repair', 'unapproved', 'still-broken', 'promotion-fails', 'install-native', 'metadata-mismatch', 'native-only', 'native-rollback', 'native-drift'])('handles same-version native runtime %s before promotion', (outcome) => {
    const { base, root } = fakeGlobalRoot();
    const live = path.join(root, 'total-recall-brain');
    const versions = { 'total-recall-brain': '3.52.33', '@gregiteen/ssss-cli': '0.18.0' };
    const nativeSpec = 'better-sqlite3@12.11.1';
    const modulePath = directory => path.join(directory, 'node_modules/better-sqlite3');
    const writeCore = (directory, approved, marker) => {
      fs.mkdirSync(path.join(directory, 'src/core'), { recursive: true });
      fs.writeFileSync(path.join(directory, 'src/core/daemon-loop.mjs'), '');
      fs.mkdirSync(path.join(directory, 'bin'), { recursive: true });
      fs.writeFileSync(path.join(directory, 'bin/cli.mjs'), 'console.log("3.52.33");', { mode: 0o755 });
      fs.writeFileSync(path.join(directory, 'package.json'), JSON.stringify({
        name: 'total-recall-brain', version: versions['total-recall-brain'],
        bin: { 'total-recall': 'bin/cli.mjs' },
        dependencies: { 'better-sqlite3': '12.11.1' },
        allowScripts: { [nativeSpec]: approved },
      }));
      fs.mkdirSync(modulePath(directory), { recursive: true });
      fs.writeFileSync(path.join(modulePath(directory), 'package.json'), JSON.stringify({
        name: 'better-sqlite3', version: '12.11.1', main: 'index.js',
      }));
      fs.writeFileSync(path.join(modulePath(directory), 'index.js'), 'throw Error("missing native binding");');
      fs.writeFileSync(path.join(directory, 'marker'), marker);
    };
    const calls = [];
    try {
      writeCore(live, true, 'old');
      const ssss = path.join(root, '@gregiteen/ssss-cli');
      fs.mkdirSync(ssss, { recursive: true });
      fs.writeFileSync(path.join(ssss, 'package.json'), JSON.stringify({ name: '@gregiteen/ssss-cli', version: versions['@gregiteen/ssss-cli'] }));
      const exec = (cmd, args, opts) => {
        if (cmd !== 'npm') {
          if (outcome === 'native-rollback' && args.at(-1) === modulePath(live)) {
            return { status: 1, stderr: 'live probe failed' };
          }
          if (outcome === 'promotion-fails' && args[0] === '--eval' &&
              args.at(-1) === modulePath(live) && fs.readFileSync(path.join(live, 'marker'), 'utf8') === 'new') {
            return { status: 1, stderr: 'post-promotion probe failed' };
          }
          return spawnSync(cmd, args, opts);
        }
        calls.push(args);
        if (args[0] === 'root') return { status: 0, stdout: root };
        if (args[0] === 'view') {
          const reply = fakeRegistryMetadata(args[1], { [nativeSpec]: outcome !== 'unapproved' });
          if (outcome === 'native-only') reply.stdout = '[' + reply.stdout + ']';
          return reply;
        }
        if (args[0] === '--version') return { status: 0, stdout: '12.2.3' };
        const stage = path.join(args[args.indexOf('--prefix') + 1], 'lib/node_modules/total-recall-brain');
        if (args[0] === 'install') {
          expect(args.includes('--allow-scripts')).toBe(outcome !== 'unapproved');
          if (outcome !== 'unapproved') expect(args[args.indexOf('--allow-scripts') + 1]).toBe(nativeSpec);
          writeCore(stage, !['unapproved', 'metadata-mismatch'].includes(outcome), 'new');
          if (outcome === 'native-drift') fs.writeFileSync(path.join(modulePath(stage), 'package.json'),
            JSON.stringify({ name: 'better-sqlite3', version: '12.11.2' }));
          if (outcome === 'install-native' || outcome.startsWith('native-')) fs.writeFileSync(path.join(modulePath(stage), 'index.js'),
            'module.exports = class DB { prepare() { return { get: () => ({ ok: 1 }) }; } close() {} };');
        }
        if (args[0] === 'rebuild') {
          expect(args).toContain('--allow-scripts');
          expect(args[args.indexOf('--allow-scripts') + 1]).toBe(nativeSpec);
          expect(args.at(-1)).toBe(nativeSpec);
          expect(fs.readFileSync(path.join(live, 'marker'), 'utf8')).toBe('old');
          if (outcome === 'repair' || outcome === 'promotion-fails') fs.writeFileSync(path.join(modulePath(stage), 'index.js'),
            'module.exports = class DB { prepare() { return { get: () => ({ ok: 1 }) }; } close() {} };');
        }
        return { status: 0 };
      };
      if (outcome.startsWith('native-')) {
        const check = updateGlobalBrainPackages({ nativeOnly: true, exec });
        expect(check.results[0].status).toBe('needs_repair');
        expect(calls.map(a => a[0])).toEqual(['root']);
        const repair = updateGlobalBrainPackages({ nativeOnly: true, apply: true, exec });
        expect(repair.results).toHaveLength(1);
        expect(calls.find(a => a[0] === 'install').at(-1)).toBe('total-recall-brain@3.52.33');
        expect(repair.failed).toBe(outcome === 'native-only' ? 0 : 1);
        expect(fs.readFileSync(path.join(live, 'marker'), 'utf8')).toBe('old');
        expect(fs.readFileSync(path.join(modulePath(live), 'index.js'), 'utf8').includes('missing native binding')).toBe(outcome !== 'native-only');
        if (!repair.failed) {
          expect(repair.results[0].dependencies).toEqual([{ name: 'better-sqlite3', version: '12.11.1', status: 'repaired' }]);
          expect(updateGlobalBrainPackages({ nativeOnly: true, exec }).results[0].status).toBe('up_to_date');
        }
        return;
      }
      const result = updateGlobalBrainPackages({ versions, exec });
      expect(calls.some(args => args[0] === 'install')).toBe(true);
      expect(calls.some(args => args[0] === 'rebuild')).toBe(!['unapproved', 'metadata-mismatch', 'install-native'].includes(outcome));
      const repaired = ['repair', 'install-native'].includes(outcome);
      expect(result.results[0].status).toBe(repaired ? 'updated' : 'failed');
      expect(fs.readFileSync(path.join(live, 'marker'), 'utf8')).toBe(repaired ? 'new' : 'old');
      if (repaired) {
        calls.length = 0;
        expect(updateGlobalBrainPackages({ versions, exec }).results[0].status).toBe('up_to_date');
        expect(calls.some(args => args[0] === 'install')).toBe(false);
      }
    } finally { fs.rmSync(base, { recursive: true, force: true }); }
  });

  it('stages both packages and identifies the old server after a real directory exchange', async () => {
    const { base, root } = fakeGlobalRoot();
    const live = path.join(root, 'total-recall-brain');
    const bin = path.join(base, 'bin', 'total-recall');
    const serverEntry = 'src/server/index.mjs';
    let server;
    const version = file => spawnSync(process.execPath, [file, '--version'], { encoding: 'utf8' }).stdout.trim();
    const write = (directory, name, release, cliName) => {
      fs.mkdirSync(path.join(directory, 'src/core'), { recursive: true });
      fs.writeFileSync(path.join(directory, 'src/core/daemon-loop.mjs'), '');
      fs.mkdirSync(path.join(directory, 'src/server'));
      fs.writeFileSync(path.join(directory, serverEntry), `console.log(${JSON.stringify(release)}); setInterval(() => {}, 1000);`);
      fs.mkdirSync(path.join(directory, 'bin'), { recursive: true });
      fs.writeFileSync(path.join(directory, 'bin/cli.mjs'), `console.log(${JSON.stringify(release)});`, { mode: 0o755 });
      fs.writeFileSync(path.join(directory, 'package.json'), JSON.stringify({ name, version: release, bin: { [cliName]: 'bin/cli.mjs' } }));
    };
    try {
      write(live, 'total-recall-brain', '3.52.16', 'total-recall');
      server = spawn(process.execPath, [serverEntry], { cwd: live, stdio: ['ignore', 'pipe', 'inherit'] });
      await once(server, 'spawn');
      const [ready] = await once(server.stdout, 'data', { signal: AbortSignal.timeout(5000) });
      expect(ready.toString().trim()).toBe('3.52.16');
      fs.writeFileSync(path.join(base, 'server.pid'), String(server.pid));
      fs.mkdirSync(path.dirname(bin));
      fs.symlinkSync(path.relative(path.dirname(bin), path.join(live, 'bin/cli.mjs')), bin);
      const versions = { 'total-recall-brain': '3.52.17', '@gregiteen/ssss-cli': '0.14.8' };
      const exec = (cmd, args, opts) => {
        if (cmd !== 'npm') return spawnSync(cmd, args, opts);
        if (args[0] === 'root') return { status: 0, stdout: `${root}\n` };
        if (args[0] === 'view') return fakeRegistryMetadata(args[1]);
        if (args[0] === '--version') return { status: 0, stdout: '12.2.3' };
        expect(version(bin)).toBe('3.52.16');
        expect(args).toContain('--prefix');
        const stage = args[args.indexOf('--prefix') + 1];
        expect(path.dirname(stage)).toBe(root);
        write(path.join(stage, 'lib/node_modules/total-recall-brain'), 'total-recall-brain', versions['total-recall-brain'], 'total-recall');
        write(path.join(stage, 'lib/node_modules/@gregiteen/ssss-cli'), '@gregiteen/ssss-cli', versions['@gregiteen/ssss-cli'], 'ssss');
        expect(version(bin)).toBe('3.52.16');
        return { status: 0 };
      };
      const exchanged = updateGlobalBrainPackages({ versions, exec });
      expect(exchanged.failed, JSON.stringify(exchanged)).toBe(0);
      expect(exchanged.results.map(row => row.status)).toEqual(['updated', 'updated']);
      expect(version(bin)).toBe('3.52.17');
      expect(version(path.join(base, 'bin/ssss'))).toBe('0.14.8');

      const plan = planServerReplacement({
        brainDir: base, globalRoot: root, latest: versions['total-recall-brain'], env: {},
        supervisor: pid => ({ supervised: pid === server.pid, kind: 'launchd', label: 'com.totalrecall.server', scope: 'user' }),
      });
      expect(plan).toEqual({ method: 'restart', kind: 'launchd', label: 'com.totalrecall.server', pid: server.pid });

      const failed = updateGlobalBrainPackages({ versions: { ...versions, 'total-recall-brain': '3.52.18' }, exec: (_cmd, args) =>
        args[0] === 'root' ? { status: 0, stdout: `${root}\n` } : { status: 1, stderr: 'registry disconnected' } });
      expect(failed.results[0]).toMatchObject({ status: 'failed', error: 'registry disconnected', installed: '3.52.17' });
      expect(version(bin)).toBe('3.52.17');
      expect(fs.existsSync(path.join(live, 'src/core/daemon-loop.mjs'))).toBe(true);

      const next = { ...versions, 'total-recall-brain': '3.52.18' };
      const stageWith = (change) => (cmd, args, opts) => {
        if (cmd !== 'npm') return spawnSync(cmd, args, opts);
        if (args[0] === 'root') return { status: 0, stdout: `${root}\n` };
        if (args[0] === 'view') return fakeRegistryMetadata(args[1]);
        if (args[0] === '--version') return { status: 0, stdout: '12.2.3' };
        const prefix = args[args.indexOf('--prefix') + 1];
        const staged = path.join(prefix, 'lib/node_modules/total-recall-brain');
        write(staged, 'total-recall-brain', next['total-recall-brain'], 'total-recall');
        change(staged);
        return { status: 0 };
      };
      const incomplete = updateGlobalBrainPackages({
        versions: next,
        exec: stageWith(staged => fs.unlinkSync(path.join(staged, 'src/core/daemon-loop.mjs'))),
      });
      expect(incomplete.results[0]).toMatchObject({
        status: 'failed', error: expect.stringContaining('daemon-loop.mjs'), installed: '3.52.17',
      });
      expect(version(bin)).toBe('3.52.17');

      let guardChecks = 0;
      const serviceAppeared = updateGlobalBrainPackages({
        versions: next, exec: stageWith(() => {}),
        guard: () => ++guardChecks === 1 ? null : 'production service owns package',
      });
      expect(guardChecks).toBe(2);
      expect(serviceAppeared.results[0]).toMatchObject({
        status: 'failed', error: 'production service owns package', installed: '3.52.17',
      });
      expect(version(bin)).toBe('3.52.17');

      const checkoutAppeared = updateGlobalBrainPackages({
        versions: next, exec: stageWith(() => fs.mkdirSync(path.join(live, '.git'))),
      });
      expect(checkoutAppeared.results[0]).toMatchObject({
        status: 'failed', error: expect.stringContaining('Source checkout appeared'), installed: '3.52.17',
      });
      expect(version(bin)).toBe('3.52.17');
      expect(fs.readdirSync(root).filter(name => name.startsWith('.total-recall-stage-'))).toEqual([]);
    } finally {
      if (server?.pid && server.exitCode === null && server.signalCode === null) {
        const closed = once(server, 'close');
        server.kill();
        await closed;
      }
      fs.rmSync(base, { recursive: true, force: true });
    }
  });
});
