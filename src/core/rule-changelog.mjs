/**
 * Cross-brain Rule Enshrinement Changelogs.
 * Correlates SSSS mutation events across rule folders and `decisions/context-policy.md`
 * with each rule's lifecycle stage, rationale, concise token savings, and codified savings.
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  RULE_CATEGORIES,
  currentConciseReview,
  estimateTokens,
  originalRuleText,
  renderRule,
  ruleRoutes,
} from './context-policy.mjs';
import { getNodes } from './vault-cache.mjs';

export const ENSHRINEMENT_STAGES = Object.freeze([
  'candidate',
  'universal',
  'scoped',
  'codified',
  'retired',
]);

const RULE_EVENT_SUBJECT_RE = /^(?:invariants|preferences|anti-patterns)\/([^/]+)\.md$/;
const POLICY_SUBJECT = 'decisions/context-policy.md';

export function classifyEnshrinementStage(node) {
  if (!node || typeof node !== 'object') return 'retired';
  if (node.status === 'draft' || node.x_rule_revision_of) return 'candidate';
  if (node.status !== 'active' || node.superseded_by) {
    if (node.x_written_into_skill || node.x_enforced_by_gate) return 'codified';
    return 'retired';
  }
  const tags = Array.isArray(node.tags) ? node.tags : [];
  const hasPredicate = Boolean(
    (node.applies_when && typeof node.applies_when === 'object') ||
    (node.x_applies_when && typeof node.x_applies_when === 'object'),
  );
  if (
    ruleRoutes(node).length ||
    node.project ||
    hasPredicate ||
    tags.some(t => typeof t === 'string' && t.startsWith('context:action:'))
  ) {
    return 'scoped';
  }
  return 'universal';
}

export function parseSinceDuration(value, now = Date.now()) {
  if (value === undefined || value === null || value === '') return null;
  const raw = String(value).trim();
  const rel = /^(\d+)([smhdw])$/i.exec(raw);
  if (rel) {
    const amount = Number(rel[1]);
    const unit = rel[2].toLowerCase();
    const mult = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000, w: 604_800_000 }[unit];
    return now - amount * mult;
  }
  const parsed = Date.parse(raw);
  if (!Number.isFinite(parsed)) throw new Error(`Invalid --since value: "${raw}". Use ISO date or relative duration (e.g. 24h, 7d, 4w).`);
  return parsed;
}

function rationaleForNode(node) {
  if (!node) return null;
  if (node.x_written_into_skill) return `written into skill:${node.x_written_into_skill}`;
  if (node.x_enforced_by_gate) return `enforced by gate:${node.x_enforced_by_gate}`;
  if (node.x_moved_to) return `moved to brain:${node.x_moved_to}`;
  if (node.x_was_rule) return `converted from rule:${node.x_was_rule}`;
  if (node.superseded_by) return `superseded by ${node.superseded_by}`;
  if (node.x_archived_reason) return String(node.x_archived_reason);
  if (node.x_rule_revision_of) return `revision candidate for ${node.x_rule_revision_of}`;
  return null;
}

function tokenMetricsForNode(node, stage) {
  if (!node) {
    return {
      concise_verified: false,
      original_tokens: 0,
      current_tokens: 0,
      saved_tokens: 0,
    };
  }
  const original = estimateTokens(originalRuleText(node));
  const review = currentConciseReview(node);
  const conciseVerified = review?.verdict === 'verified';
  if (stage === 'codified' || stage === 'retired') {
    return {
      concise_verified: conciseVerified,
      original_tokens: original,
      current_tokens: 0,
      saved_tokens: original,
    };
  }
  const current = estimateTokens(renderRule(node));
  return {
    concise_verified: conciseVerified,
    original_tokens: original,
    current_tokens: current,
    saved_tokens: Math.max(0, original - current),
  };
}

function shortHash(value) {
  return String(value || '').replace(/^sha256:/, '').slice(0, 12);
}

/**
 * Build a cross-brain enshrinement changelog and token-savings ledger.
 * @param {{ brains: Array<{ layer: string, brainDir: string }>, sinceMs?: number|null, stageFilter?: string|null, limit?: number }} options
 */
