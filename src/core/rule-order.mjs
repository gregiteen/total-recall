/**
 * R-34 rule order: Jev judges every rule against the task, and the verdict sets the
 * order in which the full rule text is delivered. It never drops a rule (R-31): the
 * caller passes the complete set and gets the complete set back.
 *
 * The decision model replaces the lexical task-term overlap only when it is
 * configured and answers confidently. Anything else — no Decision plugin, no
 * credential, a timeout, a provider error, an answer naming rules that were not
 * offered, or an answer below the confidence gate — falls back to the deterministic
 * order the caller already computed (uncertain ⇒ load, R-34).
 *
 * Cost shape: one typed decision over the delivered set (rules are narrowed in
 * code before the model sees them; the model does not search the vault). Verdicts
 * are cached per brain so the same task and rule set never asks twice.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { loadPluginModule } from './plugin-runtime.mjs';
import { logger } from './logger.mjs';
import { taskTerms } from './task-context.mjs';
import { brainDir as globalBrainDir } from './local-config.mjs';

/** Below this, Jev is unsure and the deterministic order stands (R-34 uncertain ⇒ load). */
export const DEFAULT_MIN_CONFIDENCE = 0.5;
export const DEFAULT_LIVE_TIMEOUT_MS = 2500;
export const UNAVAILABLE_COOLDOWN_MS = 5 * 60 * 1000;
const UNAVAILABLE_KEY = '__unavailable__';
const CACHE_VERSION = 1;
const CACHE_TTL_MS = 24 * 60 * 60 * 1000;

const STOP = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'not', 'but', 'from', 'into', 'when', 'then',
  'task', 'action', 'actions', 'rule', 'rules', 'should', 'must', 'make', 'use', 'are', 'was',
]);

/**
 * The typed question set for the verdict: one `noul` per delivered rule (does this
 * rule apply to the task?). Keys are the `layer:slug` ids the capsule binds a receipt
 * to. The model is given a short description per rule, never the whole capsule text.
 */
export function buildRuleOrderQuestions(rules, { query = '', actions = [] } = {}) {
  const context = query
    ? `Task: ${query}`
    : 'The task is the repository\'s current work in progress.';
  const actionText = Array.isArray(actions) && actions.length ? ` Actions: ${actions.join(', ')}.` : '';
  const questions = {};
  for (const r of rules) {
    const text = String(r.text || r.body || '').replace(/\s+/g, ' ').trim();
    questions[r.id] = {
      type: 'noul',
      instructions: `Does this rule apply to the task? ${context}${actionText} Rule: ${text.slice(0, 300)}`,
    };
  }
  return questions;
}

/** Deterministic order: task-term overlap, ties keep selection order. */
export function lexicalRuleOrder(rules, { query = '' } = {}) {
  const terms = taskTerms(query).filter(term => !STOP.has(term));
  if (!terms.length) return [...rules];
  const score = id => {
    const text = id.toLowerCase();
    return terms.reduce((n, term) => n + (text.includes(term) ? 1 : 0), 0);
  };
  return rules.map((r, i) => ({ r, i, score: score(`${r.id} ${r.text || r.body || ''}`) }))
    .sort((a, b) => b.score - a.score || a.i - b.i)
    .map(x => x.r);
}

function orderKey(rules, { query = '', actions = [] } = {}) {
  return crypto.createHash('sha256')
    .update(JSON.stringify([CACHE_VERSION, String(query || '').trim(), [...(actions || [])].map(a => String(a).toLowerCase()).sort(), rules.map(r => r.id).sort()]))
    .digest('hex').slice(0, 24);
}

function cacheFile(brainDir) {
  return path.join(brainDir || globalBrainDir(), 'memory-derived', 'rule-order-cache.json');
}

function readCache(brainDir, now) {
  try {
    const file = cacheFile(brainDir);
    if (!fs.existsSync(file)) return {};
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    const entries = data && typeof data === 'object' && data.entries ? data.entries : {};
    const alive = {};
    for (const [k, v] of Object.entries(entries)) {
      if (k === UNAVAILABLE_KEY) {
        if (v && typeof v.until === 'number' && v.until > now) alive[k] = v;
      } else if (v && typeof v.at === 'number' && now - v.at < CACHE_TTL_MS) {
        alive[k] = v;
      }
    }
    return alive;
  } catch { return {}; }
}

function writeCache(brainDir, entries) {
  try {
    const file = cacheFile(brainDir);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ version: CACHE_VERSION, entries }), { mode: 0o600 });
  } catch { /* a cache miss is not an error */ }
}

