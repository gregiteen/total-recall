// @vitest-environment node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { projectLessonScopes, nextProjectLessonTask, waitForLessonQueueChange } from './lesson-scheduling.mjs';
import { addTask, getTask, resolveQueueDir, transitionTaskStatus } from './task-envelope.mjs';
import { setLessonsPaused, setLessonFixHolds } from './internal-sessions.mjs';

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
  expect(nextProjectLessonTask(scopes, { observe: () => ({ status: 'running' }) })).toBeUndefined();
  expect(nextProjectLessonTask(scopes, { observe: () => ({ status: 'not-started' }) })).toMatchObject({
    brainDir: project, queueDir: resolveQueueDir(project), task: { executor: 'lesson-review' },
  });
  setLessonsPaused(project, true);
  expect(nextProjectLessonTask(scopes, { observe: () => ({ status: 'not-started' }) })).toBeUndefined();
  setLessonsPaused(globalBrain, true);
  expect(nextProjectLessonTask(projectLessonScopes(globalBrain), { observe: () => ({ status: 'stopped' }) })).toBeUndefined();
});

it('wakes the sleeping worker when the completed turn reaches the queue', async () => {
  fs.mkdirSync(resolveQueueDir(project), { recursive: true });
  const started = Date.now();
  const wake = waitForLessonQueueChange(2500, [resolveQueueDir(project)]);
  addReview();
  await wake;
  expect(Date.now() - started).toBeLessThan(2500);
});

it('wakes for existing-format project commands, tracks holds and claims only scoped lesson work', async () => {
  const queueDir = resolveQueueDir(project);
  fs.mkdirSync(queueDir, { recursive: true });
  const cwd = path.join(root, 'repo');
  const started = Date.now();
  const wake = waitForLessonQueueChange(2500, [queueDir]);
  for (const [slug, executor, priority] of [
    ['unrelated', 'custom', 100], ['lesson-fix-command', 'lesson-fix', 50], ['skill-gap-fixture', 'skill-manager', 40],
  ]) {
    addTask({ slug, kind: 'maintenance', executor, priority, intent: slug, payload: { cwd, commandName: 'cache-report' },
      origin: { agent: 'post-mortem-engine' } }, queueDir);
  }
  await wake;
  expect(Date.now() - started).toBeLessThan(2500);
  const select = () => nextProjectLessonTask(projectLessonScopes(globalBrain), { observe: () => ({ status: 'stopped' }) });
  expect(select().task.slug).toBe('lesson-fix-command');
  setLessonFixHolds(globalBrain, [cwd], true);
  expect(select().task.slug).toBe('skill-gap-fixture');

  const task = getTask(queueDir, 'lesson-fix-command');
  const claim = await transitionTaskStatus(queueDir, task, 'in-progress', { expectedStatus: 'pending', executionJob: 'request-proof' });
  expect(claim.success).toBe(true);
  setLessonsPaused(globalBrain, true);
  setLessonsPaused(project, true);
  expect(select().task).toMatchObject({ slug: task.slug, execution_job: 'request-proof' });
});
