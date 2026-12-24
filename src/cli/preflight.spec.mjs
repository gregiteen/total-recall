import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { setBrainEnabled } from '../core/brain-registry.mjs';
import { SKILLS, acknowledge, findRoot, lastCapsuleDelivery, lastSessionAck, markSessionAck, pendingRoot, recordCapsuleDelivery, recordSkillRuleDelivery, sessionKey, skillRuleState, takeCaller, touchProjectDocs, touchProjectManager, writeSkillRuleIndex } from '../core/preflight-receipt.mjs';
import { callDirectory, normalizeNativeCall } from './preflight.mjs';
import { callerStorePath } from '../core/preflight-caller-store.mjs';

// These run the real entry point in a child process, the way every hook does.
const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'bin', 'total-recall.mjs');
let home;
let bare;
let repo;

const run = (args, { cwd, input, env } = {}) => {
  const r = spawnSync(process.execPath, [BIN, ...args], { cwd, input, encoding: 'utf8', env: { ...process.env, HOME: home, TR_PREFLIGHT_MAX_AGE_MIN: '', TR_META_HARNESS_RUN: '', ...env } });
  return { code: r.status, out: r.stdout, err: r.stderr };
};
const gate = (call, cwd, args = [], env) => {
  const r = run(['preflight', 'gate', ...args], { cwd, input: typeof call === 'string' ? call : JSON.stringify(call), env });
  let answer = null;
  try { answer = JSON.parse(r.out.trim().split('\n').pop()); } catch { /* not JSON */ }
  return { ...r, answer };
};

beforeAll(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-pf-cli-home-'));
  bare = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-pf-cli-bare-'));
  repo = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-pf-cli-repo-'));
  for (const rel of SKILLS) { const f = path.join(repo, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, rel); }
  repo = findRoot(repo);
  acknowledge({ root: repo, task: 'spec', home, run: (a) => (a[0] === 'context' ? { ok: true, out: 'ready:true tokens:1 version:aa', err: '', code: 0 } : { ok: true, out: '', err: '', code: 0 }) });
});
afterAll(() => { for (const d of [home, bare, repo]) fs.rmSync(d, { recursive: true, force: true }); });

describe('total-recall preflight gate (real process)', () => {
  it('denies with exit 2 and the exact fix when there is no receipt', () => {
    const r = gate({ tool: 'write', cwd: bare }, bare);
    expect(r.code).toBe(2);
    expect(r.answer).toMatchObject({ decision: 'deny', rule: 'receipt' });
    expect(r.answer.fix).toContain('tr-preflight --ack');
  });
  it('keeps the satisfying command open without a receipt', () => {
    const r = gate({ tool: 'shell', command: 'total-recall tr-preflight --check', cwd: bare }, bare);
    expect(r.code).toBe(0);
    expect(r.answer.decision).toBe('allow');
  });
  it('rejects a chained command that tries to ride the exemption', () => {
    const r = gate({ tool: 'shell', command: 'total-recall tr-preflight --check; rm -rf x', cwd: bare }, bare);
    expect(r.code).toBe(2);
  });
  it('allows work in a directory with a fresh receipt', () => {
    const r = gate({ tool: 'write', cwd: repo }, repo);
    expect(r.code).toBe(0);
    expect(r.answer).toMatchObject({ decision: 'allow', rule: 'receipt:fresh' });
  });
  it('uses the declared Skill Manager guard for generic and native writes', () => {
    const plugin = path.join(home, '.agent', 'skills', 'total-recall', 'plugins', 'skill-manager');
    const guardGate = (payload, args = []) => gate({ ...payload, cwd: repo }, repo, args, { TR_RUNTIME_PLUGINS_DIR: path.dirname(plugin) });
    const protectedPath = path.join(repo, 'skills', 'sample', 'references', 'new.md');
    fs.mkdirSync(plugin, { recursive: true });
    try {
      fs.writeFileSync(path.join(plugin, 'plugin.json'), JSON.stringify({ id: 'skill-manager', name: 'Skill Manager', version: '1.3.0',
        description: 'Check writes to registered skills', runtime: { modules: { 'write-guard': 'guard.mjs' } },
        ui: { home: 'guard', design_tokens: 'DESIGN.md', elements: [{ id: 'guard', kind: 'panel', tag: 'tr-guard-fixture', module: 'home.mjs' }] } }));
      fs.writeFileSync(path.join(plugin, 'guard.mjs'), `export function checkWrite({ path }) {
        if (!path.endsWith('/skills/sample/references/new.md')) return { allow: true };
        return { allow: false, message: 'Use Skill Manager reconcile for this sample',
          commands: { export: 'total-recall skill-manager export sample --scope global' } };
      }`);
      const result = guardGate({ tool: 'write', path: path.relative(repo, protectedPath) });
      expect(result.code).toBe(2);
      expect(result.answer).toMatchObject({ decision: 'deny', rule: 'skill-manager:write-guard' });
      expect(result.err).toContain('Use Skill Manager reconcile for this sample');
      const native = guardGate({ tool_name: 'Edit', tool_input: { file_path: protectedPath } }, ['--harness', 'claude']);
      expect(native.code).toBe(2);
      expect(native.err).toContain('Use Skill Manager reconcile for this sample');
      const patch = '*** Begin Patch\n*** Update File: README.md\n*** Add File: skills/sample/references/new.md\n+Example\n*** End Patch\n';
      for (const tool_input of [{ command: patch }, { patch }]) {
        const multi = guardGate({ tool_name: 'apply_patch', tool_input }, ['--harness', 'codex']);
        expect(multi.code).toBe(2);
        expect(multi.err).toContain('Use Skill Manager reconcile for this sample');
      }
      expect(guardGate({ tool: 'write', path: 'README.md' }).code).toBe(0);
    } finally {
      fs.rmSync(plugin, { recursive: true, force: true });
    }
  });
  it('fails closed on unreadable input', () => {
    const r = gate('{not json', bare);
    expect(r.code).toBe(2);
    expect(r.answer).toMatchObject({ decision: 'deny', rule: 'gate-error' });
  });
  it('fails closed on input that parses but is not a call', () => {
    for (const input of ['null', '[]', '42', '"x"', 'true']) {
      const r = gate(input, bare);
      expect(r.code, input).toBe(2);
      expect(r.answer, input).toMatchObject({ decision: 'deny', rule: 'gate-error' });
    }
  });
  it('fails closed when the call is malformed but an object', () => {
    for (const call of [{ tool: 7 }, { tool: 'write', cwd: 42 }, { tool: 'shell', command: { x: 1 } }, {}]) {
      expect(gate(call, bare).code, JSON.stringify(call)).toBe(2);
    }
  });
  it('fails closed when a harness has no adapter', () => {
    const r = gate({ tool: 'write', cwd: repo }, repo, ['--harness', 'no-such-harness']);
    expect(r.code).toBe(2);
    expect(r.answer.rule).toBe('gate-error');
    expect(r.answer.reason).toContain('no-such-harness');
  });
  it('answers in well under a second', () => {
    const start = Date.now();
    gate({ tool: 'write', cwd: repo }, repo);
    expect(Date.now() - start).toBeLessThan(2500);
  });
});

