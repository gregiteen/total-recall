import fs from 'node:fs';
import path from 'node:path';
import { atomicWrite } from './vault.mjs';
import { notifyLessonHold, notifyLessonPause } from './lesson-alerts.mjs';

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

export function setLessonsPaused(brainDir, paused, options = {}) {
  const config = readLessonControl(brainDir);
  const wasPaused = config.paused === true || config.enabled === false;
  if (paused) Object.assign(config, { paused: true, pausedAt: new Date(options.now ?? Date.now()).toISOString() });
  else {
    delete config.paused;
    delete config.pausedAt;
    delete config.heldUntil;
    delete config.alertState;
  }
  fs.mkdirSync(path.dirname(controlFile(brainDir)), { recursive: true });
  atomicWrite(controlFile(brainDir), JSON.stringify(config, null, 2) + '\n');
  if (paused && !wasPaused && options.alert !== false) {
    notifyLessonPause(brainDir, {
      pausedAt: config.pausedAt,
      now: options.now,
      cooldownMs: options.cooldownMs,
      dispatch: options.dispatch,
      bin: options.bin,
      env: options.env,
    });
  }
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
  if (task.executor !== 'lesson-fix' || !cwd || task.execution_job) return false;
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
export function holdLessons(brainDir, until, options = {}) {
  const config = readLessonControl(brainDir);
  config.heldUntil = new Date(until).toISOString();
  fs.mkdirSync(path.dirname(controlFile(brainDir)), { recursive: true });
  atomicWrite(controlFile(brainDir), JSON.stringify(config, null, 2) + '\n');
  if (options.alert !== false) {
    notifyLessonHold(brainDir, {
      heldUntil: config.heldUntil,
      reason: options.reason,
      now: options.now,
      cooldownMs: options.cooldownMs,
      dispatch: options.dispatch,
      bin: options.bin,
      env: options.env,
    });
  }
  return config;
}

/** Paused, disabled or held: automatic lesson work is not selected or run. */
export function isLessonWorkBlocked(brainDir, now = Date.now()) {
  return isLessonsPaused(brainDir) || Boolean(lessonsHeldUntil(brainDir, now));
}

/** Work generated by automatic lesson reviews: the reviews, the skill gaps and the fixes they file. */
export function isAutomaticLessonTask(task) {
  const slug = String(task?.slug || '');
  if (slug.startsWith('lesson-review-') || task?.category === 'lesson-review' || task?.executor === 'lesson-review') return true;
  return (slug.startsWith('skill-gap-') || slug.startsWith('lesson-fix-'))
    && (task?.created_by === 'post-mortem-engine' || task?.origin?.agent === 'post-mortem-engine');
}
