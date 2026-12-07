/**
 * Durable task queue hygiene. The core owns the queue files, so it owns their pruning.
 *
 * Three rules keep the queue bounded for each managed kind:
 *   1. Dedupe: one pending task per task key; the active or newest copy wins.
 *   2. TTL: a pending task older than its kind's TTL expires.
 *   3. Depth: a kind keeps at most `maxPerKind` open tasks; the lowest priority, oldest tasks go first.
 * Active work (in-progress, dispatched, or waiting on a future retry) is never cancelled.
 * Pruning cancels a task with a reason; it never deletes the file.
 */
import { listTasks, cancelTask, buildTaskEnvelope, persistEnvelope, resolveQueueDir } from './task-envelope.mjs';

export const MANAGED_KINDS = Object.freeze(['skill-gap', 'lesson-review', 'lesson-fix', 'onboarding-interview']);
const HOUR = 3_600_000;

export const DEFAULT_QUEUE_POLICY = Object.freeze({
  ttlHours: Object.freeze({ 'skill-gap': 72, 'lesson-review': 1, 'lesson-fix': 72, 'onboarding-interview': 24 }),
  maxPerKind: Object.freeze({ 'skill-gap': 25, 'lesson-review': 40, 'lesson-fix': 25, 'onboarding-interview': 5 }),
  warnAt: 100,
});

function mergePolicy(policy = {}) {
  return {
    ttlHours: { ...DEFAULT_QUEUE_POLICY.ttlHours, ...policy.ttlHours },
    maxPerKind: { ...DEFAULT_QUEUE_POLICY.maxPerKind, ...policy.maxPerKind },
    warnAt: Number.isInteger(policy.warnAt) && policy.warnAt > 0 ? policy.warnAt : DEFAULT_QUEUE_POLICY.warnAt,
  };
}

/** The managed kind of a task, or null for work that hygiene must not touch. */
export function queueKind(task) {
  const marker = `${task.slug || ''} ${task.category || ''} ${task.executor || ''}`;
  if (/onboarding-interview/.test(marker)) return 'onboarding-interview';
  if (task.executor === 'lesson-review-batch' || String(task.slug || '').startsWith('lesson-review-batch-')) return null;
  if (task.executor === 'lesson-review' || task.category === 'lesson-review') return 'lesson-review';
  if (task.executor === 'lesson-fix' || task.category === 'lesson-fix') return 'lesson-fix';
  if (task.executor === 'skill-manager' || String(task.slug || '').startsWith('skill-gap-')) return 'skill-gap';
  return null;
}

const norm = value => String(value ?? '').trim().replace(/\s+/g, ' ').toLowerCase();

/** Stable identity of a task's work, so repeats of the same work share a key. */
export function taskKey(task, kind = queueKind(task)) {
  const p = task.payload || {};
  if (p.task_key || task.task_key) return `${kind}:${norm(p.task_key || task.task_key)}`;
  if (kind === 'skill-gap') return `${kind}:${norm(p.topic || task.intent || task.slug)}`;
  if (kind === 'lesson-fix') {
    return `${kind}:${norm(p.cwd)}:${p.commandName ? `command:${norm(p.commandName)}` : norm(p.problem || task.intent || task.slug)}`;
  }
  if (kind === 'lesson-review') {
    return p.sessionId && p.fromTurn !== undefined ? `${kind}:${norm(p.sessionId)}:${p.fromTurn}-${p.toTurn}` : `${kind}:${norm(task.slug)}`;
  }
  return `${kind}:${norm(task.slug)}`;
}

const createdMs = task => Date.parse(task.created_at || task.origin?.created_at || task.updated_at) || 0;
const isActive = (task, now) => task.status === 'in-progress' || Boolean(task.execution_job) || Date.parse(task.retry_at) > now;

/**
 * Plan the pruning of a task list. Pure: it reads tasks and returns what to cancel and why.
 * @returns {{ cancel: {slug:string, kind:string, reason:'duplicate'|'expired'|'over-depth'}[], kept: number }}
 */
