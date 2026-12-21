/** Usage figures the harnesses themselves recorded on this machine. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { codexHomes } from './paths.mjs';

function recentSessionFiles(dir, depth = 3, limit = 5) {
  let names;
  try { names = fs.readdirSync(dir).sort().reverse(); } catch { return []; }
  const files = [];
  for (const name of names) {
    const full = path.join(dir, name);
    if (depth > 0) files.push(...recentSessionFiles(full, depth - 1, limit));
    else if (name.endsWith('.jsonl')) files.push(full);
    if (files.length >= limit) break;
  }
  return files;
}

function authFileMtimeMs(candidates) {
  let latest = 0;
  for (const file of candidates) {
    try {
      const mtime = fs.statSync(file).mtimeMs;
      if (Number.isFinite(mtime) && mtime > latest) latest = mtime;
    } catch { /* absent */ }
  }
  return latest;
}

/**
 * Latest mtime (ms) of a harness's local account/credential files (never reads secret contents).
 * When the operator switches signed-in accounts, any newer mtime immediately invalidates prior
 * account quota walls, auth walls, and cached quota snapshots.
 */
export function harnessAuthChangedAt(harness, env = process.env) {
  const home = env.HOME || os.homedir();
  if (harness === 'codex') {
    const homes = Object.values(codexHomes(env.CODEX_HOME, home));
    return authFileMtimeMs(homes.map(dir => path.join(dir, 'auth.json')));
  }
  if (harness === 'claude') {
    const cfg = env.CLAUDE_CONFIG_DIR || path.join(home, '.claude');
    return authFileMtimeMs([path.join(cfg, '.credentials.json'), path.join(home, '.claude.json')]);
  }
  if (harness === 'agy') {
    return authFileMtimeMs([
      path.join(home, '.gemini', 'oauth_creds.json'),
      path.join(home, '.gemini', 'antigravity', 'oauth_creds.json'),
      path.join(home, '.antigravity', 'auth.json'),
    ]);
  }
  return 0;
}

/** Codex logs its real rate-limit windows. A window whose reset has passed or that predates a login switch no longer applies. */
export function readCodexRateLimits({ sessionsDir, now = Date.now(), authChangedAt } = {}) {
  const homes = codexHomes(process.env.CODEX_HOME, process.env.HOME);
  const rawAuthMs = authChangedAt ?? (sessionsDir ? 0 : harnessAuthChangedAt('codex'));
  const minObservedMs = rawAuthMs > 0 && rawAuthMs <= now ? rawAuthMs : 0;
  const dirs = sessionsDir ? [sessionsDir] : Object.values(homes).map(home => path.join(home, 'sessions'));
  return dirs.map(dir => latestCodexRateLimits(dir, now))
    .filter(item => item && (!minObservedMs || !item.observedAt || Date.parse(item.observedAt) >= minObservedMs))
    .sort((a, b) => Date.parse(b.observedAt) - Date.parse(a.observedAt))[0] || null;
}

function latestCodexRateLimits(sessionsDir, now) {
  const live = window => (window && typeof window.used_percent === 'number' && window.resets_at * 1000 > now ? window : null);
  for (const file of recentSessionFiles(sessionsDir)) {
    const lines = fs.readFileSync(file, 'utf8').trim().split('\n').reverse();
    for (const line of lines) {
      if (!line.includes('"used_percent"')) continue;
      try {
        const event = JSON.parse(line);
        const limits = event.payload?.rate_limits;
        if (!limits?.primary && !limits?.secondary) continue;
        return { observedAt: event.timestamp || null, primary: live(limits.primary), secondary: live(limits.secondary) };
      } catch { /* a partial line */ }
    }
  }
  return null;
}

/**
 * Name Codex windows by their real length. A plan with no five-hour limit reports one weekly
 * window as `primary`, so slot order alone mislabels it. Without a length, the order is the only guide.
 */
export function codexWindowsByLength(limits) {
  const windows = [limits?.primary, limits?.secondary].filter(Boolean);
  const measured = windows.filter(window => Number.isFinite(window.window_minutes));
  if (!measured.length) return { fiveHour: limits?.primary || null, weekly: limits?.secondary || null };
  return {
    fiveHour: measured.find(window => window.window_minutes <= 300) || null,
    weekly: measured.find(window => window.window_minutes >= 7 * 24 * 60) || null,
  };
}