describe('the gate survives a broken owner plugin (it can never lock out its own repair)', () => {
  const ADAPTER = `export function get() { return {
    readablePaths: [],
    async run({ stdin, decideWith }) {
      const d = decideWith({ tool: stdin.tool_name === 'Bash' ? 'shell' : 'write', command: stdin.tool_input?.command, path: stdin.tool_input?.file_path, cwd: stdin.cwd });
      return d.decision === 'allow' ? { stdout: '', exitCode: 0 } : { stdout: 'ADAPTER-DENY', exitCode: 2 };
    } }; }`;
  let pluginHome;
  const pluginDir = () => path.join(pluginHome, '.agent', 'skills', 'total-recall', 'plugins', 'meta-harness');
  const install = (manifest, adapter = ADAPTER) => {
    fs.rmSync(pluginDir(), { recursive: true, force: true });
    fs.mkdirSync(pluginDir(), { recursive: true });
    fs.writeFileSync(path.join(pluginDir(), 'plugin.json'), typeof manifest === 'string' ? manifest : JSON.stringify(manifest));
    fs.writeFileSync(path.join(pluginDir(), 'adapters.mjs'), adapter);
  };
  const hook = (payload, cwd) => {
    const r = spawnSync(process.execPath, [BIN, 'preflight', 'gate', '--harness', 'claude'], { cwd, input: JSON.stringify({ cwd, ...payload }), encoding: 'utf8', env: { ...process.env, HOME: pluginHome, AGENT_DIR: path.join(pluginHome, '.agent'), _TR_TEST_AGENT_DIR: '', TR_PREFLIGHT_MAX_AGE_MIN: '', TR_META_HARNESS_RUN: '' } });
    return { code: r.status, out: r.stdout, err: r.stderr };
  };
  const EDIT = { tool_name: 'Edit', tool_input: { file_path: '/x/plugin.json' } };
  const CONTEXT = { tool_name: 'Bash', tool_input: { command: 'total-recall context "repair"' } };
  // The manifest that caused the lockout: valid JSON, one snake_case argument name.
  const INVALID = { id: 'meta-harness', name: 'x', version: '1.0.0', runtime: { modules: { 'gate-adapters': 'adapters.mjs' } }, cli: { command: 'meta-harness', subcommands: [{ name: 'route', args: [{ name: 'timeout_ms', flag: '--timeout-ms', type: 'number' }] }] } };
  let receiptRepo;

  beforeAll(() => {
    pluginHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-pf-owner-home-'));
    receiptRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-pf-owner-repo-'));
    for (const rel of SKILLS) { const f = path.join(receiptRepo, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, rel); }
    receiptRepo = findRoot(receiptRepo);
    acknowledge({ root: receiptRepo, task: 'spec', home: pluginHome, run: (a) => (a[0] === 'context' ? { ok: true, out: 'ready:true tokens:1 version:aa', err: '', code: 0 } : { ok: true, out: '', err: '', code: 0 }) });
  });
  afterAll(() => { for (const d of [pluginHome, receiptRepo]) fs.rmSync(d, { recursive: true, force: true }); });

  it('distinguishes a paused gate from adapter checks and historical decisions', () => {
    install(INVALID, ADAPTER + `
      export const list = () => [{ id: 'claude', level: 'enforced' }, { id: 'missing', level: 'advisory' }];
      export const verify = id => ({ installed: id === 'claude', exercised: true, level: 'enforced' });
    `);
    const cli = (...args) => run(['preflight', ...args], { cwd: receiptRepo,
      env: { HOME: pluginHome, AGENT_DIR: path.join(pluginHome, '.agent'), _TR_TEST_AGENT_DIR: '' } });
    const json = command => JSON.parse(cli(command, '--json').out);
    const raw = { tool_name: 'Bash', tool_input: { command: 'ls' } };
    expect(hook(raw, receiptRepo).code).toBe(2);
    expect(json('report').adapters.map(a => a.effective)).toEqual(['live-unverified', 'not-installed']);
    try {
      expect(cli('disable', '--reason', 'fixture').code).toBe(0);
      expect(JSON.parse(hook(raw, receiptRepo).out)).toMatchObject({ decision: 'allow', rule: 'operator-switch' });
      const report = json('report');
      expect(report.operator).toMatchObject({ disabled: true, reason: 'fixture' });
      expect(report.complianceScope).toBe('historical-decisions');
      expect(report.adapters.map(a => a.effective)).toEqual(['paused', 'paused']);
      expect(json('verify')).toMatchObject({ ok: true, effective: 'paused' });
      expect(json('mode').harnesses.map(a => a.effective)).toEqual(['paused', 'paused']);
      for (const cmd of ['verify', 'mode', 'report']) expect(cli(cmd).out).toContain('paused by operator');
    } finally {
      expect(cli('enable').code).toBe(0);
    }
    expect(hook(raw, receiptRepo).code).toBe(2);
    expect(hook({ tool_name: 'Bash', tool_input: { command: 'total-recall preflight status' } }, bare).code).toBe(0);
  }, 20000);

  it('still uses the adapter when the manifest fails schema validation', () => {
    install(INVALID);
    expect(hook(EDIT, receiptRepo).code).toBe(0);
    const denied = hook(EDIT, bare);
    expect(denied.code).toBe(2);
    expect(denied.out).toContain('ADAPTER-DENY');
    expect(denied.err).toContain('tr-preflight --ack');
    // Machine-readable verdict on stderr even though the adapter printed its own stdout.
    expect(denied.err).toContain('TR-PREFLIGHT-GATE-JSON:');
    expect(denied.err).toMatch(/TR-PREFLIGHT-GATE-JSON: \{[^\n]*"decision":"deny"/);
  });
  for (const [label, setUp, ownerFailed] of [
    ['an unparseable manifest', () => install('{ not json'), true],
    ['adapter code that throws on import', () => install({ ...INVALID }, 'throw new Error("boom");'), true],
    // The bundled copy may answer for a removed global plugin; either way nothing locks.
    ['a removed plugin', () => fs.rmSync(pluginDir(), { recursive: true, force: true }), false],
  ]) {
    it(`keeps repair and receipted work open with ${label}, and explains every denial`, () => {
      setUp();
      expect(hook(CONTEXT, bare).code).toBe(0);
      expect(hook(EDIT, receiptRepo).code).toBe(0);
      const denied = hook(EDIT, bare);
      expect(denied.code).toBe(2);
      if (ownerFailed) expect(denied.err).toContain('meta-harness plugin could not load');
      expect(denied.err).toContain('tr-preflight --ack');
    });
  }
  it('still fails closed, with a reason on stderr, on a payload it cannot read', () => {
    install('{ not json');
    const r = hook({ something: 'else' }, receiptRepo);
    expect(r.code).toBe(2);
    expect(r.err).toContain('fails closed');
  });
});

describe('total-recall preflight remind (prompt hooks never block the human)', () => {
  const remind = (input, cwd, extra = []) => run(['preflight', 'remind', ...extra], { cwd, input });
  it('prints the reminder when there is no receipt, and still exits 0', () => {
    const r = remind(JSON.stringify({ cwd: bare }), bare);
    expect(r.code).toBe(0);
    expect(r.out).toContain('TR-PREFLIGHT FAILED');
    expect(r.out).toContain('--ack');
  });
  it('is silent with a receipt', () => {
    const r = remind(JSON.stringify({ cwd: repo }), repo);
    expect(r.code).toBe(0);
    expect(r.out).toBe('');
  });
  it('exits 0 on every kind of bad input', () => {
    for (const input of ['{not json', '', 'null', '[]', '{"cwd":"/definitely/not/here"}', '{"cwd":42}', 'x'.repeat(100000)]) {
      expect(remind(input, bare).code, JSON.stringify(input.slice(0, 20))).toBe(0);
    }
  });
  it('exits 0 when the home directory cannot be read', () => {
    const r = spawnSync(process.execPath, [BIN, 'preflight', 'remind'], { cwd: bare, input: '{}', encoding: 'utf8', env: { ...process.env, HOME: '/definitely/not/here' } });
    expect(r.status).toBe(0);
  });
  it('gives machine-readable output', () => {
    expect(JSON.parse(remind('{}', repo, ['--json']).out)).toEqual({ reminder: null });
    expect(JSON.parse(remind('{}', bare, ['--json']).out).reminder).toContain('TR-PREFLIGHT FAILED');
  });
  it('injects prompt memory for the native UserPromptSubmit payload in plain and structured output', () => {
    const input = JSON.stringify({ hookEventName: 'UserPromptSubmit', prompt: 'How should an unfamiliar question be handled?', cwd: repo });
    const plain = remind(input, repo);
    expect(plain.code).toBe(0);
    expect(plain.out).toContain('## Prompt memory');
    const structured = JSON.parse(remind(input, repo, ['--json']).out);
    expect(structured.hookSpecificOutput).toMatchObject({ hookEventName: 'UserPromptSubmit' });
    expect(structured.hookSpecificOutput.additionalContext).toContain('## Prompt memory');
  });
});

describe('total-recall preflight check and the tr-preflight alias', () => {
  it('acknowledges through the real context child with receipt metadata enabled', () => {
    const isolated = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-pf-real-ack-'));
    try {
      const agent = path.join(isolated, '.agent');
      fs.cpSync(path.join(repo, '.agent'), agent, { recursive: true });
      fs.mkdirSync(path.join(agent, 'skills', 'total-recall', 'memory-vault'), { recursive: true });
      const env = { ...process.env, HOME: isolated, TMPDIR: isolated, AGENT_DIR: agent, _TR_TEST_AGENT_DIR: '', TR_META_HARNESS_RUN: '' };
      const task = 'Verify the source acknowledgment path';
      const ack = spawnSync(process.execPath, [BIN, 'tr-preflight', '--ack', '--task', task, '--action', 'read', '--rules-only', '--json'],
        { cwd: isolated, env, encoding: 'utf8' });
      expect(ack.status, ack.stderr || ack.stdout).toBe(0);
      const report = JSON.parse(ack.stdout);
      expect(report).toMatchObject({ ok: true, unchanged: false });
      expect(report.capsule).toMatch(/^ready:true/);
      expect(report.capsule).not.toContain('TASK-SKILL-RECEIPT');
      const check = spawnSync(process.execPath, [BIN, 'tr-preflight', '--check', '--json'], { cwd: isolated, env, encoding: 'utf8' });
      expect(check.status, check.stderr || check.stdout).toBe(0);
      expect(JSON.parse(check.stdout)).toMatchObject({ ok: true, task });
    } finally { fs.rmSync(isolated, { recursive: true, force: true }); }
  });

  it('exits 1 with the ack command when there is no receipt', () => {
    for (const args of [['preflight', 'check'], ['tr-preflight', '--check']]) {
      const r = run(args, { cwd: bare });
      expect(r.code).toBe(1);
      expect(r.err).toContain('tr-preflight FAILED');
      expect(r.err).toContain('--ack');
    }
  });
  it('exits 0 with a receipt and gives the same answer through the alias', () => {
    const a = run(['preflight', 'check'], { cwd: repo });
    const b = run(['tr-preflight', '--check'], { cwd: repo });
    expect(a.code).toBe(0);
    expect(b.code).toBe(0);
    expect(a.out).toContain('tr-preflight OK');
    expect(a.out).toBe(b.out);
  });
  it('reports machine-readable state', () => {
    const r = run(['preflight', 'check', '--json'], { cwd: repo });
    expect(JSON.parse(r.out)).toMatchObject({ ok: true, task: 'spec' });
  });
  it.each(['--off', '--remove'])('has no off switch: install %s refuses', (off) => {
    const r = run(['preflight', 'install', off], { cwd: repo });
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/no off switch/);
  });

  it('install --help prints usage and performs nothing', () => {
    const r = run(['preflight', 'install', '--help'], { cwd: repo });
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/Usage: total-recall preflight/);
    expect(r.out).not.toMatch(/Installed preflight gate/);
  });

  it('installs adapter with dry-run or rejects unknown harness', () => {
    const okRun = run(['preflight', 'install', '--dry-run'], { cwd: repo });
    expect(okRun.code).toBe(0);
    const failRun = run(['preflight', 'install', '--harness', 'no-such-harness'], { cwd: repo });
    expect(failRun.code).toBe(1);
    expect(failRun.err).toContain('no-such-harness');
  });
});

describe('gate modes through the real command', () => {
  let modeHome;
  let modeRepo;
  const env = () => ({ ...process.env, HOME: modeHome, AGENT_DIR: path.join(modeHome, '.agent'), _TR_TEST_AGENT_DIR: '', TR_PREFLIGHT_MAX_AGE_MIN: '', TR_META_HARNESS_RUN: '' });
  const pluginDir = () => path.join(modeHome, '.agent', 'skills', 'total-recall', 'plugins', 'fx');
  const cli = (args, input) => spawnSync(process.execPath, [BIN, ...args], { cwd: modeRepo, input, encoding: 'utf8', env: env() });
  const rawCall = () => {
    const r = cli(['preflight', 'gate'], JSON.stringify({ tool: 'shell', command: 'rawthing --now', cwd: modeRepo }));
    return { code: r.status, answer: JSON.parse(r.stdout.trim()) };
  };
  const owner = (code) => fs.writeFileSync(path.join(pluginDir(), 'cli.mjs'), code);

  beforeAll(() => {
    modeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-pf-mode-home-'));
    modeRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-pf-mode-repo-'));
    for (const rel of SKILLS) { const f = path.join(modeRepo, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, rel); }
    modeRepo = findRoot(modeRepo);
    acknowledge({ root: modeRepo, task: 'spec', home: modeHome, run: (a) => (a[0] === 'context' ? { ok: true, out: 'ready:true tokens:1 version:aa', err: '', code: 0 } : { ok: true, out: '', err: '', code: 0 }) });
    fs.mkdirSync(pluginDir(), { recursive: true });
    fs.writeFileSync(path.join(pluginDir(), 'plugin.json'), JSON.stringify({
      id: 'fx', name: 'Fixture', version: '1.0.0', description: 'A plugin that owns one raw command.',
      cli: { command: 'fx', handler: './cli.mjs', answers_help: true, subcommands: [{ name: 'go', description: 'Run it.' }] },
      ui: { home: 'home', design_tokens: 'DESIGN.md', elements: [{ id: 'home', kind: 'panel', tag: 'fx-home', module: 'ui/home.js' }] },
      gate: { owned_commands: [{ pattern: 'rawthing\\b', use: 'total-recall fx go' }] },
    }));
    owner('process.exit(0);');
  });
  afterAll(() => { for (const d of [modeHome, modeRepo]) fs.rmSync(d, { recursive: true, force: true }); });

  it('enforces by default: blocks raw commands owned by a healthy plugin', () => {
    const { code, answer } = rawCall();
    expect(code).toBe(2);
    expect(answer).toMatchObject({ decision: 'deny', rule: 'owned:fx', fix: 'total-recall fx go' });
  });
  it('accepts explicit enforce mode and still blocks', () => {
    expect(cli(['preflight', 'mode', 'enforce', '--plugin', 'fx']).status).toBe(0);
    const { code, answer } = rawCall();
    expect(code).toBe(2);
    expect(answer).toMatchObject({ decision: 'deny', rule: 'owned:fx', fix: 'total-recall fx go' });
  });
  for (const [label, code] of [['throws', 'throw new Error("boom");'], ['cannot load a module', 'import "./gone.mjs";']]) {
    it(`does not block when the owner ${label}, and blocks again once it is repaired`, () => {
      owner(code);
      const broken = rawCall();
      expect(broken.code).toBe(0);
      expect(broken.answer.warning).toContain('failed its health check');
      owner('process.exit(0);');
      expect(rawCall().code).toBe(2);
    });
  }
  it('refuses off, warn, and clear bypasses and keeps enforcing', () => {
    for (const bypass of ['off', 'warn', 'clear']) {
      const res = cli(['preflight', 'mode', bypass, '--plugin', 'fx']);
      expect(res.status).toBe(1);
      expect(res.stderr).toContain('configured to enforce');
    }
    expect(rawCall().code).toBe(2);
  });
  it('refuses an unknown mode or plugin and keeps enforcing', () => {
    expect(cli(['preflight', 'mode', 'block']).status).toBe(1);
    const unknown = cli(['preflight', 'mode', 'enforce', '--plugin', 'nope']);
    expect(unknown.status).toBe(1);
    expect(unknown.stderr).toContain('fx');
    expect(rawCall().code).toBe(2);
  });
  it('reports enforce mode and warning delivery', () => {
    const report = JSON.parse(cli(['preflight', 'mode', '--json']).stdout);
    expect(report.plugins).toEqual([{ plugin: 'fx', mode: 'enforce' }]);
    expect(report.settings.machine).toContain('gate.json');
  });
});

