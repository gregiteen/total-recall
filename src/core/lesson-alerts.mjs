import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { atomicWrite } from './vault.mjs';
import { logger } from './logger.mjs';
import { listTasks, resolveQueueDir } from './task-envelope.mjs';

/** Unblocked pending lesson-review age that triggers a stall alert. */
export const LESSON_STALL_THRESHOLD_MS = 15 * 60_000;
/** Minimum interval between repeated alerts for the same unchanged episode. */
export const LESSON_ALERT_COOLDOWN_MS = 60 * 60_000;

const controlFile = brainDir => path.join(brainDir, 'config', 'lessons.json');

export function isTestAlertEnv(env = process.env) {
  return Boolean(env?.VITEST || env?._TR_TEST_AGENT_DIR || env?.NODE_ENV === 'test');
}

function readControlSafe(brainDir) {
  const file = controlFile(brainDir);
  if (!fs.existsSync(file)) return {};
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function writeControlSafe(brainDir, config) {
  try {
    const file = controlFile(brainDir);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    atomicWrite(file, JSON.stringify(config, null, 2) + '\n');
  } catch (err) {
    logger.warn('lesson-alerts', `Failed to persist lesson alert state: ${err.message}`);
  }
}

function brainTag(brainDir) {
  return crypto.createHash('sha256').update(path.resolve(brainDir)).digest('hex').slice(0, 8);
}

function isLessonReviewTask(task) {
  const slug = String(task?.slug || '');
  return slug.startsWith('lesson-review-') || task?.category === 'lesson-review' || task?.executor === 'lesson-review';
}

/** Count pending and in-progress lesson-review tasks and find the oldest pending age. */
export function summarizeLessonQueue(brainDir, now = Date.now()) {
  try {
    const queueDir = resolveQueueDir(brainDir);
    if (!fs.existsSync(queueDir)) {
      return { pending: 0, inProgress: 0, oldestPendingAt: null, oldestPendingAgeMs: 0 };
    }
    const tasks = listTasks(queueDir, { status: 'pending' }).filter(isLessonReviewTask);
    const pendingTasks = tasks.filter(t => t.status === 'pending');
    const inProgress = tasks.filter(t => t.status === 'in-progress').length;
    let oldestMs = Infinity;
    let oldestPendingAt = null;
    for (const task of pendingTasks) {
      const ts = Date.parse(task.created_at || '');
      if (Number.isFinite(ts) && ts < oldestMs) {
        oldestMs = ts;
        oldestPendingAt = new Date(ts).toISOString();
      }
    }
    const oldestPendingAgeMs = Number.isFinite(oldestMs) ? Math.max(0, now - oldestMs) : 0;
    return { pending: pendingTasks.length, inProgress, oldestPendingAt, oldestPendingAgeMs };
  } catch {
    return { pending: 0, inProgress: 0, oldestPendingAt: null, oldestPendingAgeMs: 0 };
  }
}

/** Build canonical `total-recall alerts send` CLI arguments across all configured channels. */
export function buildLessonAlertArgs({
  title,
  message,
  severity = 'critical',
  source = 'total-recall',
  eventId,
  context = null,
  failure = true,
}) {
  const args = [
    'alerts', 'send',
    '--title', String(title),
    '--message', String(message),
    '--severity', String(severity),
    '--source', String(source),
    '--event-id', String(eventId),
  ];
  if (context && typeof context === 'object') {
    args.push('--context-json', JSON.stringify(context));
  }
  args.push(failure ? '--failure' : '--no-respond');
  return args;
}

/**
 * Emit an operator-alerts notification across all configured channels (OS, Telegram, etc.).
 * Never throws: failures are logged so alert delivery cannot break daemon or hold persistence.
 */
export function emitLessonOperatorAlert({
  title,
  message,
  severity = 'critical',
  source = 'total-recall',
  eventId,
  context = null,
  failure = true,
  dispatch = null,
  bin = null,
  timeoutMs = 10_000,
  env = process.env,
}) {
  const args = buildLessonAlertArgs({ title, message, severity, source, eventId, context, failure });
  if (typeof dispatch === 'function') {
    try {
      dispatch(args, { title, message, severity, source, eventId, context, failure });
      return { sent: true, args, eventId };
    } catch (err) {
      logger.warn('lesson-alerts', `Alert dispatch failed (${eventId}): ${err.message}`);
      return { sent: false, error: err.message, args, eventId };
    }
  }
  if (isTestAlertEnv(env)) {
    return { sent: false, bypassed: true, reason: 'test-env', args, eventId };
  }
  try {
    execFileSync(bin || env?.TOTAL_RECALL_BIN || 'total-recall', args, {
      stdio: 'pipe',
      timeout: timeoutMs,
    });
    return { sent: true, args, eventId };
  } catch (err) {
    logger.warn('lesson-alerts', `operator-alerts send failed (${eventId}): ${err.message}`);
    return { sent: false, error: err.message, args, eventId };
  }
}

function isSuppressed(config, kinds, signature, { now, cooldownMs }) {
  const state = config.alertState;
  if (!state || typeof state !== 'object') return false;
  for (const kind of kinds) {
    const prev = state[kind];
    if (!prev || prev.signature !== signature) continue;
    const sentAt = Date.parse(prev.sentAt || '');
    if (Number.isFinite(sentAt) && (now - sentAt) < cooldownMs) return true;
  }
  return false;
}

function persistAlertRecord(brainDir, kind, { signature, eventId, now }) {
  const config = readControlSafe(brainDir);
  const nextState = (config.alertState && typeof config.alertState === 'object' && !Array.isArray(config.alertState))
    ? { ...config.alertState }
    : {};
  nextState[kind] = { signature, eventId, sentAt: new Date(now).toISOString() };
  config.alertState = nextState;
  writeControlSafe(brainDir, config);
}

/** Clear persisted stall/hold alert deduplication state when Lesson Review resumes or succeeds. */
export function clearLessonAlertState(brainDir, kinds = null) {
  const config = readControlSafe(brainDir);
  if (!config.alertState || typeof config.alertState !== 'object') return false;
  if (!kinds) {
    delete config.alertState;
    writeControlSafe(brainDir, config);
    return true;
  }
  let changed = false;
  for (const kind of kinds) {
    if (kind in config.alertState) {
      delete config.alertState[kind];
      changed = true;
    }
  }
  if (changed) {
    if (Object.keys(config.alertState).length === 0) delete config.alertState;
    writeControlSafe(brainDir, config);
  }
  return changed;
}

/** Emit an immediate operator-alerts notification when Lesson Review enters a hold. */
export function notifyLessonHold(brainDir, {
  heldUntil,
  reason = null,
  now = Date.now(),
  cooldownMs = LESSON_ALERT_COOLDOWN_MS,
  dispatch = null,
  bin = null,
  env = process.env,
} = {}) {
  const untilIso = heldUntil ? new Date(heldUntil).toISOString() : new Date(now).toISOString();
  const config = readControlSafe(brainDir);
  const signature = `hold:${untilIso}`;
  const eventId = `lesson-review-hold-${brainTag(brainDir)}-${untilIso.slice(0, 16).replace(/[:T]/g, '-')}`;
  if (isSuppressed(config, ['hold', 'stall-held'], signature, { now, cooldownMs })) {
    return { sent: false, suppressed: true, eventId };
  }
  const queue = summarizeLessonQueue(brainDir, now);
  const reasonText = reason ? ` Reason: ${reason}.` : '';
  const message = `Lesson Review entered a hold until ${untilIso} for ${brainDir} (${queue.pending} pending, ${queue.inProgress} running).${reasonText}`;
  const result = emitLessonOperatorAlert({
    title: 'Lesson Review entered hold',
    message,
    severity: 'critical',
    eventId,
    failure: true,
    context: {
      kind: 'lesson-review-hold',
      brainDir,
      heldUntil: untilIso,
      reason: reason || null,
      pending: queue.pending,
      inProgress: queue.inProgress,
    },
    dispatch,
    bin,
    env,
  });
  if (result.sent) persistAlertRecord(brainDir, 'hold', { signature, eventId, now });
  return result;
}

/** Emit an immediate operator-alerts notification when Lesson Review enters a paused state. */
export function notifyLessonPause(brainDir, {
  pausedAt = null,
  now = Date.now(),
  cooldownMs = LESSON_ALERT_COOLDOWN_MS,
  dispatch = null,
  bin = null,
  env = process.env,
} = {}) {
  const pausedIso = pausedAt || new Date(now).toISOString();
  const config = readControlSafe(brainDir);
  const signature = `pause:${pausedIso}`;
  const eventId = `lesson-review-pause-${brainTag(brainDir)}-${pausedIso.slice(0, 16).replace(/[:T]/g, '-')}`;
  if (isSuppressed(config, ['pause', 'stall-paused'], signature, { now, cooldownMs })) {
    return { sent: false, suppressed: true, eventId };
  }
  const queue = summarizeLessonQueue(brainDir, now);
  const message = `Lesson Review paused for ${brainDir} (${queue.pending} pending, ${queue.inProgress} running).`;
  const result = emitLessonOperatorAlert({
    title: 'Lesson Review paused',
    message,
    severity: 'high',
    eventId,
    failure: false,
    context: {
      kind: 'lesson-review-pause',
      brainDir,
      pausedAt: pausedIso,
      pending: queue.pending,
      inProgress: queue.inProgress,
    },
    dispatch,
    bin,
    env,
  });
  if (result.sent) persistAlertRecord(brainDir, 'pause', { signature, eventId, now });
  return result;
}

/**
 * Inspect a brain's Lesson Review queue and emit an operator-alerts notification when
 * pending reviews are stalled with 0 running (either blocked by hold/pause or stalled past threshold).
 */
export function checkLessonReviewStall(brainDir, {
  now = Date.now(),
  stallThresholdMs = LESSON_STALL_THRESHOLD_MS,
  cooldownMs = LESSON_ALERT_COOLDOWN_MS,
  dispatch = null,
  bin = null,
  env = process.env,
} = {}) {
  const queue = summarizeLessonQueue(brainDir, now);
  if (queue.pending === 0 || queue.inProgress > 0) {
    return { stalled: false, ...queue };
  }

  const config = readControlSafe(brainDir);
  const paused = config.paused === true || config.enabled === false;
  const heldUntilMs = Date.parse(config.heldUntil || '');
  const heldUntil = Number.isFinite(heldUntilMs) && heldUntilMs > now ? new Date(heldUntilMs).toISOString() : null;

  if (heldUntil) {
    const signature = `hold:${heldUntil}`;
    const eventId = `lesson-review-stall-held-${brainTag(brainDir)}-${heldUntil.slice(0, 16).replace(/[:T]/g, '-')}`;
    if (isSuppressed(config, ['hold', 'stall-held'], signature, { now, cooldownMs })) {
      return { stalled: true, kind: 'stall-held', suppressed: true, eventId, heldUntil, ...queue };
    }
    const message = `Lesson Review is held until ${heldUntil} with ${queue.pending} pending and 0 running in ${brainDir}.`;
    const result = emitLessonOperatorAlert({
      title: 'Lesson Review stalled on hold',
      message,
      severity: 'critical',
      eventId,
      failure: true,
      context: {
        kind: 'lesson-review-stall-held',
        brainDir,
        heldUntil,
        ...queue,
      },
      dispatch,
      bin,
      env,
    });
    if (result.sent) persistAlertRecord(brainDir, 'stall-held', { signature, eventId, now });
    return { stalled: true, kind: 'stall-held', heldUntil, ...queue, ...result };
  }

  if (paused) {
    const pausedIso = config.pausedAt || 'paused';
    const signature = `pause:${pausedIso}`;
    const eventId = `lesson-review-stall-paused-${brainTag(brainDir)}-${String(pausedIso).slice(0, 16).replace(/[:T]/g, '-')}`;
    if (isSuppressed(config, ['pause', 'stall-paused'], signature, { now, cooldownMs })) {
      return { stalled: true, kind: 'stall-paused', suppressed: true, eventId, paused: true, ...queue };
    }
    const message = `Lesson Review is paused with ${queue.pending} pending and 0 running in ${brainDir}.`;
    const result = emitLessonOperatorAlert({
      title: 'Lesson Review paused with pending queue',
      message,
      severity: 'high',
      eventId,
      failure: false,
      context: {
        kind: 'lesson-review-stall-paused',
        brainDir,
        pausedAt: config.pausedAt || null,
        ...queue,
      },
      dispatch,
      bin,
      env,
    });
    if (result.sent) persistAlertRecord(brainDir, 'stall-paused', { signature, eventId, now });
    return { stalled: true, kind: 'stall-paused', paused: true, ...queue, ...result };
  }

  if (queue.oldestPendingAgeMs >= stallThresholdMs) {
    const oldestKey = queue.oldestPendingAt || new Date(now).toISOString();
    const signature = `stall-unblocked:${oldestKey}`;
    const eventId = `lesson-review-stall-${brainTag(brainDir)}-${oldestKey.slice(0, 16).replace(/[:T]/g, '-')}`;
    if (isSuppressed(config, ['stall-unblocked'], signature, { now, cooldownMs })) {
      return { stalled: true, kind: 'stall-unblocked', suppressed: true, eventId, ...queue };
    }
    const ageMinutes = Math.round(queue.oldestPendingAgeMs / 60_000);
    const message = `Lesson Review queue stalled in ${brainDir}: ${queue.pending} pending, 0 running, oldest pending for ${ageMinutes}m.`;
    const result = emitLessonOperatorAlert({
      title: 'Lesson Review queue stalled',
      message,
      severity: 'critical',
      eventId,
      failure: true,
      context: {
        kind: 'lesson-review-stall-unblocked',
        brainDir,
        ageMinutes,
        ...queue,
      },
      dispatch,
      bin,
      env,
    });
    if (result.sent) persistAlertRecord(brainDir, 'stall-unblocked', { signature, eventId, now });
    return { stalled: true, kind: 'stall-unblocked', ...queue, ...result };
  }

  return { stalled: false, ...queue };
}