/** Quota walls from measured usage: a live window at 100% blocks the harness until it resets. */
export function measuredWalls(limits = readCodexRateLimits()) {
  const full = [limits?.primary, limits?.secondary].filter(window => window && window.used_percent >= 100);
  if (!full.length) return {};
  const until = Math.max(...full.map(window => window.resets_at)) * 1000;
  return { codex: { until: new Date(until).toISOString(), resetReported: true, observedAt: limits.observedAt, message: 'Codex session log shows a rate-limit window at 100%.' } };
}


function walkJsonlFiles(dir, cutoffMs, out = []) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const ent of entries) {
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) walkJsonlFiles(p, cutoffMs, out);
    else if (ent.isFile() && p.endsWith('.jsonl')) {
      try { if (fs.statSync(p).mtimeMs >= cutoffMs) out.push(p); } catch { /* ignore */ }
    }
  }
  return out;
}

const INTERNAL_MARKERS = [
  '[total-recall:internal-job]',
  'You are a Session Post-Mortem Analyst for an AI memory system called Total Recall.',
  'You are a Rule Compliance Auditor for an AI memory system.',
];
const hasInternalMarker = text => typeof text === 'string' && INTERNAL_MARKERS.some(marker => text.includes(marker));

/**
 * The text of a Claude prompt the session was given, or null for a tool result or meta entry.
 * Only the first prompt can mark a session internal: a session that reads Metaharness source or logs
 * meets the marker text in tool results without being an internal job.
 */
function claudePromptText(entry) {
  if (entry.type !== 'user' || entry.isMeta || !entry.message?.content) return null;
  const { content } = entry.message;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content) || content.some(block => block?.type === 'tool_result')) return null;
  const text = content.filter(block => block?.type === 'text' && typeof block.text === 'string').map(block => block.text);
  return text.length ? text.join('\n') : null;
}

function emptyBucket() {
  return { sessions: 0, interactiveSessions: 0, backgroundSessions: 0, internalSessions: 0, inputTokens: 0, cachedTokens: 0, outputTokens: 0, totalTokens: 0, codexCredits: 0 };
}

function addToBucket(b, { internal, background, input = 0, cached = 0, output = 0, credits = 0 }) {
  b.sessions += 1;
  if (internal) b.internalSessions += 1;
  if (background) b.backgroundSessions += 1; else b.interactiveSessions += 1;
  b.inputTokens += input;
  b.cachedTokens += cached;
  b.outputTokens += output;
  b.totalTokens += input + output;
  b.codexCredits += credits;
}

/**
 * Scan recent Claude and Codex session logs across 15m, 1h, 24h, and 7d windows.
 * A session is background when it carries the internal-job marker, when Metaharness ran it
 * (`backgroundSessionIds`, from its job records), or when it is a Claude subagent of such a session.
 * Every other session, and every subagent it starts, is interactive: the operator's own foreground work.
 */
