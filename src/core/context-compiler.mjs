/** Local task capsules: explicit required rules, ranked supporting knowledge, complete-render accounting. */

import path from 'node:path';
import { getNodes } from './vault-cache.mjs';
import { recordAccess } from './access-ledger.mjs';
import { brainDir as globalBrainDir } from './local-config.mjs';
import crypto from 'node:crypto';
import { selectRules, selectSkillRules, assembleContext, curatedRules, ruleFingerprint, RULE_CATEGORIES, renderRule, currentConciseReview, conciseSourceHash, ruleBody } from './context-policy.mjs';
import { generationOf } from './rule-source.mjs';
import { retrieveTaskKnowledge, summarizeRetrieval } from './task-context.mjs';
import { orderRules } from './rule-order.mjs';
import { inferMemoryLayer, memoryLayerRoutingWeight } from './memory-layers.mjs';
import { taskSkillLayers } from './task-skills.mjs';
import { collectEmergencyAttention } from './operational-attention.mjs';
import { retrievePluginAttention } from './local-attention.mjs';
import { effectiveLessonAttention } from './lesson-attention.mjs';
import { presentAttention } from './present-attention.mjs';

// ─── Token Budget Defaults ──────────────────────────────────────────────────

const DEFAULT_BUDGET = { total: 4000 };

export const CONTEXT_PROFILES = Object.freeze(['full', 'delta', 'focused', 'mesh-worker', 'audit']);

export function resolveContextProfile(profileName = 'full', options = {}) {
  const profile = String(profileName || 'full').trim().toLowerCase();
  if (!CONTEXT_PROFILES.includes(profile)) {
    throw new Error(`Unknown context profile "${profileName}". Expected one of: ${CONTEXT_PROFILES.join(', ')}`);
  }
  const baseActions = Array.isArray(options.actions) ? options.actions : [];
  const baseBudget = { ...DEFAULT_BUDGET, ...(options.budget || {}) };
  const baseKnowledge = { ...(options.knowledgeOptions || {}) };
  if (profile === 'focused') {
    return {
      profile,
      actions: baseActions,
      budget: options.budget?.total ? baseBudget : { ...baseBudget, total: Math.min(baseBudget.total, 3200) },
      knowledgeOptions: { ...baseKnowledge, limit: baseKnowledge.limit ?? 1 },
      includeLocalAttention: options.includeLocalAttention ?? false,
      includeInstructionDelivery: Boolean(options.includeInstructionDelivery),
    };
  }
  if (profile === 'mesh-worker') {
    return {
      profile,
      actions: baseActions,
      budget: baseBudget,
      knowledgeOptions: baseKnowledge,
      includeLocalAttention: false,
      includeInstructionDelivery: Boolean(options.includeInstructionDelivery),
    };
  }
  if (profile === 'audit') {
    return {
      profile,
      actions: baseActions.length ? baseActions : ['read'],
      budget: baseBudget,
      knowledgeOptions: baseKnowledge,
      includeLocalAttention: false,
      includeInstructionDelivery: Boolean(options.includeInstructionDelivery),
    };
  }
  if (profile === 'delta') {
    return {
      profile,
      actions: baseActions,
      budget: baseBudget,
      knowledgeOptions: baseKnowledge,
      includeLocalAttention: options.includeLocalAttention ?? false,
      includeInstructionDelivery: true,
    };
  }
  return {
    profile: 'full',
    actions: baseActions,
    budget: baseBudget,
    knowledgeOptions: baseKnowledge,
    includeLocalAttention: options.includeLocalAttention ?? false,
    includeInstructionDelivery: Boolean(options.includeInstructionDelivery),
  };
}

// Rough token estimation: ~4 chars per token (conservative)
const CHARS_PER_TOKEN = 4;

function estimateTokens(text) {
  if (!text) return 0;
  return Math.ceil(text.length / CHARS_PER_TOKEN);
}

// ─── Temporal Scoring ───────────────────────────────────────────────────────

/**
 * Compute temporal relevance boost for a vault node.
 * Same formula as search.mjs but extracted for reuse.
 */