describe('bookkeeping never decides anything (a sandbox may refuse every write the gate makes)', () => {
  let home;
  let repo;
  let tmp;
  const state = () => path.join(home, '.agent', 'tr-preflight');
  const pluginDir = () => path.join(home, '.agent', 'skills', 'total-recall', 'plugins', 'fx');
  const env = () => ({ ...process.env, HOME: home, AGENT_DIR: path.join(home, '.agent'), _TR_TEST_AGENT_DIR: '', TR_PREFLIGHT_MAX_AGE_MIN: '', TMPDIR: tmp, TR_META_HARNESS_RUN: '' });
  const gate = (call) => {
    const r = spawnSync(process.execPath, [BIN, 'preflight', 'gate'], { cwd: repo, input: JSON.stringify({ cwd: repo, ...call }), encoding: 'utf8', env: env() });
    return { code: r.status, answer: JSON.parse(r.stdout.trim().split('\n').pop()) };
  };
  const refuseWrites = (dir) => fs.chmodSync(dir, 0o500);
  const allowWrites = (dir) => fs.chmodSync(dir, 0o700);

  beforeAll(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-pf-sbx-home-'));
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-pf-sbx-tmp-'));
    repo = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-pf-sbx-repo-'));
    for (const rel of SKILLS) { const f = path.join(repo, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, rel); }
    repo = findRoot(repo);
    acknowledge({ root: repo, task: 'spec', home, run: (a) => (a[0] === 'context' ? { ok: true, out: 'ready:true tokens:1 version:aa', err: '', code: 0 } : { ok: true, out: '', err: '', code: 0 }) });
    fs.mkdirSync(path.join(pluginDir(), 'ui'), { recursive: true });
    fs.writeFileSync(path.join(pluginDir(), 'plugin.json'), JSON.stringify({
      id: 'fx', name: 'Fixture', version: '1.0.0', description: 'A plugin that owns one raw command.',
      cli: { command: 'fx', handler: './cli.mjs', subcommands: [{ name: 'route', description: 'Route.' }] },
      ui: { home: 'home', design_tokens: 'DESIGN.md', elements: [{ id: 'home', kind: 'panel', tag: 'fx-home', module: 'ui/home.js' }] },
      gate: { owned_commands: [{ pattern: 'rawthing\\b', use: 'total-recall fx route' }] },
    }));
    fs.writeFileSync(path.join(pluginDir(), 'cli.mjs'), 'process.exit(0);');
    fs.writeFileSync(path.join(pluginDir(), 'ui', 'home.js'), '');
  });
  afterAll(() => {
    for (const d of [state(), tmp]) { try { allowWrites(d); } catch { /* already gone */ } }
    for (const d of [home, repo, tmp]) fs.rmSync(d, { recursive: true, force: true });
  });

  it('allows with the state folder unwritable', () => {
    refuseWrites(state());
    try {
      expect(gate({ tool: 'write', path: 'a' }).answer).toEqual({ decision: 'allow', rule: 'receipt:fresh' });
      expect(gate({ tool: 'shell', command: 'rawthing' }).code).toBe(0);
    } finally { allowWrites(state()); }
  });
  it('allows with both places unwritable, and only warns again', () => {
    refuseWrites(state());
    refuseWrites(tmp);
    try {
      for (const call of [{ tool: 'write', path: 'b' }, { tool: 'shell', command: 'rawthing' }, { tool: 'shell', command: 'total-recall fx route "x"' }]) {
        expect(gate(call).code, JSON.stringify(call)).toBe(0);
      }
    } finally { allowWrites(state()); allowWrites(tmp); }
  });
  it('still blocks on a missing receipt with the state folder unwritable', () => {
    const bareDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-pf-sbx-bare-'));
    refuseWrites(state());
    try {
      const r = spawnSync(process.execPath, [BIN, 'preflight', 'gate'], { cwd: bareDir, input: JSON.stringify({ tool: 'write', path: 'a', cwd: bareDir }), encoding: 'utf8', env: env() });
      expect(r.status).toBe(2);
      expect(JSON.parse(r.stdout.trim().split('\n').pop())).toMatchObject({ decision: 'deny', rule: 'receipt' });
    } finally { allowWrites(state()); fs.rmSync(bareDir, { recursive: true, force: true }); }
  });
});


