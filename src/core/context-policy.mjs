import crypto from 'node:crypto';
import path from 'node:path';

export const RULE_CATEGORIES = new Set(['invariants', 'preferences', 'anti-patterns']);
export const CONTEXT_ACTIONS = new Set(['read', 'edit', 'test', 'build', 'publish', 'deploy', 'secrets', 'network', 'memory', 'skills', 'project']);
const ACTION_ALIASES = Object.freeze({ compose: 'edit', create: 'edit', plan: 'project' });
const PROJECT_SHARING_GRANT = Symbol('project sharing grant');
export const estimateTokens = text => Math.ceil(String(text || '').length / 4);

/**
 * What decides the text an agent is told. Bookkeeping (updated, last_accessed, decay, citations,
 * confidence) changes without the rule changing, and must not invalidate a short version (R-RB6).
 */
export const FINGERPRINT_FIELDS = Object.freeze(['body', 'category', 'content', 'expires_at', 'priority', 'project', 'slug', 'status', 'superseded_by', 'tags', 'title']);
const sha = value => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
/** Curation is local, explicit and invalidated by a change to what the rule says or where it applies. */
export const ruleFingerprint = node => sha(Object.fromEntries(FINGERPRINT_FIELDS
  .filter(key => node[key] !== undefined && node[key] !== null).map(key => [key, node[key]])));
/** The whole-node hash stored by releases before 3.52.14; still honoured while it matches. */
export const legacyRuleFingerprint = node => sha(
  Object.fromEntries(Object.entries(node).filter(([key]) => !key.startsWith('_') && key !== 'x_context_concise').sort(([a], [b]) => a.localeCompare(b))));
export const curationMatches = (entry, node) => Boolean(entry?.source_hash) &&
  (entry.source_hash === ruleFingerprint(node) || entry.source_hash === legacyRuleFingerprint(node));

export const ruleBody = node => String(node.body || node.content || '').trim();
export const originalRuleText = (node, heading = '##') => `${heading} ${node.title || node.slug} [${node.slug}]\n\n${ruleBody(node)}`;

export const conciseSourceHash = node => sha([ruleFingerprint(node), node.modality || 'descriptive', node.immutable === true]);

export function currentConciseReview(node) {
  const review = node.x_context_concise;
  if (!review || review.source_hash !== conciseSourceHash(node)) return null;
  if (review.verdict === 'rejected') return review;
  if (review.verdict === 'verified' && typeof review.directive === 'string' && review.directive.trim() &&
      !/(?:…|\.\.\.)\s*$/.test(review.directive)) return review;
  return null;
}

export function renderRule(node, heading = '##') {
  const review = currentConciseReview(node);
  return review?.verdict === 'verified' ? `[${node.slug}] ${review.directive.trim()}` : originalRuleText(node, heading);
}

export function curatedRules(nodes, now = Date.now()) {
  const policies = nodes.filter(n => n._layer !== 'global' && n.category === 'decisions' && n.status === 'active' &&
    !n.superseded_by && !(n.expires_at && Date.parse(n.expires_at) <= now) && n.tags?.includes('context:policy'));
  // Multiple policies are ambiguous, never pick a winner by order or relevance.
  if (policies.length !== 1) return nodes;
  let rules;
  try { rules = JSON.parse(policies[0].body || '').rules; } catch { return nodes; }
  if (!rules || typeof rules !== 'object' || Array.isArray(rules)) return nodes;
  return nodes.map(node => {
    const entry = rules[`${node._layer || 'project'}:${node.slug}`];
    if (!RULE_CATEGORIES.has(node.category) || !entry || !curationMatches(entry, node)) return node;
    if (entry.enabled === false && typeof entry.reason === 'string' && entry.reason.trim()) return { ...node, _contextExcluded: true };
    if (entry.enabled !== undefined && entry.enabled !== true) return node;
    if (
      !Array.isArray(entry.actions) || !entry.actions.length || entry.actions.some(a => a !== 'universal' && !CONTEXT_ACTIONS.has(a)) ||
      (entry.directive !== undefined && typeof entry.directive !== 'string')) return node;
    const tags = (node.tags || []).filter(t => !t.startsWith('context:action:') && t !== 'context:universal');
    return { ...node, [PROJECT_SHARING_GRANT]: entry.enabled === true,
      _contextTags: [...tags, ...entry.actions.map(a => a === 'universal' ? 'context:universal' : `context:action:${a}`)] };
  });
}

/** Absolute or immutable invariants are always delivered in the task capsule, never hidden behind a skill. */
export const isAlwaysInCapsuleInvariant = node =>
  node?.category === 'invariants' && (node.priority === 'absolute' || node.immutable === true);