export function planQueuePrune(tasks, { now = Date.now(), policy } = {}) {
  const rules = mergePolicy(policy);
  const open = tasks.filter(task => task.status === 'pending' || task.status === 'in-progress');
  const cancel = [];
  const dropped = new Set();
  const drop = (task, kind, reason) => { dropped.add(task.slug); cancel.push({ slug: task.slug, kind, reason }); };
  const byKind = new Map();
  for (const task of open) {
    const kind = queueKind(task);
    if (!kind) continue;
    if (!byKind.has(kind)) byKind.set(kind, []);
    byKind.get(kind).push(task);
  }
  for (const [kind, group] of byKind) {
    // 1. Dedupe by key. Active work wins, then priority, then the newest copy.
    const rank = task => [isActive(task, now) ? 1 : 0, task.priority || 0, createdMs(task)];
    const better = (a, b) => { const x = rank(a), y = rank(b); for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i]; return false; };
    const winners = new Map();
    for (const task of group) {
      const key = taskKey(task, kind);
      const current = winners.get(key);
      if (!current) winners.set(key, task);
      else if (better(task, current)) { winners.set(key, task); if (!isActive(current, now)) drop(current, kind, 'duplicate'); }
      else if (!isActive(task, now)) drop(task, kind, 'duplicate');
    }
    // 2. Expire pending tasks past their TTL.
    const ttl = rules.ttlHours[kind] * HOUR;
    let live = [...winners.values()].filter(task => {
      if (isActive(task, now) || !(now - createdMs(task) > ttl)) return true;
      drop(task, kind, 'expired');
      return false;
    });
    // 3. Bound the depth; active work counts but is never cancelled.
    const room = Math.max(0, rules.maxPerKind[kind] - live.filter(task => isActive(task, now)).length);
    const waiting = live.filter(task => !isActive(task, now))
      .sort((a, b) => (b.priority || 0) - (a.priority || 0) || createdMs(b) - createdMs(a));
    for (const task of waiting.slice(room)) drop(task, kind, 'over-depth');
  }
  return { cancel, kept: open.length - dropped.size };
}

/** Queue size and warning for status output. The warning also trips when one kind exceeds its bound. */
export function queueHealth(queueDir, { policy } = {}) {
  const rules = mergePolicy(policy);
  const open = listTasks(queueDir, { status: 'pending' });
  const perKind = {};
  for (const task of open) { const kind = queueKind(task) || 'other'; perKind[kind] = (perKind[kind] || 0) + 1; }
  const pendingCount = open.length;
  const overBound = MANAGED_KINDS.filter(kind => (perKind[kind] || 0) > rules.maxPerKind[kind]);
  return {
    pendingCount,
    queueDepthThreshold: rules.warnAt,
    queueDepthWarning: pendingCount >= rules.warnAt || overBound.length > 0,
    perKind,
    ...(overBound.length ? { overBound } : {}),
  };
}

/** Plan and, with apply, cancel the planned tasks. Expired lesson reviews are automatically batched for review. */
export async function pruneQueue(queueDir, { apply = false, now = Date.now(), policy } = {}) {
  const pending = listTasks(queueDir, { status: 'pending' });
  const bySlug = new Map(pending.map(task => [task.slug, task]));
  const plan = planQueuePrune(pending, { now, policy });
  const before = queueHealth(queueDir, { policy });
  const failures = [];
  let cancelled = 0;
  const archivedLessons = [];
  if (apply) {
    for (const item of plan.cancel) {
      const result = await cancelTask(queueDir, item.slug, { expectedStatus: 'pending', reason: `Queue hygiene: ${item.reason}` });
      if (result.success) {
        cancelled++;
        if (item.kind === 'lesson-review' && (item.reason === 'expired' || item.reason === 'over-depth')) {
          const orig = bySlug.get(item.slug);
          archivedLessons.push({
            slug: item.slug,
            reason: item.reason,
            intent: orig?.intent || item.slug,
            sessionId: orig?.payload?.sessionId || null,
            fromTurn: orig?.payload?.fromTurn ?? null,
            toTurn: orig?.payload?.toTurn ?? null,
          });
        }
      } else {
        failures.push({ slug: item.slug, error: result.error });
      }
    }
  }
  let batchTask = null;
  if (apply && archivedLessons.length > 0) {
    const stamp = new Date(now).toISOString().replace(/[:.]/g, '-');
    batchTask = persistEnvelope(buildTaskEnvelope({
      slug: `lesson-review-batch-${stamp}`,
      intent: `Batch-review ${archivedLessons.length} archived/expired lesson review(s)`,
      kind: 'maintenance',
      executor: 'lesson-review',
      category: 'lesson-review-batch',
      priority: 75,
      payload: {
        batched: true,
        count: archivedLessons.length,
        archivedSlugs: archivedLessons.map(item => item.slug),
        items: archivedLessons.slice(0, 50),
      },
    }), queueDir);
  }
  const counts = plan.cancel.reduce((sum, item) => ({ ...sum, [item.reason]: (sum[item.reason] || 0) + 1 }), {});
  return {
    queueDir, applied: apply, planned: plan.cancel.length, cancelled, counts, failures,
    ...(batchTask ? { batchedLessonReview: { slug: batchTask.slug, count: archivedLessons.length } } : {}),
    before, after: apply ? queueHealth(queueDir, { policy }) : { ...before, pendingCount: plan.kept },
    ...(apply ? {} : { items: plan.cancel }),
  };
}

export { resolveQueueDir };
