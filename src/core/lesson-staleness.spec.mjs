import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { addTask, getTask, listTasks, resolveQueueDir } from './task-envelope.mjs';
import {
  LESSON_STALE_AFTER_MS, LESSON_STALE_MAX_GENERATIONS, isStaleLessonTask, staleLessonTasks,
  taskAgeMs, replacementFor, replacementSlug, sweepStaleLessonReviews, formatSweepResult,
  currentCheckoutRevision,
} from './lesson-staleness.mjs';

const iso = ms => new Date(ms).toISOString();

function reviewTask(slug, { createdAt, status = 'pending', payload = {} } = {}) {
  return {
    slug, status, executor: 'lesson-review', category: 'lesson-review', kind: 'memory', priority: 65,
    created_at: iso(createdAt), payload: { sessionPath: `/tmp/${slug}.jsonl`, fromTurn: 1, toTurn: 4, ...payload },
    intent: `Review ${slug}`, body: `Review ${slug}`,
  };
}

describe('lesson staleness', () => {
  let brain;
  let now;
  beforeEach(() => {
    brain = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-lesson-stale-'));
    fs.mkdirSync(resolveQueueDir(brain), { recursive: true });
    now = Date.parse('2026-12-08T01:00:00.000Z');
  });
  afterEach(() => { fs.rmSync(brain, { recursive: true, force: true }); });

  it('measures age from the moment the work entered the queue', () => {
    expect(taskAgeMs(reviewTask('a', { createdAt: now - 10 * 60_000 }), now)).toBe(10 * 60_000);
    expect(taskAgeMs({ slug: 'b' }, now)).toBeNull();
  });

  it('leaves work inside the window untouched', () => {
    const fresh = reviewTask('lesson-review-aaaaaaaaaaaa-1-4', { createdAt: now - LESSON_STALE_AFTER_MS + 1000 });
    expect(isStaleLessonTask(fresh, { now })).toBe(false);
    expect(staleLessonTasks([fresh], { now })).toEqual([]);
  });

  it('treats work past the window as stale and orders the oldest first', () => {
    const older = reviewTask('lesson-review-bbbbbbbbbbbb-1-4', { createdAt: now - 3 * 60 * 60_000 });
    const newer = reviewTask('lesson-review-cccccccccccc-1-4', { createdAt: now - 31 * 60_000 });
    const fresh = reviewTask('lesson-review-dddddddddddd-1-4', { createdAt: now - 60_000 });
    expect(staleLessonTasks([fresh, newer, older], { now }).map(task => task.slug)).toEqual([older.slug, newer.slug]);
  });

  it('never kills work that is genuinely running, and never selects work that is not a review', () => {
    const running = { ...reviewTask('lesson-review-eeeeeeeeeeee-1-4', { createdAt: now - 10 * 60 * 60_000 }), status: 'in-progress', execution_job: 'request-1' };
    const curator = { ...reviewTask('cli-curator-thing', { createdAt: now - 10 * 60 * 60_000 }), executor: 'cli-curator', slug: 'cli-curator-thing' };
    expect(isStaleLessonTask(running, { now })).toBe(false);
    expect(isStaleLessonTask(curator, { now })).toBe(false);
  });

  it('cancels stale work, records the reason and the age, and re-queues it against the current revision', async () => {
    const slug = 'lesson-review-ffffffffffff-1-4';
    addTask(reviewTask(slug, { createdAt: now - 45 * 60_000 }), resolveQueueDir(brain));

    const result = await sweepStaleLessonReviews(brain, {
      now, apply: true, revisionFor: () => ({ workspace: '/repo', revision: 'abc1234', reason: 'read' }),
    });

    expect(result.considered).toBe(1);
    expect(result.cancelled).toEqual([{ slug, ageMs: 45 * 60_000, generation: 0 }]);
    expect(result.failures).toEqual([]);

    const queueDir = resolveQueueDir(brain);
    const cancelled = getTask(queueDir, slug);
    expect(cancelled.status).toBe('cancelled');
    expect(cancelled.cancellation_reason).toContain('30-minute limit');
    expect(cancelled.cancellation_reason).toContain(replacementSlug(slug, 1));

    const replacement = getTask(queueDir, replacementSlug(slug, 1));
    expect(replacement.status).toBe('pending');
    expect(replacement.payload.stale_generation).toBe(1);
    expect(replacement.payload.stale_replaces).toBe(slug);
    expect(replacement.payload.rebound_revision).toBe('abc1234');
    expect(replacement.payload.rebound_workspace).toBe('/repo');
    expect(replacement.payload.sessionPath).toBe(`/tmp/${slug}.jsonl`);
    expect(replacement.created_at).toBeDefined();
  });

  it('previews without changing anything', async () => {
    const slug = 'lesson-review-111111111111-1-4';
    addTask(reviewTask(slug, { createdAt: now - 45 * 60_000 }), resolveQueueDir(brain));
    const preview = await sweepStaleLessonReviews(brain, { now });
    expect(preview.considered).toBe(1);
    expect(preview.cancelled).toEqual([]);
    expect(getTask(resolveQueueDir(brain), slug).status).toBe('pending');
  });

  it('is idempotent: a second sweep leaves the fresh replacement alone', async () => {
    const slug = 'lesson-review-222222222222-1-4';
    addTask(reviewTask(slug, { createdAt: now - 45 * 60_000 }), resolveQueueDir(brain));
    const first = await sweepStaleLessonReviews(brain, { now, apply: true, revisionFor: () => ({ workspace: '/repo', revision: 'abc1234', reason: 'read' }) });
    const second = await sweepStaleLessonReviews(brain, { now: now + 60_000, apply: true, revisionFor: () => ({ workspace: '/repo', revision: 'abc1234', reason: 'read' }) });
    expect(first.replaced).toHaveLength(1);
    expect(second.considered).toBe(0);
    expect(listTasks(resolveQueueDir(brain), { status: 'pending' }).map(task => task.slug)).toEqual([replacementSlug(slug, 1)]);
  });

  it('stops at the generation limit and reports the chain as exhausted', async () => {
    const slug = 'lesson-review-333333333333-1-4';
    const atLimit = reviewTask(slug, { createdAt: now - 90 * 60_000, payload: { stale_generation: LESSON_STALE_MAX_GENERATIONS } });
    addTask(atLimit, resolveQueueDir(brain));

    const result = await sweepStaleLessonReviews(brain, { now, apply: true, revisionFor: () => ({ workspace: '/repo', revision: 'abc1234', reason: 'read' }) });

    expect(result.exhausted.map(item => item.slug)).toEqual([slug]);
    expect(result.replaced).toEqual([]);
    const queueDir = resolveQueueDir(brain);
    expect(getTask(queueDir, slug).status).toBe('cancelled');
    expect(getTask(queueDir, slug).cancellation_reason).toContain('replacement limit');
    expect(getTask(queueDir, replacementSlug(slug, LESSON_STALE_MAX_GENERATIONS + 1))).toBeNull();
  });

  it('carries the generation forward so a chain can be counted', () => {
    const task = reviewTask('lesson-review-444444444444-1-4', { createdAt: now - 60 * 60_000, payload: { stale_generation: 1 } });
    const replacement = replacementFor(task, { revision: 'def5678', workspace: '/repo', reason: 'read', now });
    expect(replacement.slug).toBe('lesson-review-444444444444-1-4-r2');
    expect(replacement.payload.stale_generation).toBe(2);
    expect(replacement.payload.stale_replaces).toBe(task.slug);
  });

  it('respects a caller-set window and a sweep limit', async () => {
    const a = 'lesson-review-555555555555-1-4';
    const b = 'lesson-review-666666666666-1-4';
    addTask(reviewTask(a, { createdAt: now - 20 * 60_000 }), resolveQueueDir(brain));
    addTask(reviewTask(b, { createdAt: now - 20 * 60_000 }), resolveQueueDir(brain));
    const wide = await sweepStaleLessonReviews(brain, { now, apply: true, maxAgeMs: 10 * 60_000, limit: 1, revisionFor: () => ({ workspace: '/repo', revision: 'abc1234', reason: 'read' }) });
    expect(wide.cancelled).toHaveLength(1);
    const narrow = await sweepStaleLessonReviews(brain, { now, apply: true, maxAgeMs: 60 * 60_000 });
    expect(narrow.considered).toBe(0);
  });

  it('reads a real revision from a checkout and refuses to invent one elsewhere', () => {
    const checkout = currentCheckoutRevision(process.cwd());
    expect(checkout.revision).toMatch(/^[a-f0-9]{7,64}$/);
    expect(checkout.reason).toBe('read');
    const missing = currentCheckoutRevision(path.join(os.tmpdir(), 'tr-not-a-checkout-ever'));
    expect(missing).toEqual({ revision: null, reason: 'not-a-checkout' });
    expect(currentCheckoutRevision('relative/path')).toEqual({ revision: null, reason: 'no-workspace' });
  });

  it('re-reviews a failed item instead of leaving the terminal failure on the queue', async () => {
    const slug = 'lesson-review-777777777777-1-4';
    const failed = { ...reviewTask(slug, { createdAt: now - 5 * 60 * 60_000 }), status: 'failed', retry_count: 3, last_error: 'Lessons needs an explicit Metaharness model approved' };
    addTask(failed, resolveQueueDir(brain));

    const result = await sweepStaleLessonReviews(brain, { now, apply: true, revisionFor: () => ({ workspace: '/repo', revision: 'abc1234', reason: 'read' }) });

    expect(result.cancelled.map(item => item.slug)).toEqual([slug]);
    const queueDir = resolveQueueDir(brain);
    expect(getTask(queueDir, slug).status).toBe('cancelled');
    expect(getTask(queueDir, slug).cancellation_reason).toContain('was failed');
    expect(getTask(queueDir, replacementSlug(slug, 1)).status).toBe('pending');
  });

  it('describes the sweep in one line for the daemon log', () => {
    expect(formatSweepResult({ considered: 0, windowMs: LESSON_STALE_AFTER_MS })).toBe('Lesson staleness sweep: no stale review work');
    expect(formatSweepResult({ considered: 3, windowMs: LESSON_STALE_AFTER_MS, cancelled: [1, 2], replaced: [1, 2], exhausted: [], failures: [] }))
      .toBe('Lesson staleness sweep: 3 stale item(s) in the 30-minute window, 2 cancelled, 2 re-queued against the current code');
  });
});
