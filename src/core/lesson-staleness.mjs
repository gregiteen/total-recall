import path from 'node:path';
import fs from 'node:fs';
import { readLessonEntries } from './lesson-sessions.mjs';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { addTask, cancelTask, getTask, listTasks, resolveQueueDir } from './task-envelope.mjs';

/**
 * Operator rule (Greg, 2026-12-08): a Lesson Review item older than 30 minutes is
 * stale. Archive it at 30 minutes so its evidence stays usable, then review the
 * archive in batches against the current code. Never requeue a stale review and
 * never replay it. The rule is standing and must hold automatically, so the
 * daemon applies it every cycle and the CLI exposes the same sweep.
 *
 * "Archive" is the queue's cancelled state with the recorded reason: the item,
 * its evidence window and the revision it was bound to all stay readable. The
 * review that the archive owes is one batched audit, not one replay per item.
 *
 * Scope: Lesson Review work and the Lesson Fix follow-ups that review filed. A
 * curation run or a skill gap is not a review and keeps its own lifecycle.
 */
export const LESSON_STALE_AFTER_MS = 30 * 60_000;
export const LESSON_STALE_MAX_GENERATIONS = 3;
export const LESSON_STALE_REASON = 'Stale Lesson Review archived at the 30-minute limit; batched for audit against the current code';
export const LESSON_STALE_EXHAUSTED_REASON = 'Stale Lesson Review archived at the 30-minute limit; the audit limit is reached';
/** The archived reason a later pass matches to know an audit is still owed. */
export const LESSON_STALE_REASON_PREFIX = 'Stale Lesson Review archived at the 30-minute limit';
/** The earlier wording, so an item archived before that wording changed still owes its audit. */
const LEGACY_STALE_REASON_PREFIXES = ['Stale Lesson Review cancelled at the 30-minute limit'];
export const LESSON_AUDIT_BATCH_SIZE = 25;

/** True when a cancellation reason is this rule's archive marker, in either wording. */
export function isStaleArchiveReason(reason) {
  const text = String(reason || '');
  return text.startsWith(LESSON_STALE_REASON_PREFIX) || LEGACY_STALE_REASON_PREFIXES.some(prefix => text.startsWith(prefix)) || /^Queue hygiene: (expired|over-depth)$/.test(text);
}

const REVIEW_EXECUTORS = new Set(['lesson-review', 'lesson-fix']);

/** True for review work only: the reviews and the fixes they filed. */
export function isLessonReviewWork(task) {
  // An audit is not a review: it is the work the archive owes. Classifying it as
  // review work archived the audits themselves while dispatch was gated, and the
  // same pass then queued audits of audits. An audit is never stale review work.
  if (task?.category === 'lesson-review-batch' || /^lesson-review-batch-/.test(String(task?.slug || ''))) return false;
  if (task?.payload?.audit === true || task?.executor === 'lesson-audit' || task?.category === 'lesson-audit') return false;
  if (/^lesson-audit-/.test(String(task?.slug || '')) || /-audit\d+$/.test(String(task?.slug || ''))) return false;
  const slug = String(task?.slug || '');
  if (REVIEW_EXECUTORS.has(task?.executor)) return true;
  return slug.startsWith('lesson-review-') || slug.startsWith('lesson-fix-');
}

function toMs(value) {
  if (value instanceof Date) return value.getTime();
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  const parsed = Date.parse(typeof value === 'string' ? value : '');
  return Number.isFinite(parsed) ? parsed : null;
}

/** Age of the work from the moment it entered the queue. Null when it is unknown. */
export function taskAgeMs(task, now = Date.now()) {
  const created = toMs(task?.created_at) ?? toMs(task?.origin?.created_at);
  return created === null ? null : Math.max(0, now - created);
}

/**
 * A stale item is review work past the window that is not genuinely running. An
 * item already dispatched to a harness carries `execution_job`; a wall clock
 * never kills it, because stall detection owns that case. An undispatched claim
 * is stale like any other queued item.
 */
export function isStaleLessonTask(task, { now = Date.now(), maxAgeMs = LESSON_STALE_AFTER_MS } = {}) {
  if (!isLessonReviewWork(task)) return false;
  // A requeued stale review is never valid: requeueing is forbidden, so a task
  // that says it replaces a stale item is archived on sight whatever its age.
  if (task?.payload?.stale_replaces) return true;
  const age = taskAgeMs(task, now);
  if (age === null || age <= maxAgeMs) return false;
  if (task.status === 'in-progress' && task.execution_job) return false;
  return true;
}

/** Stale review items, oldest first, so the worst offenders are archived first. */
export function staleLessonTasks(tasks, { now = Date.now(), maxAgeMs = LESSON_STALE_AFTER_MS } = {}) {
  return (tasks || [])
    .filter(task => isStaleLessonTask(task, { now, maxAgeMs }))
    .sort((a, b) => (taskAgeMs(b, now) ?? 0) - (taskAgeMs(a, now) ?? 0));
}

