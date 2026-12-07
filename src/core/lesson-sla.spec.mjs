import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {
  DEFAULT_LESSON_SLA,
  evaluateLessonSla,
  isTransientLessonError,
  recoverLessonQueue,
} from './lessons.mjs';
import { holdLessons, lessonHoldState, setLessonsPaused } from './internal-sessions.mjs';
import { addTask, getTask, persistEnvelope, resolveQueueDir, transitionTaskStatus } from './task-envelope.mjs';
import { createScheduler } from './scheduler.mjs';
import { hasLessonBacklog } from './lesson-scheduling.mjs';
import { nextDaemonTask } from './daemon-loop.mjs';

function writeJsonl(file, entries) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, entries.map(e => JSON.stringify(e)).join('\n') + '\n');
}

describe('Lesson Review queue recovery, SLA evaluation, and backlog draining (LESSON-SLA-01)', () => {
  let brainDir;
  let queueDir;
  let reviewsDir;

  beforeEach(() => {
    brainDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lesson-sla-'));
    queueDir = resolveQueueDir(brainDir);
    reviewsDir = path.join(brainDir, 'lesson-reviews');
    fs.mkdirSync(reviewsDir, { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(brainDir, { recursive: true, force: true });
  });

  it('classifies transient vs permanent lesson errors accurately', () => {
    expect(isTransientLessonError('Plugin meta-harness is inactive')).toBe(true);
    expect(isTransientLessonError('Could not read the approved AI Models total-recall/lessons profile.')).toBe(true);
    expect(isTransientLessonError('Included usage exhausted; retry later')).toBe(true);
    expect(isTransientLessonError('Request timed out after 60000ms')).toBe(true);
    expect(isTransientLessonError('HTTP 503 Service Temporarily Unavailable')).toBe(true);

    expect(isTransientLessonError('ENOENT: no such file or directory')).toBe(false);
    expect(isTransientLessonError('Unexpected token in JSON at position 4')).toBe(false);
    expect(isTransientLessonError('Lesson review requires a session transcript and turn range')).toBe(false);
    expect(isTransientLessonError('')).toBe(false);
  });

  it('evaluates healthy, breached, and paused no-backlog SLA states', () => {
    const now = Date.parse('2026-12-07T06:00:00Z');
    expect(evaluateLessonSla(brainDir, { now })).toMatchObject({
      status: 'healthy',
      backlog: false,
      breaches: [],
      pendingCount: 0,
    });

    // Add 6 old pending tasks (exceeds count=5 and age=15m)
    const oldCreated = new Date(now - 25 * 60_000).toISOString();
    for (let i = 1; i <= 6; i++) {
      const slug = `lesson-review-aaaaaaaaaaaa-${i}-${i}`;
      persistEnvelope({
        slug,
        intent: `Review ${i}`,
        kind: 'memory',
        executor: 'lesson-review',
        category: 'lesson-review',
        priority: 40,
        status: 'pending',
        created_at: oldCreated,
        updated_at: oldCreated,
        payload: { sessionPath: path.join(reviewsDir, `${slug}.jsonl`), fromTurn: i, toTurn: i },
      }, queueDir);
    }

    // Add a stale in-progress task
    persistEnvelope({
      slug: 'lesson-review-bbbbbbbbbbbb-1-1',
      intent: 'Stale review',
      kind: 'memory',
      executor: 'lesson-review',
      category: 'lesson-review',
      priority: 40,
      status: 'in-progress',
      created_at: oldCreated,
      updated_at: oldCreated,
      payload: { sessionPath: path.join(reviewsDir, 'lesson-review-bbbbbbbbbbbb-1-1.jsonl'), fromTurn: 1, toTurn: 1 },
    }, queueDir);

    // Add a transiently failed task
    persistEnvelope({
      slug: 'lesson-review-cccccccccccc-1-1',
      intent: 'Transiently failed',
      kind: 'memory',
      executor: 'lesson-review',
      category: 'lesson-review',
      priority: 40,
      status: 'failed',
      retry_count: 3,
      created_at: oldCreated,
      updated_at: oldCreated,
      last_error: 'Plugin meta-harness is inactive',
      payload: { sessionPath: path.join(reviewsDir, 'lesson-review-cccccccccccc-1-1.jsonl'), fromTurn: 1, toTurn: 1 },
    }, queueDir);

    // Add a superseded hold
    holdLessons(brainDir, now + 60_000, { now, harnesses: ['codex'], reason: 'quota' });

    const breached = evaluateLessonSla(brainDir, { now: now + 1000, readyHarnesses: ['codex', 'claude'] });
    expect(breached.status).toBe('breached');
    expect(breached.backlog).toBe(true);
    expect(breached.pendingCount).toBe(6);
    expect(breached.staleInProgressCount).toBe(1);
    expect(breached.recoverableFailedCount).toBe(1);
    expect(breached.supersededHold).toBe(true);
    expect(breached.breaches).toEqual(expect.arrayContaining([
      'pending-count',
      'pending-age',
      'stale-in-progress',
      'recoverable-failed',
      'superseded-hold',
    ]));

    setLessonsPaused(brainDir, true);
    expect(evaluateLessonSla(brainDir, { now: now + 1000 }).status).toBe('paused');
  });

  it('recovers .done reviews, stale in-progress claims, transiently failed reviews with snapshot restore, and superseded holds while preserving permanent failures', async () => {
    const now = Date.parse('2026-12-07T06:00:00Z');
    const staleAt = new Date(now - 30 * 60_000).toISOString();
    const freshAt = new Date(now - 60_000).toISOString();

    // 1. Pending task whose .done marker already exists
    const doneSlug = 'lesson-review-111111111111-1-1';
    addTask({
      slug: doneSlug, intent: 'Already done', kind: 'memory', executor: 'lesson-review', category: 'lesson-review',
      priority: 40, payload: { sessionPath: path.join(reviewsDir, `${doneSlug}.jsonl`), fromTurn: 1, toTurn: 1 },
    }, queueDir);
    fs.writeFileSync(path.join(reviewsDir, `${doneSlug}.done`), 'done\n');

    // 2. Stale in-progress task + fresh in-progress task
    const staleSlug = 'lesson-review-222222222222-1-1';
    persistEnvelope({
      slug: staleSlug, intent: 'Stale claim', kind: 'memory', executor: 'lesson-review', category: 'lesson-review',
      priority: 40, status: 'in-progress', created_at: staleAt, updated_at: staleAt,
      payload: { sessionPath: path.join(reviewsDir, `${staleSlug}.jsonl`), fromTurn: 1, toTurn: 1 },
    }, queueDir);

    const freshSlug = 'lesson-review-222222222222-2-2';
    persistEnvelope({
      slug: freshSlug, intent: 'Fresh claim', kind: 'memory', executor: 'lesson-review', category: 'lesson-review',
      priority: 40, status: 'in-progress', created_at: freshAt, updated_at: freshAt,
      payload: { sessionPath: path.join(reviewsDir, `${freshSlug}.jsonl`), fromTurn: 2, toTurn: 2 },
    }, queueDir);

    // 3. Transiently failed task with missing snapshot that can be restored from sessions/<key>.jsonl
    const restoreKey = '333333333333';
    const restoreSlug = `lesson-review-${restoreKey}-1-1`;
    const restoreSnap = path.join(reviewsDir, `${restoreSlug}.jsonl`);
    writeJsonl(path.join(brainDir, 'sessions', `${restoreKey}.jsonl`), [
      { role: 'user', content: 'Always verify tests before landing.' },
      { role: 'assistant', content: 'Understood.' },
    ]);
    const transientTask = addTask({
      slug: restoreSlug, intent: 'Restore me', kind: 'memory', executor: 'lesson-review', category: 'lesson-review',
      priority: 40, payload: { sessionPath: restoreSnap, fromTurn: 1, toTurn: 1 },
    }, queueDir);
    transientTask.retry_count = 3;
    transientTask.last_error = 'Plugin meta-harness is inactive';
    await transitionTaskStatus(queueDir, transientTask, 'failed', { expectedStatus: 'pending' });

    // 4. Permanently failed task (corrupt/missing transcript, no session fallback)
    const permSlug = 'lesson-review-444444444444-1-1';
    const permTask = addTask({
      slug: permSlug, intent: 'Missing transcript', kind: 'memory', executor: 'lesson-review', category: 'lesson-review',
      priority: 40, payload: { sessionPath: path.join(reviewsDir, `${permSlug}.jsonl`), fromTurn: 1, toTurn: 1 },
    }, queueDir);
    permTask.retry_count = 3;
    permTask.last_error = 'ENOENT: missing transcript';
    await transitionTaskStatus(queueDir, permTask, 'failed', { expectedStatus: 'pending' });

    // 5. Superseded hold
    holdLessons(brainDir, now + 120_000, { now, harnesses: ['codex'], reason: 'quota' });

    // Dry-run preview mutates nothing
    const preview = await recoverLessonQueue(brainDir, { apply: false, now, readyHarnesses: ['codex', 'claude'] });
    expect(preview.counts).toMatchObject({
      completedFromDone: 1,
      staleInProgress: 1,
      recoverableFailed: 1,
      permanentFailed: 1,
      holdCleared: true,
    });
    expect(getTask(queueDir, doneSlug).status).toBe('pending');
    expect(getTask(queueDir, staleSlug).status).toBe('in-progress');
    expect(getTask(queueDir, restoreSlug).status).toBe('failed');
    expect(fs.existsSync(restoreSnap)).toBe(false);
    expect(lessonHoldState(brainDir, now).held).toBe(true);

    // Apply recovery
    const applied = await recoverLessonQueue(brainDir, { apply: true, now, readyHarnesses: ['codex', 'claude'] });
    expect(applied.failed).toEqual([]);
    expect(applied.completed).toEqual([doneSlug]);
    expect(applied.requeuedStale).toEqual([staleSlug]);
    expect(applied.requeuedFailed).toEqual([restoreSlug]);
    expect(applied.counts.snapshotsRestored).toBe(1);
    expect(applied.counts.holdCleared).toBe(true);

    expect(getTask(queueDir, doneSlug).status).toBe('completed');
    expect(getTask(queueDir, staleSlug).status).toBe('pending');
    expect(getTask(queueDir, freshSlug).status).toBe('in-progress');
    expect(getTask(queueDir, restoreSlug)).toMatchObject({ status: 'pending', retry_count: 0 });
    expect(fs.existsSync(restoreSnap)).toBe(true);
    expect(getTask(queueDir, permSlug).status).toBe('failed');
    expect(lessonHoldState(brainDir, now).held).toBe(false);
  });

  it('prioritizes draining lesson backlogs continuously on every tick and unblocks scheduler when another harness is ready', async () => {
    const now = Date.parse('2026-12-07T06:00:00Z');
    const oldCreated = new Date(now - (DEFAULT_LESSON_SLA.maxPendingAgeMs + 60_000)).toISOString();

    persistEnvelope({
      slug: 'lesson-review-555555555555-1-1',
      intent: 'Overdue review',
      kind: 'memory',
      executor: 'lesson-review',
      category: 'lesson-review',
      priority: 40,
      status: 'pending',
      created_at: oldCreated,
      updated_at: oldCreated,
      payload: { sessionPath: path.join(reviewsDir, 'lesson-review-555555555555-1-1.jsonl'), fromTurn: 1, toTurn: 1 },
    }, queueDir);
    persistEnvelope({
      slug: 'rule-concise-1',
      intent: 'Concise rule maintenance',
      kind: 'maintenance',
      executor: 'rule-concise',
      category: 'memory-maintenance',
      priority: 80,
      status: 'pending',
      created_at: oldCreated,
      updated_at: oldCreated,
    }, queueDir);

    holdLessons(brainDir, now + 120_000, { now, harnesses: ['codex'], reason: 'quota' });

    // Without another ready harness, backlog is held and scheduler skips lesson-review
    expect(hasLessonBacklog(brainDir, [], { now, readyHarnesses: ['codex'] })).toBe(false);
    const heldScheduler = createScheduler({
      queueDir,
      vaultDir: path.join(brainDir, 'memory-vault'),
      sessionsDir: path.join(brainDir, 'sessions'),
      now,
      readyHarnesses: ['codex'],
    });
    expect(heldScheduler.next().task.slug).toBe('rule-concise-1');

    // With claude ready, backlog is active and nextDaemonTask drains lesson-review even on concise tick (taskCount=0)
    expect(hasLessonBacklog(brainDir, [], { now, readyHarnesses: ['codex', 'claude'] })).toBe(true);
    const activeScheduler = createScheduler({
      queueDir,
      vaultDir: path.join(brainDir, 'memory-vault'),
      sessionsDir: path.join(brainDir, 'sessions'),
      now,
      readyHarnesses: ['codex', 'claude'],
    });
    const sleep = vi.fn(async () => {});
    const picked = await nextDaemonTask(activeScheduler, {
      taskCount: 0,
      backlogActive: true,
      readyHarnesses: ['codex', 'claude'],
      sleep,
    });
    expect(picked.task.slug).toBe('lesson-review-555555555555-1-1');
    expect(sleep).not.toHaveBeenCalled();
  });
});
