import fs from 'node:fs';
import path from 'node:path';
import { readBrainToggles, readRegisteredProjects } from './brain-registry.mjs';
import { isLessonsPaused, isLessonWorkBlocked } from './internal-sessions.mjs';
import { expireStaleLessonReviews, isExpiredLessonReview } from './lessons.mjs';
import { discoverPlugins } from './plugin-loader.mjs';
import { runPluginCommand } from './plugin-runner.mjs';
import { loadPendingTasks } from './scheduler.mjs';
import { observeDaemon } from './startup-health.mjs';
import { listTasks, resolveQueueDir } from './task-envelope.mjs';

/** Project transcripts stay in their own brain even when the local global daemon reads them. */
export function projectLessonScopes(globalBrain, { includePaused = false } = {}) {
  if (!includePaused && isLessonsPaused(globalBrain)) return [];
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

/** Expire stale pending lesson reviews across both the global brain and all enabled project brains. */
export async function expireStaleLessonQueues(globalBrain, { scopes, now = Date.now(), maxAgeHours } = {}) {
  const globalResult = await expireStaleLessonReviews(globalBrain, { now, maxAgeHours });
  const targetScopes = scopes ?? projectLessonScopes(globalBrain, { includePaused: true });
  const projects = [];
  for (const scope of targetScopes) {
    if (path.resolve(scope.brainDir) === path.resolve(globalBrain)) continue;
    projects.push(await expireStaleLessonReviews(scope.brainDir, { now, maxAgeHours, globalBrainDir: globalBrain }));
  }
  const totalExpired = globalResult.expired.length + projects.reduce((sum, item) => sum + item.expired.length, 0);
  const failed = [
    ...globalResult.failed.map(item => ({ brainDir: globalBrain, ...item })),
    ...projects.flatMap(project => project.failed.map(item => ({ brainDir: project.brainDir, ...item }))),
  ];
  return { totalExpired, global: globalResult, projects, failed };
}

const ADMIT_VERDICTS = new Set(['admit', 'allow', 'ok']);
const BLOCKING_PRIORITIES = new Set(['mission', 'critical', 'interactive']);

/**
 * Query Metaharness host capacity before running background lesson audits.
 * Fails closed whenever host/Metaharness capacity is saturated, held, or busy with priority work.
 */
export async function checkLessonAuditCapacity({ discover = discoverPlugins, run = runPluginCommand, cwd = process.cwd() } = {}) {
  const owner = discover(cwd).find(plugin => plugin.id === 'meta-harness' && plugin.valid);
  if (!owner) {
    return { admitted: false, deferred: true, reason: 'Metaharness plugin unavailable for capacity check', capacity: null };
  }
  let result;
  try {
    result = await run(owner, { subcommand: 'capacity-status', args: ['--json'], cwd });
  } catch (error) {
    return { admitted: false, deferred: true, reason: `Metaharness capacity check failed: ${error.message}`, capacity: null };
  }
  if (!result?.ok || result.truncated) {
    return { admitted: false, deferred: true, reason: 'Could not read Metaharness capacity status', capacity: null };
  }
  let capacity;
  try {
    capacity = JSON.parse(String(result.stdout || result.output || '').trim());
  } catch {
    return { admitted: false, deferred: true, reason: 'Metaharness capacity status returned invalid JSON', capacity: null };
  }
  if (capacity?.ok !== true) {
    return { admitted: false, deferred: true, reason: capacity?.error || 'Metaharness capacity status not ready', capacity };
  }
  if (capacity.missionActive || capacity.criticalActive || capacity.interactiveActive
    || BLOCKING_PRIORITIES.has(String(capacity.activePriority || '').toLowerCase())) {
    return { admitted: false, deferred: true, reason: 'Host is running mission, critical, or interactive work', capacity };
  }
  const verdict = String(capacity.verdict || '').toLowerCase();
  if (verdict && !ADMIT_VERDICTS.has(verdict)) {
    const detail = Array.isArray(capacity.reasons) && capacity.reasons.length ? ` (${capacity.reasons.join(', ')})` : '';
    return { admitted: false, deferred: true, reason: `Host capacity verdict is ${verdict}${detail}`, capacity };
  }
  if (capacity.saturated === true) {
    return { admitted: false, deferred: true, reason: 'Host capacity is saturated', capacity };
  }
  // A limit of zero means "no limit" everywhere else in this codebase
  // (saveMetaharnessConfiguration validates zero as removing the limit), so the
  // audit must not read it as a threshold of zero. Reading it that way deferred
  // every audit on a busy host while the capacity verdict itself said "admit".
  const loadLimit = Number(capacity.limits?.maxLoadPerCore);
  if (Number.isFinite(capacity.loadPerCore) && Number.isFinite(loadLimit) && loadLimit > 0
    && capacity.loadPerCore >= loadLimit) {
    return { admitted: false, deferred: true, reason: `Host load per core ${capacity.loadPerCore} reached limit ${loadLimit}`, capacity };
  }
  const jobLimit = Number(capacity.limits?.maxManagedJobs);
  if (Number.isFinite(capacity.runningManagedJobs) && Number.isFinite(jobLimit) && jobLimit > 0
    && capacity.runningManagedJobs >= jobLimit) {
    return { admitted: false, deferred: true, reason: `Running managed jobs ${capacity.runningManagedJobs} reached limit ${jobLimit}`, capacity };
  }
  return { admitted: true, deferred: false, reason: null, capacity };
}

/** Collect unaudited expired/pending lesson-review and pending lesson-fix tasks across global and project queues. */
export function listLessonAuditCandidates(globalBrain, { scopes, limit = 10 } = {}) {
  const allScopes = [];
  const seen = new Set();
  const addScope = (brainDir, label) => {
    const resolved = path.resolve(brainDir);
    if (seen.has(resolved)) return;
    seen.add(resolved);
    allScopes.push({ brainDir: resolved, queueDir: resolveQueueDir(resolved), scope: label });
  };
  addScope(globalBrain, 'global');
  for (const scope of scopes ?? projectLessonScopes(globalBrain, { includePaused: true })) {
    addScope(scope.brainDir, 'project');
  }
  const candidates = [];
  for (const entry of allScopes) {
    const tasks = listTasks(entry.queueDir, { status: 'all' });
    for (const task of tasks) {
      if (task.audit_status) continue;
      if (task.status === 'pending' && task.executor === 'lesson-fix' && !task.execution_job) {
        candidates.push({ ...entry, kind: 'lesson-fix', task });
      } else if (isExpiredLessonReview(task)) {
        candidates.push({ ...entry, kind: 'expired-lesson-review', task });
      } else if (task.status === 'pending' && task.executor === 'lesson-review') {
        candidates.push({ ...entry, kind: 'pending-lesson-review', task });
      }
    }
  }
  const rank = { 'lesson-fix': 0, 'expired-lesson-review': 1, 'pending-lesson-review': 2 };
  candidates.sort((a, b) => (rank[a.kind] - rank[b.kind])
    || String(a.task.created_at || '').localeCompare(String(b.task.created_at || ''))
    || a.task.slug.localeCompare(b.task.slug));
  return Number.isFinite(limit) && limit >= 0 ? candidates.slice(0, limit) : candidates;
}

export function nextProjectLessonReview(scopes, { now = Date.now(), observe = observeDaemon } = {}) {
  const candidates = [];
  for (const scope of scopes) {
    if (isLessonWorkBlocked(scope.brainDir, now)) continue;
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