function temporalScore(node) {
  if (!node) return 1.0;
  const now = Date.now();

  // Recency: exponential decay
  let recency = 1.0;
  const lastAccessed = node.last_accessed || node.updated || node.created;
  if (lastAccessed) {
    const ageMs = now - new Date(lastAccessed).getTime();
    const halfLifeDays = node.decay?.half_life_days || 7;
    const halfLifeMs = halfLifeDays * 24 * 60 * 60 * 1000;
    recency = Math.pow(0.5, ageMs / halfLifeMs);
    recency = Math.max(recency, 0.05);
  }

  // Confidence
  const confidence = typeof node.confidence === 'number' ? node.confidence : 1.0;
  const confidenceWeight = 0.5 + (confidence * 0.5);

  // Frequency
  const accessCount = node.decay?.access_count ?? 0;
  const frequencySignal = 1.0 + (Math.log10(accessCount + 1) * 0.2);

  // Importance
  const importance = typeof node.importance === 'number' ? node.importance : 3;
  const importanceBoost = 0.8 + ((importance - 1) * 0.1);

  // Priority
  const priorityBoost = node.priority === 'absolute' ? 1.3 : 1.0;

  // Layer
  const layer = inferMemoryLayer(node);
  const layerWeight = memoryLayerRoutingWeight(layer);

  const momentumBoost = node._momentum ? 1.25 : 1.0;
  return recency * confidenceWeight * frequencySignal * importanceBoost * priorityBoost * layerWeight * momentumBoost;
}

