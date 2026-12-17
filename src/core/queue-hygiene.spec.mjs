import { it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { addTask, listTasks, getTask } from './task-envelope.mjs';
import { planQueuePrune, pruneQueue, queueHealth, queueKind, taskKey } from './queue-hygiene.mjs';

let brain, queueDir;
const NOW = Date.parse('2026-12-07T12:00:00Z');
const ago = hours => new Date(NOW - hours * 3_600_000).toISOString();
beforeEach(() => { brain = fs.mkdtempSync(path.join(os.tmpdir(), 'queue-hygiene-')); queueDir = path.join(brain, 'scheduler/queue'); });
afterEach(() => fs.rmSync(brain, { recursive: true, force: true }));

const gap = (n, topic = `topic-${n}`, extra = {}) => ({ slug: `skill-gap-${n}`, intent: topic, executor: 'skill-manager', kind: 'maintenance', payload: { topic }, ...extra });
const review = (n, extra = {}) => ({ slug: `lesson-review-${n}`, intent: 'review', executor: 'lesson-review', kind: 'memory', payload: { sessionId: `s${n}`, fromTurn: 1, toTurn: 5 }, ...extra });
const fix = (n, extra = {}) => ({ slug: `lesson-fix-${n}`, intent: 'fix', executor: 'lesson-fix', payload: { cwd: '/repo', problem: `p${n}` }, ...extra });
const withAge = (task, hours) => ({ ...task, created_at: ago(hours), updated_at: ago(hours) });
const plan = (tasks, policy) => planQueuePrune(tasks.map(t => ({ ...t, status: t.status || 'pending', priority: t.priority ?? 40, created_at: t.created_at || ago(1) })), { now: NOW, policy });

it('classifies managed kinds and leaves other work alone', () => {
  expect(queueKind(gap(1))).toBe('skill-gap');
  expect(queueKind(review(1))).toBe('lesson-review');
  expect(queueKind(fix(1))).toBe('lesson-fix');
  expect(queueKind({ slug: 'onboarding-interview-1' })).toBe('onboarding-interview');
  expect(queueKind({ slug: 'leader-work', executor: 'custom' })).toBeNull();
  expect(queueKind({ slug: 'lesson-fix-audit', executor: 'lesson-fix', payload: { audit:true } })).toBeNull();
});

it('derives a task key from the work, not the slug', () => {
  expect(taskKey(gap(1, 'Same  Topic'))).toBe(taskKey(gap(2, 'same topic')));
  expect(taskKey(fix(1))).not.toBe(taskKey(fix(2)));
});

it('dedupes by task key and keeps the newest copy', () => {
  const result = plan([withAge(gap(1, 'dup'), 5), withAge(gap(2, 'dup'), 1), gap(3, 'other')]);
  expect(result.cancel).toEqual([{ slug: 'skill-gap-1', kind: 'skill-gap', reason: 'duplicate' }]);
});

it('keeps an in-progress copy over a newer duplicate', () => {
  const result = plan([withAge({ ...gap(1, 'dup'), status: 'in-progress' }, 5), withAge(gap(2, 'dup'), 1)]);
  expect(result.cancel.map(c => c.slug)).toEqual(['skill-gap-2']);
});

it('expires stale pending items by TTL and keeps fresh and active ones', () => {
  const result = plan([withAge(review(1), 30), withAge(review(2), 0.5), withAge({ ...review(3), status: 'in-progress' }, 99), withAge({ ...fix(1), execution_job: 'job-1' }, 500)]);
  expect(result.cancel).toEqual([{ slug: 'lesson-review-1', kind: 'lesson-review', reason: 'expired' }]);
});

it('bounds each kind and drops the lowest priority, oldest items first', () => {
  const tasks = [];
  for (let i = 0; i < 10; i++) tasks.push(withAge(gap(i), i + 1));
  tasks.push({ ...withAge(gap(99), 60), priority: 90 });
  const result = plan(tasks, { maxPerKind: { 'skill-gap': 4 } });
  const kept = tasks.map(t => t.slug).filter(slug => !result.cancel.some(c => c.slug === slug));
  expect(kept.sort()).toEqual(['skill-gap-0', 'skill-gap-1', 'skill-gap-2', 'skill-gap-99']);
  expect(result.cancel.every(c => c.reason === 'over-depth')).toBe(true);
});

it('prunes a large backlog below 100 and clears the warning', async () => {
  for (let i = 0; i < 300; i++) addTask(gap(i), queueDir);
  for (let i = 0; i < 200; i++) addTask(review(i), queueDir);
  for (let i = 0; i < 100; i++) addTask(fix(i), queueDir);
  addTask({ slug: 'leader-work', intent: 'leader', kind: 'maintenance' }, queueDir);
  expect(queueHealth(queueDir)).toMatchObject({ pendingCount: 601, queueDepthWarning: true });
  const dry = await pruneQueue(queueDir, { now: Date.now() });
  expect(dry).toMatchObject({ applied: false, cancelled: 0 });
  expect(listTasks(queueDir)).toHaveLength(601);
  const done = await pruneQueue(queueDir, { apply: true, now: Date.now() });
  expect(done.failures).toEqual([]);
  expect(done.after.pendingCount).toBeLessThan(100);
  expect(done.after.queueDepthWarning).toBe(false);
  expect(getTask(queueDir, 'leader-work').status).toBe('pending');
  expect(getTask(queueDir, done.items?.[0]?.slug || 'skill-gap-0')).toBeTruthy();
  const cancelled = listTasks(queueDir, { status: 'cancelled' });
  expect(cancelled.length).toBeGreaterThan(0);
  expect(cancelled[0].cancellation_reason).toMatch(/^Queue hygiene: /);
  expect(done.lessonArchives.length).toBeGreaterThan(50);
  expect(listTasks(queueDir,{status:'all'}).some(t=>t.category==='lesson-review-batch')).toBe(false);
}, 90_000); // Hundreds of real durable VFS writes, not a mocked queue.

it('warns when one kind passes its bound even below the total threshold', () => {
  for (let i = 0; i < 6; i++) addTask(gap(i), queueDir);
  expect(queueHealth(queueDir, { policy: { maxPerKind: { 'skill-gap': 5 } } })).toMatchObject({ pendingCount: 6, queueDepthWarning: true, overBound: ['skill-gap'] });
});