export function readSessionUsageAnalytics({
  now = Date.now(),
  home = process.env.HOME || os.homedir(),
  codexHome = process.env.CODEX_HOME,
  claudeHome = process.env.CLAUDE_HOME,
  // Sessions that started earlier than this are skipped before their logs are parsed.
  windowMs = 7 * 86400_000,
  rollingHour = false,
  backgroundSessionIds = new Set(),
} = {}) {
  const win = { m15: 15 * 60_000, h1: 3600_000, h24: 86400_000, d7: 7 * 86400_000 };
  const cutoff = now - Math.min(windowMs, win.d7);
  const tooOld = (firstTs) => firstTs > 0 && now - firstTs > windowMs;
  const makeHarness = () => ({ m15: emptyBucket(), h1: emptyBucket(), h24: emptyBucket(), d7: emptyBucket() });
  const codex = makeHarness();
  const claude = makeHarness();
  const rolling = { totalTokens: 0, backgroundTokens: 0, interactiveTokens: 0, sessions: [] };
  const seenHourlyClaude = new Set();
  const inHour = time => rollingHour && time >= now - win.h1 && time <= now;
  const addRolling = ({ id, harness, internal, background, subagent, startedAt, tokens1h }) => {
    rolling.totalTokens += tokens1h;
    if (background) rolling.backgroundTokens += tokens1h; else rolling.interactiveTokens += tokens1h;
    rolling.sessions.push({ id: id || null, harness, internal, background, subagent, startedAt: startedAt || null, tokens1h });
  };
  const addBuckets = (harness, firstTs, row) => {
    const age = now - firstTs;
    if (age > win.d7 || tooOld(firstTs)) return;
    if (age <= win.m15) addToBucket(harness.m15, row);
    if (age <= win.h1) addToBucket(harness.h1, row);
    if (age <= win.h24) addToBucket(harness.h24, row);
    addToBucket(harness.d7, row);
  };
  const delta = (current = 0, previous = 0) => current >= previous ? current - previous : current;

  const homes = codexHomes(codexHome, home);
  const codexFiles = Object.entries(homes).flatMap(([type, base]) =>
    ['sessions', 'archived_sessions'].flatMap(dir => walkJsonlFiles(path.join(base, dir), cutoff))
      .map(file => ({ file, managed: type === 'managed' })));
  // A continued legacy rollout also exists in the desktop home. Count its managed copy once.
  const codexRollouts = new Map(codexFiles.map(entry => [path.basename(entry.file), entry]));
  for (const { file, managed } of codexRollouts.values()) {
    let raw;
    try { raw = fs.readFileSync(file, 'utf8'); } catch { continue; }
    let internal = false, firstPromptSeen = false, lastTotal = null, firstTs = 0, model = '', sessionId;
    let hourTokens = 0;
    for (const line of raw.split('\n')) {
      if (!line) continue;
      let o;
      try { o = JSON.parse(line); } catch { continue; }
      const at = Date.parse(o.timestamp);
      if (!firstTs && Number.isFinite(at)) firstTs = at;
      if (!rollingHour && tooOld(firstTs)) break;
      if (o.type === 'session_meta' && !sessionId && o.payload?.id) sessionId = String(o.payload.id);
      if ((o.type === 'turn_context' || o.type === 'session_meta') && o.payload?.model) model = String(o.payload.model);
      if (o.type === 'event_msg' && o.payload?.type === 'thread_goal_updated' && hasInternalMarker(o.payload.goal?.objective)) internal = true;
      // Only the first prompt marks a session: later turns can quote the marker without being internal work.
      if (o.type === 'event_msg' && o.payload?.type === 'user_message' && !firstPromptSeen) {
        firstPromptSeen = true;
        if (hasInternalMarker(o.payload.message)) internal = true;
      }
      if (o.type === 'event_msg' && o.payload?.type === 'token_count' && o.payload?.info?.total_token_usage) {
        const usage = o.payload.info.total_token_usage;
        if (inHour(at)) {
          // Cached input is a re-read of context already paid for, not new spend (A-130).
          const input = delta(usage.input_tokens, lastTotal?.input_tokens);
          const cachedInput = Math.min(input, delta(usage.cached_input_tokens || 0, lastTotal?.cached_input_tokens || 0));
          hourTokens += input - cachedInput + delta(usage.output_tokens, lastTotal?.output_tokens);
        }
        lastTotal = usage;
      }
    }
    if (!firstTs) { try { firstTs = fs.statSync(file).mtimeMs; } catch { continue; } }
    const background = managed || internal || (sessionId !== undefined && backgroundSessionIds.has(sessionId));
    if (rollingHour) addRolling({ id: sessionId, harness: 'codex', internal, background, subagent: false, startedAt: firstTs, tokens1h: hourTokens });
    const input = lastTotal?.input_tokens || 0;
    const cached = lastTotal?.cached_input_tokens || 0;
    const output = lastTotal?.output_tokens || 0;
    const uncached = Math.max(0, input - cached);
    const isLuna = model.includes('luna');
    const credits = isLuna
      ? (uncached * 2.5 + cached * 0.25 + output * 12.5) / 1e6
      : (uncached * 50 + cached * 2.5 + output * 250) / 1e6;
    addBuckets(codex, firstTs, { internal, background, input, cached, output, credits });
  }

  // A Claude subagent log carries its parent's sessionId, so it is classified after every parent is read.
  const claudeRows = [];
  const claudeBase = claudeHome || path.join(home, '.claude', 'projects');
  for (const file of walkJsonlFiles(claudeBase, cutoff)) {
    let raw;
    try { raw = fs.readFileSync(file, 'utf8'); } catch { continue; }
    let internal = false, firstPromptSeen = false, subagent = false, firstTs = 0, input = 0, cached = 0, output = 0, sessionId;
    let hourTokens = 0;
    const seen = new Set();
    for (const line of raw.split('\n')) {
      if (!line) continue;
      let o;
      try { o = JSON.parse(line); } catch { continue; }
      const at = Date.parse(o.timestamp);
      if (!firstTs && Number.isFinite(at)) firstTs = at;
      if (!rollingHour && tooOld(firstTs)) break;
      if (!sessionId && typeof o.sessionId === 'string' && o.sessionId) sessionId = o.sessionId;
      if (o.isSidechain === true) subagent = true;
      if (!firstPromptSeen) {
        const prompt = claudePromptText(o);
        if (prompt !== null) {
          firstPromptSeen = true;
          if (hasInternalMarker(prompt)) internal = true;
        }
      }
      if (o.type === 'assistant' && o.message?.usage) {
        const msgId = o.message.id || o.uuid;
        const u = o.message.usage;
        if (inHour(at) && (!msgId || !seenHourlyClaude.has(msgId))) {
          if (msgId) seenHourlyClaude.add(msgId);
          // Cache reads are re-reads of context already paid for, not new spend (A-130).
          hourTokens += (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.output_tokens || 0);
        }
        if (msgId && seen.has(msgId)) continue;
        if (msgId) seen.add(msgId);
        input += (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0);
        cached += u.cache_read_input_tokens || 0;
        output += u.output_tokens || 0;
      }
    }
    if (!firstTs) { try { firstTs = fs.statSync(file).mtimeMs; } catch { continue; } }
    // Claude keeps a subagent's log under <parent session>/subagents/.
    if (!sessionId && subagent) {
      const parts = file.split(path.sep);
      const at = parts.lastIndexOf('subagents');
      if (at > 0) sessionId = parts[at - 1];
    }
    claudeRows.push({ sessionId, internal, subagent, firstTs, hourTokens, input, cached, output });
  }
  // A subagent shares its parent's sessionId, so a Metaharness job's subagents match backgroundSessionIds directly.
  const internalParents = new Set(claudeRows.filter(row => !row.subagent && row.internal && row.sessionId).map(row => row.sessionId));
  for (const row of claudeRows) {
    const internal = row.internal || (row.subagent && internalParents.has(row.sessionId));
    const background = internal || (row.sessionId !== undefined && backgroundSessionIds.has(row.sessionId));
    if (rollingHour) addRolling({ id: row.sessionId, harness: 'claude', internal, background, subagent: row.subagent, startedAt: row.firstTs, tokens1h: row.hourTokens });
    addBuckets(claude, row.firstTs, { internal, background, input: row.input + row.cached, cached: row.cached, output: row.output, credits: 0 });
  }

  return { observedAt: new Date(now).toISOString(), codex, claude, ...(rollingHour ? { rolling } : {}) };
}