/**
 * Ask Jev for the order of the delivered rules. Returns `{ order, source, model?, cost?, confidence? }`
 * where `order` is always the complete set — Jev's verdict first, then the rest in
 * deterministic order. Never throws: any failure returns the deterministic order.
 *
 * `requestDecision` is injected so tests can run without a live provider.
 */
export async function orderRules(rules, {
  query = '', actions = [], requestDecision = null, model = null, endpoint = null,
  timeoutMs = 8000, minConfidence = DEFAULT_MIN_CONFIDENCE, brainDir = null, now = Date.now(),
  cache = true, cooldownOnUnavailable = !requestDecision && !model && !endpoint,
} = {}) {
  if (!Array.isArray(rules) || rules.length < 2) return { order: [...(rules || [])], source: 'single' };
  const deterministic = lexicalRuleOrder(rules, { query });
  const byId = new Map(deterministic.map(r => [r.id, r]));
  const key = orderKey(deterministic, { query, actions });
  const entries = cache ? readCache(brainDir, now) : {};
  const hit = entries[key];
  if (hit && Array.isArray(hit.ids)) {
    const fromCache = [...hit.ids.map(id => byId.get(id)).filter(Boolean), ...deterministic.filter(r => !hit.ids.includes(r.id))];
    if (fromCache.length === deterministic.length) return { order: fromCache, source: 'cache', model: hit.model || null };
  }
  const useCooldown = Boolean(cache && cooldownOnUnavailable);
  if (useCooldown && entries[UNAVAILABLE_KEY]?.until > now) {
    return { order: deterministic, source: 'unavailable' };
  }

  let decision = null;
  let ask = requestDecision;
  try {
    if (!ask) {
      ask = await configuredDecision();
    }
    if (!ask) return { order: deterministic, source: 'unavailable' };
    const questions = buildRuleOrderQuestions(deterministic, { query, actions });
    const effectiveTimeoutMs = !requestDecision && !model && !endpoint
      ? Math.min(timeoutMs, DEFAULT_LIVE_TIMEOUT_MS)
      : timeoutMs;
    decision = await ask({ questions, timeoutMs: effectiveTimeoutMs, ...(model ? { model } : {}), ...(endpoint ? { endpoint } : {}) });
  } catch (error) {
    logger.debug?.('rule-order', `Jev order unavailable: ${error?.message || error}`);
    if (useCooldown && ask) {
      entries[UNAVAILABLE_KEY] = { at: now, until: now + UNAVAILABLE_COOLDOWN_MS };
      writeCache(brainDir, entries);
    }
    return { order: deterministic, source: 'unavailable' };
  }
  if (!decision || typeof decision.noul !== 'function') {
    if (useCooldown && ask) {
      entries[UNAVAILABLE_KEY] = { at: now, until: now + UNAVAILABLE_COOLDOWN_MS };
      writeCache(brainDir, entries);
    }
    return { order: deterministic, source: 'unavailable' };
  }
  if (useCooldown && entries[UNAVAILABLE_KEY]) delete entries[UNAVAILABLE_KEY];

  // One yes/no per rule: an applicable rule with a confident yes leads (R-34: Jev judges
  // every rule). Ties keep the deterministic order, so the remainder is always the complete
  // delivered set (R-31: nothing dropped, nothing hidden).
  const defs = buildRuleOrderQuestions(deterministic, { query, actions });
  const picked = [];
  for (const r of deterministic) {
    const conf = typeof decision.confidence === 'function' ? decision.confidence(r.id) : 1;
    if (defs[r.id] && decision.noul(r.id, false) && (conf ?? 1) >= minConfidence) picked.push(r);
  }
  if (!picked.length) return { order: deterministic, source: 'uncertain' };
  const ids = picked.map(r => r.id);
  const order = [...picked, ...deterministic.filter(r => !ids.includes(r.id))];
  if (cache) {
    entries[key] = { ids, at: now, model: decision.modelVersion || null };
    writeCache(brainDir, entries);
  }
  return { order, source: 'jev', model: decision.modelVersion || null, cost: decision.cost };
}

let cachedClient = null;
let clientChecked = false;

/** Load the Decision plugin's client through the plugin runtime; null when unavailable. */
async function configuredDecision() {
  if (clientChecked) return cachedClient;
  clientChecked = true;
  try {
    const client = await loadPluginModule('decision', 'client');
    cachedClient = options => client.requestDecision(options);
  } catch {
    cachedClient = null;
  }
  return cachedClient;
}

/** Test seam: forget the cached Decision client (used after configuration changes). */
export function resetRuleOrderClient() {
  cachedClient = null;
  clientChecked = false;
}
