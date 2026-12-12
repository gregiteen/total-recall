import { describe, it, expect, afterEach, vi } from 'vitest';
import { createHash } from 'node:crypto';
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
    const task = { slug: 'lesson-fix-test', created_at: '2026-12-03T18:00:00Z',
      payload: { problem: 'Repair cache pruning', evidence: 'Original transcript quote', fix: 'Reuse the prune command', cwd } };
    const runtimeConfig = { agents: [{ name: 'claude', model: 'haiku' }, { name: 'codex', model: 'gpt-6-luna' },
      { name: 'hermes', model: 'unapproved' }] };
    const ctx = { brainDir: cwd, runtimeConfig };
    const outcomes = new Map();
    const inspectBackgroundDispatch = vi.fn(id => outcomes.get(id) || { state: 'missing' });
    const loadOwner = async () => ({ inspectBackgroundDispatch });
    const selectLessonFixTarget = vi.fn(async (_task, { approvedPairs }) => {
      const { harness, model } = approvedPairs.at(-1);
      return { ok: true, selected: harness, model };
    });
    const loadReasoningOwner = vi.fn(async () => ({ selectLessonFixTarget, submitSelectedMaintenance }));
    const profile = { primary: { model: 'haiku' }, fallbacks: [{ model: 'gpt-6-luna' }] };
    const resolveRuntime = vi.fn(async config => selectLessonRuntime(config, profile));
    const submitSelectedMaintenance = vi.fn(async (input, selection) => {
      calls.push({ input, selection, cwd: input.cwd });
      return { ok: true, job: `request-${input.backgroundKey}` };
    });
    const now = () => Date.parse('2026-12-03T18:12:00Z');
    const jobId = (...binding) => `request-${createHash('sha256')
      .update(JSON.stringify([task.slug, task.created_at, cwd, 0, ...binding])).digest('hex').slice(0, 32)}`;
    const run = (patch = {}) => runLessonFix({ ...task, ...patch }, ctx, {
      loadOwner, loadReasoningOwner, now, resolveRuntime,
    });
    const finish = (job, result) => outcomes.set(job, { state: 'finished', result });
    return { calls, cwd, finish, now, outcomes, run, jobId, inspectBackgroundDispatch, selectLessonFixTarget,
      loadReasoningOwner, resolveRuntime, submitSelectedMaintenance };
  }

  it('dispatches the exact selected pair and excludes its attempted binding after a quota refusal', async () => {
    const { calls, cwd, finish, outcomes, run, jobId, selectLessonFixTarget } = dispatchFixture();
    const first = await run();
    expect(first).toMatchObject({ success: false, job: jobId('codex'), retryAt: expect.any(String) });
    expect(selectLessonFixTarget).toHaveBeenNthCalledWith(1, 'Repair cache pruning\nSuggested fix: Reuse the prune command', { cwd,
      approvedPairs: [{ harness: 'claude', model: 'haiku' }, { harness: 'codex', model: 'gpt-6-luna' }],
    });
    expect(calls[0]).toMatchObject({ cwd, input: { cwd, agent: 'codex', model: 'gpt-6-luna', includedPlanOnly: true,
      queueIfExhausted: false, permissions: { read: true, write: true }, prompt: expect.stringContaining('Original transcript quote') } });
    expect(calls[0].selection).toMatchObject({ ok: true, selected: 'codex', model: 'gpt-6-luna' });
    expect(calls[0].input).not.toHaveProperty('timeoutMs');
    finish(first.job, { ok: false, failureKind: 'quota', launchPrevented: true, error: 'Quota held' });
    const fallback = await run({ execution_job: first.job });
    expect(fallback.job).toBe(jobId('claude'));
    expect(calls[1].input).toMatchObject({ agent: 'claude', model: 'haiku' });
    expect(selectLessonFixTarget).toHaveBeenNthCalledWith(2, expect.any(String), {
      cwd, approvedPairs: [{ harness: 'claude', model: 'haiku' }],
    });
    outcomes.set(fallback.job, { state: 'running' });
    expect(await run({ execution_job: first.job })).toMatchObject({ job: fallback.job });
    finish(fallback.job, { ok: true });
    expect(await run({ execution_job: fallback.job })).toMatchObject({ success: true, job: fallback.job });
    expect(calls).toHaveLength(2);
    expect(selectLessonFixTarget).toHaveBeenCalledTimes(2);
    expect(lessonsHeldUntil(cwd)).toBeNull();
  });

  it.each(['binding', 'legacy', 'recorded'])('recovers a %s receipt before selection and leaves unrelated jobs alone', async kind => {
    const { calls, outcomes, run, jobId, inspectBackgroundDispatch, loadReasoningOwner, resolveRuntime } = dispatchFixture();
    const receipt = { binding: jobId('codex'), legacy: jobId(), recorded: `request-${'a'.repeat(32)}` }[kind];
    const patch = kind === 'recorded' ? { execution_job: receipt } : {};
    const unrelated = `request-${'b'.repeat(32)}`;
    const unrelatedStatus = { state: 'finished', result: { ok: false, cancelled: true } };
    outcomes.set(unrelated, structuredClone(unrelatedStatus));
    outcomes.set(receipt, { state: 'running' });
    resolveRuntime.mockRejectedValue(new Error('Profile unavailable during receipt recovery'));
    expect(await run(patch)).toMatchObject({ success: false, job: receipt, retryAt: expect.any(String) });
    outcomes.set(receipt, { state: 'finished', result: { ok: true } });
    expect(await run(patch)).toMatchObject({ success: true, job: receipt });
    expect(resolveRuntime).not.toHaveBeenCalled();
    expect(loadReasoningOwner).not.toHaveBeenCalled();
    expect(inspectBackgroundDispatch).not.toHaveBeenCalledWith(unrelated);
    expect(outcomes.get(unrelated)).toEqual(unrelatedStatus);
    expect(calls).toEqual([]);
  });

  it('defers a selection without allocating a job or advancing the attempt', async () => {
    const { calls, cwd, run, selectLessonFixTarget } = dispatchFixture();
    selectLessonFixTarget.mockResolvedValue({ ok: false, selected: null, model: null,
      deferred: { failureKind: 'quota', reason: 'Included quota exhausted', resetsAt: '2026-12-03T19:10:00Z' } });
    expect(await run()).toEqual({ success: false, error: 'Included quota exhausted', retryAt: '2026-12-03T19:10:00.000Z' });
    expect(calls).toEqual([]);
    expect(lessonsHeldUntil(cwd)).toBeNull();
  });

  it.each([
    [{ ok: false, selected: null, failureKind: 'decision', error: 'Decision abstained' }, 'Decision abstained'],
    [{ ok: true, selected: 'codex', model: 'haiku' }, 'ineligible Lesson Fix harness or model'],
    [{ ok: true, selected: 'hermes', model: 'unapproved' }, 'ineligible Lesson Fix harness or model'],
  ])('dispatches nothing on an unsuccessful or out-of-policy selection', async (selection, error) => {
    const { calls, run, selectLessonFixTarget } = dispatchFixture();
    selectLessonFixTarget.mockResolvedValue(selection);
    expect(await run()).toMatchObject({ success: false, error: expect.stringContaining(error) });
    expect(calls).toEqual([]);
  });

  it('reports a missing selector export without using the first approved binding', async () => {
    const { calls, run, loadReasoningOwner } = dispatchFixture();
    loadReasoningOwner.mockResolvedValue({});
    expect(await run()).toMatchObject({ success: false, error: 'Update Metaharness to enable Lesson Fix target selection' });
    expect(calls).toEqual([]);
  });

  it('fails closed if the native submission API is missing, without falling back to CLI dispatch', async () => {
    const { calls, run, loadReasoningOwner, selectLessonFixTarget } = dispatchFixture();
    loadReasoningOwner.mockResolvedValue({ selectLessonFixTarget });
    expect(await run()).toMatchObject({ success: false, error: 'Update Metaharness to enable native Lesson Fix submission' });
    expect(calls).toEqual([]);
  });

  it('follows the same job after a held or ambiguous native handoff', async () => {
    const { run, jobId, outcomes, submitSelectedMaintenance } = dispatchFixture();
    const job = jobId('codex');
    submitSelectedMaintenance.mockResolvedValueOnce({ ok: false, held: true, job });
    expect(await run()).toMatchObject({ job, retryAt: expect.any(String) });
    outcomes.set(job, { state: 'running' });
    expect(await run({ execution_job: job })).toMatchObject({ job });
    expect(submitSelectedMaintenance).toHaveBeenCalledTimes(1);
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
