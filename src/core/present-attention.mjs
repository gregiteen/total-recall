/**
 * Read the local VI materialized view. Keep private payloads, descriptions,
 * paths and provider-controlled text entirely out of the model's context.
 */
import { constants, closeSync, fstatSync, openSync, readSync, lstatSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const required = ['mesh','apps','system','projects','alerts','schedule','messages','business','news','bank'];
const channels = {
  mesh: [/\b(mesh|nodes?|vfs)\b/i, ['online','total','configured']],
  apps: [/\b(apps?|applications?|processes)\b/i, ['count']],
  system: [/\b(disk|ram|system health|capacity|memory pressure)\b/i, ['diskFreeBytes','memoryPercent']],
  projects: [/\b(projects?|portfolio|roadmap)\b/i, ['total','ready']],
  alerts: [/\b(alerts?|incidents?)\b/i, ['count']],
  schedule: [/\b(schedule|calendar|meetings?|events?|today)\b/i, ['upcoming','decisions','documents']],
  messages: [/\b(messages?|inbox|unread|emails?)\b/i, ['unread','observed','accounts']],
  automations: [/\b(automations?|scheduled|cron)\b/i, ['pending','running','failed']],
  business: [/\b(business|companies|holdco|goals?)\b/i, ['companies','pending','goals','dated']],
  news: [/\b(news|headlines?)\b/i, ['count']],
};
const START_OR_PRESENT_RE = /^(?:\s*@[\w.-]+(?:\s+[\w.-]+)*\s+)?start\b|\b(session start|global start|present|startup|unified start|briefing|awareness|time to present)\b/i;
const stamp = v => typeof v === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?Z$/.test(v) ? Date.parse(v) : NaN;
function owned(info) {
  return typeof process.getuid === 'function' && info.uid === process.getuid() && (info.mode & 0o077) === 0;
}
function readLocal(home) {
  const dir = join(home, '.present');
  const folder = lstatSync(dir);
  if (!folder.isDirectory() || !owned(folder)) return null;
  const file = openSync(join(dir, 'context.json'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = fstatSync(file);
    if (!info.isFile() || !owned(info) || info.size < 2 || info.size > 262144) return null;
    const buf = Buffer.alloc(info.size);
    if (readSync(file, buf, 0, info.size, 0) !== info.size) return null;
    return JSON.parse(buf.toString('utf8'));
  } finally { closeSync(file); }
}

export function readPresentSnapshot({ home = homedir(), now = Date.now() } = {}) {
  let view;
  try { view = readLocal(home); } catch { return null; }
  const generated = stamp(view?.generatedAt);
  if (view?.schema !== 1 || !view.sources || !Number.isFinite(generated) || generated > now) return null;
  function stateFor(id) {
    const s = view.sources[id];
    const observed = stamp(s?.observedAt), expires = stamp(s?.expiresAt);
    if (!s || s.state === 'unavailable' || !(observed <= generated && expires > observed)) return 'unavailable';
    if (expires <= now) return 'stale';
    return s.state === 'observed' ? 'observed' : s.state === 'partial' ? 'partial' : 'unavailable';
  }
  const scope = new Set([...required, ...Object.keys(view.sources)]);
  const ready = view.ready === true && [...scope].every(id => stateFor(id) === 'observed');
  const out = {};
  for (const [id, [, keys]] of Object.entries(channels)) {
    const s = view.sources[id];
    if (!s && !required.includes(id)) continue;
    const state = stateFor(id);
    const metrics = {};
    if (['observed', 'partial'].includes(state)) {
      for (const key of keys) {
        const value = s?.data?.[key];
        const valid = key === 'memoryPercent' ? Number.isFinite(value) && value <= 100 : Number.isSafeInteger(value);
        if (valid && value >= 0) metrics[key] = key === 'memoryPercent' ? Math.round(value) : value;
      }
    }
    out[id] = {
      state: Object.keys(metrics).length ? state : (state === 'stale' ? 'stale' : 'unavailable'),
      ...(Object.keys(metrics).length ? { metrics, observedAt: new Date(stamp(s.observedAt)).toISOString() } : {}),
    };
  }
  return {
    ready,
    coverage: ready ? 'current' : 'incomplete',
    generatedAt: new Date(generated).toISOString(),
    ageMs: Math.max(0, now - generated),
    channels: out,
  };
}

export function presentAttention(query, { home = homedir(), now = Date.now() } = {}) {
  const all = START_OR_PRESENT_RE.test(query);
  const ids = Object.keys(channels).filter(id => all || channels[id][0].test(query));
  if (!ids.length) return [];
  let view;
  try { view = readLocal(home); } catch { return []; }
  const generated = stamp(view?.generatedAt);
  if (view?.schema !== 1 || !view.sources || !Number.isFinite(generated) || generated > now) return [];
  function stateFor(id) {
    const s = view.sources[id];
    const observed = stamp(s?.observedAt), expires = stamp(s?.expiresAt);
    if (!s || s.state === 'unavailable' || !(observed <= generated && expires > observed)) return 'unavailable';
    if (expires <= now) return 'stale';
    return s.state === 'observed' ? 'observed' : s.state === 'partial' ? 'partial' : 'unavailable';
  }
  const lines = ['## Present · local observations only'];
  if (all) {
    // The producer can register more sources without disclosing their names.
    const scope = new Set([...required, ...Object.keys(view.sources)]);
    const ready = view.ready === true && [...scope].every(id => stateFor(id) === 'observed');
    lines.push('Coverage ' + (ready ? 'current' : 'incomplete') + ' as of ' + new Date(generated).toISOString());
  }
  for (const id of ids) {
    const s = view.sources[id];
    if (all && !s && !required.includes(id)) continue;
    const state = stateFor(id);
    if (!['observed', 'partial'].includes(state)) { lines.push(id + ' ' + state); continue; }
    const metrics = [];
    for (const key of channels[id][1]) {
      const value = s.data?.[key];
      const valid = key === 'memoryPercent' ? Number.isFinite(value) && value <= 100 : Number.isSafeInteger(value);
      const op = state === 'partial' && id !== 'system' ? '>=' : '=';
      if (valid && value >= 0) metrics.push(key + op + (key === 'memoryPercent' ? Math.round(value) : value));
    }
    const observation = (state === 'partial' ? 'partial ' : '') + metrics.join(' ');
    lines.push(id + ' ' + (metrics.length ? observation + ' @ ' + new Date(stamp(s.observedAt)).toISOString() : 'unavailable'));
  }
  return [{ id:'attention:present', attention:true, retain:true, text:lines.join('\n') }];
}