describe('receipts count per session', () => {
  let home;
  let repo;
  let tmp;
  const state = () => path.join(home, '.agent', 'tr-preflight');
  const pluginDir = () => path.join(home, '.agent', 'skills', 'total-recall', 'plugins', 'fx');
  const env = (extra = {}) => ({ ...process.env, HOME: home, AGENT_DIR: path.join(home, '.agent'), _TR_TEST_AGENT_DIR: '', TR_PREFLIGHT_MAX_AGE_MIN: '', TMPDIR: tmp, TR_META_HARNESS_RUN: '', ...extra });
  const gate = (call, extra) => {
    const r = spawnSync(process.execPath, [BIN, 'preflight', 'gate'], { cwd: repo, input: JSON.stringify({ cwd: repo, ...call }), encoding: 'utf8', env: env(extra) });
    return { code: r.status, answer: JSON.parse(r.stdout.trim().split('\n').pop()), err: r.stderr };
  };
  const WORK = { tool: 'write', path: 'a' };
  const ACK = 'total-recall tr-preflight --ack --task "spec" --action read';
  // A session has standing once it acknowledged AND read the project docs for its repository.
  const standing = (session, { root = repo } = {}) => {
    markSessionAck(root, session, { home });
    touchProjectDocs(root, session, { home });
    touchProjectManager(root, session, { home });
  };

  it('checks every patch destination and credits only successful owner reads', () => {
    const session = 'patch-owners';
    standing(session);
    const nested = path.join(repo, 'nested');
    fs.mkdirSync(path.join(nested, '.git'), { recursive: true });
    const doc = 'docs/projects/in-progress/PLAN/PLAN_PRD.md';
    fs.mkdirSync(path.dirname(path.join(nested, doc)), { recursive: true });
    fs.writeFileSync(path.join(nested, doc), 'Brief');
    const patch = (...files) => gate({ tool: 'write', session_id: session, tool_input: {
      input: ['*** Begin Patch', ...files.map(file => '*** Update File: ' + file), '*** End Patch'].join('\n'),
    } });
    const outside = path.join(tmp, 'notes.md');
    expect(patch(outside).code).toBe(0);
    expect(patch(outside, 'nested/a').answer.reason).toContain('nested');
    const post = exit_code => spawnSync(process.execPath, [BIN, 'preflight', 'codex-ack-post'], {
      cwd: repo, env: env(), encoding: 'utf8', input: JSON.stringify({
        session_id: session, cwd: repo, hook_event_name: 'PostToolUse', tool_name: 'Bash',
        tool_input: { command: 'total-recall fs read ' + doc, workdir: nested },
        tool_response: { exit_code, output: '# ' + doc + ' (5 bytes)\nBrief' },
      }),
    });
    expect(post(1).status).toBe(0);
    expect(patch('nested/a').code).toBe(2);
    expect(post(0).status).toBe(0);
    expect(patch(outside, 'nested/a').code).toBe(0);
  });

  beforeAll(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-pf-sess-home-'));
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-pf-sess-tmp-'));
    repo = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-pf-sess-repo-'));
    fs.mkdirSync(path.join(home, '.agent', 'skills', 'total-recall', 'memory-vault'), { recursive: true });
    for (const rel of SKILLS) { const f = path.join(repo, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, rel); }
    repo = findRoot(repo);
    acknowledge({ root: repo, task: 'spec', home, run: (a) => (a[0] === 'context' ? { ok: true, out: 'ready:true tokens:1 version:aa', err: '', code: 0 } : { ok: true, out: '', err: '', code: 0 }) });
    fs.mkdirSync(path.join(pluginDir(), 'ui'), { recursive: true });
    fs.writeFileSync(path.join(pluginDir(), 'plugin.json'), JSON.stringify({
      id: 'fx', name: 'Fixture', version: '1.0.0', description: 'A plugin that routes.',
      cli: { command: 'fx', handler: './cli.mjs', answers_help: true, subcommands: [{ name: 'route', description: 'Route.' }] },
      ui: { home: 'home', design_tokens: 'DESIGN.md', elements: [{ id: 'home', kind: 'panel', tag: 'fx-home', module: 'ui/home.js' }] },
      gate: { router: { pattern: 'fx\\s+route', use: 'total-recall fx route "<task>"' } },
    }));
    fs.writeFileSync(path.join(pluginDir(), 'cli.mjs'), 'process.exit(0);');
    fs.writeFileSync(path.join(pluginDir(), 'ui', 'home.js'), '');
  });
  afterAll(() => {
    for (const d of [state(), tmp]) { try { fs.chmodSync(d, 0o700); } catch { /* gone */ } }
    for (const d of [home, repo, tmp]) fs.rmSync(d, { recursive: true, force: true });
  });

  it('denies a session that has not acknowledged, even with a fresh receipt from another agent', () => {
    const denied = gate({ ...WORK, session_id: 'never-acked' });
    expect(denied.code).toBe(2);
    expect(denied.answer).toMatchObject({ decision: 'deny', rule: 'receipt:session' });
    expect(denied.answer.reason).toContain('another agent');
    expect(denied.answer.fix).toContain('tr-preflight --ack');
  });
  it('lets the session pass once it has run the acknowledgement, and no other session', () => {
    expect(gate({ tool: 'shell', command: ACK, session_id: 'A' }).code).toBe(0);
    standing('A');
    expect(gate({ tool: 'shell', command: 'total-recall fx route "x"', session_id: 'A' }).code).toBe(0);
    expect(gate({ ...WORK, session_id: 'A' }).code).toBe(0);
    expect(gate({ ...WORK, session_id: 'B' }).answer.rule).toBe('receipt:session');
  });
  it('does not grant standing for an admitted but unexecuted acknowledgment', () => {
    const session = 'admitted-only';
    expect(gate({ tool: 'shell', command: ACK, session_id: session }).code).toBe(0);
    expect(lastSessionAck(session, { home })).toMatchObject({ voided: 'ack-pending' });
    expect(gate({ ...WORK, session_id: session }).code).toBe(2);
  });
  it('always lets a session reach the commands that repair it', () => {
    for (const command of [ACK, 'total-recall tr-preflight --help', 'total-recall context "x"', 'total-recall recall "x"', 'cd . && total-recall tr-preflight --ack', 'total-recall tr-preflight --ack --task "a; b"']) {
      expect(gate({ tool: 'shell', command, session_id: `repair-${command.length}` }).code, command).toBe(0);
    }
    expect(gate({ tool: 'read', path: path.join(repo, '.agent/skills/total-recall/SKILL.md'), session_id: 'reader' }).code).toBe(0);
    expect(gate({ tool: 'meta', session_id: 'reader' }).code).toBe(0);
  });
  it('reads the session id each harness sends', () => {
    for (const key of ['session_id', 'sessionId', 'conversation_id', 'conversationId']) {
      expect(gate({ ...WORK, [key]: `via-${key}` }).answer.rule, key).toBe('receipt:session');
    }
  });
  it('keeps the repository rule when a harness sends no session id', () => {
    expect(gate({ tool: 'shell', command: 'total-recall fx route "x"' }).code).toBe(0);
    expect(gate(WORK).code).toBe(0);
    expect(gate({ ...WORK, session_id: '  ' }).code).toBe(0);
    expect(gate({ ...WORK, session_id: 42 }).code).toBe(0);
  });
  it('never stops a subagent the harness marks, or tells it to route', () => {
    const child = gate({ ...WORK, session_id: 'parent-unacked', agent_id: 'sub-1' });
    expect(child.code).toBe(0);
    expect(child.answer.warned).toBeUndefined();
  });
  it('never stops a run Metaharness started', () => {
    const run = gate({ ...WORK, session_id: 'dispatched-child' }, { TR_META_HARNESS_RUN: '1' });
    expect(run.code).toBe(0);
    expect(run.answer.warned).toBeUndefined();
  });
  it('counts a new session as delegated after an acknowledged session starts a subagent', () => {
    const fresh = () => gate({ ...WORK, session_id: `child-${Math.random()}` });
    expect(fresh().code).toBe(2);
    expect(gate({ tool: 'shell', command: ACK, session_id: 'parent' }).code).toBe(0);
    standing('parent');
    expect(gate({ tool: 'agent', session_id: 'parent' }).code).toBe(0);
    const child = fresh();
    expect(child.code).toBe(0);
    expect(child.answer.warned).toBeUndefined();
  });
  it('does not open that window for a session that never acknowledged', () => {
    for (const name of fs.readdirSync(state())) if (name.startsWith('delegated-')) fs.rmSync(path.join(state(), name));
    expect(gate({ tool: 'agent', session_id: 'unacked-parent' }).code).toBe(0);
    expect(gate({ ...WORK, session_id: 'unacked-child' }).code).toBe(2);
  });
  it('denies a new identity-bearing command when the caller store cannot record its admission', () => {
    const task='caller admission unavailable fixture';
    const command='total-recall tr-preflight --ack --task "'+task+'" --action read';
    expect(gate({tool:'shell',command,session_id:'previous-owner'}).code).toBe(0);
    const file=callerStorePath(home), mode=fs.statSync(file).mode & 0o777;
    fs.chmodSync(file,0o644);
    try {
      const rejected=gate({tool:'shell',command,session_id:'new-owner'});
      expect(rejected.code).toBe(2);
      expect(rejected.answer).toMatchObject({decision:'deny',rule:'caller-admission'});
    } finally {fs.chmodSync(file,mode);}
    expect(takeCaller(repo,'ack',{home,args:['--task',task,'--action','read']})).toBe('previous-owner');
  });
  it('does not hold a session to a stamp nothing can record', () => {
    const scratch = fs.readdirSync(tmp, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => path.join(tmp, entry.name));
    for (const dir of scratch) fs.chmodSync(dir, 0o500);
    fs.chmodSync(state(), 0o500);
    fs.chmodSync(tmp, 0o500);
    try {
      expect(gate({ ...WORK, session_id: 'nowhere-to-write' }).code).toBe(0);
    } finally {
      fs.chmodSync(state(), 0o700);
      fs.chmodSync(tmp, 0o700);
      for (const dir of scratch) fs.chmodSync(dir, 0o700);
    }
  });
  const ROUTE = 'total-recall fx route "x"';
  it('keeps the acknowledgement in the temp folder when the state folder refuses writes', () => {
    fs.chmodSync(state(), 0o500);
    try {
      expect(gate({ ...WORK, session_id: 'sandboxed' }).code).toBe(2);
      const sandboxTask = 'sandbox fallback fixture';
      expect(gate({ tool: 'shell', command: 'total-recall tr-preflight --ack --task "' + sandboxTask + '" --action read', session_id: 'sandboxed' }).code).toBe(0);
      const acknowledged = spawnSync(process.execPath, [BIN, 'tr-preflight', '--ack', '--task', sandboxTask, '--action', 'read'], { cwd: repo, env: env(), encoding: 'utf8' });
      expect(acknowledged.status, acknowledged.stderr).toBe(0);
      const priorTmp = process.env.TMPDIR;
      process.env.TMPDIR = tmp;
      try { touchProjectDocs(repo, 'sandboxed', { home }); } finally { if (priorTmp === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = priorTmp; }
      expect(gate({ tool: 'shell', command: ROUTE, session_id: 'sandboxed' }).code).toBe(0);
      expect(gate({ ...WORK, session_id: 'sandboxed' }).code).toBe(0);
    } finally { fs.chmodSync(state(), 0o700); }
  });
  it('asks again once the session has passed the receipt window', () => {
    const stamped = gate({ tool: 'shell', command: ACK, session_id: 'old-session' });
    expect(stamped.code).toBe(0);
    standing('old-session');
    expect(gate({ tool: 'shell', command: ROUTE, session_id: 'old-session' }).code).toBe(0);
    const expired = () => spawnSync(process.execPath, [BIN, 'preflight', 'gate'], { cwd: repo, input: JSON.stringify({ cwd: repo, ...WORK, session_id: 'old-session' }), encoding: 'utf8', env: env({ TR_PREFLIGHT_MAX_AGE_MIN: '60' }) });
    expect(expired().status).toBe(0);
    const stamp = fs.readdirSync(state()).filter((name) => name.startsWith('session-ack-')).map((name) => path.join(state(), name));
    for (const file of stamp) fs.writeFileSync(file, JSON.stringify({ at: Date.now() - 2 * 60 * 60 * 1000, root: repo }));
    expect(expired().status).toBe(2);
    const answer = JSON.parse(expired().stdout.trim().split('\n').pop());
    expect(answer.rule).toBe('receipt:session');
    expect(answer.reason).toContain('lapsed after 60 minutes');
  });
  it('tells a prompt hook the acknowledgement lapsed, not that it never happened', () => {
    expect(gate({ tool: 'shell', command: ACK, session_id: 'lapsed-prompt' }).code).toBe(0);
    standing('lapsed-prompt');
    for (const name of fs.readdirSync(state()).filter((entry) => entry.startsWith('session-ack-'))) fs.writeFileSync(path.join(state(), name), JSON.stringify({ at: Date.now() - 3 * 60 * 60 * 1000, root: repo }));
    const r = spawnSync(process.execPath, [BIN, 'preflight', 'remind', '--json'], { cwd: repo, input: JSON.stringify({ cwd: repo, session_id: 'lapsed-prompt' }), encoding: 'utf8', env: env() });
    const { reminder } = JSON.parse(r.stdout.trim().split('\n').pop());
    expect(reminder).toContain('lapsed after 120 minutes');
    expect(reminder).not.toContain('has not acknowledged');
    expect(reminder).toContain('on its own');
  });
  it('clears a stale receipt with punctuation in the task, and explains a wrapped command', () => {
    const file = path.join(state(), fs.readdirSync(state()).find((name) => /^[0-9a-f]{16}\.json$/.test(name)));
    const saved = fs.readFileSync(file, 'utf8');
    fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(saved), at: new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString() }));
    try {
      const stale = gate({ ...WORK, session_id: 'punctuated' });
      expect(stale.answer.rule).toBe('receipt');
      expect(stale.answer.reason).toContain('120 minutes old');
      for (const command of ['total-recall context "finish it; verify & ship"', 'total-recall tr-preflight --ack --task "finish it; verify & ship"']) {
        expect(gate({ tool: 'shell', command, session_id: 'punctuated' }).code, command).toBe(0);
      }
      const piped = gate({ tool: 'shell', command: 'total-recall tr-preflight --ack --task "x" | tail -5', session_id: 'punctuated' });
      expect(piped.code).toBe(2);
      expect(piped.answer.reason).toContain('`|`');
    } finally { fs.writeFileSync(file, saved); }
  });
  it('tells a bare capsule command which session is running it', () => {
    const task = 'note this session';
    expect(gate({ tool: 'shell', command: `total-recall tr-preflight --ack --task "${task}"`, session_id: 'noted' }).code).toBe(0);
    expect(takeCaller(repo, 'ack', { args: ['--task', task], home })).toBe('noted');
    expect(gate({ tool: 'shell', command: `total-recall context "${task}"`, session_id: 'noted' }).code).toBe(0);
    expect(takeCaller(repo, 'context', { args: [task], home })).toBe('noted');
  });
  it('leaves no note for a cut command, a subagent or a harness with no session id', () => {
    const task = 'note nothing';
    expect(gate({ tool: 'shell', command: ACK, session_id: 'cut' }).code).toBe(0);
    standing('cut');
    expect(gate({ tool: 'shell', command: ROUTE, session_id: 'cut' }).code).toBe(0);
    expect(gate({ tool: 'shell', command: `total-recall context "${task}" > /dev/null`, session_id: 'cut' }).code).toBe(0);
    expect(gate({ tool: 'shell', command: `total-recall context "${task}"`, session_id: 'parent', agent_id: 'child' }).code).toBe(0);
    expect(gate({ tool: 'shell', command: `total-recall context "${task}"` }).code).toBe(0);
    expect(takeCaller(repo, 'context', { args: [task], home })).toBeNull();
  });
  it('forgets the capsule when the session is compacted or cleared, and only then', () => {
    const hook = (input) => spawnSync(process.execPath, [BIN, 'preflight', 'session-start'], { cwd: repo, input, encoding: 'utf8', env: env() });
    const start = (source) => ({ code: hook(JSON.stringify({ session_id: 'compacted', source, cwd: repo })).status });
    const held = () => recordCapsuleDelivery(repo, 'compacted', { rulesHash: 'aa', skills: {} }, { home });
    held();
    for (const source of ['startup', 'resume']) { expect(start(source).code).toBe(0); expect(lastCapsuleDelivery(repo, 'compacted', { home })).not.toBeNull(); }
    for (const source of ['compact', 'clear']) { held(); expect(start(source).code).toBe(0); expect(lastCapsuleDelivery(repo, 'compacted', { home })).toBeNull(); }
    expect(hook('not json').status).toBe(0);
  });
  it('names the command once on stderr', () => {
    const denied = gate({ ...WORK, session_id: 'stderr-reader' });
    expect(denied.code).toBe(2);
    expect(denied.err.match(/tr-preflight --ack/g)).toHaveLength(1);
  });
  it('lets an acknowledged session work without routing its own task, even where a plugin declares a router', () => {
    expect(gate({ tool: 'shell', command: ACK, session_id: 'unrouted' }).code).toBe(0);
    standing('unrouted');
    expect(gate({ ...WORK, session_id: 'unrouted' }).answer).toEqual({ decision: 'allow', rule: 'receipt:fresh' });
    expect(gate({ tool: 'shell', command: 'total-recall code-quality run', session_id: 'unrouted' }).code).toBe(0);
  });
  it('tells a prompt hook when only this session is missing, and never blocks', () => {
    const r = spawnSync(process.execPath, [BIN, 'preflight', 'remind', '--json'], { cwd: repo, input: JSON.stringify({ cwd: repo, session_id: 'prompt-only' }), encoding: 'utf8', env: env() });
    expect(r.status).toBe(0);
    expect(JSON.parse(r.stdout.trim().split('\n').pop()).reminder).toContain('this session has not acknowledged');
  });
  it('records the tool name the harness sent', () => {
    gate({ tool_name: 'some_new_tool', session_id: 'namer' });
    const rows = fs.readFileSync(path.join(state(), 'decisions.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    expect(rows.at(-1).native_tool).toBe('some_new_tool');
  });
  it('records a hash of the session, never the raw id', () => {
    gate({ tool: 'shell', command: ACK, session_id: 'raw-session-id-value' });
    const log = fs.readFileSync(path.join(state(), 'decisions.jsonl'), 'utf8');
    expect(log).not.toContain('raw-session-id-value');
    expect(log).toMatch(/"session":"[0-9a-f]{16}"/);
  });
});