/** The skills a rule is held for. A routed rule is delivered with its skill and never in a task capsule (R-RB10), except absolute/immutable invariants. */
export const ruleRoutes = node => (Array.isArray(node?.routes_to_skills)
  ? [...new Set(node.routes_to_skills.filter(id => typeof id === 'string' && id.trim()).map(id => id.trim().toLowerCase()))] : []);

/** A rule scoped to another project never reaches this repo's capsule. */
export function ruleAppliesToRepo(node, repo) {
  const r = String(repo).toLowerCase();
  if (node.project && String(node.project).toLowerCase() !== r) return false;
  return true;
}

const normLower = value => String(value ?? '').trim().toLowerCase();
const normStringList = value => (Array.isArray(value) ? value.map(normLower).filter(Boolean) : []);

/**
 * Conservative runtime-predicate filter for `applies_when` / `x_applies_when`.
 * Returns `false` ONLY when a known, verified runtime fact explicitly refutes the predicate.
 * Absent/unknown runtime facts always retain the rule conservatively.
 */
export function ruleMatchesRuntimeContext(node, runtimeContext = null) {
  const pred = node?.applies_when || node?.x_applies_when;
  if (!pred || typeof pred !== 'object' || Array.isArray(pred)) return true;
  if (!runtimeContext || typeof runtimeContext !== 'object') return true;

  const harnesses = normStringList(pred.harnesses);
  if (harnesses.length && typeof runtimeContext.harness === 'string' && runtimeContext.harness.trim()) {
    if (!harnesses.includes(normLower(runtimeContext.harness))) return false;
  }

  const nodes = normStringList(pred.nodes);
  if (nodes.length && typeof runtimeContext.node === 'string' && runtimeContext.node.trim()) {
    if (!nodes.includes(normLower(runtimeContext.node))) return false;
  }

  const environments = normStringList(pred.environments);
  if (environments.length && typeof runtimeContext.environment === 'string' && runtimeContext.environment.trim()) {
    if (!environments.includes(normLower(runtimeContext.environment))) return false;
  }

  if (Array.isArray(runtimeContext.activePlugins)) {
    const active = new Set(runtimeContext.activePlugins.map(normLower).filter(Boolean));
    const requiredAll = normStringList(pred.plugins_active);
    if (requiredAll.length && requiredAll.some(id => !active.has(id))) return false;
    const requiredAny = normStringList(pred.plugins_any);
    if (requiredAny.length && !requiredAny.some(id => active.has(id))) return false;
  }

  return true;
}

/** Apply repository ownership and sharing before interpreting action tags.
 * Unknown actions still activate every admitted restriction.
 */
export function selectRules(nodes, { actions = [], projectRoot = process.cwd(), globalScope = false, bootstrap = false, now = Date.now(), runtimeContext = null } = {}) {
  const repo = path.basename(projectRoot).toLowerCase();
  const applicable = nodes.filter(node => {
    if (!RULE_CATEGORIES.has(node.category) || node.status !== 'active' || node.superseded_by || node._contextExcluded) return false;
    if (/^\s*superseded\s*[:—–-]/i.test(String(node.title || ''))) return false;
    if (node.expires_at && Date.parse(node.expires_at) <= now) return false;
    if (!ruleAppliesToRepo(node, repo)) return false;
    if (ruleRoutes(node).length && !isAlwaysInCapsuleInvariant(node)) return false;
    if (!ruleMatchesRuntimeContext(node, runtimeContext)) return false;
    const sourceTags = Array.isArray(node.tags) ? node.tags : [];
    if (node._layer === 'global' && !globalScope && !node.project &&
        !node[PROJECT_SHARING_GRANT] && !(sourceTags.includes('context:universal') || sourceTags.includes('context:shared'))) return false;
    const tags = node._contextTags ?? sourceTags;
    if (tags.includes('context:universal')) return true;
    const triggers = tags.flatMap(t => {
      if (typeof t !== 'string') return [];
      if (t.startsWith('context:action:')) {
        const raw = t.slice(15);
        return [ACTION_ALIASES[raw] || raw];
      }
      if (t === 'context:edit' || t === 'context:read' || t === 'context:test') return [t.slice(8)];
      return [];
    });
    if (triggers.length && !bootstrap) {
      // Unknown actions conservatively activate every conditional restriction.
      return !actions.length || actions.some(action => !CONTEXT_ACTIONS.has(action)) ||
        triggers.some(trigger => !CONTEXT_ACTIONS.has(trigger) || actions.includes(trigger));
    }
    if (node.priority === 'absolute' || node.immutable === true) return true;
    if (bootstrap) return false;
    return true;
  });
  return applicable.filter(node => !applicable.some(other => other !== node && other.subject && other.subject === node.subject &&
    other.supersedes?.includes(node.slug))).sort((a, b) =>
    Number(b.priority === 'absolute') - Number(a.priority === 'absolute') || (b.importance || 3) - (a.importance || 3) || String(a.slug).localeCompare(String(b.slug)));
}

