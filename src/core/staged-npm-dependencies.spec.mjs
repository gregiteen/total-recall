// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { ensureDependencies } from './ensure-dependencies.mjs';
import { prepareNpmStage, publishNpmStage } from './staged-npm-dependencies.mjs';

describe('atomic npm dependency restoration', () => {
  let temp, root, live;
  const file = rel => path.join(root, rel);
  const json = (where, value) => fs.writeFileSync(where, JSON.stringify(value));
  const packageAt = (where, version) => {
    const dir = path.join(where, 'node_modules', 'fixture-dep');
    fs.mkdirSync(dir, { recursive: true });
    json(path.join(dir, 'package.json'), { name: 'fixture-dep', version });
  };
  const readVersion = () => JSON.parse(fs.readFileSync(file('node_modules/fixture-dep/package.json'))).version;
  const restore = run => ensureDependencies(root, { run, diskPressure: () => null });
  beforeEach(() => {
    temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tr-atomic-deps-')));
    root = path.join(temp, 'repo');
    fs.mkdirSync(root);
    live = file('node_modules');
    json(file('package.json'), { name: 'fixture', version: '1.0.0' });
    json(file('package-lock.json'), { lockfileVersion: 3, packages: {
      '': { name: 'fixture', version: '1.0.0' },
      'node_modules/fixture-dep': { version: '2.0.0' }
    }});
    packageAt(root, '1.0.0');
    fs.writeFileSync(file('node_modules/.total-recall-install.json'), 'prior marker');
  });
  afterEach(() => { fs.rmSync(temp, { recursive: true, force: true }); vi.unstubAllEnvs(); });

  it('does not modify the old tree during staging and publishes the new version atomically', async () => {
    const fd = fs.openSync(file('node_modules/fixture-dep/package.json'), 'r');
    const before = fs.statSync(live).ino;
    try {
      const result = await restore(async (_command, _args, { cwd }) => {
        expect(cwd).not.toBe(root);
        packageAt(cwd, '2.0.0');
        expect(readVersion()).toBe('1.0.0');
        expect(fs.statSync(live).ino).toBe(before);
        return { exitCode: 0 };
      });
      expect(result).toMatchObject({ ok: true, status: 'installed', atomic: true });
      expect(readVersion()).toBe('2.0.0');
      expect(JSON.parse(fs.readFileSync(fd, 'utf8')).version).toBe('1.0.0');
      expect(fs.statSync(live).ino).not.toBe(before);
      expect(fs.readdirSync(temp)).toEqual(['repo']);
    } finally { fs.closeSync(fd); }
  });

  it.each(['failed', 'timeout', 'wrong-version', 'missing-tree', 'changed-manifest'])('preserves the prior tree and marker on %s', async kind => {
    const before = fs.statSync(live).ino;
    const result = await restore(async (_command, _args, { cwd }) => {
      if (kind !== 'missing-tree') packageAt(cwd, kind === 'wrong-version' ? '3.0.0' : '2.0.0');
      if (kind === 'changed-manifest') json(file('package.json'), { name: 'fixture', version: 'changed' });
      return kind === 'failed' ? { exitCode: 2 } : kind === 'timeout' ? { timedOut: true, exitCode: null } : { exitCode: 0 };
    });
    expect(result.ok).toBe(false);
    expect(readVersion()).toBe('1.0.0');
    expect(fs.readFileSync(file('node_modules/.total-recall-install.json'), 'utf8')).toBe('prior marker');
    expect(fs.statSync(live).ino).toBe(before);
    expect(fs.readdirSync(temp)).toEqual(['repo']);
  });

  it('does not overwrite a tree that was replaced while staging', async () => {
    const result = await restore(async (_command, _args, { cwd }) => {
      packageAt(cwd, '2.0.0');
      fs.renameSync(live, file('other-tree'));
      packageAt(root, '3.0.0');
      return { exitCode: 0 };
    });
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining('changed during staging') });
    expect(readVersion()).toBe('3.0.0');
  });

  it('does not fall back to destructive copying when atomic exchange fails', () => {
    const prepared = prepareNpmStage(root, 'package-lock.json');
    packageAt(prepared.stage, '2.0.0');
    expect(() => publishNpmStage(root, prepared, {
      verify: () => true, stamp: () => {}, exchange: () => { throw new Error('unsupported exchange'); }
    })).toThrow('unsupported exchange');
    expect(readVersion()).toBe('1.0.0');
  });

  it('refuses a project lifecycle before touching the live installation', async () => {
    json(file('package.json'), { name: 'fixture', scripts: { postinstall: 'node setup.js' } });
    const run = vi.fn();
    expect(await restore(run)).toMatchObject({ ok: false, error: expect.stringContaining('lifecycle') });
    expect(run).not.toHaveBeenCalled();
    expect(readVersion()).toBe('1.0.0');
  });

  it('runs actual offline npm ci with a workspace and relocates the workspace link', async () => {
    fs.rmSync(file('package-lock.json'));
    fs.mkdirSync(file('frontend'));
    json(file('frontend/package.json'), { name: 'fixture-frontend', version: '1.0.0' });
    json(file('package.json'), { name: 'fixture', version: '1.0.0', workspaces: ['frontend'] });
    vi.stubEnv('npm_config_offline', 'true');
    const generated = spawnSync('npm', ['install', '--package-lock-only', '--offline', '--ignore-scripts', '--no-audit', '--no-fund'], { cwd: root, encoding: 'utf8', timeout: 20000 });
    expect(generated.status, generated.stderr).toBe(0);
    // A frontend build can leave a cache-only nested node_modules directory.
    const cache = file('frontend/node_modules/.tmp/tsconfig.app.tsbuildinfo');
    fs.mkdirSync(path.dirname(cache), { recursive: true });
    fs.writeFileSync(cache, 'derived cache');
    fs.mkdirSync(file('frontend/node_modules/.vite/lock'), { recursive: true });
    fs.mkdirSync(file('frontend/node_modules/.vite-temp'));
    const nested = file('frontend/node_modules/actual-package');
    fs.mkdirSync(nested);
    expect(() => prepareNpmStage(root, 'package-lock.json')).toThrow('Existing nested workspace dependency tree');
    fs.rmdirSync(nested);
    fs.symlinkSync(cache, file('frontend/node_modules/.tmp/tsconfig.link.tsbuildinfo'));
    expect(() => prepareNpmStage(root, 'package-lock.json')).toThrow('Existing nested workspace dependency tree');
    fs.unlinkSync(file('frontend/node_modules/.tmp/tsconfig.link.tsbuildinfo'));
    const prepared = prepareNpmStage(root, 'package-lock.json');
    fs.mkdirSync(nested);
    expect(() => prepared.checkInputs()).toThrow('Nested workspace dependencies appeared');
    fs.rmdirSync(nested);
    fs.rmSync(prepared.stage, { recursive: true, force: true });
    // A stale tree with a missing workspace link must not be trusted.
    const result = await ensureDependencies(root, { diskPressure: () => null });
    expect(fs.readFileSync(cache, 'utf8')).toBe('derived cache');
    expect(result).toMatchObject({ ok: true, status: 'installed', atomic: true });
    expect(fs.realpathSync(file('node_modules/fixture-frontend'))).toBe(file('frontend'));
    expect(fs.existsSync(file('node_modules/fixture-dep'))).toBe(false);
    expect((await ensureDependencies(root, { diskPressure: () => null })).status).toBe('current');
  }, 30000);
});
