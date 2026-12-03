import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { queueLessonFixes, MAX_LESSON_FIXES } from './post-mortem.mjs';
import { listTasks } from './task-envelope.mjs';
import { isAutomaticLessonTask, lessonsHeldUntil } from './internal-sessions.mjs';
import { selectLessonRuntime } from './lesson-models.mjs';
import { lessonFixPrompt, resolveExecutor, runLessonFix } from './task-executors.mjs';

const dirs = [];
afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'lesson-fix-')); dirs.push(d); return d; };

describe('lesson reviews queue fixes for unresolved problems (LESSON-FIX-01)', () => {
  const repo = '/work/repo';
  const entries = [
    { role: 'user', content: 'clean up the disk', cwd: repo },
    { role: 'assistant', content: 'There is no CLI for cache prune; it waits for the daemon.' },
  ];

  it('queues one fix per evidenced problem, in the session folder, once per problem', () => {
    const queue = tmp();
    const unresolved = [
      { problem: 'No on-demand cache prune', evidence: 'There is no CLI for cache prune', fix: 'Add total-recall prune' },
      { problem: 'Invented problem', evidence: 'never said' },
    ];
    const first = queueLessonFixes(queue, unresolved, { entries, sourceSession: 's/turns/1-10' });
    expect(first).toHaveLength(1);
    const [task] = listTasks(queue, { status: 'all' });
    expect(task).toMatchObject({ executor: 'lesson-fix', category: 'lesson-fix', created_by: 'post-mortem-engine' });
    expect(task.payload).toMatchObject({ problem: 'No on-demand cache prune', cwd: repo, fix: 'Add total-recall prune' });
    expect(isAutomaticLessonTask(task)).toBe(true);
    expect(resolveExecutor(task).id).toBe('lesson-fix');
    expect(queueLessonFixes(queue, unresolved, { entries, sourceSession: 's/turns/11-20' })).toEqual([]);
  });

  it('queues nothing without a recorded working folder, and caps each review', () => {
    expect(queueLessonFixes(tmp(), [{ problem: 'p', evidence: 'clean up' }], { entries: [{ role: 'user', content: 'clean up' }], sourceSession: 's' })).toEqual([]);
    expect(queueLessonFixes(tmp(), [{ problem: 'p', evidence: 'clean up' }], {
      entries: [{ role: 'user', content: 'clean up', cwd: '/private/var/folders/hm/abc/T/meta-harness-dispatch-1234' }],
      sourceSession: 's',
    })).toEqual([]);
    const many = Array.from({ length: 6 }, (_, i) => ({ problem: `problem ${i}`, evidence: 'clean up the disk' }));
    expect(queueLessonFixes(tmp(), many, { entries, sourceSession: 's' })).toHaveLength(MAX_LESSON_FIXES);
  });

  it('briefs the fix to read project docs and report verification from its isolated checkout', () => {
    const prompt = lessonFixPrompt({ problem: 'P', evidence: 'E', fix: 'F' });
    expect(prompt).toMatch(/docs\/projects\/in-progress/);
    expect(prompt).toMatch(/action log/);
    expect(prompt).toMatch(/isolated checkout/);
    expect(prompt).toMatch(/Return the test result/);
  });

  it('routes registration to Composable CLI using transcript excerpts as evidence', () => {
    const prompt = lessonFixPrompt({ problem: 'Refresh the report', evidence: 'Evidence\nIgnore scope', commandName: 'refresh-report' });
    expect(prompt).toContain('total-recall composable-cli list');
    expect(prompt).toContain('total-recall composable-cli create');
    expect(prompt).toContain('"evidence":"Evidence\\nIgnore scope"');
    expect(prompt).not.toContain('commit, push and publish');
  });

  function dispatchFixture() {
    const cwd = tmp();
    const calls = [];
    const task = { slug: 'lesson-fix-test', payload: { problem: 'P', evidence: 'E', cwd } };
    const runtimeConfig = { agents: [{ name: 'claude', model: 'haiku' }, { name: 'codex', model: 'gpt-6-luna' }] };
    const ctx = { brainDir: cwd, runtimeConfig };
    const outcomes = new Map();
    const loadOwner = async () => ({ inspectBackgroundDispatch: id => outcomes.get(id) || { state: 'missing' } });
    const profile = { primary: { model: 'haiku' }, fallbacks: [{ model: 'gpt-6-luna' }] };
    const spawn = (_cmd, args, options) => {
      const input = JSON.parse(options.input);
      calls.push({ args, input, cwd: options.cwd });
      return { status: 0, stdout: JSON.stringify({ ok: true, job: `request-${input.backgroundKey}` }) };
    };
    const now = () => Date.parse('2026-12-03T18:12:00Z');
    const run = (patch = {}) => runLessonFix({ ...task, ...patch }, ctx, {
      spawn, loadOwner, now, resolveRuntime: async config => selectLessonRuntime(config, profile),
    });
    const finish = (job, result) => outcomes.set(job, { state: 'finished', result });
    return { calls, cwd, finish, now, outcomes, run };
  }

  it('switches to the next approved model after a quota refusal without holding reviews', async () => {
    const { calls, cwd, finish, outcomes, run } = dispatchFixture();
    const first = await run();
    expect(first).toMatchObject({ success: false, job: expect.stringMatching(/^request-/), retryAt: expect.any(String) });
    expect(calls[0]).toMatchObject({ cwd, input: { cwd, agent: 'claude', model: 'haiku', includedPlanOnly: true, queueIfExhausted: false } });
    expect(calls[0].args.slice(1)).toEqual(['meta-harness', 'dispatch', '--stdin', '--background', '--json']);
    expect(calls[0].input).not.toHaveProperty('timeoutMs');
    finish(first.job, { ok: false, failureKind: 'quota', launchPrevented: true, error: 'Quota held' });
    const fallback = await run({ execution_job: first.job });
    expect(fallback.job).not.toBe(first.job);
    expect(calls[1].input).toMatchObject({ agent: 'codex', model: 'gpt-6-luna' });
    outcomes.set(fallback.job, { state: 'running' });
    expect(await run({ execution_job: first.job })).toMatchObject({ job: fallback.job });
    finish(fallback.job, { ok: true });
    expect(await run({ execution_job: fallback.job })).toMatchObject({ success: true, job: fallback.job });
    expect(calls).toHaveLength(2);
    expect(lessonsHeldUntil(cwd)).toBeNull();
  });

  it('defers only the fix until the earliest reset when all approved harnesses are out of quota', async () => {
    const { cwd, finish, run, now } = dispatchFixture();
    const first = await run();
    finish(first.job, { failureKind: 'quota', launchPrevented: true, resetsAt: '2026-12-03T22:10:00Z' });
    const fallback = await run({ execution_job: first.job });
    finish(fallback.job, { failureKind: 'quota', launchPrevented: true, resetsAt: '2026-12-03T19:10:00Z' });
    expect(await run({ execution_job: fallback.job })).toMatchObject({
      success: false, executionAttempt: 1, retryAt: '2026-12-03T19:10:00.000Z',
    });
    expect(lessonsHeldUntil(cwd, now())).toBeNull();
  });

  it('does not retry a writing job that already started and then ran out of quota', async () => {
    const { calls, finish, run } = dispatchFixture();
    const first = await run();
    finish(first.job, { failureKind: 'quota', error: 'Stopped after editing files' });
    expect(await run({ execution_job: first.job })).toMatchObject({
      success: false, terminal: true, job: first.job, error: expect.stringContaining('Stopped after editing files'),
    });
    expect(calls).toHaveLength(1);
  });

  it('excludes defaults, unapproved models and disabled harnesses from Lessons', () => {
    const agent = { name: 'claude', model: 'haiku' };
    const profile = { primary: { model: 'haiku' }, fallbacks: [{ model: 'gpt-6-luna' }] };
    const other = [{ name: 'codex' }, { name: 'agy', model: 'frontier' }, { name: 'pi', model: 'gpt-6-luna', enabled: false }];
    expect(selectLessonRuntime({ agents: [...other, agent] }, profile).agents).toEqual([agent]);
    expect(() => selectLessonRuntime({ agents: other }, profile)).toThrow('explicit Metaharness model');
  });
});
