import { describe, it, expect, vi } from 'vitest';

vi.mock('./logger.mjs', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock('./dream.mjs', () => ({ runDreamCycle: vi.fn(async () => ({ status: 'failed', errors: ['compile failed'] })) }));
vi.mock('./post-mortem.mjs', () => ({ runPostMortem: vi.fn(async () => ({ patterns: [], facts: [] })) }));
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveExecutor, dispatchTask, listExecutorIds } from './task-executors.mjs';
import { finalizeLessonWindow } from './lessons.mjs';
import { addTask, resolveQueueDir, transitionTaskStatus } from './task-envelope.mjs';

describe('task-executors.mjs', () => {
  it('exports resolveExecutor', () => {
    expect(resolveExecutor).toBeDefined();
  });
  it('exports dispatchTask', () => {
    expect(dispatchTask).toBeDefined();
  });
  it('exports listExecutorIds', () => {
    expect(listExecutorIds).toBeDefined();
  });

  it.each(['session-ingest', 'surface-compile', 'prune', 'secrets-rotation-check',
    'secrets-export-env', 'secrets-rotation-assist', 'onboarding', 'unknown', 'constructor', '__proto__'])
  ('fails an unsupported explicit executor %s even on a known category', async executor => {
    expect(listExecutorIds()).not.toContain(executor);
    expect(await dispatchTask({ slug: 'dream-example', executor, kind: 'custom',
      category: 'memory-maintenance' }, {})).toMatchObject({ success: false, error: 'unsupported' });
  });

  it.each(['exploration', 'unknown-category'])
  ('does not acknowledge category %s as completed work', async category => {
    expect(await dispatchTask({ slug: 'category-task', category }, { runtimeConfig: {} }))
      .toMatchObject({ success: false, error: 'unsupported' });
  });

  // U4/U5: skill gaps go to skill-manager and self-evaluation to the lesson review; without their
  // inputs they fail with the reason, never acknowledge.
  it.each([['skill-engineering', /Skill gap requires a topic/], ['self-evaluation', /Lesson review requires a session/]])
  ('routes category %s to its owner and fails without its inputs', async (category, reason) => {
    const result = await dispatchTask({ slug: 'category-task', category }, { runtimeConfig: {} });
    expect(result.success).toBe(false);
    expect(result.error).toMatch(reason);
  });

  it('routes skill and lesson work to their owners', () => {
    expect(resolveExecutor({ slug: 'owner-work', category: 'skill-engineering' }).id).toBe('skill-manager');
    expect(resolveExecutor({ slug: 'owner-work', category: 'self-evaluation' }).id).toBe('lesson-review');
    expect(resolveExecutor({ slug: 'orphan', category: 'exploration' })).toBeNull();
  });

  it('rejects custom log-only tasks and retired research executors', async () => {
    expect(await dispatchTask({ slug: 'custom', executor: 'custom' }, {}))
      .toMatchObject({ success: false, error: 'unsupported' });
    expect(await dispatchTask({ slug: 'research-acquisition-empty', executor: 'research' }, { brainDir: '/fixture' }))
      .toMatchObject({ success: false, error: 'unsupported' });
  });
  it('keeps the review window until the completion receipt is durable and then deletes only its own window', async () => {
    const brainDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lesson-exec-'));
    try {
      const dir = path.join(brainDir, 'lesson-reviews');
      fs.mkdirSync(dir, { recursive: true });
      const slug = 'lesson-review-abc-1-3';
      const window = path.join(dir, `${slug}.jsonl`);
      fs.writeFileSync(window, '{"role":"user","content":"x"}\n');
      const outside = path.join(brainDir, 'transcript.jsonl');
      fs.writeFileSync(outside, '{"role":"user","content":"x"}\n');
      const ctx = { brainDir, vaultDir: path.join(brainDir, 'memory-vault'), sessionsDir: path.join(brainDir, 'sessions'), runtimeConfig: {} };
      const queueDir = resolveQueueDir(brainDir);
      const task = addTask({ slug, executor: 'lesson-review', intent: 'Review a saved fixture window',
        payload: { sessionPath: window, fromTurn: 1, toTurn: 3, sessionId: 'abc' } }, queueDir);
      const claim = await transitionTaskStatus(queueDir, task, 'in-progress', { expectedStatus: 'pending' });
      const result = await dispatchTask(claim.task, { ...ctx, deferLessonWindowCleanup: true });
      expect(result).toMatchObject({ success: true, lessonReceipt: { status: 'reviewed' } });
      expect(fs.existsSync(window)).toBe(true);
      expect(fs.existsSync(path.join(dir, `${slug}.done`))).toBe(false);
      const completion = await transitionTaskStatus(queueDir, claim.task, 'completed', {
        expectedStatus: 'in-progress', lessonReceipt: result.lessonReceipt,
      });
      expect(completion.success).toBe(true);
      finalizeLessonWindow(brainDir, completion.task);
      expect(fs.existsSync(path.join(dir, `${slug}.done`))).toBe(true);
      expect(fs.existsSync(window)).toBe(false);
      await dispatchTask({ slug: 'lesson-review-abc-4-6', executor: 'lesson-review',
        payload: { sessionPath: outside, fromTurn: 4, toTurn: 6, sessionId: 'abc' } }, ctx);
      expect(fs.existsSync(path.join(dir, 'lesson-review-abc-4-6.done'))).toBe(true);
      expect(fs.existsSync(outside)).toBe(true);
    } finally { fs.rmSync(brainDir, { recursive: true, force: true }); }
  });
  it('propagates a failed dream phase instead of completing the task', async () => {
    expect(await dispatchTask({ slug: 'dream-fixture', executor: 'dream' }, {}))
      .toMatchObject({ success: false, error: 'compile failed', executor: 'dream' });
  });
});