export async function compileContext({
  query = '', vaultDir, derivedDir, budget = {}, consumer = 'api',
  momentumSlugs = [], actions = [], projectRoot = process.cwd(), semantic = true,
  nodes, contributions = [], versionInputs = '', includeKnowledge = true, indexScopes,
  knowledgeOptions = {}, skillSelection, routedSkills = [], globalScope = false, includeInstructionDelivery = false,
  includeLocalAttention = false, attentionProvider = retrievePluginAttention,
  lessonAttentionProvider = effectiveLessonAttention, presentProvider = presentAttention,
  profile = 'full',
  runtimeContext = null,
  retainedDelivery = null,
  deliverySession = 'cli',
  deliveryGeneration = '1',
  // Whether automatic Lesson Review is running for this session's brain: 'running' | 'paused' | 'held'.
  // Rendered as a one-line status so an agent knows the review happens and can `flag` problems.
  lessonReview = null,
  // The `project-manager summary --json` brief: project name/state, one-line doc summaries,
  // tasks.next and the docs folder. Rendered as `## Project` (supporting, never a rule).
  project = null,
  // Metaharness on/off for this repository, read the same way the gate reads it.
  metaharness = null,
} = {}) {
  const startTime = Date.now();
  const resolvedProfile = resolveContextProfile(profile, { actions, budget, knowledgeOptions, includeLocalAttention, includeInstructionDelivery });
  actions = resolvedProfile.actions;
  const b = resolvedProfile.budget;
  knowledgeOptions = resolvedProfile.knowledgeOptions;
  includeLocalAttention = resolvedProfile.includeLocalAttention;
  includeInstructionDelivery = resolvedProfile.includeInstructionDelivery;
  const allNodes = (nodes || getNodes(vaultDir)).map(n => ({ ...n }));
  const curated = curatedRules(allNodes);
  const general = selectRules(curated, { actions, projectRoot, globalScope, runtimeContext });
  const logicalSkills = skillSelection?.skills || [];
  const skills = taskSkillLayers(logicalSkills);
  const activated = new Set([...logicalSkills.map(skill => skill.skillId), ...routedSkills]);
  if (skillSelection?.installedMain) activated.add('total-recall');
  const held = selectSkillRules(curated, [...activated], { projectRoot });
  // R-31/R-34: the full set is always delivered; the order is Jev's verdict when the configured
  // Decision model is confident, and task-term overlap otherwise (uncertain ⇒ load).
  const selected = [...general, ...held];
  const ordered = await orderRules(selected.map(node => ({
    id: `${node._layer || 'project'}:${node.slug}`,
    title: node.title || '',
    text: ruleBody(node),
  })), { query, actions });
  const byId = new Map(selected.map(node => [`${node._layer || 'project'}:${node.slug}`, node]));
  const rules = ordered.order.map(item => byId.get(item.id)).filter(Boolean);
  const required = rules.map(n => ({ id: `${n._layer || 'project'}:${n.slug}`, required: true,
    text: renderRule(n) }));
  // Under pressure retain one sourced passage and leave the rest available via recall.
  // Never trim rules, skill text, project state or live operational attention.
  const underPressure = estimateTokens(required.map(rule => rule.text).join('\n\n---\n\n')) >= b.total;
  const knowledge = includeKnowledge ? await retrieveTaskKnowledge({ query, nodes: allNodes, derivedDir, indexScopes,
    ...(underPressure ? { limit: 1 } : {}),
    projectRoot, actions, semantic, ...knowledgeOptions }) : { contributions: [], summary: { mode: 'disabled', selected: 0 }, queryVector: null };

  // CLI Semantic Index recommendations: top task-matched runnable CLI verbs
  let cliVerbContribution = null;
  if (includeKnowledge && query && String(query).trim()) {
    try {
      const { queryCliSemanticIndex } = await import('./cli-semantic-index.mjs');
      let guidance;
      const matchedVerbs = await queryCliSemanticIndex(query, {
        onClarification: question => { guidance = question; },
        onUnavailable: ({ name, state }) => { guidance = `${name} is ${state}.`; },
        derivedDir,
        projectRoot,
        limit: 3,
        minScore: 0.25,
        actionableOnly: true,
        queryEmbedding: knowledge.queryVector,
      });
      if (guidance) {
        cliVerbContribution = { id: 'cli:guidance', required: false, text: '### CLI guidance\n' + guidance };
        knowledge.summary.commandReferences = { count: 0, mode: 'guidance' };
      } else if (matchedVerbs.length > 0) {
        const verbLines = matchedVerbs.map(verb => {
          const description = String(verb.description || '').replace(/\s+/g, ' ').trim();
          const brief = description.length <= 120 ? description : description.slice(0, 120).replace(/\s+\S*$/, '…');
          return `- \`${verb.verb}\`${brief ? ` — ${brief}` : ''}`;
        });
        const mode = matchedVerbs.some(verb => Number.isFinite(verb.vectorScore)) ? 'hybrid' : 'lexical';
        cliVerbContribution = {
          id: 'cli:recommended-verbs',
          required: false,
          text: `### Recommended task commands (${mode})\n${verbLines.join('\n')}\nUse command help for current arguments.`,
        };
        knowledge.summary.commandReferences = { count: matchedVerbs.length, mode };
      }
    } catch {
      /* non-fatal */
    }
  }

  const cliContributions = cliVerbContribution ? [cliVerbContribution] : [];
  const evidence = knowledge.summary.selected
    ? knowledge.contributions.map(item => ({ ...item, taskEvidence: true }))
    : knowledge.contributions;
  const supporting = [...evidence, ...cliContributions];
  // Read the selected brain on every delivery. Alert data never participates in
  // rule revisions, tracked entry files, or memory/CLI index invalidation.
  // The caller has resolved enabled brain scopes; never consult unrelated brains.
  const alertScopes = indexScopes ?? (derivedDir ? [{ derivedDir, layer: globalScope ? 'global' : 'project' }] : []);
  const liveAlerts = collectEmergencyAttention(alertScopes);
  // Explicit local CLI opt-in only. HTTP and global-only callers cannot inherit
  // access to a private owner projection from a generic memory grant.
  const localAttention = includeLocalAttention && !globalScope && indexScopes?.some(scope => scope.layer === 'project')
    ? [...await attentionProvider({ projectRoot, actions })] : [];
  // Only project-scoped local CLI requests may consume this owner snapshot.
  // Treat it as attention so preflight detects changes without revising policy.
  if (consumer === 'cli' && includeLocalAttention && includeKnowledge && !globalScope &&
      !runtimeContext?.node && indexScopes?.some(scope => scope.layer === 'project')) {
    localAttention.push(...presentProvider(query));
  }
  const lessonAttention = includeLocalAttention && !globalScope && indexScopes?.some(scope => scope.layer === 'project')
    ? await lessonAttentionProvider(rules, indexScopes) : [];
  const instructions = skills.map(({ skillId, scope, source, content }) => ({
    id: `skill:${scope}:${skillId}`, required: true,
    text: `## Skill: ${skillId} (${scope}, revision ${source.revision})\n\n${content}`,
  }));
  if (skillSelection?.installedMain) {
    instructions.unshift({ id: 'skill:installed:total-recall', required: true,
      text: `## Skill: total-recall (installed)\n\n${skillSelection.installedMain}` });
  }
  if (skillSelection?.status === 'unavailable') {
    supporting.push({ id: 'skill-manager:unavailable', text: `Skill Manager could not resolve task skills. ${skillSelection.detail}` });
  }
  // The project the agent is landing in: name/state, the five documents in one line each and
  // what comes next. The docs-first gate reads this brief instead of asking for a file read.
  let projectBrief;
  if (project?.ok) {
    const docLines = Object.entries(project.docs || {}).map(([kind, doc]) =>
      `- ${kind}: ${doc.present ? (doc.line || 'present') : 'missing'}${doc.digest ? ` [${doc.digest}]` : ''}`);
    supporting.push({
      id: 'project:summary', retain: true,
      text: `## Project: ${project.repo}/${project.project} — ${project.state}`
        + `${project.statusReason ? ` (${project.statusReason})` : ''}\n`
        + `Docs: ${project.docsFolder}\n`
        + (docLines.length ? `${docLines.join('\n')}\n` : '')
        + (project.tasks?.next ? `Next: ${project.tasks.next}\n` : '')
        + `Read a document only when you need more than its one-line summary; update the summary when you rewrite the document.`,
    });
    projectBrief = supporting.at(-1).text;
  }
  if (metaharness) {
    const state = ['enabled', 'paused', 'inactive'].includes(metaharness.state) ? metaharness.state : 'unknown';
    supporting.push({
      id: 'metaharness:status', retain: true,
      text: '## Metaharness: ' + state + ' — ' + (state !== 'enabled'
        ? 'dispatch is disabled or unverified; work directly with Total Recall and the owning plugins (project-manager log, code-quality run, git, mesh).'
        : 'submit project jobs via total-recall project-manager run. Assigned workers execute directly.'),
    });
  }
  // A one-line status of the background review and how to use it, so the agent knows a review
  // is running and can flag a problem without leaving the repository.
  if (lessonReview) {
    const metaharnessPaused = metaharness?.state === 'paused';
    const state = lessonReview.state === 'paused'
      ? 'paused'
      : metaharnessPaused
        ? 'inactive (Metaharness paused)'
        : lessonReview.state === 'held'
          ? `held until ${lessonReview.heldUntil}`
          : 'running';
    supporting.push({
      id: 'lesson-review:status',
      retain: true,
      text: `## Lesson Review: ${state} — ` + (
        state === 'paused' || metaharnessPaused
          ? 'Automatic review is not running; fix problems you find directly in the owning repository and verify them yourself (flags may still be recorded with `total-recall flag`).'
          : 'Flag problems with `total-recall flag "<problem and evidence>" [--fix "<suggested fix>"]` from this repository checkout; it records the checkout path and queues the fix.'
      ),
    });
  }
  // Selected task evidence has its own retrieval budget. Keep it when rules grow.
  // Keep the startup skill ahead of long rule lists, including in paged acknowledgments.
  const startup = instructions.filter(item => item.id.endsWith(':total-recall'));
  const specialists = instructions.filter(item => !item.id.endsWith(':total-recall'));
  const result = assembleContext([...startup, ...required, ...specialists, ...supporting.map(item => ({ ...item, retain: true })), ...liveAlerts, ...localAttention, ...lessonAttention, ...contributions], {
    total: b.total, allowRequiredOverflow: true, includeSections: includeInstructionDelivery,
  });
  if (includeInstructionDelivery) {
    const sourceHashes = new Map(rules.map(node => [`${node._layer || 'project'}:${node.slug}`, conciseSourceHash(node)]));
    result.instructionDelivery = {
      scope: JSON.stringify([path.resolve(projectRoot), globalScope]),
      instructions: result.sections.required.filter(({ text }) => text.trim()).map(({ id, text }) => ({
        id,
        text: text.trim(),
        revision: crypto.createHash('sha256').update(JSON.stringify([id, text.trim(), sourceHashes.get(id)])).digest('hex'),
      })),
      supporting: result.sections.supporting,
      projectBriefDelivered: Boolean(projectBrief && result.sections.supporting.includes(projectBrief)),
    };
    if (resolvedProfile.profile === 'delta') {
      const planned = planInstructionDelivery(result.instructionDelivery, {
        session: deliverySession,
        generation: deliveryGeneration,
        retained: retainedDelivery || null,
      });
      const retainedCount = retainedDelivery && Array.isArray(retainedDelivery.instructions) && (planned.mode === 'reuse' || planned.mode === 'append')
        ? retainedDelivery.instructions.length
        : 0;
      result.deltaDelivery = {
        mode: planned.mode,
        text: planned.text,
        supporting: planned.supporting,
        receipt: planned.receipt,
        retained_count: retainedCount,
        delta_count: Math.max(0, result.instructionDelivery.instructions.length - retainedCount),
      };
    }
    delete result.sections;
  }
  result.stats.profile = resolvedProfile.profile;
  const concise = rules.filter(node => currentConciseReview(node)?.verdict === 'verified').length;
  const count = required.length + contributions.filter(item => item.required && item.text).length;
  result.counts = { rules: count, concise, full: count - concise, referenced: 0 };
  // Which rules apply, in their exact words. Task text and the rest of the vault stay out, so an
  // unchanged rule set can be told apart from a changed one (`version` varies with both).
  result.stats.rules_hash = crypto.createHash('sha256')
    .update(JSON.stringify([...required, ...contributions.filter(item => item.required)].map(item => [item.id, item.text]).sort().concat(rules.map(node => conciseSourceHash(node)).sort())))
    .digest('hex').slice(0, 16);
  // Per-rule binding: the id and exact source hash of every rule this capsule delivered, so a
  // later check can tell whether a rule the session received changed instead of treating any rule
  // edit as a change to every receipt. Legacy rule files (no frontmatter) are delivered like the
  // curated nodes and must be bound the same way, with the same hash `currentRuleSet` computes.
  result.stats.rules_map = Object.fromEntries([
    ...rules.map(node => [`${node._layer || 'project'}:${node.slug}`, conciseSourceHash(node)]),
    ...contributions.filter(item => item.required && item.text).map(({ id, text }) => [id, crypto.createHash('sha256').update(String(text)).digest('hex')]),
  ].sort(([a], [b]) => a.localeCompare(b)));
  // The file identity each delivered rule came from. Same bytes in a replaced file (atomic
  // replace) is still a new source generation; the receipt binds it so that edit is seen.
  result.stats.rule_generations = Object.fromEntries([
    ...rules.map(node => [`${node._layer || 'project'}:${node.slug}`, generationOf(node._filePath)]),
    ...contributions.filter(item => item.required && item.text).map(({ id, generation }) => [id, generation || null]),
  ].filter(([, value]) => Array.isArray(value)).sort(([a], [b]) => a.localeCompare(b)));
  // Independent delivery revision: informational attention is not rule authority.
  result.stats.attention_hash = crypto.createHash('sha256')
    .update(JSON.stringify([...liveAlerts, ...localAttention, ...lessonAttention].map(({ id, text }) => [id, text.trim()])))
    .digest('hex');
  result.stats.retrieval = knowledge.summary;
  result.stats.rule_order = { source: ordered.source, rules: rules.length };
  if (skillSelection) result.stats.task_skills = {
    status: skillSelection.status,
    skills: skills.map(({ skillId, scope, source }) => ({ skillId, scope, revision: source.revision })),
  };
  result.stats.total_nodes = allNodes.length;
  result.stats.compile_ms = Date.now() - startTime;
  result.stats.consumer = consumer;
  result.stats.actions = actions;
  result.stats.curation_sources = allNodes.filter(n => RULE_CATEGORIES.has(n.category)).map(n => ({
    id: `${n._layer || 'project'}:${n.slug}`, source_hash: ruleFingerprint(n),
  }));
  result.stats.unresolved_contradictions = rules.flatMap(node => (node.contradicts || [])
    .filter(slug => rules.some(other => other.slug === slug)).map(slug => [node.slug, slug]));
  result.stats.version = crypto.createHash('sha256').update(JSON.stringify({
    policy: 3, projectRoot, actions, includeKnowledge, versionInputs, nodes: allNodes, capsule: result.stats.version,
  })).digest('hex');
  result.stats.mode = knowledge.summary.mode;
  result.stats.slots = { invariants: { nodes: rules.filter(n => n.category === 'invariants').length,
    tokens: result.stats.required_tokens } };
  result.stats.slots_filled = result.stats.contributions.length;
  // DECAY-01: a capsule is a real use of the rules and memories it carries.
  recordCapsuleAccess(derivedDir, rules, knowledge.contributions);
  return result;
}

