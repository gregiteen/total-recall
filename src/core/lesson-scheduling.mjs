import fs from 'node:fs';
import path from 'node:path';
import { readBrainToggles, readRegisteredProjects } from './brain-registry.mjs';
import { isAutomaticLessonTask, isLessonsPaused, lessonFixHeld, readLessonControl } from './internal-sessions.mjs';
import { loadPendingTasks } from './scheduler.mjs';
import { observeDaemon } from './startup-health.mjs';
import { resolveQueueDir } from './task-envelope.mjs';

/** Project transcripts stay in their own brain even when the local global daemon reads them. */
export function projectLessonScopes(globalBrain) {
  const toggles = readBrainToggles(globalBrain, { strict: true });
  const scopes = new Map();
  for (const project of readRegisteredProjects(globalBrain)) {
    if (typeof project.brainDir !== 'string' || !path.isAbsolute(project.brainDir)) continue;
    const brainDir = path.resolve(project.brainDir);
    if (brainDir === globalBrain || toggles[brainDir] === false || !fs.existsSync(brainDir)) continue;
    scopes.set(brainDir, { brainDir, globalBrain, queueDir: resolveQueueDir(brainDir),
      projectRoot: project.path });
  }
  return [...scopes.values()];
}

const lessonQueueFile = name => /^(lesson-review-|lesson-fix-|skill-gap-)/.test(name);

export function nextProjectLessonTask(scopes, { now = Date.now(), observe = observeDaemon } = {}) {
  const candidates = [];
  for (const scope of scopes) {
    const tasks = loadPendingTasks(scope.queueDir, lessonQueueFile).filter(task =>
      task.executor === 'lesson-fix' ||
      (['lesson-review', 'skill-manager'].includes(task.executor) && isAutomaticLessonTask(task)));
    if (!tasks.length || !['not-started', 'stopped'].includes(observe(scope.brainDir).status)) continue;
    const paused = isLessonsPaused(scope.brainDir) || Boolean(scope.globalBrain && isLessonsPaused(scope.globalBrain));
    const holds = [...(readLessonControl(scope.brainDir).fixHoldPaths || []),
      ...(scope.globalBrain ? readLessonControl(scope.globalBrain).fixHoldPaths || [] : [])];
    const activeFix = tasks.some(task => task.executor === 'lesson-fix' && task.execution_job);
    for (const task of tasks) {
      if (Date.parse(task.retry_at) > now) continue;
      if (!task.execution_job && ((paused && isAutomaticLessonTask(task)) || lessonFixHeld(task, holds) ||
          (activeFix && task.executor === 'lesson-fix'))) continue;
      candidates.push({ ...scope, task, source: 'explicit' });
    }
  }
  return candidates.sort((a, b) => b.task.priority - a.task.priority ||
    String(a.task.created_at || '').localeCompare(String(b.task.created_at || '')))[0];
}

/** Wake the ordinary worker on a new review. The timer also covers missed filesystem events. */
export function waitForLessonQueueChange(delay, queueDirs) {
  return new Promise(resolve => {
    const watchers = [];
    const done = () => {
      clearTimeout(timer);
      for (const watcher of watchers) watcher.close();
      resolve();
    };
    const timer = setTimeout(done, delay);
    for (const queueDir of new Set(queueDirs)) {
      try {
        const watchingQueue = fs.existsSync(queueDir);
        const folder = watchingQueue ? queueDir : path.dirname(path.dirname(queueDir));
        const watcher = fs.watch(folder, (_event, file) => {
          if (!file || (watchingQueue ? lessonQueueFile(file) : file === 'scheduler')) done();
        });
        watchers.push(watcher);
        watcher.on('error', () => watcher.close());
      } catch { /* The next poll can discover a newly created brain. */ }
    }
  });
}
