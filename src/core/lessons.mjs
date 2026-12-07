import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { atomicWrite } from './vault.mjs';
import { addTask, getTask, listTasks, replayCancelledLessonReview, resolveQueueDir, transitionTaskStatus } from './task-envelope.mjs';
import { readLessonEntries, countLessonTurns, selectLessonTurns } from './lesson-sessions.mjs';
import { acquireBrainUpdateLock } from './brain-updates.mjs';
import { clearLessonHold, hasReadyFailoverHarness, isInternalJobEnv, isInternalTranscript, isLessonsPaused, lessonHoldState, readLessonControl } from './internal-sessions.mjs';
import { isFailoverEligibleError } from './lesson-failover.mjs';

export const DEFAULT_LESSON_INTERVAL = 1;
const INGEST_LESSON_INTERVAL = 10;
export const LESSON_PAUSE_CANCELLATION = 'Automatic lesson work cancelled by lessons pause --cancel-pending';
// Version of the turn count stored in each cursor. 2 counts only human prompts; 3 does so
// in saved Claude sessions too.
const TURN_COUNTER = 3;
const hash = value => crypto.createHash('sha256').update(value).digest('hex').slice(0, 12);

/** A local hook only queues work. It never calls a model or elects a leader. */
export function tickLessons({ brainDir, sessionId, transcriptPath, event = 'Stop', interval,
  turnId, turnCount, harness = 'unknown', hold, env = process.env } = {}) {
  if (!brainDir || !sessionId) throw new Error('Lesson review requires a brain and session id');
  // A Metaharness child is Total Recall's own work: refuse before copying anything.
  if (isInternalJobEnv(env)) return { tasks: [], skipped: 'internal-job' };
  if (isLessonsPaused(brainDir)) return { tasks: [], skipped: 'paused' };
  const sessionsDir = path.join(brainDir, 'sessions');
  const configPath = path.join(brainDir, 'config', 'lessons.json');
  if (fs.existsSync(configPath)) {
    const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    if (config.enabled === false) return { tasks: [], skipped: 'disabled' };
    interval ??= config.interval;
    if (hold === undefined) hold = config.holdWrites === true;
  }
  interval ??= harness === 'session-ingest' ? INGEST_LESSON_INTERVAL : DEFAULT_LESSON_INTERVAL;
  if (!Number.isInteger(interval) || interval < 1) throw new Error('Lesson interval must be a positive integer');
  hold ??= false;
  const root = path.join(brainDir, 'lesson-reviews');
  fs.mkdirSync(root, { recursive: true });
  // Match writeSession's identity so native hooks and later ingest share a cursor.
  const localTranscript = transcriptPath && path.dirname(path.resolve(transcriptPath)) === path.resolve(sessionsDir);
  const key = transcriptPath ? (localTranscript ? path.basename(transcriptPath, '.jsonl') : hash(path.resolve(transcriptPath))) : hash(`${harness}:${sessionId}`);
  const lock = path.join(root, `${key}.lock`);
  const lockFd = acquireBrainUpdateLock(lock, { waitMs: 0 });
  try {
    const stateFile = path.join(root, `${key}.json`);
    const stored = fs.existsSync(stateFile) ? fs.readFileSync(stateFile, 'utf8') : null;
    const state = stored ? JSON.parse(stored) : { turns: 0, queuedThrough: 0, counter: TURN_COUNTER };
    let entries;
    const savedTranscript = path.join(sessionsDir, `${key}.jsonl`);
    if (!transcriptPath && fs.existsSync(savedTranscript)) transcriptPath = savedTranscript;
    if (transcriptPath) {
      entries = readLessonEntries(transcriptPath);
      if (isInternalTranscript(entries)) return { tasks: [], skipped: 'internal-job' };
      turnCount = countLessonTurns(entries);
      if (!localTranscript) {
        fs.mkdirSync(sessionsDir, { recursive: true });
        atomicWrite(path.join(sessionsDir, `${key}.jsonl`), entries.map(entry => JSON.stringify(entry)).join('\n') + '\n');
      }
    }
    if (turnCount !== undefined && state.counter !== TURN_COUNTER) {
      // A cursor from the old count (every user-role entry) cannot be mapped onto human prompts.
      // Rebase it and treat the past as handled, so the change never queues a backlog.
      if (!Number.isInteger(turnCount) || turnCount < 0) throw new Error('Lesson transcript turn count is invalid');
      Object.assign(state, { counter: TURN_COUNTER, turns: turnCount, queuedThrough: turnCount });
    }
    if (localTranscript && turnCount < state.turns) {
      // A saved session is derived and can be rebuilt with fewer turns than an earlier copy had.
      Object.assign(state, { turns: turnCount, queuedThrough: Math.min(state.queuedThrough, turnCount) });
    }
    if (turnCount !== undefined) {
      if (!Number.isInteger(turnCount) || turnCount < state.turns) throw new Error('Lesson transcript turn count went backwards');
      state.turns = turnCount;
    } else if (event === 'UserPromptSubmit' && (!turnId || turnId !== state.lastTurnId)) {
      state.turns++;
      state.lastTurnId = turnId;
    }
    const final = event === 'SessionEnd' || event === 'session-end';
    const tasks = [];
    // Prompt hooks count only. Stop has the completed response and tool results.
    if (event !== 'UserPromptSubmit' && entries) {
      while (state.turns - state.queuedThrough >= interval || (final && state.turns > state.queuedThrough)) {
        const fromTurn = state.queuedThrough + 1;
        const toTurn = Math.min(state.turns, state.queuedThrough + interval);
        const slug = `lesson-review-${key}-${fromTurn}-${toTurn}`;
        const queueDir = resolveQueueDir(brainDir);
        if (!getTask(queueDir, slug) && !fs.existsSync(path.join(root, `${slug}.done`))) {
          const snapshot = path.join(root, `${slug}.jsonl`);
          atomicWrite(snapshot, selectLessonTurns(entries, { fromTurn, toTurn }).map(entry => JSON.stringify(entry)).join('\n') + '\n');
          addTask({ slug, intent: `Review session ${sessionId}, turns ${fromTurn}–${toTurn}`,
            kind: 'memory', executor: 'lesson-review', category: 'lesson-review',
            priority: harness !== 'session-ingest' && toTurn === state.turns ? 65 : 40,
            origin: { agent: harness, session_id: sessionId },
            payload: { sessionPath: snapshot, fromTurn, toTurn, hold, sessionId },
          }, queueDir);
        }
        tasks.push(slug);
        state.queuedThrough = toTurn;
      }
    }
    // What the cursor last saw, so the session scan can skip an unchanged transcript.
    if (transcriptPath) {
      try {
        const st = fs.statSync(transcriptPath);
        state.seen = { mtimeMs: st.mtimeMs, size: st.size, final };
      } catch { delete state.seen; }
    }
    // Rewrite only on change. The scan visits every saved session on every pass, and an
    // unconditional rewrite replaced thousands of files a minute, which local snapshots
    // then pinned on disk for hours.
    const next = JSON.stringify(state);
    if (next !== stored) atomicWrite(stateFile, next);
    return { turns: state.turns, queuedThrough: state.queuedThrough, tasks };
  } finally {
    // Remove only the inode this process acquired. A dead hook's lock is reclaimed
    // by the shared lock owner on the next tick.
    try { if (fs.statSync(lock).ino === fs.fstatSync(lockFd).ino) fs.unlinkSync(lock); }
    finally { fs.closeSync(lockFd); }
  }
}