/**
 * A native host supplies retained only after confirming that exact receipt in its active
 * model context. This plans delivery without issuing an acknowledgment or changing gate state.
 * Replace requires a clean trusted context. Sending the replacement into old history is unsafe.
 */
export function planInstructionDelivery(current, { session, generation, retained } = {}) {
  const { scope, instructions, supporting } = current;
  const revisions = instructions.map(({ id, revision }) => ({ id, revision }));
  const unique = new Set(revisions.map(({ id }) => id));
  const receipt = session && generation && unique.size === revisions.length
    ? { session, generation, scope, instructions: revisions }
    : null;
  const delivery = (mode, entries) => ({
    mode, text: entries.map(entry => entry.text).join('\n\n---\n\n'), supporting, receipt,
    projectBriefDelivered: current.projectBriefDelivered === true,
  });

  if (!retained) return delivery('full', instructions);
  if (!receipt || session !== retained.session || generation !== retained.generation || scope !== retained.scope ||
      !Array.isArray(retained.instructions)) return delivery('replace', instructions);

  const prior = retained.instructions;
  // A prefix preserves the exact instruction order the compiler would deliver in a fresh context.
  if (prior.some((entry, index) => !entry || entry.id !== revisions[index]?.id || entry.revision !== revisions[index]?.revision)) {
    return delivery('replace', instructions);
  }

  const additions = instructions.slice(prior.length);
  return delivery(additions.length ? 'append' : 'reuse', additions);
}

