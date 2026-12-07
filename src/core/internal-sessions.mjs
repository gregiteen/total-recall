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

function writeLessonControl(brainDir, config) {
  fs.mkdirSync(path.dirname(controlFile(brainDir)), { recursive: true });
  atomicWrite(controlFile(brainDir), JSON.stringify(config, null, 2) + '\n');
  return config;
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
  return writeLessonControl(brainDir, config);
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
  writeLessonControl(brainDir, config);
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

/** Default wait and hard ceiling before a held review is tried again. */
export const LESSON_HOLD_MS = 30 * 60_000;
export const MAX_LESSON_HOLD_MS = LESSON_HOLD_MS;

function enabledRuntimeAgents(runtimeConfig) {
  if (!runtimeConfig || !Array.isArray(runtimeConfig.agents)) return [];
  return runtimeConfig.agents
    .filter(agent => agent && agent.enabled !== false && typeof agent.name === 'string' && agent.name.trim())
    .map(agent => ({ name: agent.name.trim(), model: typeof agent.model === 'string' ? agent.model.trim() : '' }))
    .sort((a, b) => a.name.localeCompare(b.name) || a.model.localeCompare(b.model));
}

/** Stable fingerprint of enabled lesson-capable harnesses and their models. */
export function lessonRuntimeFingerprint(runtimeConfig) {
  if (!runtimeConfig || !Array.isArray(runtimeConfig.agents)) return null;
  return enabledRuntimeAgents(runtimeConfig).map(({ name, model }) => `${name}:${model}`).join('|');
}

/** Read current lesson hold metadata, if any. */
export function readLessonHold(brainDir) {
  const config = readLessonControl(brainDir);
  if (!config.heldUntil && !config.hold) return null;
  return {
    ...(config.hold && typeof config.hold === 'object' ? config.hold : {}),
    heldUntil: config.heldUntil || config.hold?.heldUntil || null,
  };
}

/** Clear an active automatic lesson hold without changing explicit pause or fix holds. */
export function clearLessonHold(brainDir) {
  const config = readLessonControl(brainDir);
  if (!('heldUntil' in config) && !('hold' in config)) return { cleared: false, config };
  delete config.heldUntil;
  delete config.hold;
  writeLessonControl(brainDir, config);
  return { cleared: true, config };
}

/** Hold automatic reviews until the given time, capped to MAX_LESSON_HOLD_MS. Queueing continues; selection waits. */
export function holdLessons(brainDir, until, metadata = {}) {
  const now = Number.isFinite(metadata.now) ? metadata.now : Date.now();
  const maxHoldMs = Number.isFinite(metadata.maxHoldMs) && metadata.maxHoldMs > 0 ? metadata.maxHoldMs : MAX_LESSON_HOLD_MS;
  const parsed = until instanceof Date ? until.getTime() : (typeof until === 'number' ? until : Date.parse(String(until || '')));
  const requestedMs = Number.isFinite(parsed) && parsed > now ? parsed : now + LESSON_HOLD_MS;
  const cappedMs = Math.min(requestedMs, now + maxHoldMs);
  const heldUntilIso = new Date(cappedMs).toISOString();
  const exhaustedHarnesses = [...new Set((metadata.exhaustedHarnesses || [])
    .filter(name => typeof name === 'string' && name.trim())
    .map(name => name.trim()))].sort();
  const configFingerprint = metadata.configFingerprint !== undefined
    ? metadata.configFingerprint
    : lessonRuntimeFingerprint(metadata.runtimeConfig);

  const config = readLessonControl(brainDir);
  config.heldUntil = heldUntilIso;
  config.hold = {
    heldAt: new Date(now).toISOString(),
    heldUntil: heldUntilIso,
    ...(requestedMs > cappedMs ? { requestedUntil: new Date(requestedMs).toISOString(), capped: true } : {}),
    ...(metadata.reason ? { reason: String(metadata.reason) } : {}),
    ...(exhaustedHarnesses.length ? { exhaustedHarnesses } : {}),
    ...(configFingerprint !== null && configFingerprint !== undefined ? { configFingerprint } : {}),
  };
  return writeLessonControl(brainDir, config);
}

/**
 * Reconcile an active lesson hold against current time, ready harnesses, and runtime configuration.
 * Automatically clears expired holds, holds superseded by an available harness or config change,
 * and clamps legacy or oversized holds exceeding maxHoldMs.
 */
export function reconcileLessonHold(brainDir, { now = Date.now(), runtimeConfig, readyHarnesses, configFingerprint, maxHoldMs = MAX_LESSON_HOLD_MS } = {}) {
  const config = readLessonControl(brainDir);
  if (!config.heldUntil && !config.hold) return { heldUntil: null, hold: null, action: 'none' };

  const until = Date.parse(config.heldUntil || config.hold?.heldUntil || '');
  const clear = reason => {
    delete config.heldUntil;
    delete config.hold;
    writeLessonControl(brainDir, config);
    return { heldUntil: null, hold: null, action: 'cleared', reason };
  };

  if (!Number.isFinite(until) || until <= now) return clear('expired');
  if (Array.isArray(readyHarnesses) && readyHarnesses.some(name => typeof name === 'string' && name.trim())) {
    return clear('harness-ready');
  }

  const hold = config.hold && typeof config.hold === 'object' ? config.hold : {};
  const currentFingerprint = configFingerprint !== undefined ? configFingerprint : lessonRuntimeFingerprint(runtimeConfig);
  if (hold.configFingerprint != null && currentFingerprint != null && currentFingerprint !== hold.configFingerprint) {
    return clear('config-changed');
  }

  const exhausted = new Set(Array.isArray(hold.exhaustedHarnesses) ? hold.exhaustedHarnesses : []);
  if (exhausted.size > 0 && enabledRuntimeAgents(runtimeConfig).some(({ name }) => !exhausted.has(name))) {
    return clear('alternative-harness-available');
  }

  if (Number.isFinite(maxHoldMs) && maxHoldMs > 0 && until > now + maxHoldMs) {
    const clampedIso = new Date(now + maxHoldMs).toISOString();
    config.heldUntil = clampedIso;
    config.hold = {
      ...hold,
      heldUntil: clampedIso,
      requestedUntil: hold.requestedUntil || new Date(until).toISOString(),
      capped: true,
    };
    writeLessonControl(brainDir, config);
    return { heldUntil: clampedIso, hold: config.hold, action: 'clamped', reason: 'capped-excessive-hold' };
  }

  const heldUntilIso = new Date(until).toISOString();
  return { heldUntil: heldUntilIso, hold: { ...hold, heldUntil: heldUntilIso }, action: 'kept' };
}

/** When reviews were held because the reasoning owner deferred them (usage threshold). */
export function lessonsHeldUntil(brainDir, now = Date.now(), options = {}) {
  return reconcileLessonHold(brainDir, { ...options, now }).heldUntil;
}

/** Paused, disabled or held: automatic lesson work is not selected or run. */
export function isLessonWorkBlocked(brainDir, now = Date.now(), options = {}) {
  return isLessonsPaused(brainDir) || Boolean(lessonsHeldUntil(brainDir, now, options));
}

/** Work generated by automatic lesson reviews: the reviews, the skill gaps and the fixes they file. */
export function isAutomaticLessonTask(task) {
  const slug = String(task?.slug || '');
  if (slug.startsWith('lesson-review-') || task?.category === 'lesson-review' || task?.executor === 'lesson-review') return true;
  return (slug.startsWith('skill-gap-') || slug.startsWith('lesson-fix-'))
    && (task?.created_by === 'post-mortem-engine' || task?.origin?.agent === 'post-mortem-engine');
}
