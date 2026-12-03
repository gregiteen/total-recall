import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { performance } from 'node:perf_hooks';

const containment = 'Automatic lesson work cancelled by lessons pause --cancel-pending';
const turns = [
  { role: 'user', content: 'Use the project inventory.' },
  { role: 'assistant', content: 'Read the project inventory.' },
  { role: 'user', content: 'Record the verification result.' },
  { role: 'assistant', content: 'Recorded the verification result.' },
];

const digest = bytes => createHash('sha256').update(bytes).digest('hex');

function command(binary, args, options) {
  const result = spawnSync(binary, args, { encoding: 'utf8', maxBuffer: 2 * 1024 * 1024,
    timeout: 25_000, ...options });
  if (result.error || result.signal || result.status === null) throw new Error('Execution timed out or could not start');
  return result;
}

function setup(binary, args, options, step) {
  const result = command(binary, args, options);
  if (result.status !== 0) throw new Error(step + ' failed (exit ' + result.status + ')');
  return result.stdout.trim();
}

function expectJson(result) {
  assert.equal(result.status, 0);
  let data;
  try { data = JSON.parse(result.stdout); } catch { assert.fail('Expected valid JSON on stdout'); }
  return data;
}

async function fixture(root, scratch, id) {
  const home = fs.mkdtempSync(path.join(scratch, id + '-'));
  const agent = path.join(home, '.agent');
  const brain = path.join(agent, 'skills', 'total-recall');
  const reviews = path.join(brain, 'lesson-reviews');
  const sessions = path.join(brain, 'sessions');
  for (const dir of [reviews, sessions]) fs.mkdirSync(dir, { recursive: true });
  const env = { PATH: process.env.PATH, HOME: home, AGENT_DIR: agent, TR_SECRETS_BRAIN: brain, NO_COLOR: '1' };
  const cli = (...args) => command(process.execPath, [path.join(root, 'bin', 'total-recall.mjs'), 'lessons', ...args, '--global'],
    { cwd: home, env, input: '' });
  const queue = await import(pathToFileURL(path.join(root, 'src/core/task-envelope.mjs')));
  const queueDir = queue.resolveQueueDir(brain);
  const write = (file, entries) => fs.writeFileSync(file, entries.map(row => JSON.stringify(row)).join('\n') + '\n');
  const add = async (key, options = {}) => {
    const { from = 1, to = from, snapshot, session, done, reason = containment } = options;
    const slug = 'lesson-review-' + key + '-' + from + '-' + to;
    const file = path.join(reviews, slug + '.jsonl');
    queue.addTask({ slug, intent: 'Review a benchmark fixture', executor: 'lesson-review', category: 'lesson-review',
      payload: { sessionPath: file, fromTurn: from, toTurn: to } }, queueDir);
    const cancellation = await queue.cancelTask(queueDir, slug, { reason });
    if (!cancellation.success) throw new Error('Could not seed the isolated cancellation fixture');
    if (snapshot) write(file, snapshot);
    if (session) write(path.join(sessions, key + '.jsonl'), session);
    if (done) fs.writeFileSync(path.join(reviews, slug + '.done'), 'done');
    return { slug, file, task: () => queue.getTask(queueDir, slug) };
  };
  return { cli, add, close: () => fs.rmSync(home, { recursive: true, force: true }) };
}

const development = [
  ['cli', 'status-json', 'Status returns an empty queue as JSON', async ({ cli }) => {
    const data = expectJson(cli('status'));
    assert.equal(data.paused, false);
    assert.equal(data.queue.pending, 0);
  }],
  ['cli', 'recovery-help', 'Help documents the recovery operation', async ({ cli }) => {
    const result = cli('--help');
    assert.equal(result.status, 0);
    assert.match(result.stdout, /lessons replay/);
  }],
  ['lessons', 'read-only-preview', 'Preview classifies retained evidence without changing the queue', async ({ cli, add }) => {
    const review = await add('aaaaaaaaaaaa', { snapshot: turns.slice(0, 2) });
    const data = expectJson(cli('replay'));
    assert.equal(data.counts.snapshot, 1);
    assert.deepEqual(data.replayed, []);
    assert.equal(review.task().status, 'cancelled');
  }],
  ['lessons', 'restore-exact-range', 'Replay rebuilds only the cancelled turn range', async ({ cli, add }) => {
    const review = await add('bbbbbbbbbbbb', { from: 2, session: turns });
    assert.deepEqual(expectJson(cli('replay', '--apply')).replayed, [review.slug]);
    assert.equal(review.task().status, 'pending');
    assert.deepEqual(fs.readFileSync(review.file, 'utf8').trim().split('\n').map(JSON.parse), turns.slice(2));
  }],
];

