import path from 'node:path';
import crypto from 'node:crypto';
import { parseFrontmatter, serializeDocument } from '@gregiteen/ssss-cli/frontmatter';
import { PluginStateStore } from './ssss-store.mjs';

/**
 * Validates a decision_questions frontmatter payload.
 * Checks required fields, type marker, question criteria shapes, gate thresholds, and owner.
 */
export function validateQuestionSet(obj) {
  if (!obj || typeof obj !== 'object') {
    return { ok: false, error: 'Question set must be an object' };
  }

  const required = ['type', 'id', 'questions', 'gates', 'fallback', 'owner'];
  for (const field of required) {
    if (obj[field] === undefined || obj[field] === null) {
      return { ok: false, error: `Missing required field: ${field}` };
    }
  }

  if (obj.type !== 'decision_questions') {
    return { ok: false, error: `Invalid type "${obj.type}", expected "decision_questions"` };
  }

  if (typeof obj.id !== 'string' || !obj.id.match(/^[a-z0-9_-]+$/)) {
    return { ok: false, error: 'id must be a lowercase alphanumeric string (a-z, 0-9, underscore, hyphen)' };
  }

  if (typeof obj.questions !== 'object' || Array.isArray(obj.questions) || Object.keys(obj.questions).length === 0) {
    return { ok: false, error: 'questions must be a non-empty map of question definitions' };
  }

  // Validate each question's shape
  for (const [qKey, qDef] of Object.entries(obj.questions)) {
    if (!qDef || typeof qDef !== 'object') {
      return { ok: false, error: `Question "${qKey}" must be an object with type and criteria` };
    }
    if (!qDef.type || !['choice', 'noul', 'score'].includes(qDef.type)) {
      return { ok: false, error: `Question "${qKey}" type must be one of: choice, noul, score` };
    }
    if (!qDef.criteria || typeof qDef.criteria !== 'string') {
      return { ok: false, error: `Question "${qDef.type}" "${qKey}" requires a criteria string` };
    }
    // choice requires options array
    if (qDef.type === 'choice') {
      if (!Array.isArray(qDef.options) || qDef.options.length < 2 || qDef.options.some(option => typeof option !== 'string' || !option.trim()) || new Set(qDef.options).size !== qDef.options.length) {
        return { ok: false, error: `Question "${qKey}" of type choice requires options array with at least 2 distinct non-empty strings` };
      }
    }
  }

  if (typeof obj.gates !== 'object' || Array.isArray(obj.gates)) {
    return { ok: false, error: 'gates must be a map of outcome -> threshold (0-1)' };
  }

  // Validate gate thresholds are sane numbers
  for (const [gKey, threshold] of Object.entries(obj.gates)) {
    if (!Number.isFinite(threshold) || threshold < 0 || threshold > 1) {
      return { ok: false, error: `Gate "${gKey}" threshold must be a number between 0 and 1` };
    }
  }

  if (typeof obj.fallback !== 'string') {
    return { ok: false, error: 'fallback must be a string' };
  }

  if (typeof obj.owner !== 'string') {
    return { ok: false, error: 'owner must be a string (plugin or app id)' };
  }

  // Optional fields
  if (obj.record_state !== undefined && typeof obj.record_state !== 'boolean') {
    return { ok: false, error: 'record_state must be a boolean if provided' };
  }

  if (obj.questions_sha256 !== undefined && typeof obj.questions_sha256 !== 'string') {
    return { ok: false, error: 'questions_sha256 must be a string if provided' };
  }

  return { ok: true };
}

/**
 * Serializes question set to SSSS Markdown with YAML frontmatter
 */
export function serializeQuestionSet(data, body = '') {
  const validation = validateQuestionSet(data);
  if (!validation.ok) throw new Error(validation.error);

  return `${serializeDocument(data, body ? `\n\n${body.trim()}` : '')}\n`;
}

/**
 * Parses SSSS Markdown document containing YAML frontmatter.
 * Returns { ok, data, body } or { ok: false, error }.
 */
export function parseQuestionSet(content) {
  const match = typeof content === 'string' && content.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n([\s\S]*))?$/);
  if (!match) return { ok: false, error: 'Invalid SSSS markdown document format' };

  const body = (match[2] || '').trim();
  let data;
  try { data = parseFrontmatter(match[1].replace(/\r\n/g, '\n'), { strict: true }); }
  catch (error) { return { ok: false, error: `Invalid SSSS frontmatter: ${error.message}` }; }

  const validation = validateQuestionSet(data);
  if (!validation.ok) return validation;

  return { ok: true, data, body };
}

/**
 * Records an immutable decision_made audit event in the events log.
 * Uses the SSSS vault's .events/ directory for operation-path compatibility.
 */
export function recordDecisionEvent(vaultDir, eventData) {
  const eventsDir = path.join(vaultDir, '.events');
  const eventFile = path.join(eventsDir, 'decisions.jsonl');

  const record = {
    ...eventData,
    type: 'decision_made',
    event_id: crypto.randomUUID(),
    timestamp: new Date().toISOString(),
  };

  // Validate required fields per registry extension contract
  const required = ['decision_id', 'model', 'act'];
  for (const field of required) {
    if (record[field] === undefined || record[field] === null) {
      throw new Error(`decision_made event requires field: ${field}`);
    }
  }

  new PluginStateStore(path.resolve(eventFile), 'decision').append(record, { idempotencyKey: record.event_id });
  return record;
}

/**
 * Reads decision_made event records from the vault's event log.
 * Optionally filter by decision_id (set id) or since (ISO timestamp).
 */
export function readDecisionEvents(vaultDir, options = {}) {
  const { set, since, limit = 100 } = options;
  const eventFile = path.join(vaultDir, '.events', 'decisions.jsonl');
  const rows = new PluginStateStore(path.resolve(eventFile), 'decision').read([]);
  if (!Array.isArray(rows)) throw new Error('Invalid decision event ledger');
  const events = [];

  for (const ev of rows) {
      if (set && ev.decision_id !== set) continue;
      if (since && new Date(ev.timestamp) < new Date(since)) continue;
      events.push(ev);
      if (events.length >= limit) break;
  }

  return events;
}

/**
 * Compute SHA-256 hash of the (sorted) state object.
 * Used to record what state produced a decision without raw content by default.
 */
export function hashState(state) {
  const sorted = JSON.stringify(state, (_, value) => value && typeof value === 'object' && !Array.isArray(value)
    ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]])) : value);
  return crypto.createHash('sha256').update(sorted, 'utf8').digest('hex');
}

/**
 * The ledger row for a decision the provider answered. `model` and
 * `endpoint_used` come from the actual response and request, which is what the
 * host connection report relies on as the connected receipt.
 */
export function providerDecisionEvent(set, state, decision, gated) {
  return {
    decision_id: set ? set.id : 'inline', model: decision.modelVersion, act: gated.act, cost_usd: decision.cost,
    latency_ms: decision.latencyMs, input_tokens: decision.inputTokens, endpoint_used: decision.endpointUsed,
    state_hash: hashState(state), evaluations: gated.evaluations,
  };
}

/** The ledger row written only after the provider request failed and the set's fallback applied. */
export function fallbackDecisionEvent(set, state, evaluations) {
  return {
    decision_id: set.id, model: 'deterministic-fallback', act: false, fallback: set.fallback, cost_usd: 0, latency_ms: 0,
    input_tokens: 0, endpoint_used: 'fallback', state_hash: hashState(state), evaluations,
  };
}