/** The live rules held for these skills in this repository, in capsule order. Action tags do not apply: the skill is the trigger. */
export function selectSkillRules(nodes, skills = [], { projectRoot = process.cwd(), now = Date.now() } = {}) {
  const repo = path.basename(projectRoot).toLowerCase();
  const wanted = new Set(skills.map(id => String(id).trim().toLowerCase()).filter(Boolean));
  return nodes.filter(node => RULE_CATEGORIES.has(node.category) && !isAlwaysInCapsuleInvariant(node) &&
    node.status === 'active' && !node.superseded_by && !node._contextExcluded &&
    !(node.expires_at && Date.parse(node.expires_at) <= now) && ruleAppliesToRepo(node, repo) && ruleRoutes(node).some(id => wanted.has(id)))
    .sort((a, b) => Number(b.priority === 'absolute') - Number(a.priority === 'absolute') || (b.importance || 3) - (a.importance || 3) || String(a.slug).localeCompare(String(b.slug)));
}

/** Per skill: how many rules it holds here and a hash of exactly what an agent would be told. The gate compares this hash with what a session received. */
export function routedRuleIndex(nodes, options = {}) {
  const skills = [...new Set(nodes.flatMap(node => (RULE_CATEGORIES.has(node.category) && !isAlwaysInCapsuleInvariant(node) ? ruleRoutes(node) : [])))].sort();
  const index = {};
  for (const skill of skills) {
    const rules = selectSkillRules(nodes, [skill], options);
    if (!rules.length) continue;
    const text = rules.map(node => renderRule(node));
    index[skill] = { count: rules.length, tokens: estimateTokens(text.join('\n\n')),
      hash: sha(rules.map((node, i) => [node.slug, text[i]]).sort()).slice(0, 16) };
  }
  return index;
}

/** Pack whole contributions; required text is never truncated. Overflow blocks action. */
export function assembleContext(contributions, { total = 4000, allowRequiredOverflow = false, includeSections = false } = {}) {
  if (!Number.isFinite(total) || total < 1) throw new Error('Context total must be a positive finite token estimate');
  const seen = new Set();
  contributions = contributions.filter(item => {
    const identity = JSON.stringify([item.id, Boolean(item.required), item.text]);
    if (seen.has(identity)) return false;
    seen.add(identity); return true;
  });
  const required = contributions.filter(c => c.required && c.text);
  const selected = [...required];
  const excluded = [];
  const render = list => list.map(c => c.text.trim()).filter(Boolean).join('\n\n---\n\n');
  const requiredTokens = estimateTokens(render(required));
  for (const item of contributions.filter(c => !c.required && c.text)) {
    if (item.retain || estimateTokens(render([...selected, item])) <= total) selected.push(item);
    else excluded.push(item.id);
  }
  const isEvidence = item => item.taskEvidence && !item.required;
  const evidence = selected.filter(isEvidence);
  const isAttention = item => item.attention && !item.required && !isEvidence(item);
  const ordered = [...selected.filter(isAttention), ...selected.filter(item => !isEvidence(item) && !isAttention(item)), ...evidence];
  const context = render(ordered);
  const evidenceText = render(evidence);
  const totalTokens = estimateTokens(context);
  return { context, ...(evidenceText && { evidenceStart: context.length - evidenceText.length }),
    ...(includeSections && { sections: { required, supporting: render(ordered.filter(item => !item.required)) } }),
    ready: allowRequiredOverflow || requiredTokens <= total, stats: {
    token_measurement: 'estimated_chars_divided_by_four', total_tokens: totalTokens,
    budget_used: totalTokens, budget_remaining: Math.max(0, total - totalTokens),
    required_tokens: requiredTokens, overflow_tokens: Math.max(0, requiredTokens - total),
    required_ids: required.map(c => c.id), excluded_ids: excluded,
    contributions: ordered.map(c => ({ id: c.id, required: Boolean(c.required), chars: c.text.length, estimated_tokens: estimateTokens(c.text) })),
    version: crypto.createHash('sha256').update(JSON.stringify({ total, contributions })).digest('hex'),
  } };
}
