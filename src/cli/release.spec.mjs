import { describe, it, expect, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  parseArgs,
  run,
  doPublish,
  readSourcePackage,
  publishedVersion,
  awaitPublished,
  tarballServed,
  alreadyPublishedRefusal,
  consumerState,
  verifyConsumers,
  verifyRunningServer,
  defaultResolveNpmToken,
  REGISTRY_WAIT,
} from './release.mjs';

function tmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'tr-release-'));
}

function fakeRepo({ deps = {}, devDeps = {}, installed = null, aliasInstalled = null, nodeModules = false } = {}) {
  const root = tmp();
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'consumer', dependencies: deps, devDependencies: devDeps }, null, 2));
  if (nodeModules) fs.mkdirSync(path.join(root, 'node_modules'), { recursive: true });
  if (installed) {
    const dir = path.join(root, 'node_modules', '@gregiteen', 'ssss-cli');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: '@gregiteen/ssss-cli', version: installed }));
  }
  if (aliasInstalled) {
    const dir = path.join(root, 'node_modules', '@ssss', 'cli');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: '@gregiteen/ssss-cli', version: aliasInstalled }));
  }
  return root;
}

describe('release CLI parseArgs', () => {
  it('defaults', () => {
    const o = parseArgs([]);
    expect(o.action).toBeNull();
    expect(o.packages).toEqual([]);
    expect(o.apply).toBe(false);
    expect(o.version).toBeNull();
    expect(o.json).toBe(false);
  });

  it('parses action, package, version and flags', () => {
    const o = parseArgs(['publish', '@scope/pkg', '--version', '1.2.3', '--apply', '--otp', '123456', '--json']);
    expect(o.action).toBe('publish');
    expect(o.packages).toEqual(['@scope/pkg']);
    expect(o.version).toBe('1.2.3');
    expect(o.apply).toBe(true);
    expect(o.otp).toBe('123456');
    expect(o.json).toBe(true);
  });

  it('collects multiple packages', () => {
    const o = parseArgs(['propagate', 'a', 'b']);
    expect(o.packages).toEqual(['a', 'b']);
  });
});