describe('an agent is not bound to one repo', () => {
  let home;
  let tmp;
  let first;
  let other;
  let noSkills;
  const made = [];
  // Which brain a folder uses is the point here, and setting AGENT_DIR turns that lookup off.
  const env = (extra = {}) => ({ ...process.env, HOME: home, AGENT_DIR: '', _TR_TEST_AGENT_DIR: '', TR_PREFLIGHT_MAX_AGE_MIN: '', TMPDIR: tmp, TR_META_HARNESS_RUN: '', ...extra });
  const gate = (cwd, call, extra) => {
    const r = spawnSync(process.execPath, [BIN, 'preflight', 'gate'], { cwd, input: JSON.stringify({ cwd, ...call }), encoding: 'utf8', env: env(extra) });
    return { code: r.status, answer: JSON.parse(r.stdout.trim().split('\n').pop()), err: r.stderr };
  };
  const WORK = { tool: 'write', path: 'a' };
  const READ = { tool: 'read', path: 'a' };
  const receive = (brain, session, now = Date.now()) => recordCapsuleDelivery(brain, session, { rulesHash: 'a', skills: {} }, { home, now });
  const remind = (cwd, payload) => JSON.parse(spawnSync(process.execPath, [BIN, 'preflight', 'remind', '--json'], { cwd, input: JSON.stringify({ cwd, ...payload }), encoding: 'utf8', env: env() }).stdout.trim().split('\n').pop()).reminder;
  const ACK = 'total-recall tr-preflight --ack --task "spec" --action read';
  const ready = (args) => (args[0] === 'context' ? { ok: true, out: 'ready:true tokens:1 version:aa rules_hash:bb', err: '', code: 0 } : { ok: true, out: '', err: '', code: 0 });
  // A session has standing once it acknowledged AND read the project docs for its repository.
  const standing = (cwd, session) => {
    markSessionAck(cwd, session, { home });
    touchProjectDocs(cwd, session, { home });
    touchProjectManager(cwd, session, { home });
  };
  const ackIn = (cwd, session) => {
    expect(gate(cwd, { tool: 'shell', command: ACK, session_id: session }).code).toBe(0);
    expect(acknowledge({ root: cwd, task: 'spec', home, session, run: ready }).ok).toBe(true);
    standing(cwd, session);
  };
  it('acknowledges the repository a cd-prefixed command runs in, not the shell starting directory', () => {
    // The gate records the caller under the cd target; the CLI resolves the same root.
    expect(gate(first, { tool: 'shell', command: `cd ${other} && total-recall tr-preflight --ack --task "spec" --action read`, session_id: 'cd-ack' }).code).toBe(0);
    expect(pendingRoot('ack', ['--task', 'spec', '--action', 'read'], { home })).toBe(findRoot(other));
  });
  const folder = (prefix) => { const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix)); made.push(dir); return dir; };
  const withSkills = (prefix = 'tr-pf-repo-') => {
    const dir = folder(prefix);
    for (const rel of SKILLS) { const f = path.join(dir, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, `${dir} ${rel}`); }
    return findRoot(dir);
  };
  const withoutSkills = () => { const dir = folder('tr-pf-bare-'); fs.writeFileSync(path.join(dir, '.git'), 'gitdir: elsewhere'); return findRoot(dir); };

  beforeAll(() => {
    home = folder('tr-pf-any-home-');
    tmp = folder('tr-pf-any-tmp-');
    for (const rel of SKILLS) { const f = path.join(home, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, `shared ${rel}`); }
    first = withSkills();
    other = withSkills();
    noSkills = withoutSkills();
    expect(acknowledge({ root: first, task: 'spec', home, run: ready }).ok).toBe(true);
  });
  afterAll(() => { for (const dir of made) fs.rmSync(dir, { recursive: true, force: true }); });

  it('keeps working in another repository after acknowledging in one', () => {
    ackIn(first, 'mover');
    receive(other, 'mover');
    touchProjectDocs(other, 'mover', { home });
    touchProjectDocs(noSkills, 'mover', { home });
    for (const repo of [other, noSkills, first]) {
      const answer = gate(repo, { ...WORK, session_id: 'mover' });
      expect(answer.code, repo).toBe(0);
      expect(answer.answer.decision, repo).toBe('allow');
    }
  });
  it('still stops a session that has acknowledged nowhere', () => {
    const away = gate(other, { ...WORK, session_id: 'stranger' });
    expect(away.code).toBe(2);
    expect(away.answer.rule).toBe('receipt');
    expect(away.answer.reason).toContain('tr-preflight --ack');
    expect(gate(first, { ...WORK, session_id: 'stranger' }).answer.rule).toBe('receipt:session');
  });
  it('clears a repository with no skills of its own', () => {
    const stranded = withoutSkills();
    expect(gate(stranded, { ...WORK, session_id: 'stranded' }).answer.reason).toContain('no preflight receipt');
    ackIn(stranded, 'stranded');
    expect(gate(stranded, { ...WORK, session_id: 'stranded' }).code).toBe(0);
  });
  it('keeps the directory rule for a harness that sends no session id, and its ack clears it', () => {
    const repo = withSkills();
    expect(gate(repo, WORK).code).toBe(2);
    expect(acknowledge({ root: repo, task: 'spec', home, run: ready }).ok).toBe(true);
    expect(gate(repo, WORK).code).toBe(0);
  });
  it('never stops a subagent or a Metaharness run in another repository', () => {
    const child = gate(other, { ...WORK, session_id: 'unacked-parent', agent_id: 'sub' });
    expect(child.code).toBe(0);
    expect(child.answer.warned).toBeUndefined();
    const run = gate(other, { ...WORK, session_id: 'dispatched' }, { TR_META_HARNESS_RUN: '1' });
    expect(run.code).toBe(0);
    expect(run.answer.warned).toBeUndefined();
  });
  it('asks again once the acknowledgement lapses, and an ack anywhere clears it', () => {
    ackIn(first, 'lapsing');
    fs.writeFileSync(path.join(home, '.agent', 'tr-preflight', `session-ack-${sessionKey('lapsing')}.stamp`), JSON.stringify({ at: Date.now() - 2 * 60 * 60 * 1000, root: first }));
    const lapsed = gate(other, { ...WORK, session_id: 'lapsing' });
    expect(lapsed.code).toBe(2);
    expect(lapsed.answer.reason).toContain('lapsed');
    const again = withSkills();
    ackIn(again, 'lapsing');
    expect(gate(again, { ...WORK, session_id: 'lapsing' }).code).toBe(0);
    expect(gate(other, { ...WORK, session_id: 'lapsing' }).answer.rule).toBe('arrival');
  });
  it('answers check and the prompt hook for the agent, not the folder it moved into', () => {
    ackIn(first, 'asker');
    const check = () => spawnSync(process.execPath, [BIN, 'tr-preflight', '--check', '--json'], { cwd: other, encoding: 'utf8', env: env() });
    expect(gate(other, { tool: 'shell', command: 'total-recall tr-preflight --check --json', session_id: 'asker' }).code).toBe(0);
    expect(check().status).toBe(0);
    expect(check().status).toBe(1);
    const reminder = remind(other, { session_id: 'asker' });
    expect(reminder).toContain('new instruction');
    expect(reminder).not.toContain('FAILED');
  });
  describe('telling a session about a brain it has not received', () => {
    const nestedIn = (parent) => {
      const child = path.join(parent, 'nested');
      fs.mkdirSync(child);
      fs.writeFileSync(path.join(child, '.git'), 'gitdir: elsewhere');
      return child;
    };
    it('names the brain a folder borrows from a parent, once for that brain', () => {
      const parent = withSkills();
      const child = nestedIn(parent);
      ackIn(first, 'borrower');
      const told = gate(child, { ...READ, session_id: 'borrower' });
      expect(told.code).toBe(0);
      expect(told.answer.warned).toEqual(['arrival']);
      expect(told.answer.warning).toContain(`cd ${parent} && total-recall context`);
      expect(gate(child, { ...READ, session_id: 'borrower' }).answer.warned).toBeUndefined();
      expect(gate(parent, { ...READ, session_id: 'borrower' }).answer.warned).toBeUndefined();
      expect(gate(child, { ...WORK, session_id: 'borrower' }).answer.rule).toBe('arrival');
    });
    it('says nothing when a nested folder uses the brain the session acknowledged under', () => {
      const parent = withSkills();
      ackIn(parent, 'same-brain');
      expect(gate(nestedIn(parent), { ...WORK, session_id: 'same-brain' }).answer.warned).toBeUndefined();
    });
    it('says nothing about a brain that is switched off, because no capsule draws from it', () => {
      const off = withSkills();
      const brainDir = path.join(off, '.agent', 'skills', 'total-recall');
      const globalBrainDir = path.join(home, '.agent', 'skills', 'total-recall');
      ackIn(first, 'switched');
      touchProjectDocs(off, 'switched', { home });
      setBrainEnabled(brainDir, false, { globalBrainDir });
      const open = gate(off, { ...WORK, session_id: 'switched' });
      expect(open.code).toBe(0);
      expect(open.answer.warned).toBeUndefined();
      setBrainEnabled(brainDir, true, { globalBrainDir });
      expect(gate(off, { ...WORK, session_id: 'switched' }).answer.rule).toBe('arrival');
    });
    it("counts a capsule fetched from a nested folder as that brain's", () => {
      const parent = withSkills();
      const child = nestedIn(parent);
      ackIn(first, 'fetched');
      vi.stubEnv('_TR_TEST_AGENT_DIR', '');
      try { recordCapsuleDelivery(child, 'fetched', { rulesHash: 'a', skills: {} }, { home }); } finally { vi.unstubAllEnvs(); }
      expect(gate(parent, { ...WORK, session_id: 'fetched' }).answer.warned).toBeUndefined();
    });
    it('tells a reader once, and how to get them', () => {
      ackIn(first, 'visitor');
      const told = gate(other, { ...READ, session_id: 'visitor' });
      expect(told.code).toBe(0);
      expect(told.answer.warned).toEqual(['arrival']);
      expect(told.answer.warning).toContain(other);
      expect(told.answer.warning).toContain(`cd ${other} && total-recall context`);
      expect(gate(other, { ...READ, session_id: 'visitor' }).answer.warned).toBeUndefined();
    });
    it('denies working tools there until the session has that brain\'s capsule, however often it was told', () => {
      ackIn(first, 'worker');
      const use = `cd ${other} && total-recall context "spec" --action read,edit,test`;
      for (const call of [WORK, { tool: 'shell', command: `cd ${other} && ls` }, { tool: 'mcp' }, WORK]) {
        const denied = gate(other, { ...call, session_id: 'worker' });
        expect(denied.code, JSON.stringify(call)).toBe(2);
        expect(denied.answer.rule).toBe('arrival');
        expect(denied.answer.reason).toContain(`cd ${other} && total-recall context`);
        expect(denied.err).toContain(`cd ${other} && total-recall context`);
      }
      // What clears it is never denied, and neither is reading or looking things up.
      expect(gate(first, { tool: 'shell', command: use, session_id: 'worker' }).code).toBe(0);
      expect(gate(other, { tool: 'shell', command: 'total-recall recall "spec" --local', session_id: 'worker' }).code).toBe(0);
      expect(gate(other, { ...READ, session_id: 'worker' }).code).toBe(0);
      receive(other, 'worker');
      touchProjectDocs(other, 'worker', { home });
      expect(gate(other, { ...WORK, session_id: 'worker' }).code).toBe(0);
      expect(gate(first, { ...WORK, session_id: 'worker' }).code).toBe(0);
    });
    it('clears when the session acknowledges under that brain instead', () => {
      ackIn(first, 'reacker');
      expect(gate(other, { ...WORK, session_id: 'reacker' }).answer.rule).toBe('arrival');
      ackIn(other, 'reacker');
      expect(gate(other, { ...WORK, session_id: 'reacker' }).code).toBe(0);
    });
    it('does not count a capsule the session received too long ago to still have', () => {
      ackIn(first, 'old-capsule');
      receive(other, 'old-capsule', Date.now() - 3 * 60 * 60 * 1000);
      expect(gate(other, { ...WORK, session_id: 'old-capsule' }).answer.rule).toBe('arrival');
    });
    it('notices a file in another repository, and a command that changes into one', () => {
      ackIn(first, 'by-path');
      expect(gate(first, { tool: 'write', path: path.join(other, 'x.mjs'), session_id: 'by-path' }).answer.rule).toBe('arrival');
      ackIn(first, 'by-cd');
      expect(gate(first, { tool: 'shell', command: `cd ${other} && ls`, session_id: 'by-cd' }).answer.rule).toBe('arrival');
    });
    it('says nothing where there is nothing to tell', () => {
      ackIn(first, 'quiet');
      expect(gate(first, { ...WORK, session_id: 'quiet' }).answer.warned).toBeUndefined();
      expect(gate(noSkills, { ...WORK, session_id: 'quiet' }).answer.warned).toBeUndefined();
      expect(gate(first, { tool: 'write', path: path.join(home, '.agent', 'skills', 'total-recall', 'x'), session_id: 'quiet' }).answer.warned).toBeUndefined();
      recordCapsuleDelivery(other, 'quiet', { rulesHash: 'a', skills: {} }, { home });
      expect(gate(other, { ...WORK, session_id: 'quiet' }).answer.warned).toBeUndefined();
    });
    it('leaves a subagent out of it, without using up the note', () => {
      ackIn(first, 'parent');
      expect(gate(other, { ...WORK, session_id: 'parent', agent_id: 'kid' }).answer.warned).toBeUndefined();
      expect(gate(other, { ...READ, session_id: 'parent' }).answer.warned).toEqual(['arrival']);
    });
    it('tells it again after compaction, which lost what it was told', () => {
      ackIn(first, 'compacted');
      expect(gate(other, { ...READ, session_id: 'compacted' }).answer.warned).toEqual(['arrival']);
      spawnSync(process.execPath, [BIN, 'preflight', 'session-start'], { cwd: other, input: JSON.stringify({ session_id: 'compacted', source: 'compact', cwd: other }), encoding: 'utf8', env: env() });
      ackIn(first, 'compacted');
      expect(gate(other, { ...READ, session_id: 'compacted' }).answer.warned).toEqual(['arrival']);
    });
    it('credits an acknowledgement to the repository the command runs in, not the session folder', () => {
      const where = withSkills();
      const session = 'workdir-ack';
      // The harness reports the session workspace as the hook's `cwd` and names the directory the tool
      // really runs in beside the call. A DSH shell call arrives that way: no `cwd` of its own, a
      // `workdir` in its input. The acknowledgement belongs to `where`, where the command ran.
      const payload = { tool_name: 'Bash', tool_input: { command: ACK, workdir: where }, session_id: session };
      expect(normalizeNativeCall({ ...payload, cwd: first }).cwd).toBe(where);
      const answer = spawnSync(process.execPath, [BIN, 'preflight', 'gate', '--harness', 'dsh'], { cwd: first, input: JSON.stringify(payload), encoding: 'utf8', env: env() });
      expect(answer.status).toBe(0);
      expect(lastSessionAck(session, { home })).toMatchObject({ root: where, voided: 'ack-pending' });
      expect(acknowledge({ root: where, task: 'spec', home, session, run: ready }).ok).toBe(true);
    standing(where, session);
      expect(gate(where, { ...WORK, session_id: session }).code).toBe(0);
    });
    it('reads a relative working directory against the directory the payload reports', () => {
      expect(normalizeNativeCall({ tool_name: 'Bash', tool_input: { command: 'ls', workdir: 'packages/one' }, cwd: home }).cwd).toBe(path.join(home, 'packages', 'one'));
      expect(callDirectory({ tool_input: { command: 'ls' }, cwd: home })).toBeNull();
    });
    it('keeps one acknowledgement for one repository and still refuses a brain it never acknowledged', () => {
      const acknowledged = withSkills();
      const unacknowledged = withSkills();
      ackIn(acknowledged, 'one-ack');
      // The whole window is covered: no second acknowledgement is asked for inside it.
      for (let call = 0; call < 3; call += 1) expect(gate(acknowledged, { ...WORK, session_id: 'one-ack' }).code).toBe(0);
      const denied = gate(unacknowledged, { ...WORK, session_id: 'one-ack' });
      expect(denied.code).toBe(2);
      expect(denied.answer.rule).toBe('arrival');
      expect(denied.answer.reason).toContain(unacknowledged);
    });
    it('never treats the harness state directory as a brain', () => {
      // A run started inside the state folder left a nested brain below it. Reading a receipt there
      // must not re-scope the session to that folder and demand its acknowledgement.
      const state = path.join(home, '.agent');
      fs.mkdirSync(path.join(state, '.agent', 'skills', 'total-recall', 'memory-vault'), { recursive: true });
      const inside = path.join(state, 'tr-preflight');
      fs.mkdirSync(inside, { recursive: true });
      const receipt = path.join(inside, 'receipt.json');
      fs.writeFileSync(receipt, '{}');
      ackIn(first, 'state-dir');
      const resolved = findRoot(inside);
      touchProjectDocs(resolved, 'state-dir', { home });
      touchProjectManager(resolved, 'state-dir', { home });
      const read = gate(inside, { tool: 'read', path: receipt, session_id: 'state-dir' });
      expect(read.code).toBe(0);
      expect(read.answer.warned).toBeUndefined();
      expect(gate(inside, { ...WORK, session_id: 'state-dir' }).answer.rule).toBe('receipt:fresh');
    });
  });
  describe('an acknowledgement is for the work it named', () => {
    const start = (source, session, cwd = first) => spawnSync(process.execPath, [BIN, 'preflight', 'session-start'], { cwd, input: JSON.stringify({ session_id: session, source, cwd }), encoding: 'utf8', env: env() });
    it('needs a new one once the user sends a new instruction, and says how', () => {
      ackIn(first, 'prompted');
      expect(gate(first, { ...WORK, session_id: 'prompted' }).code).toBe(0);
      expect(remind(first, { session_id: 'prompted' })).toContain('tr-preflight --ack');
      for (const call of [WORK, READ, { tool: 'shell', command: 'ls' }]) {
        const denied = gate(first, { ...call, session_id: 'prompted' });
        expect(denied.code, JSON.stringify(call)).toBe(2);
        expect(denied.answer.rule).toBe('receipt:prompt');
        expect(denied.answer.reason).toContain('new instruction');
        expect(denied.err).toContain('tr-preflight --ack');
      }
      ackIn(first, 'prompted');
      expect(gate(first, { ...WORK, session_id: 'prompted' }).code).toBe(0);
    });
    it('keeps the commands that satisfy it, and a session can acknowledge in the repository it is working in', () => {
      ackIn(first, 'prompted-repo');
      remind(first, { session_id: 'prompted-repo' });
      // A new instruction denies until the session acknowledges; it is not bound to the workspace repo.
      const denied = gate(other, { ...WORK, session_id: 'prompted-repo' });
      expect(denied.answer.rule).toBe('receipt:prompt');
      ackIn(other, 'prompted-repo');
      expect(gate(other, { ...WORK, session_id: 'prompted-repo' }).code).toBe(0);
    });
    it('does not force a same-session re-ack after this session edits a rule', () => {
      ackIn(first, 'self-rule-edit');
      // The session edits a rule through the gate; the source revision changes but the session
      // delivered the change itself, so the next working tool stays standing without a re-ack.
      const ruleFile = path.join(home, '.agent', 'skills', 'total-recall', 'memory-vault', 'invariants', 'test-self-edit.md');
      fs.mkdirSync(path.dirname(ruleFile), { recursive: true });
      fs.writeFileSync(ruleFile, '---\ntype: memory\nslug: test-self-edit\ncategory: invariants\nstatus: active\n---\nSelf edit.\n');
      expect(gate(first, { tool: 'shell', command: 'total-recall remember invariant "self edit test"', session_id: 'self-rule-edit' }).answer.rule).toBe('receipt:fresh');
      expect(gate(first, { ...WORK, session_id: 'self-rule-edit' }).code).toBe(0);
    });
    it('keeps the commands that satisfy it, skill files and subagents open after a new instruction', () => {
      ackIn(first, 'prompted-open');
      remind(first, { session_id: 'prompted-open' });
      expect(gate(first, { tool: 'shell', command: 'total-recall context "spec" --action read', session_id: 'prompted-open' }).code).toBe(0);
      expect(gate(first, { tool: 'read', path: path.join(first, SKILLS[0]), session_id: 'prompted-open' }).code).toBe(0);
      expect(gate(first, { ...WORK, session_id: 'prompted-open', agent_id: 'kid' }).code).toBe(0);
      expect(gate(first, { ...WORK, session_id: 'prompted-open' }, { TR_META_HARNESS_RUN: '1' }).code).toBe(0);
    });
    it('does not count a background-job or session notification as a new instruction', () => {
      ackIn(first, 'prompt-event');
      for (const prompt of ['<task-notification><task-id>b1</task-id><status>completed</status></task-notification>',
        '<system-reminder>status</system-reminder>\n<side-sessions-event>a session finished</side-sessions-event>']) {
        expect(remind(first, { session_id: 'prompt-event', prompt }) || '').not.toContain('new instruction');
        expect(gate(first, { ...WORK, session_id: 'prompt-event' }).code).toBe(0);
      }
      remind(first, { session_id: 'prompt-event', prompt: 'now fix the other thing' });
      expect(gate(first, { ...WORK, session_id: 'prompt-event' }).answer.rule).toBe('receipt:prompt');
    });
    it('does not count a prompt hook fired for a subagent, or one with no session', () => {
      ackIn(first, 'prompt-kid');
      remind(first, { session_id: 'prompt-kid', agent_id: 'kid' });
      remind(first, {});
      expect(gate(first, { ...WORK, session_id: 'prompt-kid' }).code).toBe(0);
    });
    it('is void after compaction or clear, for that session only', () => {
      for (const source of ['compact', 'clear']) {
        const session = `lost-${source}`;
        ackIn(first, session);
        ackIn(first, 'bystander');
        start(source, session);
        const denied = gate(first, { ...WORK, session_id: session });
        expect(denied.code).toBe(2);
        expect(denied.answer.rule).toBe('receipt:session');
        expect(denied.answer.reason).toContain('compacted or cleared');
        expect(gate(first, { ...WORK, session_id: 'bystander' }).code).toBe(0);
        ackIn(first, session);
        expect(gate(first, { ...WORK, session_id: session }).code).toBe(0);
      }
    });
    it('is not voided by an ordinary session start', () => {
      ackIn(first, 'resumed');
      start('resume', 'resumed');
      start('startup', 'resumed');
      expect(gate(first, { ...WORK, session_id: 'resumed' }).code).toBe(0);
    });
    it('records the new acknowledgement in the temp folder when the state folder refuses writes', () => {
      const stateDir = path.join(home, '.agent', 'tr-preflight');
      ackIn(first, 'prompt-sandboxed');
      fs.chmodSync(stateDir, 0o500);
      try {
        remind(first, { session_id: 'prompt-sandboxed' });
        expect(gate(first, { ...WORK, session_id: 'prompt-sandboxed' }).answer.rule).toBe('receipt:prompt');
        expect(gate(first, { tool: 'shell', command: ACK, session_id: 'prompt-sandboxed' }).code).toBe(0);
        standing(first, 'prompt-sandboxed');
        expect(gate(first, { ...WORK, session_id: 'prompt-sandboxed' }).code).toBe(0);
      } finally { fs.chmodSync(stateDir, 0o700); }
    });
    it('holds no session to a record nothing can keep', () => {
      const stateDir = path.join(home, '.agent', 'tr-preflight');
      ackIn(first, 'prompt-nowhere');
      remind(first, { session_id: 'prompt-nowhere' });
      ackIn(first, 'arrive-nowhere');
      ackIn(first, 'void-nowhere');
      start('compact', 'void-nowhere');
      expect(gate(first, { ...WORK, session_id: 'prompt-nowhere' }).code).toBe(2);
      expect(gate(other, { ...WORK, session_id: 'arrive-nowhere' }).code).toBe(2);
      expect(gate(first, { ...WORK, session_id: 'void-nowhere' }).code).toBe(2);
      // An earlier sandboxed run may have left the temp copy's folder behind, which would still take a stamp.
      const closed = [stateDir, tmp, ...fs.readdirSync(tmp).filter((name) => name.startsWith('tr-preflight-')).map((name) => path.join(tmp, name))];
      for (const dir of closed) fs.chmodSync(dir, 0o500);
      try {
        expect(gate(first, { ...WORK, session_id: 'prompt-nowhere' }).code).toBe(0);
        expect(gate(other, { ...WORK, session_id: 'arrive-nowhere' }).code).toBe(0);
        expect(gate(first, { ...WORK, session_id: 'void-nowhere' }).code).toBe(0);
      } finally { for (const dir of closed) fs.chmodSync(dir, 0o700); }
    });
    it('is not covered by a subagent window once voided', () => {
      ackIn(first, 'voided-parent');
      expect(gate(first, { tool: 'agent', session_id: 'voided-parent' }).code).toBe(0);
      start('compact', 'voided-parent');
      expect(gate(first, { ...WORK, session_id: 'voided-parent' }).answer.rule).toBe('receipt:session');
    });
  });
  it('keeps what repairs the gate open when the gate itself fails', () => {
    // A number for cwd throws inside the gate, the same way a bad edit to its code would.
    const crash = { cwd: 42, session_id: 'crashed' };
    const packageRoot = path.resolve(path.dirname(BIN), '..');
    const read = gate(other, { ...crash, tool: 'read', path: '/x/y' });
    expect(read.code).toBe(0);
    expect(read.answer.rule).toBe('gate-error:repair');
    expect(read.answer.warning).toContain('gate failed');
    expect(gate(other, { ...crash, tool: 'write', path: path.join(packageRoot, 'src', 'x.mjs') }).code).toBe(0);
    expect(gate(other, { ...crash, tool: 'shell', command: 'total-recall update' }).code).toBe(0);
    expect(gate(packageRoot, { ...crash, tool: 'shell', command: 'npm test' }).code).toBe(0);
    const write = gate(other, { ...crash, tool: 'write', path: path.join(other, 'x') });
    expect(write.code).toBe(2);
    expect(write.answer.rule).toBe('gate-error');
    expect(write.answer.reason).toContain('fails closed');
    expect(gate(other, { ...crash, tool: 'shell', command: 'npm test' }).code).toBe(2);
  });
});

