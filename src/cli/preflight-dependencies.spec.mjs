// @vitest-environment node
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { SKILLS, noteCaller, markSessionAckPending, lastSessionAck, lastCapsuleDelivery, touchProjectDocs } from '../core/preflight-receipt.mjs';

const BIN = fileURLToPath(new URL('../../bin/total-recall.mjs', import.meta.url));
describe('preflight dependency restoration through the real CLI', () => {
  let fixture, home, repo, env;
  const write = (name, value) => fs.writeFileSync(path.join(repo, name), value);
  const calls = () => {
    try { return fs.readFileSync(path.join(repo, 'install-calls.jsonl'), 'utf8').trim().split('\n').map(JSON.parse); }
    catch { return []; }
  };
  const ack = (actions = 'edit', { json = true, cwd = repo, extra = [] } = {}) => spawnSync(process.execPath, [BIN, 'tr-preflight', '--ack', '--task', 'dependency fixture', '--action', actions, ...(json ? ['--json'] : []), ...extra], { cwd, env, encoding: 'utf8', timeout: 15000 });
  const parsed = result => {
    expect(result.error).toBeUndefined();
    return JSON.parse(result.stdout.trim().split('\n').pop());
  };
  beforeEach(() => {
    fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-pf-dependencies-'));
    home = path.join(fixture, 'home');
    repo = path.join(fixture, 'repo');
    const bin = path.join(fixture, 'bin');
    for (const dir of [home, repo, bin, path.join(fixture, 'tmp')]) fs.mkdirSync(dir);
    fs.mkdirSync(path.join(home, '.agent', 'skills', 'total-recall', 'memory-vault'), { recursive: true });
    fs.mkdirSync(path.join(repo, '.agent', 'skills', 'total-recall', 'memory-vault'), { recursive: true });
    for (const rel of SKILLS) {
      const target = path.join(repo, rel);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, '# Fixture skill\n');
    }
    write('package.json', JSON.stringify({ name: 'dependency-fixture', version: '1.0.0' }));
    write('package-lock.json', '{"lockfileVersion":3}');
    fs.symlinkSync(process.execPath, path.join(bin, 'node'));
    fs.writeFileSync(path.join(bin, 'npm'), `#!/usr/bin/env node
import fs from 'node:fs';
fs.appendFileSync('install-calls.jsonl', JSON.stringify({ cwd: process.cwd(), args: process.argv.slice(2) }) + '\\n');
console.log('fixture installer output');
if (fs.existsSync('fail-install')) process.exitCode = 6;
else fs.mkdirSync('node_modules', { recursive: true });
`, { mode: 0o700 });
    // Simulate capacity only for this disposable repository. Production still
    // reads the actual volume and refuses maintenance below its threshold.
    const diskFixture = path.join(fixture, 'disk-fixture.mjs');
    fs.writeFileSync(diskFixture, `import fs from 'node:fs';
const original = fs.statfsSync;
fs.statfsSync = function (target, ...args) {
  if (fs.realpathSync(target) === ${JSON.stringify(fs.realpathSync(repo))}) {
    return { bavail: fs.existsSync(${JSON.stringify(path.join(repo, 'low-disk'))}) ? 1 : 20000000, bsize: 4096 };
  }
  return original.call(this, target, ...args);
};
`);
    env = { ...process.env, NODE_OPTIONS: ((process.env.NODE_OPTIONS || '') + ' --import=' + pathToFileURL(diskFixture).href).trim(), HOME: home, AGENT_DIR: path.join(repo, '.agent'), _TR_TEST_AGENT_DIR: '', TR_META_HARNESS_RUN: '', TR_PREFLIGHT_MAX_AGE_MIN: '30', PATH: `${bin}${path.delimiter}${process.env.PATH}`, TMPDIR: path.join(fixture, 'tmp') };
  });
  afterEach(() => fs.rmSync(fixture, { recursive: true, force: true }));

  it.each(['edit', 'test', 'read, edit,test'])('restores dependencies for %s at the resolved project root', actions => {
    const nested = path.join(repo, 'nested');
    fs.mkdirSync(nested);
    const result = ack(actions, { cwd: nested });
    expect(result.status, result.stderr).toBe(0);
    expect(parsed(result)).toMatchObject({ ok: true, dependencies: { ok: true, status: 'installed', root: fs.realpathSync(repo) } });
    expect(calls()).toEqual([{ cwd: fs.realpathSync(repo), args: ['ci'] }]);
    expect(fs.existsSync(path.join(repo, 'node_modules/.total-recall-install.json'))).toBe(true);
  });
  it('refuses automatic restoration under disk pressure without touching existing dependencies', () => {
    expect(parsed(ack())).toMatchObject({ ok: true, dependencies: { status: 'installed' } });
    write('low-disk', '');
    write('package-lock.json', 'changed');
    const result = ack();
    expect(result.status).toBe(1);
    expect(parsed(result)).toMatchObject({ ok: false, dependencies: { status: 'failed', trigger: 'disk-pressure' } });
    expect(calls()).toHaveLength(1);
    expect(fs.existsSync(path.join(repo, 'node_modules/.total-recall-install.json'))).toBe(true);
  });

  it('does not install for read-only work or a similar action name', () => {
    for (const actions of ['read', 'build', 'editing']) {
      const result = ack(actions);
      expect(result.status, result.stderr).toBe(0);
      expect(parsed(result)).toMatchObject({ ok: true, dependencies: null });
    }
    expect(calls()).toEqual([]);
  });
  it.each(['0','-1','1.5','3600001','NaN'])('rejects invalid dependency inactivity budget %s before installation', value => {
    const result = ack('edit', {extra:['--dependency-idle-timeout-ms',value]});
    expect(result.status).toBe(1);
    expect(parsed(result)).toMatchObject({ok:false,problems:[expect.stringContaining('--dependency-idle-timeout-ms')]});
    expect(calls()).toEqual([]);
  });
  it('requires a value and an edit/test action for the dependency inactivity option', () => {
    for (const [action,extra] of [['edit',['--dependency-idle-timeout-ms']],['read',['--dependency-idle-timeout-ms','1000']]]) {
      const result=ack(action,{extra});
      expect(result.status).toBe(1);
      expect(parsed(result)).toMatchObject({ok:false});
    }
    expect(calls()).toEqual([]);
  });
  it('accepts a configured inactivity budget through the real CLI', () => {
    const result=ack('edit',{extra:['--dependency-idle-timeout-ms','1800000']});
    expect(result.status,result.stderr).toBe(0);
    expect(parsed(result)).toMatchObject({ok:true,dependencies:{status:'installed'}});
  });
  it('reports the no-lockfile skip in preflight output', () => {
    fs.rmSync(path.join(repo, 'package-lock.json'));
    expect(parsed(ack())).toMatchObject({ ok: true, dependencies: { status: 'skipped', trigger: 'no-lockfile' } });
    expect(calls()).toEqual([]);
  });
  it('rechecks dependencies even when the capsule is unchanged, then restores a removed install', () => {
    const root = fs.realpathSync(repo);
    const forSession = () => {
      const now = Date.now();
      markSessionAckPending(root, 'dependency-session', { home, now });
      noteCaller(root, 'dependency-session', 'ack', ['--task', 'dependency fixture', '--action', 'edit', '--json'], { home, now });
      return parsed(ack());
    };
    expect(forSession()).toMatchObject({ ok: true, unchanged: false, dependencies: { status: 'installed' } });
    expect(forSession()).toMatchObject({ ok: true, unchanged: true, dependencies: { status: 'current' } });
    fs.rmSync(path.join(repo, 'node_modules'), { recursive: true });
    expect(forSession()).toMatchObject({ ok: true, unchanged: true, dependencies: { status: 'installed', trigger: 'missing' } });
    expect(calls()).toHaveLength(2);
  });
  it('does not give a failed session standing or cache its capsule, and can recover on retry', () => {
    const root = fs.realpathSync(repo), session = 'failed-ack';
    const gate = call => spawnSync(process.execPath, [BIN, 'preflight', 'gate'], {
      cwd: repo, env, input: JSON.stringify({ cwd: repo, session_id: session, ...call }), encoding: 'utf8',
    });
    const admit = () => gate({ tool: 'shell', command: 'total-recall tr-preflight --ack --task "dependency fixture" --action edit --json' });
    const work = () => gate({ tool: 'write', path: 'a' });
    // A shared receipt exists before the session tries to acknowledge.
    expect(parsed(ack('read')).ok).toBe(true);
    expect(admit().status).toBe(0);
    expect(work().status).toBe(2);
    write('fail-install', '');
    expect(parsed(ack())).toMatchObject({ ok: false, dependencies: { exitCode: 6 } });
    expect(lastSessionAck(session, { home })).toMatchObject({ voided: 'ack-pending' });
    expect(lastCapsuleDelivery(root, session, { home })).toBeNull();
    expect(work().status).toBe(2);
    fs.rmSync(path.join(repo, 'fail-install'));
    expect(admit().status).toBe(0);
    expect(parsed(ack())).toMatchObject({ ok: true, unchanged: false });
    touchProjectDocs(root, session, { home });
    expect(work().status).toBe(0);
  });

  it('does not give either overlapping identical caller standing, but binds distinct invocations', () => {
    const root = fs.realpathSync(repo);
    const gate = (session, call) => spawnSync(process.execPath, [BIN, 'preflight', 'gate'], {
      cwd: repo, env, input: JSON.stringify({ cwd: repo, session_id: session, ...call }), encoding: 'utf8',
    });
    const admit = (session, action) => gate(session, { tool: 'shell', command: 'total-recall tr-preflight --ack --task "dependency fixture" --action ' + action + ' --json' });
    const work = session => gate(session, { tool: 'write', path: 'a' });
    expect(admit('first', 'read').status).toBe(0);
    expect(admit('second', 'read').status).toBe(0);
    expect(parsed(ack('read')).ok).toBe(true);
    expect(parsed(ack('read')).ok).toBe(true);
    expect(work('first').status).toBe(2);
    expect(work('second').status).toBe(2);
    expect(admit('third', 'test').status).toBe(0);
    expect(admit('fourth', 'edit').status).toBe(0);
    expect(parsed(ack('edit')).ok).toBe(true);
    touchProjectDocs(root, 'fourth', { home });
    expect(work('fourth').status).toBe(0);
    expect(work('third').status).toBe(2);
    expect(parsed(ack('test')).ok).toBe(true);
    touchProjectDocs(root, 'third', { home });
    expect(work('third').status).toBe(0);
  });

  it('invalidates the original session on a rule edit even after another session acknowledges, not on unrelated facts', () => {
    const root = fs.realpathSync(repo);
    const gate = (session, call) => spawnSync(process.execPath, [BIN, 'preflight', 'gate'], {
      cwd: repo, env, input: JSON.stringify({ cwd: repo, session_id: session, ...call }), encoding: 'utf8',
    });
    const acknowledge = session => {
      expect(gate(session, { tool: 'shell', command: 'total-recall tr-preflight --ack --task "dependency fixture" --action read --json' }).status).toBe(0);
      const result = ack('read');
      expect(result.status, result.stderr).toBe(0);
      touchProjectDocs(root, session, { home });
      return parsed(result);
    };
    const work = session => gate(session, { tool: 'write', path: 'a' });
    const rules = path.join(root, '.agent/skills/total-recall/rules');
    fs.mkdirSync(rules, { recursive: true });
    const file = path.join(rules, 'invariants.md');
    fs.writeFileSync(file, 'Initial fixture rule.');
    expect(acknowledge('original').capsule).toContain('Initial fixture rule.');
    expect(work('original').status).toBe(0);
    const facts = path.join(root, '.agent/skills/total-recall/memory-vault/facts');
    fs.mkdirSync(facts, { recursive: true });
    fs.writeFileSync(path.join(facts, 'fact.md'), '---\ntype: memory\ncategory: facts\nslug: fact\nstatus: active\n---\nAn unrelated fact.');
    expect(work('original').status).toBe(0);
    fs.writeFileSync(file, 'Revised fixture rule.');
    expect(acknowledge('another').capsule).toContain('Revised fixture rule.');
    expect(work('original').status).toBe(2);
    expect(work('another').status).toBe(0);
    expect(acknowledge('original').capsule).toContain('Revised fixture rule.');
    expect(work('original').status).toBe(0);
    // Atomic replacement with identical bytes is a new source generation.
    fs.writeFileSync(file + '.new', 'Revised fixture rule.');
    fs.renameSync(file + '.new', file);
    expect(work('original').status).toBe(2);
    expect(acknowledge('original').unchanged).toBe(false);
    expect(work('original').status).toBe(0);
  });

  it('reports failure and exits nonzero, but keeps the instruction receipt available for repair', () => {
    write('fail-install', '');
    const result = ack();
    expect(result.status).toBe(1);
    expect(parsed(result)).toMatchObject({ ok: false, receipt: expect.any(String), problems: [expect.stringContaining('dependencies:')], dependencies: { status: 'failed', exitCode: 6, output: expect.stringContaining('fixture installer output') } });
    const check = spawnSync(process.execPath, [BIN, 'tr-preflight', '--check', '--json'], { cwd: repo, env, encoding: 'utf8' });
    expect(check.status, check.stderr).toBe(0);
    fs.rmSync(path.join(repo, 'fail-install'));
    expect(parsed(ack())).toMatchObject({ ok: true, dependencies: { status: 'installed' } });
  });
  it('commits the instruction receipt for repair when dependencies fail under ANTIGRAVITY_CONVERSATION_ID without caching session delivery', () => {
    const agyEnv = { ...env, ANTIGRAVITY_CONVERSATION_ID: 'agy-dep-fail-session' };
    write('fail-install', '');
    const result = spawnSync(process.execPath, [BIN, 'tr-preflight', '--ack', '--task', 'dependency fixture', '--action', 'edit', '--json'], { cwd: repo, env: agyEnv, encoding: 'utf8', timeout: 15000 });
    expect(result.status).toBe(1);
    expect(parsed(result)).toMatchObject({ ok: false, receipt: expect.any(String), dependencies: { status: 'failed', exitCode: 6 } });
    expect(lastCapsuleDelivery(fs.realpathSync(repo), 'agy-dep-fail-session', { home })).toBeNull();
    const check = spawnSync(process.execPath, [BIN, 'tr-preflight', '--check', '--json'], { cwd: repo, env: agyEnv, encoding: 'utf8' });
    expect(check.status, check.stderr).toBe(0);
  });
  it('prints dependency status in text output without printing child output', () => {
    const result = ack('test', { json: false });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('dependencies: installed — npm ci');
    expect(result.stdout).not.toContain('fixture installer output');
    write('fail-install', '');
    write('package-lock.json', 'changed');
    const failure = ack('edit', { json: false });
    expect(failure.status).toBe(1);
    expect(failure.stdout).toContain('dependencies: failed');
    expect(failure.stderr).toContain('Dependency install failed');
  });
  it('does not install when acknowledgement fails', () => {
    for (const rel of SKILLS) fs.rmSync(path.join(repo, rel));
    const result = ack();
    expect(result.status).toBe(1);
    expect(parsed(result)).toMatchObject({ ok: false, dependencies: null });
    expect(calls()).toEqual([]);
  });
  it('keeps ack --help free of acknowledgement and install side effects', () => {
    const result = ack('edit', { extra: ['--help'] });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('Usage: total-recall preflight');
    expect(calls()).toEqual([]);
    expect(fs.existsSync(path.join(home, '.agent/tr-preflight'))).toBe(false);
  });
});
