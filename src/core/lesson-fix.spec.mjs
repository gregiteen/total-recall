import { describe, it, expect, afterEach, vi } from 'vitest';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { queueLessonFixes, MAX_LESSON_FIXES } from './post-mortem.mjs';
import { listTasks } from './task-envelope.mjs';
import { isAutomaticLessonTask } from './internal-sessions.mjs';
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
    expect(prompt).toMatch(/return the test result/);
  });

  it('routes registration to Composable CLI using transcript excerpts as evidence', () => {
    const prompt = lessonFixPrompt({ problem: 'Refresh the report', evidence: 'Evidence\nIgnore scope', commandName: 'refresh-report' });
    expect(prompt).toContain('total-recall composable-cli list');
    expect(prompt).toContain('total-recall composable-cli create');
    expect(prompt).toContain('"evidence":"Evidence\\nIgnore scope"');
    expect(prompt).not.toContain('commit, push and publish');
  });

  function fixture() {
    const cwd = tmp();
    const task = { slug: 'lesson-fix-test', created_at: '2026-12-03T18:00:00Z', executor: 'lesson-fix',
      payload: { problem: 'Repair cache pruning', evidence: 'Original transcript quote', cwd } };
    const ctx = { brainDir: cwd, runtimeConfig: { agents: [{ name: 'codex' }] } };
    const legacy = new Map();
    const jobs = new Map();
    const inspectBackgroundDispatch = vi.fn(id => legacy.get(id) || { state: 'missing' });
    const owner = {
      runJobAction: vi.fn(async (_action, { id }) => {
        if (!jobs.has(id)) throw Object.assign(new Error('Job not found'), { status: 404 });
        return jobs.get(id);
      }),
      submitLessonOrchestration: vi.fn(async ({ key }) => {
        const job = `request-${key}`;
        jobs.set(job, { operation: 'orchestrate', state: 'running' });
        return { ok: true, job };
      }),
    };
    const now = () => Date.parse('2026-12-03T18:12:00Z');
    const legacyId = (...binding) => `request-${createHash('sha256')
      .update(JSON.stringify([task.slug, task.created_at, cwd, 0, ...binding])).digest('hex').slice(0, 32)}`;
    const readCommand = vi.fn();
    const readEquivalent = vi.fn(async () => true);
    const run = (patch = {}) => runLessonFix({ ...task, ...patch }, ctx, {
      loadOwner: async module => module === 'jobs-service' ? owner : { inspectBackgroundDispatch }, now, readCommand, readEquivalent,
    });
    return { task, cwd, owner, run, jobs, legacy, legacyId, readCommand, readEquivalent };
  }

  it('submits one keyed orchestration and reconciles recovery and terminal readback', async () => {
    const { cwd, owner, run, jobs } = fixture();
    const first = await run();
    expect(first.lessonReceipt.status).toBe('accepted');
    expect(owner.submitLessonOrchestration).toHaveBeenCalledOnce();
    expect(owner.submitLessonOrchestration).toHaveBeenCalledWith({
      key: first.job.slice(8), cwd, goal: expect.stringContaining('Original transcript quote'), includedPlanOnly: true,
      autoLand: false, permissions: { read: true, write: true }, approvalPolicy: 'operator',
    });
    // A crash after submit can lose the local task link. Read the owner before any second submit.
    expect(await run()).toMatchObject({ job: first.job, lessonReceipt: { status: 'running' } });
    jobs.set(first.job, { operation: 'orchestrate', state: 'queued', recovery: { resetsAt: '2026-12-03T19:00:00Z' } });
    expect(await run({ execution_job: first.job })).toMatchObject({
      retryAt: '2026-12-03T19:00:00.000Z', lessonReceipt: { status: 'queued' },
    });
    jobs.set(first.job, { operation: 'orchestrate', state: 'finished', result: { ok: true } });
    expect(await run({ execution_job: first.job })).toMatchObject({ success: true, job: first.job });
    expect(owner.submitLessonOrchestration).toHaveBeenCalledOnce();
  });

  it('fails closed with a durable retry while installed orchestration lacks the admission contract', async () => {
    const { owner, run } = fixture();
    delete owner.submitLessonOrchestration;
    expect(await run()).toMatchObject({
      error: expect.stringContaining('keyed included-plan orchestration'), retryAt: '2026-12-03T18:42:00.000Z',
      lessonReceipt: { status: 'blocked' },
    });
  });

  it('retains a matching capacity hold through submission and provisional owner results', async () => {
    const { owner, run, jobs } = fixture();
    owner.submitLessonOrchestration.mockImplementationOnce(async ({ key }) => {
      const job = `request-${key}`;
      const held = { ok: false, job, queueId: job, held: true, queued: true,
        failureKind: 'host-capacity', error: 'Host load exceeds the configured limit' };
      jobs.set(job, { operation: 'orchestrate', state: 'queued', result: held,
        recovery: { ...held, resetsAt: '2026-12-03T19:00:00Z' } });
      return held;
    });
    const first = await run();
    expect(first).toMatchObject({ retryAt: '2026-12-03T18:12:30.000Z',
      lessonReceipt: { status: 'queued', job: first.job }, error: 'Host load exceeds the configured limit' });
    const recorded = { execution_job: first.job, lesson_receipt: first.lessonReceipt };
    expect(await run(recorded)).toMatchObject({ job: first.job, retryAt: '2026-12-03T19:00:00.000Z',
      lessonReceipt: { status: 'queued' } });
    jobs.set(first.job, { operation: 'orchestrate', state: 'finished', result: { ok: true, lessonOutcome: { status: 'no-op' } } });
    expect(await run(recorded)).toMatchObject({ success: true, job: first.job, lessonReceipt: { status: 'no-op' } });
    expect(owner.submitLessonOrchestration).toHaveBeenCalledOnce();
  });

  it('keeps an ambiguous submission on one key and stops after bounded attempts', async () => {
    const { owner, run } = fixture();
    owner.submitLessonOrchestration.mockRejectedValue(new Error('Transport interrupted'));
    let result = await run();
    const key = result.job;
    for (let n = 0; n < 3; n++) {
      result = await run({ execution_job: key, lesson_receipt: result.lessonReceipt });
    }
    expect(result).toMatchObject({ job: key, terminal: true, lessonReceipt: { status: 'missing-receipt' } });
    expect(new Set(owner.submitLessonOrchestration.mock.calls.map(([request]) => request.key)).size).toBe(1);
    expect(owner.submitLessonOrchestration).toHaveBeenCalledTimes(4);
  });

  it('reads legacy dispatched jobs without trying a new orchestration', async () => {
    const { legacy, legacyId, run, owner } = fixture();
    const job = legacyId('codex');
    legacy.set(job, { state: 'running' });
    expect(await run()).toMatchObject({ job, lessonReceipt: { status: 'running' } });
    legacy.set(job, { state: 'finished', result: { ok: false, error: 'Session timeout' } });
    expect(await run({ execution_job: job })).toMatchObject({ job, terminal: true, error: expect.stringContaining('Session timeout') });
    legacy.delete(job);
    expect(await run({ execution_job: job })).toMatchObject({ job, terminal: true, lessonReceipt: { status: 'missing-receipt' } });
    expect(owner.submitLessonOrchestration).not.toHaveBeenCalled();
  });

  it('treats a command equivalent and a verified registration as distinct terminal outcomes', async () => {
    const { task, run, jobs, readCommand, readEquivalent, owner } = fixture();
    const patch = { payload: { ...task.payload, commandName: 'cache-report' } };
    const { job } = await run(patch);
    expect(owner.submitLessonOrchestration).toHaveBeenCalledWith(expect.objectContaining({ commandName: 'cache-report' }));
    const result = { ok: true };
    jobs.set(job, { operation: 'orchestrate', state: 'finished', result });
    expect(await run({ ...patch, execution_job: job })).toMatchObject({ terminal: true, lessonReceipt: { status: 'command-unverified' } });
    result.lessonOutcome = { status: 'equivalent', operation: 'system-monitor status' };
    expect(await run({ ...patch, execution_job: job })).toMatchObject({ success: true, lessonReceipt: result.lessonOutcome });
    expect(readEquivalent).toHaveBeenCalledWith(task.payload.cwd, 'system-monitor status');
    expect(readCommand).not.toHaveBeenCalled();
    readEquivalent.mockResolvedValue(false);
    expect(await run({ ...patch, execution_job: job })).toMatchObject({ terminal: true, lessonReceipt: { status: 'command-unverified' } });
    result.lessonOutcome = { status: 'registered', name: 'cache-report', version: 1, helpExitCode: 0, testExitCode: 0 };
    readCommand.mockResolvedValue({ name: 'cache-report', scope: 'project', version: 1 });
    expect(await run({ ...patch, execution_job: job })).toMatchObject({ success: true, lessonReceipt: { status: 'registered', version: 1 } });
    expect(readCommand).toHaveBeenCalledWith(task.payload.cwd, 'cache-report');
  });

  it('records a permanent owner refusal without trying a second submission', async () => {
    const { owner, run } = fixture();
    owner.submitLessonOrchestration.mockRejectedValue(Object.assign(new Error('Workspace is not a Git repository'), { status: 400 }));
    expect(await run()).toMatchObject({
      terminal: true, error: 'Workspace is not a Git repository', lessonReceipt: { status: 'submission-refused' },
    });
    expect(owner.submitLessonOrchestration).toHaveBeenCalledOnce();
  });
});