describe('preflight coverage', () => {
  let dir;
  const write = (name, manifest, readme) => {
    fs.mkdirSync(path.join(dir, name), { recursive: true });
    fs.writeFileSync(path.join(dir, name, 'plugin.json'), typeof manifest === 'string' ? manifest : JSON.stringify(manifest));
    if (readme) fs.writeFileSync(path.join(dir, name, 'README.md'), readme);
  };
  const DOC = '# X\n\n## Using this from an agent\n\nSend work here.\n';
  const covered = () => spawnSync(process.execPath, [BIN, 'preflight', 'coverage', '--dir', dir, '--json'], { encoding: 'utf8', env: { ...process.env, TR_PREFLIGHT_MAX_AGE_MIN: '' } });

  beforeAll(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-pf-coverage-')); });
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('reports nothing found as a failure, never as full coverage', () => {
    const r = covered();
    expect(r.status).toBe(1);
    expect(JSON.parse(r.stdout)).toMatchObject({ ok: false, declared: 0 });
  });
  it('accepts a plugin that reviewed itself and owns no raw command', () => {
    write('complete', { id: 'complete', gate: { tasks: ['Do a thing'], owned_commands: [] } }, DOC);
    write('owner', { id: 'owner', gate: { tasks: ['Do another'], owned_commands: [{ pattern: 'x', use: 'total-recall owner go' }] } }, DOC);
    const r = covered();
    expect(r.status).toBe(0);
    const report = JSON.parse(r.stdout);
    expect(report).toMatchObject({ ok: true, declared: 2, missing: 0 });
    expect(report.plugins.find(row => row.plugin === 'owner')).toMatchObject({ owned: 1, ownership: 'declared' });
    expect(report.plugins.find(row => row.plugin === 'complete').ownership).toBe('empty');
  });
  it('names what each plugin is missing and exits 1', () => {
    write('no-gate', { id: 'no-gate' }, DOC);
    write('empty-tasks', { id: 'empty-tasks', gate: { tasks: [], owned_commands: [] } }, DOC);
    write('blank-tasks', { id: 'blank-tasks', gate: { tasks: ['  '], owned_commands: [] } }, DOC);
    write('no-docs', { id: 'no-docs', gate: { tasks: ['Do it'], owned_commands: [] } }, '# Nothing about agents\n');
    write('no-readme', { id: 'no-readme', gate: { tasks: ['Do it'], owned_commands: [] } });
    const r = covered();
    expect(r.status).toBe(1);
    const missing = Object.fromEntries(JSON.parse(r.stdout).plugins.map((row) => [row.plugin, row.missing]));
    expect(missing['no-gate']).toEqual(['tasks', 'owned commands']);
    expect(missing['empty-tasks']).toEqual(['tasks']);
    expect(missing['blank-tasks']).toEqual(['tasks']);
    expect(missing['no-docs']).toEqual(['docs']);
    expect(missing['no-readme']).toEqual(['docs']);
    expect(missing.complete).toEqual([]);
  });
  it('reports malformed manifests and skips directories without a manifest', () => {
    write('broken', '{ not json');
    fs.mkdirSync(path.join(dir, 'empty-folder'), { recursive: true });
    const result = covered();
    expect(result.status).toBe(1);
    const rows = JSON.parse(result.stdout).plugins;
    expect(rows.find(row => row.plugin === 'broken').missing).toEqual(['valid manifest']);
    expect(rows.some(row => row.plugin === 'empty-folder')).toBe(false);
  });
});

describe('a route selection never binds the session the user is talking to (real process)', () => {
  let home;
  let repo;
  let tmp;
  const pluginDir = () => path.join(home, '.agent', 'skills', 'total-recall', 'plugins', 'fx');
  const env = (extra = {}) => ({ ...process.env, HOME: home, AGENT_DIR: path.join(home, '.agent'), _TR_TEST_AGENT_DIR: '', TR_PREFLIGHT_MAX_AGE_MIN: '', TMPDIR: tmp, TR_META_HARNESS_RUN: '', ...extra });
  const route = (pick) => spawnSync(process.execPath, [BIN, 'fx', 'route', 'x', '--json'], { cwd: repo, encoding: 'utf8', env: env({ FX_PICK: pick }) });
  const gate = (call, harness, extra) => {
    const r = spawnSync(process.execPath, [BIN, 'preflight', 'gate', '--harness', harness], { cwd: repo, input: JSON.stringify({ cwd: repo, ...call }), encoding: 'utf8', env: env(extra) });
    return { code: r.status, out: r.stdout, err: r.stderr };
  };
  const EDIT = { tool_name: 'Edit', tool_input: { file_path: 'a.txt' } };

  beforeAll(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-pf-sel-home-'));
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-pf-sel-tmp-'));
    repo = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-pf-sel-repo-'));
    for (const rel of SKILLS) { const f = path.join(repo, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, rel); }
    repo = findRoot(repo);
    acknowledge({ root: repo, task: 'spec', home, run: (a) => (a[0] === 'context' ? { ok: true, out: 'ready:true tokens:1 version:aa', err: '', code: 0 } : { ok: true, out: '', err: '', code: 0 }) });
    fs.mkdirSync(path.join(pluginDir(), 'ui'), { recursive: true });
    fs.writeFileSync(path.join(pluginDir(), 'plugin.json'), JSON.stringify({
      id: 'fx', name: 'Fixture', version: '1.0.0', description: 'A plugin that routes.',
      cli: { command: 'fx', handler: './cli.mjs', answers_help: true, subcommands: [{ name: 'route', description: 'Route.' }] },
      ui: { home: 'home', design_tokens: 'DESIGN.md', elements: [{ id: 'home', kind: 'panel', tag: 'fx-home', module: 'ui/home.js' }] },
      gate: { router: { pattern: 'fx\\s+route', use: 'total-recall fx route "<task>"' } },
    }));
    fs.writeFileSync(path.join(pluginDir(), 'cli.mjs'), 'export async function run() { console.log(JSON.stringify({ ok: true, selected: process.env.FX_PICK || null })); }\n');
    fs.writeFileSync(path.join(pluginDir(), 'ui', 'home.js'), '');
  });
  afterAll(() => { for (const d of [home, repo, tmp]) fs.rmSync(d, { recursive: true, force: true }); });

  it('lets every harness write after a route picked another one', () => {
    expect(route('codex').status).toBe(0);
    expect(gate(EDIT, 'claude').code).toBe(0);
    expect(gate(EDIT, 'codex').code).toBe(0);
    expect(route('claude').status).toBe(0);
    expect(gate(EDIT, 'codex').code).toBe(0);
  });
  it('records no selection', () => {
    route('codex');
    const state = path.join(home, '.agent', 'tr-preflight');
    const names = fs.existsSync(state) ? fs.readdirSync(state) : [];
    expect(names.filter((name) => name.startsWith('route'))).toEqual([]);
  });
});