export function buildRuleChangelog({
  brains = [],
  sinceMs = null,
  stageFilter = null,
  limit = 50,
} = {}) {
  if (stageFilter && !ENSHRINEMENT_STAGES.includes(stageFilter)) {
    throw new Error(`Invalid --stage value: "${stageFilter}". Expected one of: ${ENSHRINEMENT_STAGES.join(', ')}`);
  }
  const safeLimit = Number.isInteger(limit) && limit > 0 ? Math.min(limit, 500) : 50;

  const stageCounts = {
    candidate: 0,
    universal: 0,
    scoped: 0,
    codified: 0,
    retired: 0,
  };
  let activeOriginalTokens = 0;
  let activeCurrentTokens = 0;
  let conciseSavedTokens = 0;
  let conciseVerifiedCount = 0;
  let codifiedSavedTokens = 0;
  let retiredSavedTokens = 0;

  const events = [];

  for (const brain of brains) {
    if (!brain?.brainDir) continue;
    const vaultDir = path.join(brain.brainDir, 'memory-vault');
    if (!fs.existsSync(vaultDir)) continue;
    const layer = brain.layer || 'project';

    const nodes = getNodes(vaultDir);
    const bySlug = new Map();
    for (const node of nodes) {
      if (!RULE_CATEGORIES.has(node.category)) continue;
      bySlug.set(node.slug, node);
      const stage = classifyEnshrinementStage(node);
      stageCounts[stage] += 1;
      const metrics = tokenMetricsForNode(node, stage);
      if (stage === 'universal' || stage === 'scoped') {
        activeOriginalTokens += metrics.original_tokens;
        activeCurrentTokens += metrics.current_tokens;
        if (metrics.concise_verified) {
          conciseVerifiedCount += 1;
          conciseSavedTokens += metrics.saved_tokens;
        }
      } else if (stage === 'codified') {
        codifiedSavedTokens += metrics.original_tokens;
      } else if (stage === 'retired') {
        retiredSavedTokens += metrics.original_tokens;
      }
    }

    const eventsDir = path.join(vaultDir, '.events');
    if (!fs.existsSync(eventsDir)) continue;
    const files = fs.readdirSync(eventsDir).filter(f => f.endsWith('.jsonl')).sort();
    for (const file of files) {
      let text = '';
      try { text = fs.readFileSync(path.join(eventsDir, file), 'utf8'); } catch { continue; }
      for (const line of text.split('\n')) {
        if (!line || !line.includes('ssss.mutation')) continue;
        let record;
        try { record = JSON.parse(line); } catch { continue; }
        if (record.event_type !== 'ssss.mutation') continue;
        const subject = String(record.subject || '').replace(/\\/g, '/');
        const ruleMatch = RULE_EVENT_SUBJECT_RE.exec(subject);
        const isPolicy = subject === POLICY_SUBJECT;
        if (!ruleMatch && !isPolicy) continue;

        const atMs = Date.parse(record.timestamp || '');
        if (sinceMs !== null && (!Number.isFinite(atMs) || atMs < sinceMs)) continue;

        const slug = ruleMatch ? ruleMatch[1] : 'context-policy';
        const node = ruleMatch ? (bySlug.get(slug) || null) : null;
        const stage = isPolicy ? 'scoped' : classifyEnshrinementStage(node);
        if (stageFilter && stage !== stageFilter) continue;

        const metrics = isPolicy
          ? { concise_verified: false, original_tokens: 0, current_tokens: 0, saved_tokens: 0 }
          : tokenMetricsForNode(node, stage);
        const rationale = isPolicy ? 'workspace context-policy updated' : rationaleForNode(node);

        events.push({
          at: record.timestamp || null,
          layer,
          action: record.action || null,
          slug,
          subject,
          stage,
          rationale,
          before: shortHash(record.before_hash),
          after: shortHash(record.after_hash),
          event_id: record.event_id || null,
          concise_verified: metrics.concise_verified,
          original_tokens: metrics.original_tokens,
          current_tokens: metrics.current_tokens,
          saved_tokens: metrics.saved_tokens,
        });
      }
    }
  }

  events.sort((a, b) => String(b.at || '').localeCompare(String(a.at || '')));
  const sliced = events.slice(0, safeLimit);

  return {
    total_events: events.length,
    returned: sliced.length,
    stage_filter: stageFilter || null,
    since: sinceMs !== null ? new Date(sinceMs).toISOString() : null,
    summary: {
      stage_counts: stageCounts,
      active_original_tokens: activeOriginalTokens,
      active_current_tokens: activeCurrentTokens,
      concise_verified_rules: conciseVerifiedCount,
      concise_saved_tokens: conciseSavedTokens,
      codified_saved_tokens: codifiedSavedTokens,
      retired_saved_tokens: retiredSavedTokens,
    },
    events: sliced,
  };
}