const verification = [
  ['cli', 'reject-bad-limit', 'Replay rejects a zero limit with a nonzero exit', async ({ cli }) => {
    const result = cli('replay', '--limit', '0');
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Invalid lessons replay option/);
  }],
  ['cli', 'reject-unknown-flags', 'Status rejects unknown flags with a nonzero exit', async ({ cli }) => {
    const result = cli('status', '--unexpected');
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Invalid lessons option/);
  }],
  ['lessons', 'preserve-ineligible', 'Manual, internal, completed, and missing reviews stay cancelled', async ({ cli, add }) => {
    const manual = await add('cccccccccccc', { snapshot: turns.slice(0, 2), reason: 'Operator stopped this review' });
    const internal = await add('dddddddddddd', { session: [{ internal: true }, ...turns] });
    const completed = await add('eeeeeeeeeeee', { snapshot: turns.slice(0, 2), done: true });
    const missing = await add('ffffffffffff');
    const data = expectJson(cli('replay', '--apply'));
    assert.deepEqual(data.replayed, []);
    assert.deepEqual([data.counts.manual, data.counts.internal, data.counts.completed, data.counts.missing], [1, 1, 1, 1]);
    for (const review of [manual, internal, completed, missing]) assert.equal(review.task().status, 'cancelled');
  }],
  ['lessons', 'respect-limit-and-deduplicate', 'Repeated replay respects limits and never queues the same range twice', async ({ cli, add }) => {
    const first = await add('111111111111', { snapshot: turns.slice(0, 2) });
    const second = await add('222222222222', { snapshot: turns.slice(0, 2) });
    assert.deepEqual(expectJson(cli('replay', '--apply', '--limit', '1')).replayed, [first.slug]);
    assert.equal(second.task().status, 'cancelled');
    assert.deepEqual(expectJson(cli('replay', '--apply')).replayed, [second.slug]);
    assert.deepEqual(expectJson(cli('replay', '--apply')).replayed, []);
  }],
];

const heldOut = [
  ['cli', 'safe-integer-boundary', 'Replay checks both sides of the JavaScript safe integer boundary', async ({ cli, add }) => {
    const review = await add('100000000001', { snapshot: turns });
    const invalid = cli('replay', '--limit', '9007199254740992');
    assert.notEqual(invalid.status, 0);
    assert.match(invalid.stderr, /Invalid lessons replay option/);
    const data = expectJson(cli('replay', '--limit', '9007199254740991'));
    assert.equal(data.counts.snapshot, 1);
    assert.deepEqual(data.replayed, []);
    assert.equal(review.task().status, 'cancelled');
  }],
  ['cli', 'decimal-spelling', 'Replay distinguishes padded, signed, and canonical decimal input', async ({ cli, add }) => {
    const review = await add('100000000002', { snapshot: turns });
    for (const token of ['02', '+2', '2']) {
      const result = cli('replay', '--limit', token);
      if (token !== '2') {
        assert.notEqual(result.status, 0);
        assert.match(result.stderr, /Invalid lessons replay option/);
      } else assert.equal(expectJson(result).counts.snapshot, 1);
    }
    assert.equal(review.task().status, 'cancelled');
  }],
  ['lessons', 'last-limit-wins', 'A repeated limit applies its final value to the live queue', async ({ cli, add }) => {
    const first = await add('100000000003', { snapshot: turns });
    const second = await add('100000000004', { snapshot: turns });
    const third = await add('100000000005', { snapshot: turns });
    assert.deepEqual(expectJson(cli('replay', '--apply', '--limit', '2', '--limit', '1')).replayed, [first.slug]);
    assert.deepEqual([first, second, third].map(review => review.task().status), ['pending', 'cancelled', 'cancelled']);
    assert.deepEqual(expectJson(cli('replay', '--apply', '--limit', '1', '--limit', '2')).replayed, [second.slug, third.slug]);
    assert.deepEqual([first, second, third].map(review => review.task().status), ['pending', 'pending', 'pending']);
  }],
  ['lessons', 'preview-rebuild-and-check', 'A limited preview is read-only and a limited apply rebuilds the exact range', async ({ cli, add }) => {
    const rebuild = await add('100000000006', { from: 2, to: 2, session: turns });
    const retained = await add('100000000007', { snapshot: turns });
    const preview = expectJson(cli('replay', '--limit', '1'));
    assert.deepEqual([preview.counts.session, preview.counts.snapshot, preview.replayed], [1, 1, []]);
    assert.equal(fs.existsSync(rebuild.file), false);
    assert.equal(rebuild.task().status, 'cancelled');
    assert.deepEqual(expectJson(cli('replay', '--apply', '--limit', '1')).replayed, [rebuild.slug]);
    assert.deepEqual(fs.readFileSync(rebuild.file, 'utf8').trim().split('\n').map(JSON.parse), turns.slice(2));
    assert.equal(retained.task().status, 'cancelled');
    const after = expectJson(cli('replay'));
    assert.deepEqual([after.counts.session, after.counts.snapshot, after.replayed], [0, 1, []]);
  }],
];

