import fs from 'node:fs';
import path from 'node:path';
import { atomicWrite } from './vault.mjs';

/** Prefix of every prompt Total Recall sends for its own background reasoning. */
export const INTERNAL_JOB_MARKER = '[total-recall:internal-job]';
export const INTERNAL_SESSION_ROW = '{"role":"context","content":"","internal":true}\n';
// Exact role lines of reasoning prompts persisted before the marker existed.
const LEGACY_ROLES = [
  'You are a Session Post-Mortem Analyst for an AI memory system called Total Recall.',
  'You are a Rule Compliance Auditor for an AI memory system.',
];
// Metaharness bootstrap: the brief opens with the requester line and the task follows this line.
const BOOTSTRAP_OPENING = 'Requester:';
const BOOTSTRAP_WRAPPER = '\nRequested task:\n';
// Context Codex injects as user messages before the real prompt.
const INJECTED = /^(<environment_context>|<user_instructions>|<permissions|# AGENTS\.md instructions)/;

/** Metaharness children inherit this. Their hooks must not copy or queue anything. */
export function isInternalJobEnv(env = process.env) {
  return env.TR_META_HARNESS_RUN === '1';
}

function internalPrompt(text) {
  const body = text.trimStart();
  const wrapped = body.startsWith(BOOTSTRAP_OPENING) ? body.indexOf(BOOTSTRAP_WRAPPER) : -1;
  const candidates = [body, ...(wrapped < 0 ? [] : [body.slice(wrapped + BOOTSTRAP_WRAPPER.length).trimStart()])];
  return candidates.some(value => value.startsWith(INTERNAL_JOB_MARKER) || LEGACY_ROLES.some(role => value.startsWith(role)));
}

/**
 * True only when the session's root prompt is a Total Recall reasoning job. Later
 * turns and tool output that quote these prompts never make a user session internal.
 */
export function isInternalTranscript(entries) {
  if (!Array.isArray(entries)) return false;
  for (const entry of entries) {
    if (entry?.internal === true) return true;
    if (entry?.role !== 'user') continue;
    const text = typeof entry.content === 'string' ? entry.content : '';
    if (INJECTED.test(text.trimStart())) continue;
    return internalPrompt(text);
  }
  return false;
}

/** A queued window can predate reconciliation of its source session. */
export function hasReconciledInternalSource(brainDir, slug) {
  const key = /^lesson-review-([a-f0-9]{12})-\d+-\d+$/.exec(slug)?.[1];
  if (!key) return false;
  let fd;
  try {
    fd = fs.openSync(path.join(brainDir, 'sessions', `${key}.jsonl`), 'r');
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
  try {
    const header = Buffer.alloc(INTERNAL_SESSION_ROW.length);
    return fs.readSync(fd, header) === header.length && header.toString() === INTERNAL_SESSION_ROW;
  } finally {
    fs.closeSync(fd);
  }
}

const controlFile = brainDir => path.join(brainDir, 'config', 'lessons.json');

export function readLessonControl(brainDir) {
  const file = controlFile(brainDir);
  if (!fs.existsSync(file)) return {};
  const value = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`Invalid lesson configuration: ${file}`);
  return value;
}

/** Paused, or disabled outright: either way nothing is queued, selected or run. */
export function isLessonsPaused(brainDir) {
  const config = readLessonControl(brainDir);
  return config.paused === true || config.enabled === false;
}

export function setLessonsPaused(brainDir, paused) {
  const config = readLessonControl(brainDir);
  if (paused) Object.assign(config, { paused: true, pausedAt: new Date().toISOString() });
  else {
    delete config.paused;
    delete config.pausedAt;
    delete config.heldUntil;
    delete config.hold;
  }
  fs.mkdirSync(path.dirname(controlFile(brainDir)), { recursive: true });
  atomicWrite(controlFile(brainDir), JSON.stringify(config, null, 2) + '\n');
  return config;
}

/** Hold or resume fix dispatch for the selected folder and its descendants. */
export function setLessonFixHolds(brainDir, folders, held) {
  const config = readLessonControl(brainDir);
  const holds = new Set(config.fixHoldPaths || []);
  for (const folder of folders) {
    if (!path.isAbsolute(folder)) throw new Error('Lesson fix holds require absolute workspace paths');
    if (held) holds.add(path.resolve(folder));
    else holds.delete(path.resolve(folder));
  }
  config.fixHoldPaths = [...holds].sort();
  fs.mkdirSync(path.dirname(controlFile(brainDir)), { recursive: true });
  atomicWrite(controlFile(brainDir), JSON.stringify(config, null, 2) + '\n');
  return config.fixHoldPaths;
}

export function lessonFixHeld(task, folders) {
  const cwd = task.payload?.cwd;
  if (!['lesson-fix', 'cli-curator'].includes(task.executor) || !cwd || task.execution_job) return false;
  return folders.some(folder => {
    const relative = path.relative(folder, cwd);
    return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
  });
}

/** Default wait before a held review is tried again. */
export const LESSON_HOLD_MS = 30 * 60_000;

/** When reviews were held because the reasoning owner deferred them (usage threshold). */
export function lessonsHeldUntil(brainDir, now = Date.now()) {
  const until = Date.parse(readLessonControl(brainDir).heldUntil || '');
  return Number.isFinite(until) && until > now ? new Date(until).toISOString() : null;
}

/** Hold automatic reviews until the given time. Queueing continues; selection waits. */
export function holdLessons(brainDir, until, { now = Date.now() } = {}) {
  const config = readLessonControl(brainDir);
  config.heldUntil = new Date(until).toISOString();
  config.hold = { heldAt: new Date(now).toISOString(), heldUntil: config.heldUntil, reason: 'reasoning-deferred' };
  fs.mkdirSync(path.dirname(controlFile(brainDir)), { recursive: true });
  atomicWrite(controlFile(brainDir), JSON.stringify(config, null, 2) + '\n');
  return config;
}

/** Paused, disabled or held: automatic lesson work is not selected or run. */
export function isLessonWorkBlocked(brainDir, now = Date.now()) {
  return isLessonsPaused(brainDir) || Boolean(lessonsHeldUntil(brainDir, now));
}

/** Passive review diagnostics. Never alter queue, pause policy, holds or alert dispatch.
 * A future retry or assigned execution is not an idle review.
 */
export function lessonReviewHealth(config, tasks, now = Date.now(), stallMs = 15 * 60_000) {
  const reviews = tasks.filter(task => task.executor === 'lesson-review' || task.category === 'lesson-review');
  const pending = reviews.filter(task => task.status === 'pending');
  const running = reviews.filter(task => task.status === 'in-progress' || (task.status === 'pending' && task.execution_job));
  const waiting = pending.filter(task => !task.execution_job && Date.parse(task.retry_at || '') > now);
  const eligible = pending.filter(task => !task.execution_job && !(Date.parse(task.retry_at || '') > now));
  const ages = eligible.map(task => Date.parse(task.created_at || '')).filter(Number.isFinite);
  const oldestEligibleAgeMs = ages.length ? Math.max(0, now - Math.min(...ages)) : null;
  const until = Date.parse(config.heldUntil || '');
  const heldUntil = Number.isFinite(until) && until > now ? new Date(until).toISOString() : null;
  const hold = heldUntil ? {
    heldUntil,
    heldAt: config.hold?.heldUntil === heldUntil && Number.isFinite(Date.parse(config.hold?.heldAt || '')) ? config.hold.heldAt : null,
    reason: config.hold?.heldUntil === heldUntil && config.hold?.reason === 'reasoning-deferred' ? 'reasoning-deferred' : 'legacy-hold',
  } : null;
  const state = config.enabled === false ? 'disabled' : config.paused === true ? 'paused'
    : hold ? 'held' : running.length ? 'running'
    : !pending.length ? 'idle' : !eligible.length ? 'retry-wait'
    : oldestEligibleAgeMs === null ? 'unknown-age' : oldestEligibleAgeMs >= stallMs ? 'stalled' : 'pending';
  return { state, hold, pending: pending.length, running: running.length, waitingRetry: waiting.length,
    eligible: eligible.length, oldestEligibleAgeMs, unknownAgeCount: eligible.length - ages.length,
    attention: state === 'stalled' || state === 'unknown-age' || (state === 'held' && pending.length > 0) };
}

/** Work generated by automatic lesson reviews: the reviews, the skill gaps and the fixes they file. */
export function isAutomaticLessonTask(task) {
  const slug = String(task?.slug || '');
  if (slug.startsWith('lesson-review-') || task?.category === 'lesson-review' || task?.executor === 'lesson-review') return true;
  if (slug.startsWith('cli-curator-') || task?.category === 'cli-curator' || task?.executor === 'cli-curator') return true;
  return (slug.startsWith('skill-gap-') || slug.startsWith('lesson-fix-'))
    && (task?.created_by === 'post-mortem-engine' || task?.origin?.agent === 'post-mortem-engine');
}