export const LESSON_SNAPSHOT_ORPHAN_MS = 7 * 86_400_000;
const KEEP_FOR_STATUS = new Set(['pending', 'in-progress', 'in_progress', 'failed']);

/**
 * Cache-prune guard for review windows. A window copies evidence from its transcript
 * for one queued review, and nothing deleted it afterwards: the folder held 9,752 of them
 * (415 MB, 2026-11-29). A window may go once its `.done` marker exists, its task is completed
 * or manually cancelled, or it has had no task for a week. Retain containment cancellations for replay.
 * `.done` markers and cursors are never
 * candidates: they stop a range from being queued again.
 */
export function lessonSnapshotGuard(brainDir, { orphanMs = LESSON_SNAPSHOT_ORPHAN_MS, now = () => Date.now() } = {}) {
  const root = path.join(brainDir, 'lesson-reviews');
  // One queue read per prune: getTask scans the whole queue for every slug it cannot find.
  let tasks = null;
  return file => {
    const slug = path.basename(file.abs, '.jsonl');
    if (fs.existsSync(path.join(root, `${slug}.done`))) return true;
    if (!tasks) {
      try { tasks = new Map(listTasks(resolveQueueDir(brainDir), { status: 'all' }).map(task => [task.slug, task])); }
      catch { return false; }
    }
    const task = tasks.get(slug);
    if (!task) return now() - file.mtime >= orphanMs;
    if (task.status === 'cancelled' && replayableCancellation(task)) return false;
    return !KEEP_FOR_STATUS.has(task.status);
  };
}