/** Map an Antigravity model ID to its quota bucket reported by `agy usage`. */
export function agyModelBucket(modelId) {
  const name = String(modelId || '').trim().toLowerCase();
  if (!name) return null;
  if (name.startsWith('gemini') || name.startsWith('orchestrator')) return 'gemini';
  if (name.startsWith('claude') || name.startsWith('gpt')) return 'claudeGpt';
  return null;
}

/** Map an `agy usage --json` group object to its normalized bucket key. */
export function agyGroupBucketKey(group) {
  const name = String(group?.name || '').toLowerCase();
  const ids = (Array.isArray(group?.buckets) ? group.buckets : []).map(b => String(b?.id || '').toLowerCase());
  if (name.includes('gemini') || ids.some(id => id.startsWith('gemini'))) return 'gemini';
  if (name.includes('claude') || name.includes('gpt') || name.includes('third') || ids.some(id => id.startsWith('3p'))) return 'claudeGpt';
  return null;
}

/** Infer an Antigravity bucket from a provider quota error message when no model ID was recorded. */
export function agyBucketFromText(text) {
  const value = String(text || '');
  if (!value) return null;
  if (/third[- ]party quota|switch to gemini|claude.*quota|gpt.*quota|claude and gpt/i.test(value)) return 'claudeGpt';
  if (/gemini(?:\s+models?)?\s+quota/i.test(value)) return 'gemini';
  return null;
}