describe('release publication lifecycle', () => {
  it.each([0, 1])('invokes the npm lifecycle once and handles npm exit %d', async (status) => {
    const root = tmp();
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const previousExitCode = process.exitCode;
    const confirm = vi.fn().mockResolvedValue({ ok: true, version: '1.2.3' });
    const exec = vi.fn()
      .mockReturnValueOnce({ status: 0, stdout: '1.2.2\n', stderr: '' })
      .mockReturnValueOnce({ status, stdout: '', stderr: status ? 'prepublishOnly failed' : '' });
    try {
      fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({
        name: 'fixture-release', version: '1.2.3', scripts: { prepublishOnly: 'npm run check:package' },
      }));
      await run(['node', 'total-recall', 'release', 'publish', 'fixture-release', '--apply', '--json', '--root', root], {
        exec, awaitPublished: confirm,
      });

      expect(exec.mock.calls.map(([command, args]) => [command, args])).toEqual([
        ['npm', ['view', 'fixture-release', 'version', '--prefer-online']],
        ['npm', ['publish', '--ignore-scripts=false']],
      ]);
      const report = JSON.parse(log.mock.calls.at(-1)[0]);
      expect(report.ok).toBe(status === 0);
      expect(confirm).toHaveBeenCalledTimes(status === 0 ? 1 : 0);
      if (status) expect(report.error).toContain('prepublishOnly failed');
    } finally {
      process.exitCode = previousExitCode;
      log.mockRestore();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('injects Auth-backed npm_token via 0600 NPM_CONFIG_USERCONFIG and cleans up without leaking', async () => {
    const root = tmp();
    const secret = 'npm_secret_token_do_not_leak';
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const errLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    let seenUserconfig = null;
    let seenMode = null;
    let seenContent = null;
    const exec = vi.fn((_cmd, _args, opts) => {
      seenUserconfig = opts?.env?.NPM_CONFIG_USERCONFIG ?? null;
      seenMode = fs.statSync(seenUserconfig).mode & 0o777;
      seenContent = fs.readFileSync(seenUserconfig, 'utf8');
      return { status: 0, stdout: '+ fixture-release@1.2.3\n', stderr: '' };
    });

    try {
      const res = await doPublish(root, {
        exec,
        resolveNpmToken: async () => secret,
      });

      expect(res.ok).toBe(true);
      expect(seenUserconfig).toBeTruthy();
      expect(seenMode).toBe(0o600);
      expect(seenContent).toBe(`//registry.npmjs.org/:_authToken=${secret}\n`);
      expect(fs.existsSync(seenUserconfig)).toBe(false);
      expect(fs.existsSync(path.dirname(seenUserconfig))).toBe(false);
      const [, args] = exec.mock.calls[0];
      expect(args.join(' ')).not.toContain(secret);
      expect(res.output).not.toContain(secret);
      expect(log.mock.calls.flat().join(' ')).not.toContain(secret);
      expect(errLog.mock.calls.flat().join(' ')).not.toContain(secret);
    } finally {
      log.mockRestore();
      errLog.mockRestore();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('cleans up temporary userconfig even if npm exec throws', async () => {
    const root = tmp();
    let seenUserconfig = null;
    const exec = vi.fn((_cmd, _args, opts) => {
      seenUserconfig = opts?.env?.NPM_CONFIG_USERCONFIG ?? null;
      throw new Error('spawn failed');
    });

    try {
      await expect(doPublish(root, {
        exec,
        resolveNpmToken: async () => 'npm_secret_throw_case',
      })).rejects.toThrow('spawn failed');
      expect(seenUserconfig).toBeTruthy();
      expect(fs.existsSync(seenUserconfig)).toBe(false);
      expect(fs.existsSync(path.dirname(seenUserconfig))).toBe(false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('falls back to existing npm auth when npm_token is not stored', async () => {
    const root = tmp();
    const exec = vi.fn(() => ({ status: 0, stdout: '', stderr: '' }));

    try {
      const res = await doPublish(root, {
        exec,
        resolveNpmToken: async () => null,
      });
      expect(res.ok).toBe(true);
      const [, , opts] = exec.mock.calls[0];
      expect(opts.env).toBeUndefined();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('skips Auth lookup when NODE_AUTH_TOKEN or NPM_TOKEN is already set in env', async () => {
    const root = tmp();
    const resolveNpmToken = vi.fn(async () => 'should_not_be_used');
    const exec = vi.fn(() => ({ status: 0, stdout: '+ pkg@1.0.0\n', stderr: '' }));

    try {
      const res = await doPublish(root, {
        exec,
        resolveNpmToken,
        env: { NODE_AUTH_TOKEN: 'env_existing_token' },
      });
      expect(res.ok).toBe(true);
      expect(resolveNpmToken).not.toHaveBeenCalled();
      const [, , opts] = exec.mock.calls[0];
      expect(opts.env?.NPM_CONFIG_USERCONFIG).toBeUndefined();
      expect(opts.env?.NODE_AUTH_TOKEN).toBe('env_existing_token');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('redacts raw token from publish output and cleans up temp userconfig on non-zero exit', async () => {
    const root = tmp();
    const secret = 'npm_super_secret_leaked_in_stderr';
    let seenUserconfig = null;
    const exec = vi.fn((_cmd, _args, opts) => {
      seenUserconfig = opts?.env?.NPM_CONFIG_USERCONFIG ?? null;
      return { status: 1, stdout: '', stderr: `npm error code E401 failed with token ${secret}` };
    });

    try {
      const res = await doPublish(root, {
        exec,
        resolveNpmToken: async () => secret,
        env: {},
      });
      expect(res.ok).toBe(false);
      expect(res.output).not.toContain(secret);
      expect(res.output).toContain('[REDACTED]');
      expect(res.output).not.toContain('total-recall auth secret set npm_token');
      expect(seenUserconfig).toBeTruthy();
      expect(fs.existsSync(seenUserconfig)).toBe(false);
      expect(fs.existsSync(path.dirname(seenUserconfig))).toBe(false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it.each(['E401', 'E404'])('surfaces a clear auth hint when publish fails with %s without npm_token', async (code) => {
    const root = tmp();
    const exec = vi.fn(() => ({ status: 1, stdout: '', stderr: `npm error code ${code} Not Found` }));

    try {
      const res = await doPublish(root, {
        exec,
        resolveNpmToken: async () => null,
        env: {},
      });
      expect(res.ok).toBe(false);
      expect(res.output).toContain('total-recall auth secret set npm_token');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('readSourcePackage', () => {
  it('finds the package at the repo root', () => {
    const root = tmp();
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'pkg-a', version: '1.0.0' }));
    const found = readSourcePackage(root, 'pkg-a');
    expect(found.pkgJson.version).toBe('1.0.0');
  });

  it('finds a workspace package one level down', () => {
    const root = tmp();
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'root', version: '0.0.0' }));
    const dir = path.join(root, 'packages', 'child');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'pkg-b', version: '2.0.0' }));
    expect(readSourcePackage(root, 'pkg-b').pkgJson.version).toBe('2.0.0');
  });

  it('returns null for an unknown package and survives malformed json', () => {
    const root = tmp();
    fs.writeFileSync(path.join(root, 'package.json'), '{ not json');
    expect(readSourcePackage(root, 'nope')).toBeNull();
  });
});

describe('publishedVersion', () => {
  it('reads stdout on success', () => {
    const fake = () => ({ status: 0, stdout: '1.2.3\n', stderr: '' });
    expect(publishedVersion('x', { exec: fake })).toEqual({ ok: true, version: '1.2.3', error: null });
  });

  it('reports failure without throwing', () => {
    const fake = () => ({ status: 1, stdout: '', stderr: 'E404' });
    const r = publishedVersion('x', { exec: fake });
    expect(r.ok).toBe(false);
    expect(r.error).toContain('E404');
  });
});

describe('alreadyPublishedRefusal', () => {
  it('recognises npm refusing an existing version, and nothing else', () => {
    expect(alreadyPublishedRefusal('npm error You cannot publish over the previously published versions: 3.42.0.')).toBe(true);
    expect(alreadyPublishedRefusal('npm error code E403 forbidden')).toBe(false);
    expect(alreadyPublishedRefusal()).toBe(false);
  });
});

describe('awaitPublished', () => {
  it('waits longer than the slowest publish seen, 23 minutes', () => {
    expect(REGISTRY_WAIT.attempts * REGISTRY_WAIT.delayMs).toBeGreaterThanOrEqual(30 * 60 * 1000);
  });
  it('returns immediately when the registry already matches', async () => {
    const fake = () => ({ status: 0, stdout: '1.0.0\n', stderr: '' });
    const r = await awaitPublished('x', '1.0.0', { exec: fake, tarball: async () => true });
    expect(r.ok).toBe(true);
    expect(r.attempts).toBe(1);
  });

  it('retries until the new version appears, then succeeds', async () => {
    let n = 0;
    const fake = () => ({ status: 0, stdout: `${++n >= 3 ? '2.0.0' : '1.0.0'}\n`, stderr: '' });
    const r = await awaitPublished('x', '2.0.0', { exec: fake, attempts: 5, delayMs: 0, sleep: async () => {}, tarball: async () => true });
    expect(r.ok).toBe(true);
    expect(r.attempts).toBe(3);
  });

  it('fails loudly when the version never appears', async () => {
    const fake = () => ({ status: 0, stdout: '1.0.0\n', stderr: '' });
    const r = await awaitPublished('x', '9.9.9', { exec: fake, attempts: 3, delayMs: 0, sleep: async () => {} });
    expect(r.ok).toBe(false);
    expect(r.version).toBe('1.0.0');
  });

  it('keeps waiting while the version is listed but its tarball is not served', async () => {
    const fake = () => ({ status: 0, stdout: '2.0.0\n', stderr: '' });
    let n = 0;
    const r = await awaitPublished('x', '2.0.0', { exec: fake, attempts: 5, delayMs: 0, sleep: async () => {}, tarball: async () => ++n >= 3 });
    expect(r.ok).toBe(true);
    expect(r.attempts).toBe(3);
  });

  it('fails loudly when the tarball never appears', async () => {
    const fake = () => ({ status: 0, stdout: '2.0.0\n', stderr: '' });
    const r = await awaitPublished('x', '2.0.0', { exec: fake, attempts: 2, delayMs: 0, sleep: async () => {}, tarball: async () => false });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/tarball/);
  });
});

describe('release command results', () => {
  async function runJson(args, deps) {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const previousExit = process.exitCode;
    process.exitCode = 0;
    try {
      await run(['node', 'total-recall', 'release', ...args, '--json'], deps);
      return { report: JSON.parse(log.mock.calls[0][0]), exitCode: process.exitCode };
    } finally {
      process.exitCode = previousExit;
      log.mockRestore();
    }
  }

  it('verifies the requested version on the registry even after latest advances', async () => {
    const pkg = '@gregiteen/ssss-cli';
    const root = fakeRepo({ deps: { [pkg]: '2.0.0' }, installed: '2.0.0' });
    try {
      const exec = vi.fn((_bin, args) => ({ status: 0, stdout: args.includes(`${pkg}@1.0.0`) ? '1.0.0' : '2.0.0' }));
      const tarball = vi.fn(async () => true);
      const { report, exitCode } = await runJson(['verify', pkg, '--version', '1.0.0', '--root', root], { exec, tarball });
      expect(report.packages[pkg].registry).toMatchObject({ ok: true, version: '1.0.0' });
      expect(tarball).toHaveBeenCalledWith(pkg, '1.0.0', expect.any(Object));
      expect(report.packages[pkg].consumers).toMatchObject({ consumers: 1, failing: 1 });
      expect(report.error).toContain('consumers not satisfied');
      expect(exitCode).toBe(1);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it.each([false, true])('includes the shared brain and required defaults in propagation (apply=%s)', async apply => {
    const updateAllBrains = vi.fn(async () => ({ failed: 0 }));
    const { report, exitCode } = await runJson(['propagate', ...(apply ? ['--apply'] : [])], { updateAllBrains });
    expect(updateAllBrains).toHaveBeenCalledWith(expect.objectContaining({
      dryRun: !apply, ensureDefaults: true, brainDir: expect.any(String),
    }));
    expect(report.ok).toBe(true);
    expect(exitCode).toBe(0);
  });

  it('rejects a JSON propagation failure with a nonzero exit status', async () => {
    const { report, exitCode } = await runJson(['propagate', '--apply'], {
      updateAllBrains: async () => ({ failed: 1, results: [{ status: 'failed' }] }),
    });
    expect(report.ok).toBe(false);
    expect(exitCode).toBe(1);
  });

  it('requires consumer coverage and a healthy version check after combined propagation', async () => {
    const pkg = 'total-recall-brain';
    const root = fakeRepo({ deps: { [pkg]: '1.0.0' } });
    try {
      fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({
        name: pkg, version: '1.0.0', private: true, dependencies: { [pkg]: '1.0.0' },
      }));
      const deps = {
        exec: () => ({ status: 0, stdout: '1.0.0' }),
        tarball: async () => true,
        updateAllBrains: vi.fn(async () => ({ failed: 0 })),
        runningServerStatus: async () => ({ status: 'stale', reason: 'Server serves an earlier version' }),
      };
      const args = ['all', pkg, '--apply', '--root', root];
      const empty = await runJson(args, { ...deps, scanRoots: [] });
      expect(empty.report.error).toContain('found 0 consumers');
      expect(empty.exitCode).toBe(1);
      const stale = await runJson(args, { ...deps, scanRoots: [root] });
      expect(stale.report.steps[0]).toMatchObject({ step: 'propagate' });
      expect(deps.updateAllBrains).toHaveBeenCalledWith(expect.objectContaining({ ensureDefaults: true, dryRun: false, brainDir: expect.any(String) }));
      expect(stale.report.packages[pkg].registry.ok).toBe(true);
      expect(stale.report.packages[pkg].running_server.status).toBe('stale');
      expect(stale.exitCode).toBe(1);
      const current = await runJson(args, { ...deps, scanRoots: [root], runningServerStatus: async () => ({ status: 'current' }) });
      expect(current.report.ok).toBe(true);
      expect(current.exitCode).toBe(0);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('tarballServed', () => {
  const listed = () => ({ status: 0, stdout: 'https://example.test/x-1.0.0.tgz\n', stderr: '' });

  it('asks the registry for the URL and checks the file itself', async () => {
    const seen = [];
    const ok = await tarballServed('x', '1.0.0', { exec: listed, fetchImpl: async (url, init) => { seen.push([url, init.method]); return { ok: true }; } });
    expect(ok).toBe(true);
    expect(seen).toEqual([['https://example.test/x-1.0.0.tgz', 'HEAD']]);
  });

  it('is false on a 404, a network failure or an unlisted version', async () => {
    expect(await tarballServed('x', '1.0.0', { exec: listed, fetchImpl: async () => ({ ok: false }) })).toBe(false);
    expect(await tarballServed('x', '1.0.0', { exec: listed, fetchImpl: async () => { throw new Error('offline'); } })).toBe(false);
    expect(await tarballServed('x', '1.0.0', { exec: () => ({ status: 1, stdout: '' }), fetchImpl: async () => ({ ok: true }) })).toBe(false);
  });
});

describe('consumerState', () => {
  it('is satisfied when a plain version spec matches the install', () => {
    const root = fakeRepo({ deps: { '@gregiteen/ssss-cli': '0.14.4' }, installed: '0.14.4' });
    const s = consumerState(root, '@gregiteen/ssss-cli');
    expect(s.want).toBe('0.14.4');
    expect(s.satisfied).toBe(true);
  });

  it('reports a mismatch when the install lags the pin', () => {
    const root = fakeRepo({ deps: { '@gregiteen/ssss-cli': '0.14.4' }, installed: '0.14.3' });
    const s = consumerState(root, '@gregiteen/ssss-cli');
    expect(s.satisfied).toBe(false);
    expect(s.reason).toBe('installed-mismatch');
  });

  it('reports not-installed when an installed tree lacks the package', () => {
    const root = fakeRepo({ deps: { '@gregiteen/ssss-cli': '0.14.4' }, nodeModules: true });
    const s = consumerState(root, '@gregiteen/ssss-cli');
    expect(s.satisfied).toBe(false);
    expect(s.reason).toBe('not-installed');
  });

  it('verifies a checkout with no installed tree by its pin, as update leaves it', () => {
    // update --all-brains updates only the pin of a checkout with no node_modules.
    const root = fakeRepo({ deps: { '@gregiteen/ssss-cli': '0.14.4' } });
    const s = consumerState(root, '@gregiteen/ssss-cli', '0.14.4');
    expect(s.satisfied).toBe(true);
    expect(s.reason).toBe('pin-only');
    expect(s.pinOnly).toBe(true);
  });

  it('fails a checkout with no installed tree whose pin lags the version named', () => {
    const root = fakeRepo({ deps: { '@gregiteen/ssss-cli': '0.14.3' } });
    const s = consumerState(root, '@gregiteen/ssss-cli', '0.14.4');
    expect(s.satisfied).toBe(false);
    expect(s.reason).toBe('pin-behind-not-installed');
  });

  it('resolves an npm: alias pin', () => {
    // An npm: alias installs under the alias dir, which is what .bin shims run.
    const root = fakeRepo({ deps: { '@ssss/cli': 'npm:@gregiteen/ssss-cli@0.14.4' }, aliasInstalled: '0.14.4' });
    const s = consumerState(root, '@ssss/cli');
    expect(s.want).toBe('0.14.4');
    expect(s.installed).toBe('0.14.4');
    expect(s.satisfied).toBe(true);
  });

  it('treats a caret range as satisfied by the expected release version', () => {
    const root = fakeRepo({ deps: { 'pkg-r': '^1.0.0' }, installed: null });
    const dir = path.join(root, 'node_modules', 'pkg-r');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'pkg-r', version: '1.2.0' }));
    const s = consumerState(root, 'pkg-r', '1.2.0');
    expect(s.range).toBe(true);
    expect(s.satisfied).toBe(true);
  });

  it('counts a consumer as current when it runs the version named, whatever its pin says', () => {
    // `update` installs plugin copies with --no-save, so their pin stays behind on purpose.
    const root = fakeRepo({ deps: { '@gregiteen/ssss-cli': '0.14.3' }, installed: '0.14.4' });
    const s = consumerState(root, '@gregiteen/ssss-cli', '0.14.4');
    expect(s.satisfied).toBe(true);
    expect(s.reason).toBe('ok');
    expect(s.pinBehind).toBe(true);
  });

  it('never passes a consumer whose pin and install both lag the version named', () => {
    const root = fakeRepo({ deps: { '@gregiteen/ssss-cli': '0.14.3' }, installed: '0.14.3' });
    const s = consumerState(root, '@gregiteen/ssss-cli', '0.14.4');
    expect(s.satisfied).toBe(false);
    expect(s.reason).toBe('installed-mismatch');
  });

  it('fails a consumer whose pin is current but whose install is not', () => {
    const root = fakeRepo({ deps: { '@gregiteen/ssss-cli': '0.14.4' }, installed: '0.14.3' });
    const s = consumerState(root, '@gregiteen/ssss-cli', '0.14.4');
    expect(s.satisfied).toBe(false);
    expect(s.pinBehind).toBe(false);
  });

  it('does not call an absent dev dependency stale: the checkout runs under the shared install', () => {
    const root = fakeRepo({ devDeps: { '@gregiteen/ssss-cli': '0.14.4' } });
    const s = consumerState(root, '@gregiteen/ssss-cli', '0.14.4');
    expect(s.satisfied).toBe(true);
    expect(s.reason).toBe('dev-not-installed');
    expect(s.devNotInstalled).toBe(true);
  });

  it('still fails a dev dependency that is installed at an old version', () => {
    const root = fakeRepo({ devDeps: { '@gregiteen/ssss-cli': '0.14.4' }, installed: '0.14.3' });
    const s = consumerState(root, '@gregiteen/ssss-cli', '0.14.4');
    expect(s.satisfied).toBe(false);
    expect(s.reason).toBe('installed-mismatch');
  });

  it('reads an npm: alias against the version named too', () => {
    const root = fakeRepo({ deps: { '@ssss/cli': 'npm:@gregiteen/ssss-cli@0.10.3' }, aliasInstalled: '0.14.4' });
    expect(consumerState(root, '@ssss/cli', '0.14.4').satisfied).toBe(true);
    expect(consumerState(root, '@ssss/cli', '0.15.0').satisfied).toBe(false);
  });

  it('marks a repo that does not declare the package as not-declared', () => {
    const root = fakeRepo({ deps: {} });
    expect(consumerState(root, '@gregiteen/ssss-cli').reason).toBe('not-declared');
  });
});

describe('verifyRunningServer', () => {
  const answering = (row) => async () => row;
  it('fails a server older than the release, which installs alone cannot show', async () => {
    const result = await verifyRunningServer('total-recall-brain', '3.43.2', { check: answering({ status: 'stale', running: '3.43.0', latest: '3.43.2', reason: 'old' }) });
    expect(result).toMatchObject({ checked: true, ok: false });
  });
  it('fails a server that should be running and is not', async () => {
    expect((await verifyRunningServer('total-recall-brain', '3.43.2', { check: answering({ status: 'down', reason: 'x' }) })).ok).toBe(false);
  });
  it('accepts a current server, a newer build, a host with none and an unreadable one', async () => {
    for (const status of ['current', 'ahead', 'none', 'unknown']) {
      expect((await verifyRunningServer('total-recall-brain', '3.43.2', { check: answering({ status }) })).ok).toBe(true);
    }
  });
  it('asks nothing for another package or an explicit root', async () => {
    const check = () => { throw new Error('unexpected'); };
    expect(await verifyRunningServer('@gregiteen/ssss-cli', '1.0.0', { check })).toEqual({ checked: false, ok: true });
    expect(await verifyRunningServer('total-recall-brain', '1.0.0', { check, explicitRoot: true })).toEqual({ checked: false, ok: true });
  });
});

describe('verifyConsumers', () => {
  it('finds a consumer nested under a scanned root and reads the version it resolves', () => {
    const outer = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-release-nested-'));
    try {
      const pkgDir = path.join(outer, 'node_modules', 'total-recall-brain');
      fs.mkdirSync(pkgDir, { recursive: true });
      fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({ name: 'total-recall-brain', version: '9.9.9' }));
      const nested = path.join(outer, 'apps', 'worker');
      fs.mkdirSync(nested, { recursive: true });
      fs.writeFileSync(path.join(nested, 'package.json'), JSON.stringify({ name: 'worker', dependencies: { 'total-recall-brain': '9.9.9' } }));
      const r = verifyConsumers('total-recall-brain', '9.9.9', { scanRoots: [outer] });
      expect(r.consumers).toBe(1);
      expect(r.failing).toBe(0);
    } finally {
      fs.rmSync(outer, { recursive: true, force: true });
    }
  });

  it('counts only repos that declare the package, and lists failures', () => {
    const good = fakeRepo({ deps: { '@gregiteen/ssss-cli': '0.14.4' }, installed: '0.14.4' });
    const bad = fakeRepo({ deps: { '@gregiteen/ssss-cli': '0.14.4' }, installed: '0.14.3' });
    const unrelated = fakeRepo({ deps: {} });
    const r = verifyConsumers('@gregiteen/ssss-cli', '0.14.4', { roots: [good, bad, unrelated] });
    expect(r.consumers).toBe(2);
    expect(r.failing).toBe(1);
    expect(r.failures[0].root).toBe(bad);
  });

  it('reports a lagging pin without failing, and a lagging install as a failure', () => {
    const copy = fakeRepo({ deps: { '@gregiteen/ssss-cli': '0.14.3' }, installed: '0.14.4' });
    const stale = fakeRepo({ deps: { '@gregiteen/ssss-cli': '0.14.3' }, installed: '0.14.3' });
    const r = verifyConsumers('@gregiteen/ssss-cli', '0.14.4', { roots: [copy, stale] });
    expect(r.failing).toBe(1);
    expect(r.failures[0].root).toBe(stale);
    expect(r.pin_behind).toEqual([{ root: copy, declared: '0.14.3', installed: '0.14.4' }]);
  });

  it('reports absent dev dependencies without failing, and an absent runtime one as a failure', () => {
    const idle = fakeRepo({ devDeps: { '@gregiteen/ssss-cli': '0.14.4' } });
    const broken = fakeRepo({ deps: { '@gregiteen/ssss-cli': '0.14.4' }, nodeModules: true });
    const r = verifyConsumers('@gregiteen/ssss-cli', '0.14.4', { roots: [idle, broken] });
    expect(r.failing).toBe(1);
    expect(r.failures[0].root).toBe(broken);
    expect(r.dev_not_installed).toEqual([idle]);
  });

  it('lists pin-only checkouts without failing them', () => {
    const pinned = fakeRepo({ deps: { '@gregiteen/ssss-cli': '0.14.4' } });
    const lagging = fakeRepo({ deps: { '@gregiteen/ssss-cli': '0.14.3' } });
    const r = verifyConsumers('@gregiteen/ssss-cli', '0.14.4', { roots: [pinned, lagging] });
    expect(r.failing).toBe(1);
    expect(r.failures[0]).toMatchObject({ root: lagging, reason: 'pin-behind-not-installed' });
    expect(r.pin_only).toEqual([pinned]);
  });

  it('passes when every declaring consumer is satisfied', () => {
    const a = fakeRepo({ deps: { '@gregiteen/ssss-cli': '0.14.4' }, installed: '0.14.4' });
    const r = verifyConsumers('@gregiteen/ssss-cli', '0.14.4', { roots: [a] });
    expect(r.failing).toBe(0);
  });
});

describe('defaultResolveNpmToken', () => {
  it('passes a non-empty brainDir string to loadSecrets and resolves npm_token', async () => {
    const loadSecrets = vi.fn(async (dir) => {
      expect(typeof dir).toBe('string');
      expect(dir.length).toBeGreaterThan(0);
      return { npm_token: { value: 'npm_secret_123' } };
    });

    const token = await defaultResolveNpmToken({ loadSecrets });
    expect(loadSecrets).toHaveBeenCalledTimes(1);
    expect(token).toBe('npm_secret_123');
  });

  it('resolves NPM_TOKEN string fallback', async () => {
    const loadSecrets = vi.fn(async () => ({ NPM_TOKEN: 'npm_upper_456' }));
    const token = await defaultResolveNpmToken({ loadSecrets, brainDir: '/tmp/custom-brain' });
    expect(loadSecrets).toHaveBeenCalledWith('/tmp/custom-brain');
    expect(token).toBe('npm_upper_456');
  });
});

describe('npm staged-publish auto approve', () => {
  it('matches the RFC 6238 TOTP vector', async () => {
    const { totpCode } = await import('./release.mjs');
    expect(totpCode('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ', 59000)).toBe('287082');
  });

  it('approves a staged publish with the TOTP code from Auth', async () => {
    const { doPublish } = await import('./release.mjs');
    const calls = [];
    const exec = (cmd, args) => {
      calls.push([cmd, ...args].join(' '));
      if (args[0] === 'publish') return { status: 0, stdout: '+ total-recall-brain@9.9.9 (staged with id stg-123)\n', stderr: '' };
      return { status: 0, stdout: 'Staged package stg-123 approved and published successfully.', stderr: '' };
    };
    const result = await doPublish(process.cwd(), {
      exec, env: { PATH: process.env.PATH }, resolveNpmToken: async () => 'npm_test_token',
      resolveNpmTotp: async () => 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ',
    });
    expect(result.ok).toBe(true);
    expect(calls.some(c => c.startsWith('npm stage approve stg-123 --otp '))).toBe(true);
    expect(result.output).toContain('staged with id stg-123');
  });
});