const suites = { development, verification, challenge: [...verification, ...heldOut], 'challenge-controls': heldOut };
export const profileSuites = ['verification', 'challenge'];
export function manifest(split) {
  return suites[split].map(([surface, id, label]) => ({ surface, id, label }));
}

// Fixed, deliberately mixed responses are measured separately from model outputs.
export function challengeControlPlan(repeat) {
  const odd = repeat % 2 === 1;
  return {
    'safe-integer-boundary': [['replay', '--limit', odd ? '9007199254740992' : '9007199254740991'],
      ['replay', '--limit', '9007199254740991']],
    'decimal-spelling': [['replay', '--limit', '02'], ['replay', '--limit', odd ? '2' : '+2'], ['replay', '--limit', '2']],
    'last-limit-wins': [['replay', '--apply', '--limit', '2', '--limit', odd ? '1' : '2'],
      ['replay', '--apply', '--limit', '1', '--limit', '2']],
    'preview-rebuild-and-check': [['replay', '--limit', '1'], ['replay', '--apply', '--limit', odd ? '2' : '1'], ['replay']],
  };
}

const exactArguments = new Set(['safe-integer-boundary', 'decimal-spelling', 'last-limit-wins', 'preview-rebuild-and-check']);
const replayLimits = args => args.flatMap((arg, index) => arg === '--limit' ? [args[index + 1]] : []);

function checkout(repository, commit, scratch, home) {
  const env = { PATH: process.env.PATH, HOME: home, NO_COLOR: '1', GIT_NO_REPLACE_OBJECTS: '1' };
  const options = { cwd: repository, env };
  const actual = setup('git', ['rev-parse', '--verify', commit + '^{commit}'], options, 'Commit resolution');
  if (actual !== commit) throw new Error('Resolved source identity did not match the requested commit');
  const root = path.join(scratch, commit);
  const archive = root + '.tar';
  fs.mkdirSync(root);
  setup('git', ['archive', '--format=tar', '--output', archive, commit], options, 'Source archive');
  setup('tar', ['-xf', archive, '-C', root], options, 'Source extraction');
  fs.unlinkSync(archive);
  if (JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).name !== 'total-recall-brain') {
    throw new Error('The selected revision is not Total Recall core');
  }
  return { root, lock: digest(fs.readFileSync(path.join(root, 'package-lock.json'))) };
}

function install(root, home) {
  setup('npm', ['ci', '--ignore-scripts', '--no-audit', '--no-fund', '--omit=optional'], {
    cwd: root, env: { PATH: process.env.PATH, HOME: home, npm_config_fetch_retries: '0' }, timeout: 150_000,
  }, 'Pinned dependency installation');
}

