// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setBrainEnabled } from '../core/brain-registry.mjs';
import { SKILLS } from '../core/preflight-receipt.mjs';
import { writeNode } from '../core/vault.mjs';

const BIN = fileURLToPath(new URL('../../bin/total-recall.mjs', import.meta.url));
const OFFLINE = `--import=${pathToFileURL(path.resolve(path.dirname(BIN), '../scripts/fixtures/no-fetch.mjs')).href}`;
const task = 'standing regression';
const brainDir = root => path.join(root, '.agent', 'skills', 'total-recall');
const vaultDir = root => path.join(brainDir(root), 'memory-vault');

describe('named standing through the real preflight CLI', () => {
  let fixture, home, first, other, bin, env;

  beforeEach(() => {
    fixture = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tr-standing-')));
    home = path.join(fixture, 'home');
    first = path.join(fixture, 'first');
    other = path.join(fixture, 'other');
    bin = path.join(fixture, 'bin');
    for (const dir of [home, first, other]) {
      fs.mkdirSync(vaultDir(dir), { recursive: true });
      for (const skill of SKILLS) {
        const file = path.join(dir, skill);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, '# Fixture skill\n');
      }
    }
    const tmp = path.join(fixture, 'tmp');
    fs.mkdirSync(tmp);
    fs.mkdirSync(bin);
    fs.symlinkSync(process.execPath, path.join(bin, 'node'));
    env = { ...process.env, NODE_OPTIONS: OFFLINE, HOME: home, TMPDIR: tmp, AGENT_DIR: '', _TR_TEST_AGENT_DIR: '', TR_META_HARNESS_RUN: '',
      TR_PREFLIGHT_MAX_AGE_MIN: '30', PATH: `${bin}${path.delimiter}${process.env.PATH}` };
  });
  afterEach(() => fs.rmSync(fixture, { recursive: true, force: true }));

  function run(cwd, args, payload) {
    const result = spawnSync(process.execPath, [BIN, ...args], { cwd, env, input: JSON.stringify(payload || {}), encoding: 'utf8', timeout: 30000 });
    expect(result.error).toBeUndefined();
    return result;
  }

  function gate(cwd, session, tool = { tool: 'write', path: 'work.mjs' }) {
    const result = run(cwd, ['preflight', 'gate'], { cwd, session_id: session, ...tool });
    return { status: result.status, rule: JSON.parse(result.stdout).rule };
  }

  function admit(cwd, session, command) {
    expect(gate(cwd, session, { tool: 'shell', command })).toEqual({ status: 0, rule: 'shell:satisfying-command' });
  }

  function ackArgs(actions = 'read,edit,test', options = []) {
    return ['tr-preflight', '--ack', '--task', task, '--action', actions, ...options, '--json'];
  }

  function admitAck(cwd, session, actions, options) {
    const args = ackArgs(actions, options);
    admit(cwd, session, `total-recall ${args.map(arg => arg === task ? `"${arg}"` : arg).join(' ')}`);
    return args;
  }

  function ack(cwd, session, actions, options) {
    return run(cwd, admitAck(cwd, session, actions, options));
  }

  function deliver(cwd, session, actions = 'read,edit,test', options = []) {
    admit(cwd, session, `total-recall context "${task}" --action ${actions} ${options.join(' ')}`.trim());
    const result = run(cwd, ['context', task, '--action', actions, ...options]);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toMatch(/^ready:true\b/m);
  }

  async function commit(root, slug, body, fields = {}) {
    const date = '2026-12-03T00:00:00.000Z';
    const result = await writeNode({ slug, body, category: 'invariants', status: 'active', created: date, updated: date,
      last_accessed: date, source: { type: 'test', session_id: 'standing', evidence_count: 1 },
      decay: { half_life_days: 30, access_count: 1 },
      x_citations: [{ source: 'test', title: slug, url: 'session://standing', published: date, relevance: 1, accessed: date }],
      ...fields }, vaultDir(root));
    expect(result).toMatchObject({ success: true });
    expect(result.committed_at).toBeTruthy();
  }

  function dependencies(script) {
    fs.writeFileSync(path.join(first, 'package.json'), '{"name":"fixture","version":"1.0.0"}');
    fs.writeFileSync(path.join(first, 'package-lock.json'), '{"lockfileVersion":3}');
    fs.writeFileSync(path.join(bin, 'npm'), `#!/usr/bin/env node\n${script}\n`, { mode: 0o700 });
  }

  it('requires completion after admitting a standalone ack', () => {
    expect(ack(first, 'other-session').status).toBe(0);
    const args = admitAck(first, 'named');
    expect(gate(first, 'named')).toEqual({ status: 2, rule: 'receipt:session' });
    expect(run(first, args).status).toBe(0);
    expect(gate(first, 'named').status).toBe(0);
  });

  it('keeps a repair receipt after a dependency failure without giving the named session standing', () => {
    dependencies('process.exitCode = 6;');
    const failed = ack(first, 'named');
    expect(failed.status).toBe(1);
    expect(JSON.parse(failed.stdout)).toMatchObject({ ok: false, dependencies: { exitCode: 6 } });
    expect(run(first, ['tr-preflight', '--check', '--json']).status).toBe(0);
    expect(gate(first, 'named')).toEqual({ status: 2, rule: 'receipt:session' });
    dependencies("require('node:fs').mkdirSync('node_modules', { recursive: true });");
    expect(ack(first, 'named').status).toBe(0);
    expect(gate(first, 'named').status).toBe(0);
  });

  it('keeps a prior repair receipt when context fails without giving the named session standing', () => {
    expect(ack(first, 'other-session').status).toBe(0);
    for (const root of [first, home]) setBrainEnabled(brainDir(root), false, { globalBrainDir: brainDir(home) });
    const failed = ack(first, 'named');
    expect(failed.status).toBe(1);
    expect(JSON.parse(failed.stdout).problems).toContain('total-recall context did not return ready:true');
    for (const root of [first, home]) setBrainEnabled(brainDir(root), true, { globalBrainDir: brainDir(home) });
    expect(run(first, ['tr-preflight', '--check', '--json']).status).toBe(0);
    expect(gate(first, 'named')).toEqual({ status: 2, rule: 'receipt:session' });
  });

  it.each(['prompt', 'compact', 'rule edit'])('rejects late completion after %s during the dependency check', async (change) => {
    const args = admitAck(first, 'named');
    dependencies(`const fs = require('node:fs');
console.log('waiting-for-fixture');
fs.writeFileSync('installer-live', '');
const timer = setInterval(() => {
  if (!fs.existsSync('installer-continue')) return;
  fs.mkdirSync('node_modules', { recursive: true });
  clearInterval(timer);
}, 10);
setTimeout(() => process.exit(7), 25000).unref();`);
    const child = spawn(process.execPath, [BIN, ...args], { cwd: first, env, stdio: ['ignore', 'pipe', 'pipe'], timeout: 45000 });
    let stdout = '', stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    const closed = new Promise(resolve => {
      child.once('error', error => resolve({ error }));
      child.once('close', status => resolve({ status }));
    });
    try {
      const deadline = Date.now() + 15000;
      while (child.exitCode === null && Date.now() < deadline && !fs.existsSync(path.join(first, 'installer-live'))) {
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      expect(fs.existsSync(path.join(first, 'installer-live')), stderr).toBe(true);
      const event = { cwd: first, session_id: 'named' };
      if (change === 'prompt') expect(run(first, ['preflight', 'remind'], { ...event, prompt: 'a different task' }).status).toBe(0);
      if (change === 'compact') expect(run(first, ['preflight', 'session-start'], { ...event, source: 'compact' }).status).toBe(0);
      if (change === 'rule edit') await commit(first, 'new-rule', 'A rule committed while waiting.');
    } finally {
      fs.writeFileSync(path.join(first, 'installer-continue'), '');
      await closed;
    }
    expect(await closed, stderr).toEqual({ status: 1 });
    expect(JSON.parse(stdout)).toMatchObject({ ok: false, dependencies: { ok: true } });
    expect(gate(first, 'named').status).toBe(2);
    expect(ack(first, 'named').status).toBe(0);
    expect(gate(first, 'named').status).toBe(0);
  });

  it.each(['project', 'global'])('invalidates committed %s edits even after another session acknowledges', async (layer) => {
    const root = layer === 'project' ? first : home;
    const fields = layer === 'global' ? { tags: ['context:universal'] } : {};
    await commit(root, 'rule', 'Initial rule wording.', fields);
    expect(ack(first, 'named').status).toBe(0);
    expect(gate(first, 'named').status).toBe(0);
    await commit(root, 'rule', 'New rule wording.', fields);
    expect(ack(first, 'another').status).toBe(0);
    expect(gate(first, 'named')).toEqual({ status: 2, rule: 'receipt:session' });
    admit(first, 'named', 'total-recall tr-preflight --check --json');
    expect(run(first, ['tr-preflight', '--check', '--json']).status).toBe(1);
    expect(gate(first, 'another').status).toBe(0);
    expect(JSON.parse(ack(first, 'named').stdout).capsule).toContain('New rule wording.');
    expect(gate(first, 'named').status).toBe(0);
  });

  it('requires a fresh delegation window for named children after a committed rule edit', async () => {
    const edit = { tool: 'write', path: 'work.mjs' };
    await commit(first, 'delegated-rule', 'Initial rule for this project.');
    expect(ack(first, 'parent').status).toBe(0);
    expect(gate(first, 'parent', { tool: 'agent' }).status).toBe(0);
    expect(gate(first, 'named-child').status).toBe(0);

    await commit(first, 'delegated-rule', 'Revised rule for this project.');
    expect(ack(first, 'another').status).toBe(0);
    expect(gate(first, 'parent', { tool: 'agent' }).status).toBe(0);
    expect(gate(first, 'named-child')).toEqual({ status: 2, rule: 'receipt:session' });
    expect(gate(first, 'parent', { ...edit, agent_id: 'explicit-child' }).status).toBe(0);
    env.TR_META_HARNESS_RUN = '1';
    expect(gate(first, 'managed-child', edit).status).toBe(0);
    env.TR_META_HARNESS_RUN = '';

    expect(ack(first, 'parent').status).toBe(0);
    expect(gate(first, 'parent', { tool: 'agent' }).status).toBe(0);
    expect(gate(first, 'named-child').status).toBe(0);
  });

  it('keeps a stable revision for unrelated facts and unshared global rules', async () => {
    expect(ack(first, 'named').status).toBe(0);
    await commit(first, 'fact', 'A historical fact.', { category: 'facts' });
    await commit(home, 'private-rule', 'A rule that is not shared.');
    expect(gate(first, 'named').status).toBe(0);
    expect(JSON.parse(ack(first, 'named').stdout)).toMatchObject({ ok: true, unchanged: true });
    await commit(home, 'private-rule', 'A rule that is not shared.', { tags: ['context:universal'] });
    expect(gate(first, 'named').status).toBe(2);
  });

  it('requires fresh acknowledgment even when committed rule bytes are restored', async () => {
    await commit(first, 'rule', 'Initial rule wording.');
    const file = path.join(vaultDir(first), 'invariants', 'rule.md');
    const original = fs.readFileSync(file, 'utf8');
    expect(ack(first, 'named').status).toBe(0);
    await commit(first, 'rule', 'Changed wording.');
    await commit(first, 'rule', 'Initial rule wording.');
    expect(fs.readFileSync(file, 'utf8')).toBe(original);
    expect(gate(first, 'named').status).toBe(2);
    expect(JSON.parse(ack(first, 'named').stdout).capsule).toContain('Initial rule wording.');
    expect(gate(first, 'named').status).toBe(0);
  });

  it('requires current merged destination delivery and preserves the trip back', async () => {
    await commit(other, 'destination-rule', 'Initial destination wording.');
    expect(ack(first, 'traveler').status).toBe(0);
    for (const [actions, flags] of [['read', []], ['read,edit,test', ['--project']], ['read,edit,test', ['--global']], ['read,edit,test', ['--rules-only']]]) {
      deliver(other, 'traveler', actions, flags);
      expect(gate(other, 'traveler')).toEqual({ status: 2, rule: 'arrival' });
    }
    deliver(other, 'traveler');
    expect(gate(other, 'traveler').status).toBe(0);
    expect(gate(first, 'traveler').status).toBe(0);
    await commit(other, 'destination-rule', 'A changed destination rule.');
    expect(ack(other, 'another').status).toBe(0);
    expect(gate(other, 'traveler')).toEqual({ status: 2, rule: 'arrival' });
    expect(gate(first, 'traveler').status).toBe(0);
    deliver(other, 'traveler');
    expect(gate(other, 'traveler').status).toBe(0);
    expect(ack(other, 'traveler').status).toBe(0);
    expect(gate(first, 'traveler').status).toBe(0);
  });

  it('does not turn ordinary context or a rules-only acknowledgment into full standing', () => {
    expect(ack(first, 'other-session').status).toBe(0);
    deliver(first, 'named');
    expect(gate(first, 'named')).toEqual({ status: 2, rule: 'receipt:session' });
    expect(ack(first, 'named', 'read,edit,test', ['--rules-only']).status).toBe(0);
    expect(gate(first, 'named')).toEqual({ status: 2, rule: 'receipt:session' });
    expect(JSON.parse(ack(first, 'named').stdout)).toMatchObject({ ok: true, unchanged: true });
    expect(gate(first, 'named').status).toBe(0);
    const event = { cwd: first, session_id: 'named' };
    expect(run(first, ['preflight', 'remind'], { ...event, prompt: 'continue the same task' }).status).toBe(0);
    expect(JSON.parse(ack(first, 'named').stdout)).toMatchObject({ ok: true, unchanged: false });
    expect(run(first, ['preflight', 'session-start'], { ...event, source: 'compact' }).status).toBe(0);
    expect(JSON.parse(ack(first, 'named').stdout)).toMatchObject({ ok: true, unchanged: false });
  });
});