function replayableCancellation(task) {
  return !task.cancellation_reason || task.cancellation_reason === LESSON_PAUSE_CANCELLATION;
}

function retainedEntries(file) {
  try { return fs.lstatSync(file).isFile() ? readLessonEntries(file) : null; }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

/** Assess local cancelled review windows and optionally reopen the recoverable ranges. */
export async function replayCancelledReviews(brainDir, { apply = false, limit = 50 } = {}) {
  const root = path.join(brainDir, 'lesson-reviews');
  if (!apply) return assessCancelledReviews(brainDir, root, { apply, limit });
  if (isLessonsPaused(brainDir)) throw new Error('Resume automatic lesson reviews before replaying');
  fs.mkdirSync(root, { recursive: true });
  const lock = path.join(root, 'cancelled-review-replay.lock');
  const fd = acquireBrainUpdateLock(lock, { waitMs: 0 });
  try { return await assessCancelledReviews(brainDir, root, { apply, limit }); }
  finally { fs.closeSync(fd); fs.unlinkSync(lock); }
}

async function assessCancelledReviews(brainDir, root, { apply, limit }) {
  const queueDir = resolveQueueDir(brainDir);
  const tasks = listTasks(queueDir, { status: 'cancelled' }).filter(task => task.executor === 'lesson-review');
  tasks.sort((a, b) => a.slug.localeCompare(b.slug));
  const counts = { total: tasks.length, snapshot: 0, session: 0, internal: 0, completed: 0, missing: 0, manual: 0, invalid: 0 };
  const replayed = [];
  const failed = [];
  let sessionKey;
  let full;
  for (const task of tasks) {
    if (!replayableCancellation(task)) { counts.manual++; continue; }
    const slug = /^lesson-review-([a-f0-9]{12})-(\d+)-(\d+)$/.exec(task.slug);
    const { fromTurn, toTurn, sessionPath } = task.payload;
    const snapshot = path.join(root, `${task.slug}.jsonl`);
    if (!slug || Number(slug[2]) !== fromTurn || Number(slug[3]) !== toTurn ||
        fromTurn < 1 || toTurn < fromTurn || sessionPath !== snapshot) { counts.invalid++; continue; }
    if (fs.existsSync(path.join(root, `${task.slug}.done`))) { counts.completed++; continue; }

    if (slug[1] !== sessionKey) {
      sessionKey = slug[1];
      full = retainedEntries(path.join(brainDir, 'sessions', `${sessionKey}.jsonl`));
    }
    const window = retainedEntries(snapshot);
    if (isInternalTranscript(full) || isInternalTranscript(window)) { counts.internal++; continue; }
    // A later window alone cannot establish whether its root prompt was an internal job.
    const source = countLessonTurns(window || []) > 0 && (full?.length || fromTurn === 1) ? 'snapshot'
      : !window && full && countLessonTurns(full) >= toTurn ? 'session' : null;
    if (!source) { counts.missing++; continue; }
    counts[source]++;
    if (!apply || replayed.length >= limit) continue;
    if (source === 'session') {
      const bytes = selectLessonTurns(full, { fromTurn, toTurn }).map(entry => JSON.stringify(entry)).join('\n') + '\n';
      atomicWrite(snapshot, bytes);
    }
    const result = await replayCancelledLessonReview(queueDir, task, source);
    if (result.success) replayed.push(task.slug);
    else failed.push({ slug: task.slug, error: result.error });
  }
  return { counts, replayed, failed };
}

/** Session-ingest fallback for harnesses without a lifecycle hook. Every node calls this. */
export function enqueueSessionReviews({ brainDir, now = Date.now(), quietMs = 5 * 60_000, interval, hold } = {}) {
  const dir = path.join(brainDir, 'sessions');
  if (!fs.existsSync(dir) || isLessonsPaused(brainDir)) return [];
  const root = path.join(brainDir, 'lesson-reviews');
  return fs.readdirSync(dir).filter(name => name.endsWith('.jsonl')).map(name => {
    const transcriptPath = path.join(dir, name);
    const key = path.basename(name, '.jsonl');
    const st = fs.statSync(transcriptPath);
    const final = now - st.mtimeMs >= quietMs;
    // An unchanged transcript yields the same result as last time: skip it without taking
    // a lock, re-reading the transcript or rewriting the cursor. It is revisited only when
    // the transcript changes or, with turns still pending, when the session goes quiet.
    let state = null;
    try { state = JSON.parse(fs.readFileSync(path.join(root, `${key}.json`), 'utf8')); } catch { /* first visit */ }
    const seen = state?.seen;
    if (state?.counter === TURN_COUNTER && seen && seen.mtimeMs === st.mtimeMs && seen.size === st.size
      && (state.queuedThrough >= state.turns || seen.final === final)) {
      return { turns: state.turns, queuedThrough: state.queuedThrough, tasks: [], skipped: 'unchanged' };
    }
    // The scan reviews other sessions, so the caller's own environment does not apply.
    return tickLessons({ brainDir, sessionId: key, transcriptPath, interval, hold, env: {},
      event: final ? 'SessionEnd' : 'Stop', harness: 'session-ingest' });
  });
}

/** Default no-backlog SLA thresholds for Lesson Review queues. */
export const DEFAULT_LESSON_SLA = Object.freeze({
  maxPendingAgeMs: 15 * 60_000,
  maxPendingCount: 5,
  maxStaleInProgressMs: 15 * 60_000,
  maxRecoverableFailed: 0,
});

const PERMANENT_LESSON_ERROR = /\b(enoent|no such file|corrupt|invalid json|unexpected token|malformed|requires a session transcript|missing transcript|empty transcript|no turns)\b/i;
const TRANSIENT_LESSON_ERROR = /\b(plugin\s+[a-z0-9_-]+\s+is\s+inactive|could not read the approved ai models|did not return the lessons model profile|ai models plugin must be available|metaharness reasoning is unavailable|usage|quota|rate[\s-]*limit|circuit[\s-]*breaker|timeout|timed?\s*out|econnrefused|econnreset|etimedout|socket hang up|502|503|504|temporarily unavailable|overloaded|capacity|held|deferred|auth|unauthorized|not\s+ready)\b/i;

/** True when a failed Lesson Review error is transient and eligible for automatic recovery. */
export function isTransientLessonError(error) {
  if (!error) return false;
  const message = typeof error === 'string' ? error : String(error.message || '');
  if (!message.trim()) return false;
  if (PERMANENT_LESSON_ERROR.test(message)) return false;
  return isFailoverEligibleError(error) || TRANSIENT_LESSON_ERROR.test(message);
}

function safeReadEntries(file) {
  try { return fs.lstatSync(file).isFile() ? readLessonEntries(file) : null; }
  catch { return null; }
}

/** Evaluate no-backlog SLA status and breach metrics for a brain's Lesson Review queue. */
export function evaluateLessonSla(brainDir, { now = Date.now(), thresholds = DEFAULT_LESSON_SLA, readyHarnesses } = {}) {
  const sla = { ...DEFAULT_LESSON_SLA, ...thresholds };
  const queueDir = resolveQueueDir(brainDir);
  const root = path.join(brainDir, 'lesson-reviews');
  const tasks = listTasks(queueDir, { status: 'all' }).filter(task => task.executor === 'lesson-review');
  const pendingTasks = tasks.filter(task => task.status === 'pending');
  const inProgressTasks = tasks.filter(task => task.status === 'in-progress');
  const failedTasks = tasks.filter(task => task.status === 'failed');

  let oldestPendingMs = 0;
  for (const task of pendingTasks) {
    const createdMs = Date.parse(task.created_at || task.updated_at || '');
    if (Number.isFinite(createdMs)) oldestPendingMs = Math.max(oldestPendingMs, Math.max(0, now - createdMs));
  }

  let staleInProgressCount = 0;
  for (const task of inProgressTasks) {
    const updatedMs = Date.parse(task.updated_at || task.created_at || '');
    if (Number.isFinite(updatedMs) && (now - updatedMs) >= sla.maxStaleInProgressMs) staleInProgressCount++;
  }

  let recoverableFailedCount = 0;
  for (const task of failedTasks) {
    if (fs.existsSync(path.join(root, `${task.slug}.done`)) || isTransientLessonError(task.last_error)) {
      recoverableFailedCount++;
    }
  }

  const paused = isLessonsPaused(brainDir);
  const hold = lessonHoldState(brainDir, now);
  const supersededHold = hasReadyFailoverHarness(hold, readyHarnesses);
  const breaches = [];
  if (pendingTasks.length > sla.maxPendingCount) breaches.push('pending-count');
  if (oldestPendingMs > sla.maxPendingAgeMs) breaches.push('pending-age');
  if (staleInProgressCount > 0) breaches.push('stale-in-progress');
  if (recoverableFailedCount > sla.maxRecoverableFailed) breaches.push('recoverable-failed');
  if (supersededHold) breaches.push('superseded-hold');

  const backlog = !paused && (pendingTasks.length > sla.maxPendingCount || oldestPendingMs > sla.maxPendingAgeMs);
  const status = paused ? 'paused' : breaches.length ? 'breached' : 'healthy';

  return {
    status,
    paused,
    backlog,
    held: hold.held,
    heldUntil: hold.heldUntil,
    heldReason: hold.heldReason,
    heldHarnesses: hold.heldHarnesses,
    supersededHold,
    pendingCount: pendingTasks.length,
    inProgressCount: inProgressTasks.length,
    failedCount: failedTasks.length,
    oldestPendingMs,
    staleInProgressCount,
    recoverableFailedCount,
    breaches,
    thresholds: sla,
  };
}

/**
 * Recover stuck, already-completed, or transiently failed Lesson Review tasks and clear
 * expired or superseded usage holds.
 */
export async function recoverLessonQueue(brainDir, {
  apply = false,
  limit = 50,
  now = Date.now(),
  staleMs = DEFAULT_LESSON_SLA.maxStaleInProgressMs,
  readyHarnesses,
} = {}) {
  const queueDir = resolveQueueDir(brainDir);
  const root = path.join(brainDir, 'lesson-reviews');
  const tasks = listTasks(queueDir, { status: 'all' })
    .filter(task => task.executor === 'lesson-review' && ['pending', 'in-progress', 'failed'].includes(task.status))
    .sort((a, b) => String(a.created_at || '').localeCompare(String(b.created_at || '')) || a.slug.localeCompare(b.slug));

  const counts = {
    scanned: tasks.length,
    completedFromDone: 0,
    staleInProgress: 0,
    recoverableFailed: 0,
    permanentFailed: 0,
    snapshotsRestored: 0,
    holdCleared: false,
  };
  const completed = [];
  const requeuedStale = [];
  const requeuedFailed = [];
  const skippedPermanent = [];
  const failed = [];
  let applied = 0;

  const hold = lessonHoldState(brainDir, now);
  const rawControl = readLessonControl(brainDir);
  const expiredHold = Boolean(rawControl.heldUntil && !hold.held);
  const supersededHold = hasReadyFailoverHarness(hold, readyHarnesses);
  if (expiredHold || supersededHold) {
    if (apply) {
      counts.holdCleared = clearLessonHold(brainDir);
    } else {
      counts.holdCleared = true;
    }
  }

  let cachedSessionKey;
  let cachedSessionEntries;

  for (const task of tasks) {
    if (fs.existsSync(path.join(root, `${task.slug}.done`))) {
      counts.completedFromDone++;
      if (apply && applied < limit) {
        const result = await transitionTaskStatus(queueDir, task, 'completed', { expectedStatus: task.status });
        if (result.success) { completed.push(task.slug); applied++; }
        else failed.push({ slug: task.slug, error: result.error });
      }
      continue;
    }

    if (task.status === 'in-progress') {
      const updatedMs = Date.parse(task.updated_at || task.created_at || '');
      if (Number.isFinite(updatedMs) && (now - updatedMs) >= staleMs) {
        counts.staleInProgress++;
        if (apply && applied < limit) {
          const result = await transitionTaskStatus(queueDir, task, 'pending', {
            expectedStatus: 'in-progress',
            lastError: 'Recovered stale in-progress lesson review',
          });
          if (result.success) { requeuedStale.push(task.slug); applied++; }
          else failed.push({ slug: task.slug, error: result.error });
        }
      }
      continue;
    }

    if (task.status === 'failed') {
      if (!isTransientLessonError(task.last_error)) {
        counts.permanentFailed++;
        skippedPermanent.push({ slug: task.slug, reason: task.last_error || 'non-transient failure' });
        continue;
      }

      const snapshotPath = task.payload?.sessionPath || path.join(root, `${task.slug}.jsonl`);
      const windowEntries = snapshotPath ? safeReadEntries(snapshotPath) : null;
      let needsRestore = !windowEntries || countLessonTurns(windowEntries) === 0;
      let restoredBytes = null;

      if (needsRestore) {
        const match = /^lesson-review-([a-f0-9]{12})-(\d+)-(\d+)$/.exec(task.slug);
        const fromTurn = task.payload?.fromTurn ?? (match ? Number(match[2]) : null);
        const toTurn = task.payload?.toTurn ?? (match ? Number(match[3]) : null);
        const sessionKey = match?.[1];
        if (sessionKey && Number.isInteger(fromTurn) && Number.isInteger(toTurn) && fromTurn >= 1 && toTurn >= fromTurn) {
          if (sessionKey !== cachedSessionKey) {
            cachedSessionKey = sessionKey;
            cachedSessionEntries = safeReadEntries(path.join(brainDir, 'sessions', `${sessionKey}.jsonl`));
          }
          if (cachedSessionEntries && countLessonTurns(cachedSessionEntries) >= toTurn) {
            restoredBytes = selectLessonTurns(cachedSessionEntries, { fromTurn, toTurn })
              .map(entry => JSON.stringify(entry)).join('\n') + '\n';
            needsRestore = false;
          }
        }
      }

      if (needsRestore) {
        counts.permanentFailed++;
        skippedPermanent.push({ slug: task.slug, reason: 'missing or corrupt transcript' });
        continue;
      }

      counts.recoverableFailed++;
      if (apply && applied < limit) {
        if (restoredBytes !== null) {
          fs.mkdirSync(path.dirname(snapshotPath), { recursive: true });
          atomicWrite(snapshotPath, restoredBytes);
          counts.snapshotsRestored++;
        }
        const result = await transitionTaskStatus(queueDir, { ...task, retry_count: 0 }, 'pending', {
          expectedStatus: 'failed',
        });
        if (result.success) { requeuedFailed.push(task.slug); applied++; }
        else failed.push({ slug: task.slug, error: result.error });
      }
    }
  }

  return { apply, counts, completed, requeuedStale, requeuedFailed, skippedPermanent, failed };
}
