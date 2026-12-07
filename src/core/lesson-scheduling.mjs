import fs from 'node:fs';
import path from 'node:path';
import { readBrainToggles, readRegisteredProjects } from './brain-registry.mjs';
import { isLessonsPaused, isLessonWorkBlocked } from './internal-sessions.mjs';
import { loadPendingTasks } from './scheduler.mjs';
import { observeDaemon } from './startup-health.mjs';
import { resolveQueueDir } from './task-envelope.mjs';

/** Project transcripts stay in their own brain even when the local global daemon reads them. */
export function projectLessonScopes(globalBrain) {
  if (isLessonsPaused(globalBrain)) return [];
  const toggles = readBrainToggles(globalBrain, { strict: true });
  const scopes = new Map();
  for (const project of readRegisteredProjects(globalBrain)) {
    if (typeof project.brainDir !== 'string' || !path.isAbsolute(project.brainDir)) continue;
    const brainDir = path.resolve(project.brainDir);
    if (brainDir === globalBrain || toggles[brainDir] === false || !fs.existsSync(brainDir)) continue;
    scopes.set(brainDir, { brainDir, queueDir: resolveQueueDir(brainDir) });
  }
  return [...scopes.values()];
}

export function nextProjectLessonReview(scopes, { now = Date.now(), observe = observeDaemon, runtimeConfig, readyHarnesses } = {}) {
  const candidates = [];
  for (const scope of scopes) {
    if (isLessonWorkBlocked(scope.brainDir, now, { runtimeConfig, readyHarnesses })) continue;
    const tasks = loadPendingTasks(scope.queueDir, name => name.startsWith('lesson-review-')).filter(task =>
      task.executor === 'lesson-review' && !(Date.parse(task.retry_at) > now));
    if (!tasks.length || !['not-started', 'stopped'].includes(observe(scope.brainDir).status)) continue;
    for (const task of tasks) candidates.push({ ...scope, task, source: 'explicit' });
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
          if (!file || (watchingQueue ? file.startsWith('lesson-review-') : file === 'scheduler')) done();
        });
        watchers.push(watcher);
        watcher.on('error', () => watcher.close());
      } catch { /* The next poll can discover a newly created brain. */ }
    }
  });
}
