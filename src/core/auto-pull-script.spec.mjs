import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../scripts/auto-pull.sh');

const git = (cwd, ...args) =>
  execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' },
  });

function runScript(env) {
  return new Promise((resolve) => {
    const child = spawn('bash', [SCRIPT], { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    child.on('close', (code) => resolve({ code, out }));
  });
}

describe('auto-pull.sh clean-checkout check', () => {
  let tmp;
  let server;
  let port;

  beforeEach(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-autopull-'));
    const origin = path.join(tmp, 'origin.git');
    const seed = path.join(tmp, 'seed');
    const nested = path.join(seed, 'catalog');
    git(tmp, 'init', '-q', '--bare', '-b', 'main', origin);
    fs.mkdirSync(nested, { recursive: true });
    git(nested, 'init', '-q', '-b', 'main');
    fs.writeFileSync(path.join(nested, 'a.txt'), 'one\n');
    git(nested, 'add', '.');
    git(nested, 'commit', '-q', '-m', 'one');
    git(seed, 'init', '-q', '-b', 'main');
    fs.writeFileSync(path.join(seed, 'package.json'), JSON.stringify({ name: 'fixture', version: '9.9.9' }));
    git(seed, 'add', 'package.json', 'catalog'); // records catalog as a gitlink
    git(seed, 'commit', '-q', '-m', 'seed');
    git(seed, 'remote', 'add', 'origin', origin);
    git(seed, 'push', '-q', 'origin', 'main');
    // The embedded repository moves on by itself.
    fs.writeFileSync(path.join(nested, 'a.txt'), 'two\n');
    git(nested, 'commit', '-q', '-am', 'two');

    // A brain already serving the checked-out version, so the script stops at "up to date".
    server = http.createServer((_req, res) => res.end(JSON.stringify({ version: '9.9.9' })));
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    port = server.address().port;
  });

  afterEach(async () => {
    await new Promise((r) => server.close(r));
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const env = () => ({
    HOME: path.join(tmp, 'home'),
    TR_REPO_DIR: path.join(tmp, 'seed'),
    TR_PORT: String(port),
    TR_ENV_FILE: path.join(tmp, 'no-env-file'),
    TR_AUTOPULL_NO_BUILD: '1',
  });

  it('is not blocked by an embedded repository that moved on its own', async () => {
    expect(git(path.join(tmp, 'seed'), 'status', '--porcelain')).toContain('catalog');
    const { code, out } = await runScript(env());
    expect(out).not.toContain('Uncommitted changes');
    expect(out).toContain('Up to date and serving 9.9.9');
    expect(code).toBe(0);
  });

  it('defers even a code-only update on a persisted memory-only host', async () => {
    const seed = path.join(tmp, 'seed');
    const before = git(seed, 'rev-parse', 'HEAD').trim();
    const publisher = path.join(tmp, 'publisher');
    git(tmp, 'clone', '-q', path.join(tmp, 'origin.git'), publisher);
    fs.writeFileSync(path.join(publisher, 'code.mjs'), 'export const version = 2;');
    git(publisher, 'add', 'code.mjs');
    git(publisher, 'commit', '-q', '-m', 'code-only change');
    git(publisher, 'push', '-q', 'origin', 'main');
    const config = path.join(tmp,'home','.agent','skills','total-recall','config');
    fs.mkdirSync(config,{recursive:true});
    fs.writeFileSync(path.join(config,'daemon-mode'),'memory-only');
    const result = await runScript({...env(),AGENT_DIR:path.join(tmp,'home','.agent'),TR_DAEMON_MODE:'full'});
    expect(result.code).toBe(0);
    expect(result.out).toContain('memory-only daemon restriction requires an explicitly managed release');
    expect(result.out).not.toContain('Stopping existing processes');
    expect(git(seed,'rev-parse','HEAD').trim()).toBe(before);
    expect(fs.existsSync(path.join(seed,'code.mjs'))).toBe(false);
  });
  it('refuses automatic updates when the configured daemon mode is invalid', async () => {
    const config = path.join(tmp,'home','.agent','skills','total-recall','config');
    fs.mkdirSync(config,{recursive:true});
    fs.writeFileSync(path.join(config,'daemon-mode'),'unknown');
    const result = await runScript({...env(),AGENT_DIR:path.join(tmp,'home','.agent')});
    expect(result.code).toBe(1);
    expect(result.out).toContain('restart configuration could not be verified');
    expect(result.out).not.toContain('Stopping existing processes');
  });
  it('does not fast-forward a dependency-changing update when disk capacity is insufficient', async () => {
    const seed = path.join(tmp, 'seed');
    const before = git(seed, 'rev-parse', 'HEAD').trim();
    const publisher = path.join(tmp, 'publisher');
    git(tmp, 'clone', '-q', path.join(tmp, 'origin.git'), publisher);
    fs.writeFileSync(path.join(publisher, 'package.json'), JSON.stringify({ name: 'fixture', version: '9.9.10' }));
    git(publisher, 'commit', '-q', '-am', 'dependency change');
    git(publisher, 'push', '-q', 'origin', 'main');
    const preload = path.join(tmp, 'low-disk.mjs');
    fs.writeFileSync(preload, "import fs from 'node:fs'; fs.statfsSync = () => ({ bavail: 1, bsize: 4096 });");
    const result = await runScript({ ...env(), NODE_OPTIONS: '--import=' + pathToFileURL(preload).href });
    expect(result.code).toBe(1);
    expect(result.out).toContain('Update deferred before fast-forward');
    expect(git(seed, 'rev-parse', 'HEAD').trim()).toBe(before);
    expect(JSON.parse(fs.readFileSync(path.join(seed, 'package.json'), 'utf8')).version).toBe('9.9.9');
  });

  it('preserves HEAD and the old dependency tree when a candidate cannot be staged', async () => {
    const seed = path.join(tmp, 'seed');
    const before = git(seed, 'rev-parse', 'HEAD').trim();
    const publisher = path.join(tmp, 'publisher');
    git(tmp, 'clone', '-q', path.join(tmp, 'origin.git'), publisher);
    fs.writeFileSync(path.join(publisher, 'package.json'), JSON.stringify({ name: 'fixture', version: '9.9.10', scripts: { postinstall: 'exit 17' } }));
    fs.writeFileSync(path.join(publisher, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages: { '': { name: 'fixture', version: '9.9.10' } } }));
    git(publisher, 'add', 'package.json', 'package-lock.json');
    git(publisher, 'commit', '-q', '-m', 'unsupported lifecycle');
    git(publisher, 'push', '-q', 'origin', 'main');
    fs.mkdirSync(path.join(seed, 'node_modules'));
    fs.writeFileSync(path.join(seed, 'node_modules', 'old-tree'), 'original');
    const preload = path.join(tmp, 'space-fixture.mjs');
    fs.writeFileSync(preload, "import fs from 'node:fs'; fs.statfsSync = () => ({ bavail: 20000000, bsize: 4096 });");
    const result = await runScript({ ...env(), NODE_OPTIONS: '--import=' + pathToFileURL(preload).href });
    expect(result.code).toBe(1);
    expect(result.out).toContain('Staged dependency update failed; not restarting');
    expect(git(seed, 'rev-parse', 'HEAD').trim()).toBe(before);
    expect(fs.readFileSync(path.join(seed, 'node_modules', 'old-tree'), 'utf8')).toBe('original');
  });
  it('still refuses to update over real uncommitted work', async () => {
    fs.writeFileSync(path.join(tmp, 'seed', 'package.json'), JSON.stringify({ name: 'fixture', version: '9.9.10' }));
    const { code, out } = await runScript(env());
    expect(out).toContain('Uncommitted changes to tracked files — not updating: package.json');
    expect(code).toBe(0);
  });
});

// deps_current decides between a restart and a full `npm ci`, which deletes node_modules
// (every total-recall command fails meanwhile, and under a Time Machine snapshot every
// rewrite stays on disk). Run the script's own function against a fixture tree.
describe('auto-pull.sh deps_current', () => {
  let repo;
  const body = fs.readFileSync(SCRIPT, 'utf8');
  const fn = name => body.match(new RegExp(`^${name}\\(\\) \\{[\\s\\S]*?^\\}`, 'm'))[0];
  const lock = { lockfileVersion: 3, packages: { '': { name: 'fixture' }, 'node_modules/a': { version: '1.0.0' }, 'node_modules/b-darwin': { version: '2.0.0', optional: true } } };
  const write = (file, data) => fs.writeFileSync(path.join(repo, file), typeof data === 'string' ? data : JSON.stringify(data));
  const current = () => execFileSync('bash', ['-c', `${fn('lock_hash')}\n${fn('deps_current')}\ndeps_current && echo current || echo stale`], {
    encoding: 'utf8', env: { ...process.env, REPO_DIR: repo, NODE_BIN: process.execPath, LOCK_STAMP: path.join(repo, 'node_modules', '.stamp') },
  }).trim();

  beforeEach(() => {
    repo = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-autopull-deps-'));
    fs.mkdirSync(path.join(repo, 'node_modules'));
    write('package-lock.json', lock);
  });
  afterEach(() => fs.rmSync(repo, { recursive: true, force: true }));

  // What is on disk decides, read from each package's own package.json (TREE-RECORD-01).
  const installed = (name, version) => {
    fs.mkdirSync(path.join(repo, 'node_modules', name), { recursive: true });
    write(`node_modules/${name}/package.json`, { name, version });
  };

  it('trusts a complete tree another installer left without a stamp, and stamps it', () => {
    installed('a', '1.0.0');
    expect(current()).toBe('current');
    expect(fs.existsSync(path.join(repo, 'node_modules', '.stamp'))).toBe(true);
    expect(current()).toBe('current');
  });

  it('rejects a damaged tree even if the previous lock stamp still matches', () => {
    installed('a', '1.0.0');
    expect(current()).toBe('current');
    installed('a', '0.9.0');
    expect(current()).toBe('stale');
  });

  it('reinstalls when an installed version differs from the lockfile', () => {
    installed('a', '0.9.0');
    expect(current()).toBe('stale');
  });

  it('never trusts npm\'s tree record over the packages on disk (2026-11-12)', () => {
    // `npm install --package-lock-only` rewrote the record to the locked version; disk kept the old one.
    write('node_modules/.package-lock.json', { packages: { 'node_modules/a': { version: '1.0.0' } } });
    installed('a', '0.9.0');
    expect(current()).toBe('stale');
  });

  it('reinstalls when a locked package is missing from disk', () => {
    write('node_modules/.package-lock.json', { packages: { 'node_modules/a': { version: '1.0.0' } } });
    expect(current()).toBe('stale');
  });

  it('reinstalls when the stamp names another lockfile', () => {
    installed('a', '1.0.0');
    write('node_modules/.stamp', 'other');
    expect(current()).toBe('stale');
  });
});