/**
 * Record each rule and memory a capsule carries in the ledger of the brain that owns it, so
 * decay in the global brain sees global rules used by every project.
 */
export function recordCapsuleAccess(derivedDir, rules = [], contributions = [], globalDerivedDir = path.join(globalBrainDir, 'memory-derived')) {
  const owned = { project: [], global: [] };
  for (const node of rules) (node._layer === 'global' ? owned.global : owned.project).push(node.slug);
  for (const { id } of contributions || []) {
    const match = /^vault:(global|project):(.+)$/.exec(String(id || ''));
    if (match) owned[match[1]].push(match[2]);
  }
  if (derivedDir) recordAccess(derivedDir, owned.project);
  recordAccess(derivedDir && path.resolve(derivedDir) === path.resolve(globalDerivedDir) ? derivedDir : globalDerivedDir, owned.global);
}

/**
 * Second line of every text capsule, so output that is truncated or piped through
 * `head` still carries the rule (the rule once sat at line 544 of the output and
 * an agent that cut the output at 80 lines never saw it).
 */
export const PREFLIGHT_NOTICE = 'PREFLIGHT: before any other tool call, read this whole capsule (never pipe or truncate it), then run this on its own, with nothing piped, chained or redirected: total-recall tr-preflight --ack --task "<task>" --action read,edit,test\nExpand any rule by id: total-recall rules show <slug>\nLong commands (tests, gates, builds, installs) must run in the background so you keep working: use your harness background flag, or `total-recall code-quality run --background` / `total-recall code-quality test --background`; never sit on a blocking command unless it is a single quick check.';

