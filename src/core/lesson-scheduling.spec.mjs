// @vitest-environment node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { projectLessonScopes, nextProjectLessonReview, waitForLessonQueueChange } from './lesson-scheduling.mjs';
import { addTask, resolveQueueDir } from './task-envelope.mjs';
import { holdLessons, setLessonsPaused } from './internal-sessions.mjs';

let root, globalBrain, project;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'lesson-worker-'));
  globalBrain = path.join(root, 'global');
  project = path.join(root, 'project');
  fs.mkdirSync(path.join(globalBrain, 'config'), { recursive: true });
  fs.mkdirSync(project);
  fs.writeFileSync(path.join(globalBrain, 'config', 'project-registry.json'), JSON.stringify([{ brainDir: project }]));
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

function addReview() {
  return addTask({ slug: 'lesson-review-fixture-1-1', kind: 'memory', executor: 'lesson-review',
    category: 'lesson-review', intent: 'Review a completed turn', priority: 65 }, resolveQueueDir(project));
}

it('claims a registered project review in its own queue only when it has no worker', () => {
  addReview();
  const scopes = projectLessonScopes(globalBrain);
  expect(nextProjectLessonReview(scopes, { observe: () => ({ status: 'running' }) })).toBeUndefined();
  expect(nextProjectLessonReview(scopes, { observe: () => ({ status: 'not-started' }) })).toMatchObject({
    brainDir: project, queueDir: resolveQueueDir(project), task: { executor: 'lesson-review' },
  });
  setLessonsPaused(project, true);
  expect(nextProjectLessonReview(scopes, { observe: () => ({ status: 'not-started' }) })).toBeUndefined();
  setLessonsPaused(globalBrain, true);
  expect(projectLessonScopes(globalBrain)).toEqual([]);
});

it('wakes the sleeping worker when the completed turn reaches the queue', async () => {
  fs.mkdirSync(resolveQueueDir(project), { recursive: true });
  const started = Date.now();
  const wake = waitForLessonQueueChange(2500, [resolveQueueDir(project)]);
  addReview();
  await wake;
  expect(Date.now() - started).toBeLessThan(2500);
});

it('unblocks a held project brain as soon as an alternative harness or ready probe is available', () => {
  addReview();
  const now = Date.parse('2026-12-07T10:00:00Z');
  const scopes = projectLessonScopes(globalBrain);
  const codexOnly = { agents: [{ name: 'codex', model: 'gpt-6-luna' }] };
  holdLessons(project, now + 5 * 24 * 60 * 60_000, { now, exhaustedHarnesses: ['codex'], runtimeConfig: codexOnly });
  expect(nextProjectLessonReview(scopes, { now: now + 1000, observe: () => ({ status: 'not-started' }), runtimeConfig: codexOnly })).toBeUndefined();
  const withAgy = { agents: [{ name: 'codex', model: 'gpt-6-luna' }, { name: 'agy', model: 'gemini' }] };
  expect(nextProjectLessonReview(scopes, { now: now + 2000, observe: () => ({ status: 'not-started' }), runtimeConfig: withAgy })).toMatchObject({
    brainDir: project,
    task: { executor: 'lesson-review' },
  });
});
