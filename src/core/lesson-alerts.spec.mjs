import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {
  buildLessonAlertArgs,
  checkLessonReviewStall,
  clearLessonAlertState,
  emitLessonOperatorAlert,
  LESSON_STALL_THRESHOLD_MS,
} from './lesson-alerts.mjs';
import { holdLessons, readLessonControl, setLessonsPaused } from './internal-sessions.mjs';
import { addTask, resolveQueueDir } from './task-envelope.mjs';
import { updateTaskStatus } from './scheduler.mjs';
import { checkDaemonLessonStalls } from './daemon-loop.mjs';

let tmpRoot;
let brainDir;

beforeEach(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-lesson-alerts-'));
  brainDir = path.join(tmpRoot, 'brain');
  fs.mkdirSync(brainDir, { recursive: true });
});

afterEach(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

function queueLessonReview(dir, slug, createdAt) {
  const queueDir = resolveQueueDir(dir);
  const task = addTask({
    slug,
    intent: 'Review session transcript',
    kind: 'memory',
    executor: 'lesson-review',
    category: 'lesson-review',
  }, queueDir);
  if (createdAt && task?._filepath && fs.existsSync(task._filepath)) {
    const raw = fs.readFileSync(task._filepath, 'utf8');
    const updated = raw.replace(/^created_at:.*$/m, `created_at: '${createdAt}'`);
    fs.writeFileSync(task._filepath, updated);
  }
  return queueDir;
}

describe('lesson-alerts', () => {
  it('builds operator-alerts CLI arguments without pinning a single channel', () => {
    const args = buildLessonAlertArgs({
      title: 'Lesson Review entered hold',
      message: 'Held until 2026-12-12T00:00:00.000Z',
      severity: 'critical',
      eventId: 'lesson-review-hold-abc',
      context: { pending: 3, inProgress: 0 },
      failure: true,
    });
    expect(args.slice(0, 2)).toEqual(['alerts', 'send']);
    expect(args).toContain('--title');
    expect(args).toContain('--message');
    expect(args).toContain('--severity');
    expect(args).toContain('critical');
    expect(args).toContain('--source');
    expect(args).toContain('total-recall');
    expect(args).toContain('--event-id');
    expect(args).toContain('lesson-review-hold-abc');
    expect(args).toContain('--context-json');
    expect(args).toContain('--failure');
    expect(args).not.toContain('--channels');
  });

  it('bypasses live subprocess dispatch in test environments when no custom dispatch is provided', () => {
    const res = emitLessonOperatorAlert({
      title: 'Test alert',
      message: 'Should bypass in vitest',
      eventId: 'test-bypass-1',
    });
    expect(res).toMatchObject({ sent: false, bypassed: true, reason: 'test-env' });
  });

  it('emits an immediate operator-alerts notification when holdLessons is called and deduplicates within cooldown', () => {
    const now = Date.parse('2026-12-07T10:00:00.000Z');
    const heldUntil = Date.parse('2026-12-12T10:00:00.000Z');
    queueLessonReview(brainDir, 'lesson-review-aaaa1111bbbb-1-5', '2026-12-07T09:50:00.000Z');
    const dispatch = vi.fn();

    holdLessons(brainDir, heldUntil, {
      reason: 'All included-plan harnesses exhausted',
      now,
      dispatch,
    });

    expect(dispatch).toHaveBeenCalledTimes(1);
    const [args, meta] = dispatch.mock.calls[0];
    expect(args).toContain('--failure');
    expect(args).toContain('critical');
    expect(meta.title).toBe('Lesson Review entered hold');
    expect(meta.message).toContain('2026-12-12T10:00:00.000Z');
    expect(meta.message).toContain('1 pending, 0 running');
    expect(meta.context).toMatchObject({ pending: 1, inProgress: 0, heldUntil: '2026-12-12T10:00:00.000Z' });
    expect(readLessonControl(brainDir).alertState?.hold?.eventId).toBe(meta.eventId);

    // Repeating the same hold episode within cooldown does not spam.
    holdLessons(brainDir, heldUntil, { now: now + 5 * 60_000, dispatch });
    expect(dispatch).toHaveBeenCalledTimes(1);

    // Clearing alert state (e.g. after review progress) lets a new hold alert fire immediately.
    clearLessonAlertState(brainDir);
    holdLessons(brainDir, heldUntil, { now: now + 6 * 60_000, dispatch });
    expect(dispatch).toHaveBeenCalledTimes(2);
  });

  it('emits an immediate operator-alerts notification on pause transition and clears alertState on resume', () => {
    const now = Date.parse('2026-12-07T10:00:00.000Z');
    queueLessonReview(brainDir, 'lesson-review-bbbb2222cccc-1-5', '2026-12-07T09:55:00.000Z');
    const dispatch = vi.fn();

    setLessonsPaused(brainDir, true, { now, dispatch });
    expect(dispatch).toHaveBeenCalledTimes(1);
    const [args, meta] = dispatch.mock.calls[0];
    expect(args).toContain('--no-respond');
    expect(args).not.toContain('--failure');
    expect(meta.severity).toBe('high');
    expect(meta.title).toBe('Lesson Review paused');
    expect(meta.message).toContain('1 pending, 0 running');

    // Already paused -> no duplicate alert.
    setLessonsPaused(brainDir, true, { now: now + 60_000, dispatch });
    expect(dispatch).toHaveBeenCalledTimes(1);

    // Resume clears alertState so a future pause alerts again.
    setLessonsPaused(brainDir, false, { now: now + 120_000, dispatch });
    expect(readLessonControl(brainDir).alertState).toBeUndefined();
    setLessonsPaused(brainDir, true, { now: now + 180_000, dispatch });
    expect(dispatch).toHaveBeenCalledTimes(2);
  });

  it('alerts when a pre-existing 5-day heldUntil sits on disk with pending items and 0 running', () => {
    const now = Date.parse('2026-12-07T10:00:00.000Z');
    fs.mkdirSync(path.join(brainDir, 'config'), { recursive: true });
    fs.writeFileSync(
      path.join(brainDir, 'config', 'lessons.json'),
      JSON.stringify({ heldUntil: '2026-12-12T00:00:00.000Z' }),
    );
    queueLessonReview(brainDir, 'lesson-review-cccc3333dddd-1-5', '2026-12-07T09:59:00.000Z');
    const dispatch = vi.fn();

    const first = checkLessonReviewStall(brainDir, { now, dispatch });
    expect(first).toMatchObject({ stalled: true, kind: 'stall-held', sent: true, pending: 1, inProgress: 0 });
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(dispatch.mock.calls[0][1].title).toBe('Lesson Review stalled on hold');
    expect(dispatch.mock.calls[0][0]).toContain('--failure');

    // Second check within cooldown is suppressed.
    const second = checkLessonReviewStall(brainDir, { now: now + 10 * 60_000, dispatch });
    expect(second).toMatchObject({ stalled: true, kind: 'stall-held', suppressed: true });
    expect(dispatch).toHaveBeenCalledTimes(1);

    // After cooldown expires, it alerts again.
    const third = checkLessonReviewStall(brainDir, { now: now + 61 * 60_000, dispatch });
    expect(third).toMatchObject({ stalled: true, kind: 'stall-held', sent: true });
    expect(dispatch).toHaveBeenCalledTimes(2);
  });

  it('alerts when an unblocked queue stalls past threshold with 0 running, and stays quiet while a review is running', async () => {
    const now = Date.parse('2026-12-07T10:30:00.000Z');
    const staleAt = new Date(now - LESSON_STALL_THRESHOLD_MS - 60_000).toISOString();
    const queueDir = queueLessonReview(brainDir, 'lesson-review-dddd4444eeee-1-5', staleAt);
    const dispatch = vi.fn();

    const stalled = checkLessonReviewStall(brainDir, { now, dispatch });
    expect(stalled).toMatchObject({ stalled: true, kind: 'stall-unblocked', sent: true, pending: 1, inProgress: 0 });
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(dispatch.mock.calls[0][1].title).toBe('Lesson Review queue stalled');

    // If a second review is actively running (in-progress), queue is making progress -> not stalled.
    queueLessonReview(brainDir, 'lesson-review-eeee5555ffff-1-5', staleAt);
    await updateTaskStatus(
      { slug: 'lesson-review-eeee5555ffff-1-5', status: 'pending' },
      'in-progress',
      queueDir,
    );
    const active = checkLessonReviewStall(brainDir, { now: now + 61 * 60_000, dispatch });
    expect(active).toMatchObject({ stalled: false, pending: 1, inProgress: 1 });
    expect(dispatch).toHaveBeenCalledTimes(1);
  });

  it('checks both primary brain and project lesson scopes in checkDaemonLessonStalls without throwing on dispatch failure', () => {
    const now = Date.parse('2026-12-07T10:00:00.000Z');
    const projectBrain = path.join(tmpRoot, 'project-brain');
    fs.mkdirSync(path.join(projectBrain, 'config'), { recursive: true });
    fs.writeFileSync(
      path.join(projectBrain, 'config', 'lessons.json'),
      JSON.stringify({ heldUntil: '2026-12-12T00:00:00.000Z' }),
    );
    queueLessonReview(projectBrain, 'lesson-review-ffff6666aaaa-1-5', '2026-12-07T09:50:00.000Z');

    const failingDispatch = vi.fn(() => { throw new Error('alerts plugin offline'); });
    const results = checkDaemonLessonStalls(
      brainDir,
      [{ brainDir: projectBrain }, { brainDir }],
      { now, dispatch: failingDispatch },
    );

    expect(results).toHaveLength(2);
    expect(results[0]).toMatchObject({ brainDir: path.resolve(brainDir), stalled: false, pending: 0 });
    expect(results[1]).toMatchObject({
      brainDir: path.resolve(projectBrain),
      stalled: true,
      kind: 'stall-held',
      sent: false,
      error: 'alerts plugin offline',
    });
    expect(failingDispatch).toHaveBeenCalledTimes(1);
  });
});