export function renderCapsule(result, format = 'json') {
  // The first line carries the budget contract: when the required rules exceed the budget the
  // capsule says so (over-budget:required=...) instead of looking like a clean fit (R-02/R-04).
  const over = result.stats.overflow_tokens > 0 ? ` over-budget:required=${result.stats.required_tokens ?? result.stats.total_tokens}` : '';
  return format === 'text' ? `ready:${result.ready} tokens:${result.stats.total_tokens} budget:${result.stats.budget}${over} rules:${result.counts.rules} concise:${result.counts.concise} full:${result.counts.full} referenced:0 version:${result.stats.version} rules_hash:${result.stats.rules_hash}\n${PREFLIGHT_NOTICE}\n${result.context}` : JSON.stringify(result);
}

/** Budget the actual wire representation, including metadata, escaping and status. */
export function capsuleResponse(result, { total = 4000, debug = false, format = 'json', profile } = {}) {
  if (!Number.isFinite(total) || total < 1) throw new Error('Context total must be a positive finite token estimate');
  const resolvedProfile = result.stats.profile || profile;
  const deltaStats = result.deltaDelivery ? {
    mode: result.deltaDelivery.mode,
    retained_count: result.deltaDelivery.retained_count,
    delta_count: result.deltaDelivery.delta_count,
  } : undefined;
  const stats = debug ? {
    ...result.stats,
    ...(resolvedProfile ? { profile: resolvedProfile } : {}),
    ...(deltaStats ? { delta: deltaStats } : {}),
  } : {
    version: result.stats.version, rules_hash: result.stats.rules_hash, mode: result.stats.mode,
    token_measurement: 'estimated_chars_divided_by_four',
    required_count: result.stats.required_ids.length, body_tokens: estimateTokens(result.context),
    retrieval: summarizeRetrieval(result.stats.retrieval),
    ...(result.stats.rule_order ? { rule_order: result.stats.rule_order } : {}),
    ...(resolvedProfile ? { profile: resolvedProfile } : {}),
    ...(deltaStats ? { delta: deltaStats } : {}),
  };
  const response = { ready: result.ready, compacted: result.counts.concise > 0, context: result.context, counts: result.counts, stats };
  if (result.stats.task_skills) stats.task_skills = result.stats.task_skills;
  // This offset refers to the decoded context string, not the escaped JSON bytes.
  if (result.evidenceStart !== undefined) response.evidence_start = result.evidenceStart;
  stats.budget = total;
  // Counts affect serialization themselves. Iterate to a stable representation.
  for (let i = 0; i < 20; i++) {
    const previous = renderCapsule(response, format);
    stats.total_tokens = estimateTokens(previous + '\n');
    if (debug) {
      stats.budget_used = stats.total_tokens;
      stats.budget_remaining = Math.max(0, total - stats.total_tokens);
    }
    stats.overflow_tokens = Math.max(0, stats.total_tokens - total);
    if (renderCapsule(response, format) === previous) return response;
  }
  throw new Error('Context output accounting did not converge');
}

/**
 * Lightweight variant that returns pre-scored candidates without embedding lookup.
 * Used for fast context previews and budget estimation.
 */
export function previewContext({ vaultDir, budget = {} } = {}) {
  const b = { ...DEFAULT_BUDGET, ...budget };
  const allNodes = getNodes(vaultDir).map(n => ({ ...n }));
  const active = allNodes.filter(n => n.status === 'active');

  const candidates = active.map(node => ({
    slug: node.slug,
    category: node.category,
    title: node.title,
    temporal_score: temporalScore(node),
    tokens: estimateTokens(node.body || node.content || ''),
    layer: inferMemoryLayer(node),
    priority: node.priority || 'normal',
    importance: node.importance || 3,
    confidence: node.confidence ?? 1.0,
    last_accessed: node.last_accessed || null,
  }));

  candidates.sort((a, b) => b.temporal_score - a.temporal_score);

  return {
    candidates,
    budget: b,
    total_candidates: candidates.length,
    total_tokens: candidates.reduce((sum, c) => sum + c.tokens, 0),
  };
}