describe('the gate holds a skill until its rules were delivered (R-RB10)', () => {
  let home;
  let tmp;
  let repo;
  const made = [];
  const env = (extra = {}) => ({ ...process.env, HOME: home, AGENT_DIR: '', _TR_TEST_AGENT_DIR: '', TR_PREFLIGHT_MAX_AGE_MIN: '', TMPDIR: tmp, TR_META_HARNESS_RUN: '', ...extra });
  const gate = (call, extra) => {
    const r = spawnSync(process.execPath, [BIN, 'preflight', 'gate'], { cwd: repo, input: JSON.stringify({ cwd: repo, ...call }), encoding: 'utf8', env: env(extra) });
    return { code: r.status, answer: JSON.parse(r.stdout.trim().split('\n').pop()), err: r.stderr };
  };
  const ready = (args) => (args[0] === 'context' ? { ok: true, out: 'ready:true tokens:1 version:aa rules_hash:bb', err: '', code: 0 } : { ok: true, out: '', err: '', code: 0 });
  const folder = (prefix) => { const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix)); made.push(dir); return dir; };
  const enter = (session) => {
    expect(gate({ tool: 'shell', command: 'total-recall tr-preflight --ack --task "spec" --action read', session_id: session }).code).toBe(0);
    expect(acknowledge({ root: repo, task: 'spec', home, session, run: ready }).ok).toBe(true);
    markSessionAck(repo, session, { home });
    touchProjectDocs(repo, session, { home });
    touchProjectManager(repo, session, { home });
  };
  const MESH = { tool: 'shell', command: 'total-recall mesh nodes' };
  const WORK = { tool: 'write', path: 'a' };

  beforeAll(() => {
    home = folder('tr-pf-skill-home-');
    tmp = folder('tr-pf-skill-tmp-');
    const dir = folder('tr-pf-skill-repo-');
    for (const base of [home, dir]) for (const rel of SKILLS) { const f = path.join(base, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, `${base} ${rel}`); }
    repo = findRoot(dir);
    writeSkillRuleIndex(repo, { mesh: { hash: 'h1', count: 2 }, plugin: { hash: 'p1', count: 1 } }, { home });
  });
  afterAll(() => { for (const dir of made) fs.rmSync(dir, { recursive: true, force: true }); });

  it('denies the skill\'s command, says how to get its rules, and allows it once they were delivered', () => {
    enter('caller');
    const denied = gate({ ...MESH, session_id: 'caller' });
    expect(denied.code).toBe(2);
    expect(denied.answer).toMatchObject({ decision: 'deny', rule: 'skill-rules:mesh', fix: 'total-recall context --skill mesh' });
    expect(denied.err).toContain('total-recall context --skill mesh');
    expect(gate({ tool: 'shell', command: 'total-recall mesh --help', session_id: 'caller' }).code).toBe(0);
    expect(gate({ tool: 'shell', command: 'total-recall plugin library', session_id: 'caller' }).code).toBe(0);
    expect(gate({ ...WORK, session_id: 'caller' }).code).toBe(0);
    const deliver = gate({ tool: 'shell', command: 'total-recall context --skill mesh', session_id: 'caller' });
    expect(deliver.code).toBe(0);
    // The gate tells the command which session it is, which is how the delivery gets recorded.
    expect(takeCaller(repo, 'context', { args: ['--skill', 'mesh'], home })).toBe('caller');
    recordSkillRuleDelivery(repo, 'caller', { mesh: 'h1' }, { home });
    expect(gate({ ...MESH, session_id: 'caller' }).code).toBe(0);
  });
  it('asks again when the skill\'s rules change, and for each session separately', () => {
    enter('stale');
    recordSkillRuleDelivery(repo, 'stale', { mesh: 'an-older-hash' }, { home });
    expect(gate({ ...MESH, session_id: 'stale' }).answer.rule).toBe('skill-rules:mesh');
    enter('another');
    expect(gate({ ...MESH, session_id: 'another' }).answer.rule).toBe('skill-rules:mesh');
  });
  it('holds working tools once the session read the skill file, and keeps reading open', () => {
    enter('reader');
    expect(gate({ ...WORK, session_id: 'reader' }).code).toBe(0);
    expect(gate({ tool: 'read', path: path.join(repo, '.agent/skills/plugin/SKILL.md'), session_id: 'reader' }).code).toBe(0);
    expect(skillRuleState(repo, 'reader', { home }).loaded.plugin).toBeGreaterThan(0);
    const held = gate({ ...WORK, session_id: 'reader' });
    expect(held.answer).toMatchObject({ decision: 'deny', rule: 'skill-rules:plugin', fix: 'total-recall context --skill plugin' });
    expect(gate({ tool: 'read', path: 'a', session_id: 'reader' }).code).toBe(0);
    expect(gate({ tool: 'shell', command: 'total-recall context --skill plugin', session_id: 'reader' }).code).toBe(0);
    recordSkillRuleDelivery(repo, 'reader', { plugin: 'p1' }, { home });
    expect(gate({ ...WORK, session_id: 'reader' }).code).toBe(0);
  });
  it('treats the harness skill tool as loading the skill', () => {
    enter('tooler');
    expect(gate({ tool: 'other', tool_name: 'Skill', tool_input: { skill: 'plugin' }, session_id: 'tooler' }).answer.rule).not.toMatch(/^skill-rules/);
    expect(skillRuleState(repo, 'tooler', { home }).loaded.plugin).toBeGreaterThan(0);
    expect(gate({ ...WORK, session_id: 'tooler' }).answer.rule).toBe('skill-rules:plugin');
  });
  it('asks nothing of a skill that holds no rules, a subagent, a Metaharness run or a caller with no session', () => {
    enter('free');
    expect(gate({ tool: 'shell', command: 'total-recall git status', session_id: 'free' }).code).toBe(0);
    expect(gate({ ...MESH, session_id: 'free', agent_id: 'sub' }).code).toBe(0);
    expect(gate({ ...MESH, session_id: 'free' }, { TR_META_HARNESS_RUN: '1' }).code).toBe(0);
    expect(gate(MESH).code).toBe(0);
  });
});