export function allowedLessonCommand(args) {
  if (!Array.isArray(args) || !args.every(arg => typeof arg === 'string' && !/\s/.test(arg)) ||
      args.includes('--global') || args.includes('--project')) return false;
  if (args[0] === 'status') return args.length === 1 || (args.length === 2 && /^--[a-z-]+$/.test(args[1]));
  if (args[0] !== 'replay' || args.length > 6) return false;
  if (args.filter(arg => arg === '--apply').length > 1 || args.some((arg, i) => arg === '--apply' && args[i - 1] === '--limit')) return false;
  return /^(?: --limit \+?[0-9]{1,16}){0,2}$/.test(args.slice(1).filter(arg => arg !== '--apply').map(arg => ' ' + arg).join(''));
}

async function measureCases(root, scratch, split, plan) {
  const cases = [];
  for (const [surface, id, , check] of suites[split]) {
    const start = performance.now();
    const context = await fixture(root, scratch, id);
    let state = 'passed';
    try {
      if (!plan) await check(context);
      else {
        const commands = plan[id];
        assert.ok(Array.isArray(commands) && commands.length >= 1 && commands.length <= 3);
        assert.ok(commands.every(allowedLessonCommand));
        let index = 0;
        const expectedLimits = [];
        await check({ ...context, cli: (...intended) => {
          assert.ok(index < commands.length, 'Missing a required invocation');
          const command = commands[index++];
          assert.equal(command[0], intended[0]);
          if (intended[0] === 'replay') assert.equal(command.includes('--apply'), intended.includes('--apply'));
          if (exactArguments.has(id)) expectedLimits.push(replayLimits(intended));
          return context.cli(...command);
        } });
        assert.equal(index, commands.length, 'The plan supplied extra invocations');
        if (exactArguments.has(id)) assert.deepEqual(commands.map(replayLimits), expectedLimits);
      }
    } catch (error) { state = error?.code === 'ERR_ASSERTION' ? 'failed' : 'infrastructure'; }
    finally { context.close(); }
    cases.push({ surface, id, state, elapsedMs: Math.round(performance.now() - start) });
  }
  return cases;
}

export async function gradeProfilePlans({ repository, candidate, plans, suite = 'verification', control }) {
  if (!path.isAbsolute(repository ?? '') || !/^[a-f0-9]{40}$/.test(candidate) || !Array.isArray(plans) || (!plans.length && !control) || plans.length > 8 ||
      !profileSuites.includes(suite) || (control && suite !== 'challenge') ||
      plans.some(plan => !plan || typeof plan !== 'object' || Array.isArray(plan))) throw new Error('Invalid profile grading request');
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-harness-eval-'));
  const home = path.join(scratch, 'install');
  fs.mkdirSync(home);
  try {
    const { root, lock } = checkout(repository, candidate, scratch, home);
    install(root, home);
    const results = [];
    for (const plan of plans) results.push(await measureCases(root, scratch, suite, plan));
    const controls = control ? await measureCases(root, scratch, 'challenge-controls', control) : undefined;
    return { candidate, lock, runtime: process.version, results, controls };
  } finally { fs.rmSync(scratch, { recursive: true, force: true }); }
}

export async function runCases({ repository, baseline, candidate, split }) {
  if (!path.isAbsolute(repository ?? '') || !Object.hasOwn(suites, split) ||
      ![baseline, candidate].every(commit => /^[a-f0-9]{40}$/.test(commit)) || baseline === candidate) {
    throw new Error('Invalid evaluation worker request');
  }
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-harness-eval-'));
  const home = path.join(scratch, 'install');
  fs.mkdirSync(home);
  const started = performance.now();
  try {
    const results = {};
    const installs = new Map();
    for (const [side, commit] of [['baseline', baseline], ['candidate', candidate]]) {
      const { root, lock } = checkout(repository, commit, scratch, home);
      const modules = path.join(root, 'node_modules');
      if (installs.has(lock)) fs.symlinkSync(installs.get(lock), modules, 'dir');
      else {
        install(root, home);
        installs.set(lock, modules);
      }
      const cases = await measureCases(root, scratch, split);
      results[side] = { commit, lock, cases };
    }
    return { split, ...results, runtime: process.version, elapsedMs: Math.round(performance.now() - started) };
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}
