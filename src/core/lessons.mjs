import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { atomicWrite } from './vault.mjs';
import { addTask, getTask, listTasks, replayCancelledLessonReview, resolveQueueDir, transitionTaskStatus } from './task-envelope.mjs';
import { readLessonEntries, countLessonTurns, selectLessonTurns } from './lesson-sessions.mjs';
import { acquireBrainUpdateLock } from './brain-updates.mjs';
import { isInternalJobEnv, isInternalTranscript, isLessonsPaused, readLessonControl } from './internal-sessions.mjs';
import { isStaleArchiveReason } from './lesson-staleness.mjs';

// Batch completed turns by default; SessionEnd/quiet ingest flushes the final partial window.
export const DEFAULT_LESSON_INTERVAL = 10;
const INGEST_LESSON_INTERVAL = DEFAULT_LESSON_INTERVAL;
// The operator's standing window: a review older than 30 minutes is archived and audited.
export const DEFAULT_LESSON_QUEUE_MAX_AGE_HOURS = 0.5;
export const LESSON_PAUSE_CANCELLATION = 'Automatic lesson work cancelled by lessons pause --cancel-pending';
export const LESSON_STALE_EXPIRY_REASON = 'Expired stale pending lesson review (exceeded lessonQueueMaxAgeHours)';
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
    // A review archived at the window keeps its evidence window: the batched audit
    // still has to read it, so the snapshot is never a prune candidate.
    if (task.status === 'cancelled' && isArchivedStaleReview(task)) return false;
    if (task.status === 'cancelled' && (isExpiredLessonReview(task) && !task.audit_status)) return false;
    return !KEEP_FOR_STATUS.has(task.status);
  };
}

/** Archived by the staleness rule, so its evidence must stay readable. */
function isArchivedStaleReview(task) {
  return isStaleArchiveReason(task?.cancellation_reason);
}

export function isExpiredLessonReview(task) {
  const isReview = task?.executor === 'lesson-review' || String(task?.slug || '').startsWith('lesson-review-');
  return isReview && task?.status === 'cancelled'
    && typeof task?.cancellation_reason === 'string'
    && task.cancellation_reason.startsWith(LESSON_STALE_EXPIRY_REASON);
}

/** Resolve lessonQueueMaxAgeHours (default 0.5 hours) from brain config, global fallback, or explicit override. */
export function resolveLessonQueueMaxAgeMs(brainDir, { maxAgeHours, globalBrainDir } = {}) {
  let hours = maxAgeHours;
  if (hours === undefined) {
    const local = brainDir ? readLessonControl(brainDir).lessonQueueMaxAgeHours : undefined;
    const global = local === undefined && globalBrainDir && path.resolve(globalBrainDir) !== path.resolve(brainDir || '')
      ? readLessonControl(globalBrainDir).lessonQueueMaxAgeHours : undefined;
    hours = local ?? global ?? DEFAULT_LESSON_QUEUE_MAX_AGE_HOURS;
  }
  const numeric = Number(hours);
  if (!Number.isFinite(numeric) || numeric <= 0) {
    throw new Error('lessonQueueMaxAgeHours must be a positive number');
  }
  return numeric * 3_600_000;
}

function lessonTaskTimestampMs(task) {
  for (const field of [task.audit_reopened_at, task.replayed_at, task.created_at, task.updated_at]) {
    const parsed = Date.parse(field || '');
    if (Number.isFinite(parsed)) return parsed;
  }
  if (task._filepath) {
    try { return fs.statSync(task._filepath).mtimeMs; } catch { /* ignore */ }
  }
  return NaN;
}

/** Expire and archive stale pending lesson-review tasks exceeding lessonQueueMaxAgeHours. */
export async function expireStaleLessonReviews(brainDir, { now = Date.now(), maxAgeHours, globalBrainDir } = {}) {
  if (!brainDir) throw new Error('Lesson expiry requires a brain directory');
  const maxAgeMs = resolveLessonQueueMaxAgeMs(brainDir, { maxAgeHours, globalBrainDir });
  const queueDir = resolveQueueDir(brainDir);
  const pending = listTasks(queueDir, { status: 'pending' }).filter(task =>
    task.status === 'pending' && (task.executor === 'lesson-review' || String(task.slug || '').startsWith('lesson-review-')));
  const expired = [];
  const failed = [];
  let skipped = 0;
  for (const task of pending) {
    const createdMs = lessonTaskTimestampMs(task);
    if (!Number.isFinite(createdMs) || now - createdMs < maxAgeMs) {
      skipped++;
      continue;
    }
    const ageHours = Number(((now - createdMs) / 3_600_000).toFixed(2));
    const reason = `${LESSON_STALE_EXPIRY_REASON}: age ${ageHours}h >= ${maxAgeMs / 3_600_000}h`;
    const outcome = await transitionTaskStatus(queueDir, task, 'cancelled', {
      expectedStatus: 'pending',
      cancellationReason: reason,
      expiredAt: new Date(now).toISOString(),
    });
    if (outcome.success) expired.push(task.slug);
    else failed.push({ slug: task.slug, error: outcome.error });
  }
  return {
    brainDir,
    maxAgeHours: maxAgeMs / 3_600_000,
    checked: pending.length,
    expired,
    skipped,
    failed,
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