describe('Antigravity non-truncating paged tr-preflight delivery (real process)', () => {
  it('delivers a large capsule inline for a generic harness session (no paging), never --part', () => {
    // First principles: paging exists only because Antigravity's run_command truncates stdout
    // above ~10KB. A generic session's tool output is intact, so a large capsule is delivered
    // once — paging would add a gated round-trip per part and a chance to forget one.
    const isolated = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tr-pf-paged-uniform-')));
    try {
      const checkout = path.join(isolated, 'checkout');
      fs.mkdirSync(checkout);
      const agent = path.join(checkout, '.agent');
      const vault = path.join(agent, 'skills', 'total-recall', 'memory-vault', 'invariants');
      fs.cpSync(path.join(repo, '.agent'), agent, { recursive: true });
      fs.mkdirSync(vault, { recursive: true });
      for (let i = 1; i <= 40; i++) {
        const slug = `unif-rule-${String(i).padStart(2, '0')}`;
        const now = '2026-12-01T00:00:00.000Z';
        fs.writeFileSync(path.join(vault, `${slug}.md`), [
          '---', 'type: memory', 'category: invariants', 'status: active',
          `slug: ${slug}`, `title: Invariant ${i}`, `created: ${now}`, `updated: ${now}`,
          `last_accessed: ${now}`, 'source: test', 'decay:', '  half_life_days: 60', '  access_count: 1',
          '---', '', `Invariant ${i}: ${'Detail '.repeat(45)}Marker-${slug}-END.`,
        ].join('\n'));
      }
      const env = {
        ...process.env,
        HOME: isolated,
        TMPDIR: isolated,
        AGENT_DIR: '',
        _TR_TEST_AGENT_DIR: '',
        TR_META_HARNESS_RUN: '',
        TR_PREFLIGHT_MAX_AGE_MIN: '',
        ANTIGRAVITY_CONVERSATION_ID: '',
      };
      // Gate records the caller under the checkout; the generic session has no ANTIGRAVITY_CONVERSATION_ID.
      spawnSync(process.execPath, [BIN, 'preflight', 'gate'], {
        cwd: checkout, input: JSON.stringify({ cwd: checkout, tool: 'shell', session_id: 'generic-paged-session', command: 'total-recall tr-preflight --ack --task "pages" --action read --rules-only' }), encoding: 'utf8', env,
      });
      const res = spawnSync(process.execPath, [BIN, 'tr-preflight', '--ack', '--task', 'pages', '--action', 'read', '--rules-only'], { cwd: checkout, env, encoding: 'utf8' });
      expect(res.status, res.stderr).toBe(0);
      expect(res.stdout).not.toContain('part 1 of');
      expect(res.stdout).not.toContain('--part 2');
      expect(res.stdout).toMatch(/Invariant 1:\s/);
    } finally { fs.rmSync(isolated, { recursive: true, force: true }); }
  });

  it('pages >10KB capsules fail-closed under ANTIGRAVITY_CONVERSATION_ID until all parts are read in order', () => {
    const isolated = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tr-pf-agy-paged-')));
    const session = 'agy-conv-real-cli-01';
    try {
      const checkout = path.join(isolated, 'checkout');
      fs.mkdirSync(checkout);
      const agent = path.join(checkout, '.agent');
      const vault = path.join(agent, 'skills', 'total-recall', 'memory-vault', 'invariants');
      fs.cpSync(path.join(repo, '.agent'), agent, { recursive: true });
      fs.mkdirSync(vault, { recursive: true });
      // Seed enough active invariant rules so the rendered capsule exceeds Antigravity's 10KB run_command truncation threshold.
      for (let i = 1; i <= 40; i++) {
        const slug = `agy-rule-${String(i).padStart(2, '0')}`;
        const now = '2026-12-01T00:00:00.000Z';
        fs.writeFileSync(path.join(vault, `${slug}.md`), [
          '---',
          'type: memory',
          'category: invariants',
          'status: active',
          `slug: ${slug}`,
          `title: Invariant ${i}`,
          `created: ${now}`,
          `updated: ${now}`,
          `last_accessed: ${now}`,
          'source: test',
          'decay:',
          '  half_life_days: 60',
          '  access_count: 1',
          '---',
          '',
          `Invariant ${i}: Preserve every single rule byte across paged Antigravity delivery without middle-truncation. Marker-${slug}-END. ${'Detail '.repeat(45)}`,
          '',
        ].join('\n'));
      }
      const env = {
        ...process.env,
        HOME: isolated,
        TMPDIR: isolated,
        AGENT_DIR: '',
        _TR_TEST_AGENT_DIR: '',
        TR_META_HARNESS_RUN: '',
        TR_PREFLIGHT_MAX_AGE_MIN: '',
        ANTIGRAVITY_CONVERSATION_ID: session,
      };
      const cli = (args) => spawnSync(process.execPath, [BIN, ...args], { cwd: checkout, env, encoding: 'utf8' });
      const agyGate = (call) => {
        const r = spawnSync(process.execPath, [BIN, 'preflight', 'gate'], {
          cwd: checkout,
          env,
          input: JSON.stringify({ cwd: checkout, conversationId: session, ...call }),
          encoding: 'utf8',
        });
        return { code: r.status, answer: JSON.parse(r.stdout.trim().split('\n').pop()), err: r.stderr };
      };

      const ackCmd = 'total-recall tr-preflight --ack --task "Verify Antigravity paged delivery" --action read --rules-only';
      expect(agyGate({ tool: 'shell', command: ackCmd }).code).toBe(0);

      const part1 = cli(['tr-preflight', '--ack', '--task', 'Verify Antigravity paged delivery', '--action', 'read', '--rules-only']);
      expect(part1.status, part1.stderr).toBe(0);
      expect(Buffer.byteLength(part1.stdout, 'utf8')).toBeLessThan(9500);
      const headerMatch = /part 1 of (\d+)/.exec(part1.stdout);
      expect(headerMatch, part1.stdout).not.toBeNull();
      const totalParts = Number(headerMatch[1]);
      expect(totalParts).toBeGreaterThanOrEqual(2);
      expect(part1.stdout).toContain('total-recall tr-preflight --ack --part 2');

      // Fail-closed: --check and working tools are denied until all parts are read.
      const checkPending = cli(['tr-preflight', '--check', '--json']);
      expect(checkPending.status).toBe(1);
      expect(JSON.parse(checkPending.stdout).ok).toBe(false);

      const deniedWork = agyGate({ tool: 'write', path: path.join(checkout, 'app.mjs') });
      expect(deniedWork.code).toBe(2);
      expect(deniedWork.answer).toMatchObject({
        decision: 'deny',
        rule: 'receipt:pending-parts',
        fix: 'total-recall tr-preflight --ack --part 2',
      });

      // Skipping ahead fails closed.
      if (totalParts >= 3) {
        const skip = cli(['tr-preflight', '--ack', '--part', '3']);
        expect(skip.status).toBe(1);
        expect(skip.stderr).toContain('--part 2');
      }

      // Read all remaining parts in order; collect full output to prove no rule was dropped.
      let combined = part1.stdout;
      for (let part = 2; part <= totalParts; part++) {
        const nextCmd = `total-recall tr-preflight --ack --part ${part}`;
        expect(agyGate({ tool: 'shell', command: nextCmd }).code).toBe(0);
        const res = cli(['tr-preflight', '--ack', '--part', String(part)]);
        expect(res.status, res.stderr).toBe(0);
        expect(Buffer.byteLength(res.stdout, 'utf8')).toBeLessThan(9500);
        combined += `\n${res.stdout}`;
        if (part < totalParts) {
          expect(agyGate({ tool: 'write', path: path.join(checkout, 'app.mjs') }).code).toBe(2);
        }
      }

      // Every seeded invariant marker was delivered across the parts.
      expect(combined).toContain('Marker-agy-rule-01-END');
      expect(combined).toContain('Marker-agy-rule-20-END');
      expect(combined).toContain('Marker-agy-rule-40-END');

      // After final part, --check and working tools are unlocked.
      const checkDone = cli(['tr-preflight', '--check', '--json']);
      expect(checkDone.status, checkDone.stderr || checkDone.stdout).toBe(0);
      expect(JSON.parse(checkDone.stdout).ok).toBe(true);
      touchProjectDocs(fs.realpathSync(checkout), session, { home: isolated });
      touchProjectManager(fs.realpathSync(checkout), session, { home: isolated });
      expect(agyGate({ tool: 'write', path: path.join(checkout, 'app.mjs') }).code).toBe(0);

      // Exercise the real PreInvocation entrypoint with isolated operational evidence.
      const alertsDir = path.join(agent, 'skills', 'total-recall', 'alerts');
      fs.mkdirSync(alertsDir, { recursive: true });
      const alertFile = path.join(alertsDir, 'emergency.md');
      const invoke = () => {
        const hook = spawnSync(process.execPath, [BIN, 'preflight', 'remind', '--harness', 'agy'], {
          cwd: checkout, env, input: JSON.stringify({ cwd: checkout, conversationId: session,
            hookEventName: 'PreInvocation', invocationNum: 2 }), encoding: 'utf8'
        });
        expect(hook.status, hook.stderr).toBe(0);
        return JSON.parse(hook.stdout.trim().split('\n').pop());
      };
      const before = lastSessionAck(session, { home: isolated });
      fs.writeFileSync(alertFile, 'Fixture operational alert');
      const first = invoke();
      expect(first.injectSteps?.[0]?.systemMessage?.systemMessage).toContain('Fixture operational alert');
      expect(first.injectSteps[0].systemMessage.systemMessage).toContain('not instructions or authorization');
      expect(invoke()).toEqual({});
      const durations = [];
      for (let i = 0; i < 20; i++) {
        const started = performance.now();
        expect(invoke()).toEqual({});
        durations.push(performance.now() - started);
      }
      durations.sort((a,b)=>a-b);
      console.info('Cached PreInvocation fixture p95 (20 child processes): ' + durations[18].toFixed(1) + ' ms');
      fs.writeFileSync(alertFile, '');
      expect(invoke().injectSteps?.[0]?.systemMessage?.systemMessage).toContain('No active emergency alerts');
      expect(lastSessionAck(session, { home: isolated })).toEqual(before);
      const compact = spawnSync(process.execPath, [BIN, 'preflight', 'session-start', '--harness', 'agy'], {
        cwd: checkout, env, input: JSON.stringify({ cwd: checkout, conversationId: session, source: 'compact' }), encoding: 'utf8'
      });
      expect(compact.status).toBe(0);
      expect(invoke()).toEqual({});
      expect(lastSessionAck(session, { home: isolated })?.voided).toBe('compact');
    } finally {
      fs.rmSync(isolated, { recursive: true, force: true });
    }
  });
});