const AGY_TZ_OFFSETS = {
  UTC: 'Z', GMT: 'Z',
  EST: '-05:00', EDT: '-04:00',
  CST: '-06:00', CDT: '-05:00',
  MST: '-07:00', MDT: '-06:00',
  PST: '-08:00', PDT: '-07:00',
};

function parseAgyResetTimestamp(raw) {
  const text = String(raw || '').trim();
  if (!text || text.startsWith('1969-') || text.startsWith('1970-01-01')) return null;
  const match = text.match(/^(\d{4}-\d{2}-\d{2})\s+(\d{2}:\d{2})(?::(\d{2}))?(?:\s+([A-Z]{2,5}|[+-]\d{2}:?\d{2}))?$/);
  if (match) {
    const [, date, hm, sec = '00', tz] = match;
    const offset = tz ? (AGY_TZ_OFFSETS[tz] || (tz.startsWith('+') || tz.startsWith('-') ? (tz.includes(':') ? tz : `${tz.slice(0, 3)}:${tz.slice(3)}`) : '')) : '';
    const iso = `${date}T${hm}:${sec}${offset}`;
    const ms = Date.parse(iso);
    if (Number.isFinite(ms) && ms > 86400_000) return new Date(ms).toISOString();
  }
  const ms = Date.parse(text);
  return Number.isFinite(ms) && ms > 86400_000 ? new Date(ms).toISOString() : null;
}

function finalizeAgyBuckets(buckets, now) {
  const entries = Object.values(buckets);
  if (!entries.length) return null;
  for (const b of entries) {
    const fiveHourExhausted = b.fiveHourRemainingPercent === 0 && (!b.fiveHourResetsAt || Date.parse(b.fiveHourResetsAt) > now);
    const weeklyExhausted = b.weeklyRemainingPercent === 0 && (!b.weeklyResetsAt || Date.parse(b.weeklyResetsAt) > now);
    b.exhausted = fiveHourExhausted || weeklyExhausted;
    const resetTimes = [
      ...(fiveHourExhausted && b.fiveHourResetsAt ? [b.fiveHourResetsAt] : []),
      ...(weeklyExhausted && b.weeklyResetsAt ? [b.weeklyResetsAt] : []),
    ].sort();
    b.resetsAt = resetTimes.at(-1) || null;
  }
  return { observedAt: new Date(now).toISOString(), source: 'agy-usage', buckets };
}