/** Read the revision the audit must run against. Never guesses. */
export function currentCheckoutRevision(dir) {
  if (typeof dir !== 'string' || !path.isAbsolute(dir)) return { revision: null, reason: 'no-workspace' };
  try {
    const revision = execFileSync('git', ['-C', dir, 'rev-parse', 'HEAD'],
      { encoding: 'utf8', timeout: 10_000, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    return /^[a-f0-9]{7,64}$/.test(revision) ? { revision, reason: 'read' } : { revision: null, reason: 'unreadable' };
  } catch {
    return { revision: null, reason: 'not-a-checkout' };
  }
}

/**
 * The workspace an audit binds to: the folder the fix named, otherwise the
 * caller's own checkout. The revision is recorded either way, including when it
 * cannot be read, so a later reader sees why.
 */
export function defaultRevisionFor(tasks, { brainDir } = {}) {
  const items = Array.isArray(tasks) ? tasks : [tasks];
  const roots = new Set();
  function rootFor(dir) {
    if (typeof dir !== 'string' || !path.isAbsolute(dir) || !fs.existsSync(dir)) return null;
    try {
      const root = execFileSync('git', ['-C', dir, 'rev-parse', '--show-toplevel'], {
        encoding: 'utf8', timeout: 5_000, stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
      return path.isAbsolute(root) ? root : null;
    } catch { return null; }
  }
  for (const task of items) {
    const explicit = task?.payload?.cwd;
    if (explicit) {
      const root = rootFor(explicit);
      if (!root) return { workspace: null, revision: null, reason: 'recorded-workspace-unavailable' };
      roots.add(root);
      continue;
    }
    const itemRoots = new Set();
    if (task?.payload?.sessionPath) {
      try {
        for (const entry of readLessonEntries(task.payload.sessionPath)) {
          const root = rootFor(entry.cwd);
          if (root) itemRoots.add(root);
        }
      } catch { /* evidence may have been archived separately */ }
    }
    if (!itemRoots.size && brainDir) {
      const root = rootFor(path.resolve(brainDir, '../../..'));
      if (root) itemRoots.add(root);
    }
    if (itemRoots.size !== 1) return { workspace: null, revision: null, reason: itemRoots.size ? 'multiple-repositories' : 'no-repository-evidence' };
    roots.add([...itemRoots][0]);
  }
  if (roots.size !== 1) return { workspace: null, revision: null, reason: roots.size ? 'multiple-repositories' : 'no-repository-evidence' };
  const workspace = [...roots][0];
  return { workspace, ...currentCheckoutRevision(workspace) };
}

/** What each archived item contributes to the batch: its subject and its evidence. */
export function archivalEntry(task, now = Date.now()) {
  const payload = task?.payload || {};
  const evidence = payload.problem
    ? { problem: payload.problem, evidence: payload.evidence || task.intent || task.slug }
    : {
      problem: `Archived review ${task.slug} never completed. Audit its subject against the current code.`,
      evidence: payload.sessionPath
        ? `Recorded session window ${payload.sessionPath} (turns ${payload.fromTurn}-${payload.toTurn}${payload.sessionId ? `, session ${payload.sessionId}` : ''})`
        : (task.intent || task.slug),
    };
  return {
    slug: task.slug,
    executor: task.executor,
    archived_status: task.status,
    age_ms: taskAgeMs(task, now),
    archived_at: task.cancelled_at || null,
    archived_reason: task.cancellation_reason || null,
    // Why the item never ran. The audit must know, because a failure the archive
    // did not repair is exactly what the audit is for.
    last_error: task.last_error || null,
    retry_count: task.retry_count ?? null,
    sessionPath: payload.sessionPath || null,
    fromTurn: payload.fromTurn ?? null,
    toTurn: payload.toTurn ?? null,
    sessionId: payload.sessionId ?? null,
    ...evidence,
  };
}

/** Deterministic batch identity: the same archive set always yields the same slug. */
export function auditBatchSlug(slugs) {
  const digest = crypto.createHash('sha256').update([...slugs].sort().join('\n')).digest('hex').slice(0, 12);
  return `lesson-audit-batch-${digest}`;
}

/**
 * One audit task for a batch of archived items. It replays nothing: it reads the
 * recorded evidence of every item and answers what still applies to the current
 * code.
 */
export function auditBatchFor(tasks, { revision = null, workspace = null, reason = null, now = Date.now(), generation = 1 } = {}) {
  const items = tasks.map(task => archivalEntry(task, now));
  const problem = `Audit ${items.length} archived stale Lesson Review item(s) against the current code at revision ${revision || 'unreadable'}.`;
  return {
    slug: auditBatchSlug(items.map(item => item.slug)),
    intent: problem,
    kind: 'maintenance',
    executor: 'lesson-audit',
    category: 'lesson-audit',
    // Audits carry the archive's own priority band: the operator's rule is that a
    // stale review is audited, so the audit must not sit behind a long backlog.
    priority: 70,
    capabilities: tasks[0]?.capabilities,
    // The origin is preserved on purpose: lesson work is classified as automatic
    // only while its origin stays the post-mortem engine, and that classification
    // owns pause, hold and status reporting. Provenance lives in the payload.
    origin: { ...(tasks[0]?.origin || {}) },
    payload: {
      audit: true,
      audit_batch: items,
      audit_generation: generation,
      audit_reason: LESSON_STALE_REASON_PREFIX,
      bound_revision: revision,
      bound_workspace: workspace,
      bound_revision_source: reason,
      bound_at: new Date(now).toISOString(),
      problem,
      evidence: `${items.length} archived item(s): ${items.map(item => item.slug).join(', ')}`,
      cwd: workspace,
    },
    body: problem,
  };
}

/** An archived stale item still owes an audit until its batch is queued. */
function owesAudit(task) {
  if (task?.status !== 'cancelled') return false;
  if (!isLessonReviewWork(task)) return false;
  if (!isStaleArchiveReason(task.cancellation_reason)) return false;
  if (['already-fixed', 'superseded'].includes(task.audit_verdict) && task.audit_commit && task.audit_evidence) return false;
  return (Number(task?.payload?.audit_generation) || 0) < LESSON_STALE_MAX_GENERATIONS;
}

/**
 * Archive every stale review at the window and queue the batched audit the
 * archive owes. Nothing is requeued and nothing is replayed. Idempotent: the
 * batch slug is derived from the archived set, so a repeat pass adds no duplicate
 * and leaves archived items alone once their batch exists. A chain that reaches
 * the audit limit stays archived and is reported as exhausted.
 */
export async function sweepStaleLessonReviews(brainDir, {
  now = Date.now(),
  maxAgeMs = LESSON_STALE_AFTER_MS,
  limit = 25,
  batchSize = LESSON_AUDIT_BATCH_SIZE,
  apply = false,
  revisionFor = defaultRevisionFor,
} = {}) {
  const queueDir = resolveQueueDir(brainDir);
  const all = listTasks(queueDir, { status: 'all' });
  // Failed reviews are stale too: a terminal failure is not an outcome the
  // operator accepts, and it is archived and audited like any other.
  const stale = staleLessonTasks(
    all.filter(task => ['pending', 'in-progress', 'failed'].includes(task.status)),
    { now, maxAgeMs },
  );
  const result = {
    brainDir, queueDir, windowMs: maxAgeMs, considered: stale.length + all.filter(owesAudit).length,
    archived: [], audits: [], superseded: [], exhausted: [], failures: [],
  };
  if (!apply) return result;

  for (const task of stale) {
    if (result.archived.length >= limit) break;
    const generation = Number(task?.payload?.audit_generation) || 0;
    const reason = generation >= LESSON_STALE_MAX_GENERATIONS
      ? `${LESSON_STALE_EXHAUSTED_REASON} (age ${Math.round((taskAgeMs(task, now) ?? 0) / 60_000)}m, audit ${generation})`
      : `${LESSON_STALE_REASON} (age ${Math.round((taskAgeMs(task, now) ?? 0) / 60_000)}m, generation ${generation}${task.status === 'failed' ? ', was failed' : ''})`;
    // No explicit expectedStatus: cancelTask already compares the state it read,
    // and the protocol receipt only gates a caller that names `pending`.
    const archived = await cancelTask(queueDir, task.slug, { reason });
    if (!archived.success) {
      result.failures.push({ slug: task.slug, error: archived.error });
      continue;
    }
    result.archived.push({ slug: task.slug, ageMs: taskAgeMs(task, now), generation });
    // A chain that has reached the audit limit stays archived and is reported as
    // exhausted, so the daemon log names the item instead of folding it into the
    // archived count where nobody sees that its chain has run out of attempts.
    if (generation >= LESSON_STALE_MAX_GENERATIONS) {
      result.exhausted.push({ slug: task.slug, ageMs: taskAgeMs(task, now), generation });
    }
  }

  // Every archived item that still owes an audit, including ones archived by an
  // earlier pass, is reviewed in batches so the evidence stays in use. Because the
  // batch slug is a hash of its chunk, a changed owed set produces different
  // slugs; any pending audit that no longer describes a current chunk is
  // superseded, so the batches stay one clean partition instead of duplicates.
  const current = listTasks(queueDir, { status: 'all' });
  const archivedBySlug = new Map(current.map(task => [task.slug,task]));
  for (const task of current) {
    if (task.category !== 'lesson-review-batch' || !task.payload?.batched ||
        !['pending','failed'].includes(task.status) || task.execution_job) continue;
    const slugs = task.payload.archivedSlugs;
    if (!Array.isArray(slugs) || !slugs.length || !slugs.every(slug => owesAudit(archivedBySlug.get(slug)))) continue;
    const retired = await cancelTask(queueDir, task.slug, {expectedStatus:task.status, reason:'Superseded legacy synthetic batch; original archives owned by repository-bound lesson audits'});
    if (retired.success) result.superseded.push(task.slug);
    else result.failures.push({slug:task.slug,error:retired.error});
  }
  const owed = current.filter(owesAudit).sort((a, b) => a.slug.localeCompare(b.slug));
  const groups = new Map();
  result.unbound = [];
  result.unverifiedCompleted = [];
  const cache = new Map();
  for (const item of owed) {
    const key = item.payload?.cwd || item.payload?.sessionPath || item.slug;
    if (!cache.has(key)) cache.set(key, revisionFor([item], { brainDir }));
    const bound = cache.get(key);
    if (!bound?.workspace || !bound?.revision) {
      result.unbound.push({ slug: item.slug, reason: bound?.reason || 'unresolved-owner' });
      continue;
    }
    if (!groups.has(bound.workspace)) groups.set(bound.workspace, { bound, items: [] });
    groups.get(bound.workspace).items.push(item);
  }
  const chunks = [];
  for (const { bound, items } of groups.values()) {
    for (let index = 0; index < items.length; index += batchSize) chunks.push({ bound, items: items.slice(index, index + batchSize) });
  }
  const desired = new Map(chunks.map(({bound, items}) => [auditBatchSlug(items.map(item => item.slug)), bound.workspace]));
  const existing = new Map(current.map(task => [task.slug, task]));
  // Never overwrite a completed audit's receipt or claim its per-item results were verified.
  for (const {bound, items: batch} of chunks) {
    if (result.audits.length >= limit) break;
    const slug = auditBatchSlug(batch.map(item => item.slug));
    const prior = existing.get(slug);
    if (prior?.status === 'completed') {
      result.unverifiedCompleted.push({ slug, items: batch.map(item => item.slug) });
      continue;
    }
    if (prior?.status === 'in-progress' || prior?.execution_job) continue;
    if (prior?.status === 'pending' && prior.payload?.bound_workspace === bound.workspace) continue;
    if (prior?.status === 'pending') {
      const replaced = await cancelTask(queueDir, slug, {expectedStatus:'pending', reason:'Incorrect audit workspace; rebind to verified repository'});
      if (!replaced.success) { result.failures.push({ slug, error: replaced.error }); continue; }
    }
    const queued = addTask(auditBatchFor(batch, { ...bound, now }), queueDir);
    result.audits.push({ slug: queued.slug, items: batch.map(item => item.slug), revision: bound.revision, revisionSource: bound.reason, workspace: bound.workspace });
  }
  for (const task of current) {
    if (!['pending', 'failed'].includes(task.status) || task.execution_job) continue;
    const looksLikeAudit = task.executor === 'lesson-audit' || task.category === 'lesson-audit'
      || /^lesson-audit-/.test(String(task.slug)) || /-audit\d+$/.test(String(task.slug));
    if (!looksLikeAudit || desired.has(task.slug)) continue;
    const superseded = await cancelTask(queueDir, task.slug, { expectedStatus: task.status, reason: 'Superseded audit: repository-bound partition changed; original evidence retained' });
    if (superseded.success) result.superseded.push(task.slug);
    else result.failures.push({ slug: task.slug, error: superseded.error });
  }
  return result;
}

/** One line for the daemon log and the CLI, so both report the same facts. */
export function formatSweepResult(result) {
  if (!result) return 'Lesson staleness sweep: no result';
  if (!result.considered) return 'Lesson staleness sweep: no stale review work';
  const parts = [
    `${result.considered} stale item(s) in the ${Math.round(result.windowMs / 60_000)}-minute window`,
    `${result.archived.length} archived`,
    `${result.audits.length} audit batch(es) queued against the current code`,
  ];
  if (result.exhausted.length) parts.push(`${result.exhausted.length} exhausted`);
  if (result.superseded.length) parts.push(`${result.superseded.length} superseded audit(s) cancelled`);
  if (result.failures.length) parts.push(`${result.failures.length} could not be archived`);
  return `Lesson staleness sweep: ${parts.join(', ')}`;
}

/** Read one queue item through the owning envelope reader. */
export function readQueueTask(brainDir, slug) {
  return getTask(resolveQueueDir(brainDir), slug);
}