/** Parse live `agy usage --json` or `agy usage` CLI output into structured per-bucket 5-hour and weekly quota limits. */
export function parseAgyUsage(output, { now = Date.now() } = {}) {
  let json = null;
  if (output && typeof output === 'object') {
    json = output;
  } else if (typeof output === 'string' && output.trim().startsWith('{')) {
    try { json = JSON.parse(output.trim()); } catch { json = null; }
  }
  if (json) {
    const groups = json?.command?.data?.groups;
    if (json?.status === 'SUCCESS' && Array.isArray(groups) && groups.length) {
      const buckets = {};
      for (const group of groups) {
        const key = agyGroupBucketKey(group);
        if (!key) continue;
        const label = group?.name || (key === 'gemini' ? 'Gemini Models' : 'Claude and GPT models');
        buckets[key] ||= {
          key, label,
          fiveHourRemainingPercent: null, fiveHourUsedPercent: null, fiveHourResetsAt: null,
          weeklyRemainingPercent: null, weeklyUsedPercent: null, weeklyResetsAt: null,
          exhausted: false, resetsAt: null,
        };
        for (const item of Array.isArray(group?.buckets) ? group.buckets : []) {
          if (typeof item?.remaining_fraction !== 'number' || !Number.isFinite(item.remaining_fraction)) continue;
          const fraction = Math.max(0, Math.min(1, item.remaining_fraction));
          const remaining = fraction <= 0 ? 0 : Math.max(1, Math.round(fraction * 100));
          const used = 100 - remaining;
          const resetsAt = parseAgyResetTimestamp(item.reset_time);
          const windowId = String(item.window || item.id || '').toLowerCase();
          if (windowId.includes('5h') || windowId.includes('five')) {
            buckets[key].fiveHourRemainingPercent = remaining;
            buckets[key].fiveHourUsedPercent = used;
            buckets[key].fiveHourResetsAt = resetsAt;
          } else if (windowId.includes('week')) {
            buckets[key].weeklyRemainingPercent = remaining;
            buckets[key].weeklyUsedPercent = used;
            buckets[key].weeklyResetsAt = resetsAt;
          }
        }
      }
      return finalizeAgyBuckets(buckets, now);
    }
    return null;
  }

  const clean = String(output || '')
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .replace(/\r/g, '\n');
  const buckets = {};
  for (const rawLine of clean.split('\n')) {
    const line = rawLine.replace(/^[^\w]+/, '').trim();
    const match = line.match(/^(Gemini Models|Claude and GPT models)\s+(Weekly Limit Remaining|Five Hour Limit Remaining)\s+(\d+)%\s*(.*)$/i);
    if (!match) continue;
    const label = match[1].toLowerCase().startsWith('gemini') ? 'Gemini Models' : 'Claude and GPT models';
    const key = label === 'Gemini Models' ? 'gemini' : 'claudeGpt';
    const windowKind = match[2].toLowerCase().startsWith('weekly') ? 'weekly' : 'fiveHour';
    const remaining = Math.max(0, Math.min(100, Number(match[3])));
    const used = 100 - remaining;
    const resetsAt = parseAgyResetTimestamp(match[4]);
    buckets[key] ||= {
      key, label,
      fiveHourRemainingPercent: null, fiveHourUsedPercent: null, fiveHourResetsAt: null,
      weeklyRemainingPercent: null, weeklyUsedPercent: null, weeklyResetsAt: null,
      exhausted: false, resetsAt: null,
    };
    if (windowKind === 'fiveHour') {
      buckets[key].fiveHourRemainingPercent = remaining;
      buckets[key].fiveHourUsedPercent = used;
      buckets[key].fiveHourResetsAt = resetsAt;
    } else {
      buckets[key].weeklyRemainingPercent = remaining;
      buckets[key].weeklyUsedPercent = used;
      buckets[key].weeklyResetsAt = resetsAt;
    }
  }
  return finalizeAgyBuckets(buckets, now);
}

const AGY_PAID_ENV_KEYS = [
  'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_GENAI_USE_VERTEXAI',
  'GOOGLE_CLOUD_PROJECT', 'GOOGLE_CLOUD_LOCATION', 'GOOGLE_APPLICATION_CREDENTIALS',
];
const AGY_USAGE_ARGS = ['--settings', JSON.stringify({ modelProvider: '', useG1Credits: false }), 'usage', '--json'];

let agyUsageCache = null;

export function clearAgyUsageCache() {
  agyUsageCache = null;
}

/** Live `agy usage --json` probe with short in-memory TTL cache (invalidated immediately on account switch). */
export function readAgyUsage({ execFn, binary = 'agy', timeoutMs = 10_000, now = Date.now(), ttlMs = 30_000, env = process.env } = {}) {
  const authMtime = execFn ? 0 : harnessAuthChangedAt('agy', env);
  if (!execFn && ttlMs > 0 && agyUsageCache && now - agyUsageCache.at < ttlMs && authMtime <= agyUsageCache.at) return agyUsageCache.value;
  try {
    const cleanEnv = { ...env };
    for (const key of AGY_PAID_ENV_KEYS) delete cleanEnv[key];
    const out = execFn
      ? execFn(binary, ['usage', '--json'], { timeout: timeoutMs, env: cleanEnv })
      : execFileSync(binary, AGY_USAGE_ARGS, { stdio: ['ignore', 'pipe', 'pipe'], timeout: timeoutMs, encoding: 'utf8', env: cleanEnv });
    const parsed = parseAgyUsage(out, { now });
    if (!execFn && ttlMs > 0) agyUsageCache = { at: now, value: parsed };
    return parsed;
  } catch {
    return null;
  }
}
