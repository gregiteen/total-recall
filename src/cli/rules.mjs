import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { getBothBrains } from './agent-dir.mjs';
import { getNodes } from '../core/vault-cache.mjs';
import { mergeGlobalRuleNodes } from '../core/surface.mjs';
import { isBrainEnabled, listLocalBrains, findLocalBrain } from '../core/brain-registry.mjs';
import { conciseCoverage, runConciseRules } from '../core/rule-concise.mjs';
import { pendingRuleMergePairs, queueRuleMergeReview, ruleMergeReviewStatus, ruleVectors } from '../core/rule-merge-review.mjs';
import { queueRuleApplicabilityReview, ruleApplicabilityStatus } from '../core/rule-applicability-review.mjs';
import {
  CONTEXT_ACTIONS, RULE_CATEGORIES, curatedRules, selectRules, ruleFingerprint, curationMatches, estimateTokens, ruleAppliesToRepo, originalRuleText, renderRule, currentConciseReview,
} from '../core/context-policy.mjs';
import { parseSortPlan, runSortPlan, sortStatus } from '../core/rule-sort.mjs';
import { buildRuleChangelog, ENSHRINEMENT_STAGES, parseSinceDuration } from '../core/rule-changelog.mjs';
import { writeNodeValidatedAsync } from '../core/validated-write.mjs';
import { queueConciseRuleWrite } from '../core/rule-concise.mjs';
import remember from './remember.mjs';
import edit from './edit.mjs';
import { readConfigValue } from './config.mjs';
import { findRoot } from '../core/preflight-receipt.mjs';
import { checkRuleDraft } from '../core/rule-check.mjs';

const POLICY_SLUG = 'context-policy';
const ALL_ACTIONS = [...CONTEXT_ACTIONS];
const DEFAULT_BUDGET = 4000;

const explicitBudget = (flags) => {
  const explicit = Number(flags.budget);
  return Number.isFinite(explicit) && explicit > 0 ? explicit : undefined;
};

function configuredBudget() {
  for (const layer of ['project', 'global']) {
    try {
      const value = readConfigValue('context_budget', layer);
      if (Number.isFinite(value) && value > 0) return value;
    } catch { /* fall through to the next layer */ }
  }
  return undefined;
}

function noteGrowth(capsules, budget, warnings) {
  for (const capsule of capsules) {
    if (capsule.tokens <= budget) continue;
    capsule.grows = capsule.tokens;
    warnings.push(`rules for ${capsule.actions} use ${capsule.tokens} tokens (target ${budget}); context serves every rule`);
  }
}

function help() {
  console.log(`
  total-recall rules — keep the instruction capsule short in any repo

  Usage: total-recall rules <command> [options]

    audit   [--budget N] [--top N] [--json]   Capsule size per action, largest rules, curation health
    show    <slug> [--global|--project|--brain NAME] [--json]  Print one rule's full text (the capsule's rule ids are expandable this way)
    history <slug> [--global|--project|--brain NAME] [--json]  A rule's change history (timestamp, action, before/after revision)
    changelog [--since 24h|7d|ISO] [--stage ${ENSHRINEMENT_STAGES.join('|')}] [--limit N] [--global|--project|--brain NAME] [--json]
             Cross-brain rule enshrinement changelog with lifecycle stages and token-savings ledger
    check   "<draft>" [--json]                Compare a draft with visible active rules using local text
    draft   [--all] [--actions a,b] [--out F]  Write an applicability policy scaffold
    draft   --propose [--out F] [--json]       Queue an included-plan review and write its proposed policy; applies nothing
    apply   <file> [--dry-run] [--allow-exclude]  Validate a policy file and merge it into this repo's policy node
    verify  [--budget N] [--json]              Check applicability policy; an explicit --budget checks rule text size
    prune   [--apply] [--archive] [--json]     Drop stale policy entries; list (or archive) expired/superseded/duplicate rules
    prune   --review-near-duplicates [--json] Queue an included-plan review and list merge proposals

    sort    <plan.tsv> [--wording F.json] [--apply] [--record F.json] [--global|--project|--brain NAME] [--json]
             Put each rule in one place from a reviewed plan: slug<TAB>destination per line. Destinations:
             core | act:<a,b> | skill:<id,..>[|kept] | written:<skill> | repo:<brain>[|act:..|skill:..] | fact |
             merge:<keeper> | merge:global:<keeper> | archive. Checks the whole plan; writes only with --apply.
             A rule that leaves is archived and names its successor. Take a snapshot first.
    sort    --status [--global|--project|--brain NAME] [--json]
             Count rules per destination and list rules routed to a skill that are not yet written into it.

    concise [--status|--run] [--global|--project|--brain NAME] [--json]
             Report coverage or run model generation and independent verification now.

  Each applicable rule is delivered as verified concise wording or its full original.
  draft/apply manage explicit local applicability. Older hand-written wording is ignored.
  Concise reviews are stored with their source rule and refreshed after a source change.
`);
}

function loadState({ allowGlobal = false } = {}) {
  const brains = getBothBrains();
  const own = brains.project && isBrainEnabled(brains.project.brainDir) ? brains.project.brainDir : null;
  const global = brains.global && isBrainEnabled(brains.global.brainDir) ? brains.global.brainDir : null;
  if (!own && !(allowGlobal && !brains.project)) throw new Error('rules needs an enabled project brain (run from the repo, or total-recall init --project)');
  if (!own && (!global || !fs.existsSync(path.join(global, 'memory-vault')))) throw new Error('rules verify needs an enabled global brain');
  // The repository is the brain's root, not this folder: a subfolder or a nested checkout has the same rules.
  const root = brains.project?.projectRoot || findRoot();
  const checkout = fs.existsSync(path.join(root, '.git'));
  const projectRoot = brains.project?.projectRoot || (checkout ? root : process.cwd());
  const globalScope = !brains.project && !checkout;
  const repo = path.basename(projectRoot).toLowerCase();
  // Rules scoped to other repos never reach this capsule, so they are neither audited nor curated here.
  const nodes = mergeGlobalRuleNodes(own ? getNodes(path.join(own, 'memory-vault')) : [],
    global ? getNodes(path.join(global, 'memory-vault')) : []).filter(n => !RULE_CATEGORIES.has(n.category) || ruleAppliesToRepo(n, repo));
  // Superseded and expired rules never reach a capsule either; prune lists them from `all`.
  const all = nodes;
  const live = nodes.filter(n => !RULE_CATEGORIES.has(n.category) || (!n.superseded_by && !(n.expires_at && Date.parse(n.expires_at) <= Date.now())));
  const policies = live.filter(n => n._layer !== 'global' && n.category === 'decisions' && n.status === 'active' &&
    !n.superseded_by && n.tags?.includes('context:policy'));
  let policy = { rules: {} }, health = 'none', node = null;
  if (policies.length > 1) health = 'ambiguous';
  else if (policies.length === 1) {
    node = policies[0];
    try {
      const parsed = JSON.parse(node.body || '');
      if (parsed.rules && typeof parsed.rules === 'object' && !Array.isArray(parsed.rules)) { policy = parsed; health = 'ok'; }
      else health = 'malformed';
    } catch { health = 'malformed'; }
  }
  // An archived rule never reaches a capsule, so a short version of it is an orphan, not a stale entry.
  const ids = new Map(live.filter(n => RULE_CATEGORIES.has(n.category) && n.status === 'active').map(n => [`${n._layer || 'project'}:${n.slug}`, n]));
  const stale = [], orphan = [];
  for (const [id, entry] of Object.entries(policy.rules)) {
    const n = ids.get(id);
    if (!n) orphan.push(id);
    else if (!curationMatches(entry, n)) stale.push(id);
  }
  return { own, global, projectRoot, globalScope, nodes: live, all, node, policy, health, ids, stale, orphan };
}


function check(args) {
  const usage = 'Usage: total-recall rules check "<draft>" [--json]';
  const { values, positionals } = parseArgs({
    args, allowPositionals: true, options: { json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } },
  });
  if (values.help) { console.log(usage); return; }
  if (positionals.length !== 1 || !positionals[0].trim()) throw new Error(usage);

  const { nodes, projectRoot, globalScope } = loadState({ allowGlobal: true });
  const visible = selectRules(curatedRules(nodes), { projectRoot, globalScope });
  const result = checkRuleDraft(positionals[0], visible);
  if (values.json) { console.log(JSON.stringify(result, null, 2)); return; }
  console.log(`Local text check scanned ${result.scanned_rules} active rules and found ${result.total_matches} candidates.`);
  for (const row of result.matches) {
    console.log(`  ${row.kind.replaceAll('_', ' ')} — ${row.id} (${row.source_hash.slice(0, 12)})`);
    console.log(`    ${row.reason}`);
    console.log(`    ${JSON.stringify(row.excerpt)}`);
  }
  if (result.total_matches > result.matches.length) console.log(`Showing the first ${result.matches.length} candidates.`);
}

function capsuleTokens(nodes, actions, projectRoot, globalScope = false) {
  const rules = selectRules(curatedRules(nodes), { actions, projectRoot, globalScope });
  return { tokens: estimateTokens(rules.map(n => renderRule(n)).join('\n\n---\n\n')), count: rules.length };
}

function sizes(state) {
  const sets = [[], ...ALL_ACTIONS.map(a => [a]), ['edit', 'publish']];
  return sets.map(actions => ({ actions: actions.join(',') || '(none)', ...capsuleTokens(state.nodes, actions, state.projectRoot, state.globalScope) }));
}

function parseFlags(args, valued = []) {
  const flags = {}, rest = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith('--')) {
      const k = a.slice(2);
      if (valued.includes(k)) flags[k] = args[++i]; else flags[k] = true;
    } else rest.push(a);
  }
  return { flags, rest };
}

async function audit(args) {
  const { flags } = parseFlags(args, ['budget', 'top']);
  const explicit = explicitBudget(flags);
  const budget = explicit ?? configuredBudget() ?? DEFAULT_BUDGET;
  const state = loadState();
  const curated = curatedRules(state.nodes);
  const rows = curated.filter(n => RULE_CATEGORIES.has(n.category) && n.status === 'active').map(n => {
    const id = `${n._layer || 'project'}:${n.slug}`;
    const original = estimateTokens(originalRuleText(n));
    const current = estimateTokens(renderRule(n));
    return { id, original, current, curated: currentConciseReview(n)?.verdict === 'verified', excluded: Boolean(n._contextExcluded) };
  });
  const sz = sizes(state);
  const capsules = sz.filter(s => s.actions !== '(none)');
  const warnings = [];
  for (const s of capsules) s.withinBudget = s.tokens <= budget;
  noteGrowth(capsules, budget, warnings);
  const over = capsules.filter(s => !s.withinBudget);
  const report = {
    policy: state.health, rules: rows.length, curated: rows.filter(r => r.curated).length,
    excluded: rows.filter(r => r.excluded).length, stale: state.stale, orphan: state.orphan,
    budget, capsules: sz, over_budget: over.map(s => s.actions), warnings,
    largest: rows.filter(r => !r.excluded).sort((a, b) => b.current - a.current).slice(0, Number(flags.top) || 15),
  };
  if (flags.json) { console.log(JSON.stringify(report, null, 1)); return; }
  console.log(`Policy: ${report.policy}; ${report.rules} rules, ${report.curated} curated, ${report.excluded} excluded`);
  if (state.stale.length) console.log(`Stale curation (rule edited since; full text in use): ${state.stale.join(', ')}`);
  if (state.orphan.length) console.log(`Orphan curation (rule gone): ${state.orphan.join(', ')}`);
  console.log(`\nCapsule tokens by action (budget ${budget}):`);
  for (const s of sz) console.log(`  ${s.grows ? 'grow' : 'ok  '} ${String(s.tokens).padStart(6)}  ${s.actions} (${s.count} rules)`);
  console.log('\nLargest rules (current/original tokens):');
  for (const r of report.largest) console.log(`  ${String(r.current).padStart(5)}/${String(r.original).padEnd(5)} ${r.id}${r.curated ? ' (curated)' : ''}`);
  for (const w of warnings) console.log(`\n⚠ ${w}`);
  if (over.length) console.log('\nCoverage: total-recall rules concise --status');
}

/** The policy a reviewed applicability report would give, and what a read task would then load. Writes no rule and no policy. */
function propose(flags) {
  const state = loadState();
  const active = [...state.ids.values()];
  const task = queueRuleApplicabilityReview({ brainDir: state.own, ...(state.global && { globalDir: state.global }), projectRoot: state.projectRoot });
  const review = ruleApplicabilityStatus(state.own, active);
  const rules = Object.fromEntries(Object.entries(review.rules).map(([id, entry]) => [id, { source_hash: entry.source_hash, actions: entry.actions, title: entry.title }]));
  // Preview what apply would store: the current policy entries with the proposal merged over them.
  const kept = Object.fromEntries(Object.entries(state.policy.rules).filter(([id]) => !state.stale.includes(id) && !state.orphan.includes(id)));
  const proposed = [...state.nodes.filter(n => n !== state.node), { category: 'decisions', status: 'active', tags: ['context:policy'], body: JSON.stringify({ rules: { ...kept, ...rules } }) }];
  const report = { task, rules_total: review.total, rules_reviewed: review.reviewed,
    read_rules_now: capsuleTokens(state.nodes, ['read'], state.projectRoot).count,
    read_rules_proposed: capsuleTokens(proposed, ['read'], state.projectRoot).count, applied: false };
  if (flags.out) fs.writeFileSync(flags.out, JSON.stringify({ rules }, null, 1) + '\n');
  if (flags.json) { console.log(JSON.stringify(flags.out ? report : { ...report, rules }, null, 1)); return; }
  if (!flags.out) console.log(JSON.stringify({ rules }, null, 1));
  console.error(`Applicability reviewed for ${review.reviewed} of ${review.total} rules (review task ${task}).`);
  console.error(`A read task loads ${report.read_rules_now} rules now and would load ${report.read_rules_proposed} with this proposal. Nothing was applied.`);
  console.error(flags.out ? `Review ${flags.out}, then: total-recall rules apply ${flags.out} --dry-run` : 'Add --out <file> to save the proposal for review.');
}

function draft(args) {
  const { flags } = parseFlags(args, ['actions', 'out']);
  if (flags.propose) {
    if (flags.all || flags.actions) throw new Error('Use rules draft --propose without --all or --actions');
    return propose(flags);
  }
  const actions = flags.actions ? String(flags.actions).split(',').filter(Boolean) : ALL_ACTIONS;
  const bad = actions.filter(a => a !== 'universal' && !CONTEXT_ACTIONS.has(a));
  if (bad.length) throw new Error(`Unsupported action(s): ${bad.join(', ')}`);
  const state = loadState();
  const rules = {};
  const keep = flags.all ? {} : Object.fromEntries(Object.entries(state.policy.rules)
    .filter(([id]) => !state.stale.includes(id) && !state.orphan.includes(id)));
  Object.assign(rules, keep);
  const todo = [];
  for (const n of state.nodes) {
    if (!RULE_CATEGORIES.has(n.category) || n.status !== 'active') continue;
    const id = `${n._layer || 'project'}:${n.slug}`;
    if (!flags.all && keep[id]) continue;
    todo.push([id, { source_hash: ruleFingerprint(n), actions, original_tokens: estimateTokens(originalRuleText(n)), title: n.title || n.slug }]);
  }
  todo.sort((a, b) => b[1].original_tokens - a[1].original_tokens);
  for (const [id, e] of todo) rules[id] = e;
  const text = JSON.stringify({ rules }, null, 1);
  if (flags.out) { fs.writeFileSync(flags.out, text + '\n'); console.log(`Wrote ${todo.length} scaffold entries to ${flags.out} (largest first).`); }
  else console.log(text);
  console.error('Set "actions" for applicability. Set "enabled": true to share a global rule with this repository, or set "enabled": false with a reason to exclude locally. Then: total-recall rules apply <file>.');
}


export function validatePolicyFile(file, state, { allowExclude = false } = {}) {
  let parsed;
  try { parsed = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { throw new Error(`Cannot read policy file ${file}: ${e.message}`); }
  if (!parsed.rules || typeof parsed.rules !== 'object' || Array.isArray(parsed.rules)) throw new Error('Policy file needs a top-level "rules" object');
  const errors = [], warnings = [], clean = {};
  for (const [id, entry] of Object.entries(parsed.rules)) {
    const n = state.ids.get(id);
    if (!n) { errors.push(`${id}: no such rule (use layer:slug)`); continue; }
    if (!curationMatches(entry, n)) { errors.push(`${id}: stale source_hash (rule changed; re-run draft)`); continue; }
    if (entry.enabled !== undefined && typeof entry.enabled !== 'boolean') { errors.push(`${id}: enabled must be a boolean`); continue; }
    if (entry.enabled === false) {
      if (!allowExclude) { errors.push(`${id}: excluding a rule drops it from context; shorten it instead (or pass --allow-exclude)`); continue; }
      if (typeof entry.reason !== 'string' || !entry.reason.trim()) { errors.push(`${id}: exclusion needs a non-empty reason`); continue; }
      clean[id] = { source_hash: entry.source_hash, enabled: false, reason: entry.reason.trim() };
      continue;
    }
    const acts = entry.actions;
    if (!Array.isArray(acts) || !acts.length || acts.some(a => a !== 'universal' && !CONTEXT_ACTIONS.has(a))) { errors.push(`${id}: actions must be supported actions or "universal"`); continue; }
    if (entry.directive !== undefined) warnings.push(`${id}: hand-written wording is ignored; use rules concise --run`);
    clean[id] = { source_hash: entry.source_hash, actions: acts, ...(entry.enabled === true && { enabled: true }) };
  }
  return { clean, errors, warnings };
}

async function apply(args) {
  const { flags, rest } = parseFlags(args);
  if (!rest[0]) throw new Error('Usage: total-recall rules apply <file> [--dry-run]');
  const state = loadState();
  if (state.health === 'ambiguous') throw new Error('More than one active context:policy decision; archive extras first');
  if (state.health === 'malformed') throw new Error('Existing context:policy body is not valid policy JSON; fix or archive it first');
  const { clean, errors, warnings } = validatePolicyFile(rest[0], state, { allowExclude: Boolean(flags['allow-exclude']) });
  if (errors.length) { for (const e of errors) console.error(`  ✖ ${e}`); throw new Error(`Policy rejected: ${errors.length} invalid entr${errors.length === 1 ? 'y' : 'ies'}; nothing written`); }
  for (const w of warnings) console.error(`  ⚠ ${w}`);
  const kept = Object.fromEntries(Object.entries(state.policy.rules)
    .filter(([id]) => !state.stale.includes(id) && !state.orphan.includes(id)));
  const merged = { rules: { ...kept, ...clean } };
  const before = capsuleTokens(state.nodes, ['edit'], state.projectRoot).tokens;
  if (flags['dry-run']) {
    const proposed = [...state.nodes.filter(n => n !== state.node), { category: 'decisions', status: 'active', tags: ['context:policy'], body: JSON.stringify(merged) }];
    const readBefore = capsuleTokens(state.nodes, ['read'], state.projectRoot).count;
    const readAfter = capsuleTokens(proposed, ['read'], state.projectRoot).count;
    console.log(`Dry run: ${Object.keys(clean).length} entries valid, ${Object.keys(merged.rules).length} total; nothing written. Read rules ${readBefore} → ${readAfter}; edit capsule now ${before} tokens.`);
    return;
  }
  const body = JSON.stringify(merged);
  if (state.node) await edit([state.node.slug, body, '--project']);
  else await remember(['decision', body, '--project', '--tags', 'context:policy', '--slug', POLICY_SLUG, '--title', 'Local rule applicability policy']);
  console.log(`Applied ${Object.keys(clean).length} entries (${Object.keys(merged.rules).length} total). Run \`total-recall rules verify\` after the vault recompiles.`);
}

async function verify(args) {
  const { flags } = parseFlags(args, ['budget']);
  const explicit = explicitBudget(flags);
  const budget = explicit ?? configuredBudget() ?? DEFAULT_BUDGET;
  const state = loadState({ allowGlobal: true });
  const problems = [];
  if (state.health === 'ambiguous' || state.health === 'malformed') problems.push(`policy is ${state.health}; curation is ignored`);
  // Out-of-date short versions are already ignored (the full rule is served), so they fail nothing
  // and preflight stays quiet about them (R-RB6). `rules audit` lists them; `rules prune --apply` drops them.
  const inert = state.stale.length + state.orphan.length;
  const capsules = sizes(state).filter(s => s.actions !== '(none)').map(s => ({ actions: s.actions, tokens: s.tokens, rules: s.count, withinBudget: s.tokens <= budget }));
  // Growth is a warning (preflight shows it as a note), never a problem: `context` serves it.
  const warnings = [];
  if (explicit) for (const s of capsules) { if (!s.withinBudget) problems.push(`capsule for ${s.actions} is ${s.tokens} tokens > ${budget}`); }
  else noteGrowth(capsules, budget, warnings);
  const ok = problems.length === 0;
  if (flags.json) { console.log(JSON.stringify({ ok, health: state.health, budget, capsules, problems, warnings, stale: state.stale, orphan: state.orphan }, null, 1)); if (!ok) process.exitCode = 1; return; }
  for (const w of warnings) console.log(`⚠ ${w}`);
  if (inert) console.log(`ℹ ${inert} short rule version(s) are out of date and ignored; the full rule is served. Drop them with: total-recall rules prune --apply`);
  if (!ok) { for (const p of problems) console.log(`✖ ${p}`); process.exitCode = 1; return; }
  console.log(`✔ policy ${state.health}; ${warnings.length ? `every action capsule served (${warnings.length} grow past ${budget} tokens)` : `every action capsule within ${budget} tokens`}`);
}

async function prune(args) {
  const { flags } = parseFlags(args);
  const state = loadState();
  const now = Date.now();
  const active = state.all.filter(n => RULE_CATEGORIES.has(n.category) && n.status === 'active');
  if (flags['review-near-duplicates'] && (flags.apply || flags.archive)) throw new Error('Queue near-duplicate review separately from applying or archiving rules');
  const near = ruleMergeReviewStatus(state.own, [...state.ids.values()]);
  if (flags['review-near-duplicates']) near.task = queueRuleMergeReview({ brainDir: state.own,
    ...(state.global && { globalDir: state.global }), projectRoot: state.projectRoot });
  // Pairs are found locally, so the operator sees what awaits review while reasoning is held.
  if (flags['review-near-duplicates']) near.awaiting_review = pendingRuleMergePairs(state.own, [...state.ids.values()],
    { vector: ruleVectors(state.own, state.global) });
  const norm = n => (n.body || n.content || '').toLowerCase().replace(/\s+/g, ' ').trim();
  const seen = new Map(), dup = [];
  for (const n of active) {
    const k = norm(n);
    if (!k) continue;
    if (seen.has(k)) dup.push(n); else seen.set(k, n);
  }
  const expired = active.filter(n => n.expires_at && Date.parse(n.expires_at) <= now);
  const superseded = active.filter(n => n.superseded_by);
  const candidates = [...new Set([...expired, ...superseded, ...dup])].filter(n => n._layer !== 'global');
  const report = {
    stale: state.stale,
    orphan: state.orphan,
    candidates: candidates.map(n => ({ slug: n.slug, category: n.category })),
    counts: { candidates: candidates.length, expired: expired.length, superseded: superseded.length, duplicate: dup.length, near_duplicate_proposals: near.proposals.length },
    near_duplicates: near,
    dropped: 0,
    archived: [],
  };
  if (!flags.json) {
    console.log(`Stale policy entries: ${state.stale.length}; orphan: ${state.orphan.length}`);
    console.log(`Archive candidates (project rules): ${candidates.length} (expired ${expired.length}, superseded ${superseded.length}, duplicate ${dup.length})`);
    if (near.task) console.log(`Queued near-duplicate review as ${near.task}.`);
    if (near.awaiting_review?.length) {
      console.log(`Near-duplicate pairs awaiting review: ${near.awaiting_review.length}`);
      for (const pair of near.awaiting_review) console.log(`  ${pair.rules.map(rule => rule.id).join(' + ')}`);
    }
    if (near.candidate_pairs !== null) console.log(`Reviewed near-duplicate pairs: ${near.reviewed_pairs}/${near.candidate_pairs}`);
    for (const proposal of near.proposals) console.log(`  ${proposal.rules.map(rule => rule.id).join(' + ')}\n    ${proposal.suggested_wording}`);
    for (const n of candidates) console.log(`  ${n.slug}`);
    if (!flags.apply && !flags.archive) { console.log('Dry run. --apply drops stale/orphan policy entries; --archive archives the candidates.'); return; }
  }
  // JSON mode performs the same writes; the edit command's own progress lines go to stderr so stdout stays one JSON report.
  const log = console.log;
  const write = async (editArgs, failure) => {
    const prior = process.exitCode;
    process.exitCode = undefined;
    await edit(editArgs);
    if (process.exitCode) throw new Error(failure);
    process.exitCode = prior;
  };
  if (flags.json) console.log = (...line) => console.error(...line);
  try {
    if (flags.apply && (state.stale.length || state.orphan.length) && state.node) {
      const drop = new Set([...state.stale, ...state.orphan]);
      const rules = Object.fromEntries(Object.entries(state.policy.rules).filter(([id]) => !drop.has(id)));
      await write([state.node.slug, JSON.stringify({ rules }), '--project'], 'Could not write the policy node; nothing was dropped.');
      report.dropped = drop.size;
      if (!flags.json) log(`Dropped ${drop.size} stale/orphan policy entries.`);
    }
    if (flags.archive) for (const n of candidates) {
      await write([n.slug, '--status', 'archived', '--project'], `Could not archive ${n.slug}.`);
      report.archived.push(n.slug);
    }
  } finally {
    console.log = log;
  }
  if (flags.json) console.log(JSON.stringify(report, null, 1));
}

async function concise(args) {
  const { flags, rest } = parseFlags(args, ['brain']);
  if (flags.help) {
    console.log('Usage: total-recall rules concise [--status|--run] [--global|--project|--brain NAME] [--json]');
    return;
  }
  if (rest.length || Object.keys(flags).some(flag => !['run', 'status', 'global', 'project', 'brain', 'json'].includes(flag)) ||
      (flags.status && flags.run) || [flags.global, flags.project, flags.brain].filter(Boolean).length > 1 ||
      (Object.hasOwn(flags, 'brain') && !flags.brain)) throw new Error('Use rules concise --help for scope and operation options');
  const brains = getBothBrains();
  const selected = flags.brain
    ? findLocalBrain(listLocalBrains({ activeProject: brains.project }), flags.brain)
    : flags.global ? brains.global : flags.project ? brains.project : brains.project || brains.global;
  if (!selected || !isBrainEnabled(selected.brainDir) || !fs.existsSync(path.join(selected.brainDir, 'memory-vault'))) {
    throw new Error('No enabled brain in selected scope');
  }
  const result = flags.run
    ? await runConciseRules(selected.brainDir, { onProgress: flags.json ? undefined : ({ processed }) => console.error(`Reviewed ${processed} rules`) })
    : conciseCoverage(getNodes(path.join(selected.brainDir, 'memory-vault')));
  if (flags.json) console.log(JSON.stringify(result));
  else console.log(`${result.total} active rules, ${result.verified} concise verified, ${result.fallback} full-text fallback (${result.rejected} rejected, ${result.pending} pending)`);
  if (result.missing) process.exitCode = 1;
}

function sortBrain(flags) {
  if ([flags.global, flags.project, flags.brain].filter(Boolean).length > 1) throw new Error('Choose one of --global, --project or --brain');
  const brains = getBothBrains();
  const named = (name) => findLocalBrain(listLocalBrains({ activeProject: brains.project }), name);
  const selected = flags.brain ? named(flags.brain) : flags.global ? brains.global : flags.project ? brains.project : brains.project || brains.global;
  if (!selected || !isBrainEnabled(selected.brainDir) || !fs.existsSync(path.join(selected.brainDir, 'memory-vault'))) throw new Error('No enabled brain in selected scope');
  const vault = (brain) => (brain && fs.existsSync(path.join(brain.brainDir, 'memory-vault')) ? path.join(brain.brainDir, 'memory-vault') : null);
  const vaultOf = (where) => (where === 'here' ? vault(selected) : where === 'global' ? vault(brains.global) : vault(named(where)));
  const projectRootOf = where => (where === 'here' ? selected : where === 'global' ? brains.global : named(where))?.projectRoot || process.cwd();
  return { selected, vaultOf, projectRootOf, isGlobal: Boolean(brains.global && path.resolve(selected.brainDir) === path.resolve(brains.global.brainDir)) };
}

/** Apply a reviewed plan that puts every rule in one place, or report where rules stand (R-RB10). */
async function sort(args) {
  const { flags, rest } = parseFlags(args, ['brain', 'wording', 'record']);
  if (flags.help) return help();
  const { selected, vaultOf, projectRootOf, isGlobal } = sortBrain(flags);
  if (flags.status) {
    const status = sortStatus(getNodes(vaultOf('here')));
    if (flags.json) console.log(JSON.stringify(status));
    else {
      const c = status.counts;
      console.log(`core ${c.core}, kind of work ${c.action}, skill ${c.skill} (${c.skill_unreviewed} not yet written into the skill), repository ${c.repository}, archived ${c.archived}, facts ${c.facts}`);
      if (status.unreviewed.length) console.log(`Routed to a skill and not yet written into it:\n  ${status.unreviewed.join('\n  ')}`);
    }
    return;
  }
  if (rest.length !== 1) throw new Error('Usage: total-recall rules sort <plan.tsv> [--wording F.json] [--apply] or rules sort --status');
  const plan = parseSortPlan(fs.readFileSync(rest[0], 'utf8'));
  if (plan.errors.length) throw new Error(`The plan has errors; nothing was written:\n  ${plan.errors.join('\n  ')}`);
  let wording = {};
  if (flags.wording) {
    const all = JSON.parse(fs.readFileSync(flags.wording, 'utf8'));
    wording = all[isGlobal ? 'global' : 'project'] || {};
  }
  const before = sortStatus(getNodes(vaultOf('here'))).counts;
  const { withRuleSaveLock } = await import('../core/rule-contradiction.mjs');
  const report = await withRuleSaveLock(['here', 'global', ...plan.rows.map(row => row.repo).filter(Boolean)].map(vaultOf),
    () => runSortPlan({ rows: plan.rows, wording, vaultOf, projectRootOf, write: writeNodeValidatedAsync, apply: Boolean(flags.apply) }));
  let after = before;
  let compilation;
  if (report.applied) {
    const { invalidate } = await import('../core/vault-cache.mjs');
    invalidate(vaultOf('here'));
    after = sortStatus(getNodes(vaultOf('here'))).counts;
    // A changed rule's short wording was checked against its old text, so it is reviewed again.
    for (const item of report.writes) {
      if (item.where !== 'here') continue;
      const node = getNodes(vaultOf('here')).find(n => n.slug === item.slug);
      if (node?.status === 'active' && RULE_CATEGORIES.has(node.category)) { try { queueConciseRuleWrite(node, vaultOf('here')); } catch { /* the rule is served in full until reviewed */ } }
    }
    const { autoCompileSurfaces } = await import('../core/auto-compile.mjs');
    compilation = { ok: await autoCompileSurfaces({ layer: isGlobal ? 'global' : 'project', silent: true }) };
    if (!compilation.ok) {
      console.error('Rules were saved, but automatic compilation failed. Run total-recall compile to retry.');
      process.exitCode = 1;
    }
  }
  const result = { brain: selected.brainDir, ...report, before, after, ...(compilation ? { compilation } : {}) };
  if (flags.record) fs.writeFileSync(flags.record, `${JSON.stringify({ at: new Date().toISOString(), plan: path.resolve(rest[0]), ...result }, null, 1)}\n`);
  if (flags.json) console.log(JSON.stringify(result));
  else {
    const moved = Object.entries(report.counts).map(([kind, count]) => `${kind} ${count}`).join(', ') || 'nothing';
    console.log(`${report.applied ? 'Applied' : report.ok ? 'Checked, nothing written (add --apply)' : 'Not applied'}: ${plan.rows.length} rules in the plan: ${moved}; ${report.writes.length} writes.`);
    for (const error of report.errors) console.log(`  ✖ ${error}`);
    const other = [...new Set(report.writes.map(item => item.where).filter(where => where !== 'here'))];
    if (report.applied && other.length) console.log(`  Rules were saved in other brains: ${other.join(', ')}. Run total-recall compile in each of those repositories.`);
  }
  if (!report.ok) process.exitCode = 1;
}

/** Print one rule's full text by slug (e.g. `all-rules-always-loaded`, or `global:slug`). */
async function show(args) {
  const { flags, rest } = parseFlags(args, ['brain']);
  if (flags.help || rest.length !== 1) { console.log('Usage: total-recall rules show <slug> [--global|--project|--brain NAME] [--json]'); return; }
  const brains = getBothBrains();
  const named = (name) => findLocalBrain(listLocalBrains({ activeProject: brains.project }), name);
  const selected = flags.brain ? named(flags.brain) : flags.global ? brains.global : flags.project ? brains.project : brains.project || brains.global;
  if (!selected || !isBrainEnabled(selected.brainDir) || !fs.existsSync(path.join(selected.brainDir, 'memory-vault'))) throw new Error('No enabled brain in selected scope');
  const wanted = String(rest[0]).trim();
  const [wantLayer, wantSlug] = wanted.includes(':') ? wanted.split(/:(.+)/) : [null, wanted];
  const vaults = [{ layer: 'project', dir: selected.brainDir }, ...(brains.global && brains.global.brainDir !== selected.brainDir ? [{ layer: 'global', dir: brains.global.brainDir }] : [])];
  let found = null;
  for (const { layer, dir } of vaults) {
    if (wantLayer && wantLayer !== layer) continue;
    const node = curatedRules(getNodes(path.join(dir, 'memory-vault'))).find(n => n.slug === wantSlug);
    if (node) { found = { ...node, _layer: layer }; break; }
  }
  if (!found) { console.error(`No rule named ${wanted} in the current brain scope.`); process.exitCode = 1; return; }
  const text = renderRule(found);
  if (flags.json) { console.log(JSON.stringify({ id: `${found._layer}:${found.slug}`, slug: found.slug, layer: found._layer, category: found.category, title: found.title, status: found.status, priority: found.priority, tags: found.tags, body: text, file: found._filePath || null })); return; }
  console.log(`# ${found.title || found.slug} [${found._layer}:${found.slug}]`);
  console.log(`category: ${found.category} | status: ${found.status} | priority: ${found.priority || 'normal'}${found.tags?.length ? ` | tags: ${found.tags.join(', ')}` : ''}`);
  if (found._filePath) console.log(`source: ${found._filePath}`);
  console.log('');
  console.log(text);
}

/*** Per-rule changelog: the canonical SSSS mutation events for one rule, oldest first. */
async function history(args) {
  const { flags, rest } = parseFlags(args, ['brain']);
  if (flags.help || rest.length !== 1) { console.log('Usage: total-recall rules history <slug> [--global|--project|--brain NAME] [--json]'); return; }
  const brains = getBothBrains();
  const named = (name) => findLocalBrain(listLocalBrains({ activeProject: brains.project }), name);
  const selected = flags.brain ? named(flags.brain) : flags.global ? brains.global : flags.project ? brains.project : brains.project || brains.global;
  if (!selected || !isBrainEnabled(selected.brainDir) || !fs.existsSync(path.join(selected.brainDir, 'memory-vault'))) throw new Error('No enabled brain in selected scope');
  const wanted = String(rest[0]).trim();
  const slug = wanted.includes(':') ? wanted.split(/:(.+)/)[1] : wanted;
  // A rule may live in the project brain or the shared global brain; search both unless scoped.
  const vaultDirs = flags.project || flags.brain ? [selected.brainDir] : [...new Set([selected.brainDir, brains.global?.brainDir].filter(Boolean))];
  const rows = [];
  for (const vaultDir of vaultDirs) {
  const eventsDir = path.join(vaultDir, 'memory-vault', '.events');
  try {
    for (const name of fs.readdirSync(eventsDir).filter(f => f.endsWith('.jsonl')).sort()) {
      for (const line of fs.readFileSync(path.join(eventsDir, name), 'utf8').split('\n')) {
        if (!line || !line.includes(slug)) continue;
        try {
          const d = JSON.parse(line);
          if (d.event_type !== 'ssss.mutation') continue;
          const subject = String(d.subject || '');
          if (!subject.endsWith('/' + slug + '.md') && subject !== slug + '.md') continue;
          rows.push({ at: d.timestamp, action: d.action, subject, before: (d.before_hash || '').replace(/^sha256:/, '').slice(0, 12), after: (d.after_hash || '').replace(/^sha256:/, '').slice(0, 12), event: d.event_id });
        } catch { /* skip malformed line */ }
      }
    }
  } catch { /* no events directory */ }
  }
  rows.sort((a, b) => String(a.at).localeCompare(String(b.at)));
  if (flags.json) { console.log(JSON.stringify({ slug, events: rows })); return; }
  if (!rows.length) { console.log('No recorded changes for ' + slug + '.'); return; }
  for (const row of rows) console.log(row.at + ' ' + row.action + ' ' + row.subject + ' ' + row.before + ' -> ' + row.after);
}

async function changelog(args) {
  const { flags } = parseFlags(args, ['brain', 'since', 'stage', 'limit']);
  if (flags.help) {
    console.log(`Usage: total-recall rules changelog [--since 24h|7d|ISO] [--stage ${ENSHRINEMENT_STAGES.join('|')}] [--limit N] [--global|--project|--brain NAME] [--json]`);
    return;
  }
  const brains = getBothBrains();
  const named = (name) => findLocalBrain(listLocalBrains({ activeProject: brains.project }), name);
  const selected = flags.brain ? named(flags.brain) : flags.global ? brains.global : flags.project ? brains.project : brains.project || brains.global;
  if (!selected || !isBrainEnabled(selected.brainDir) || !fs.existsSync(path.join(selected.brainDir, 'memory-vault'))) {
    throw new Error('No enabled brain in selected scope');
  }
  const targets = flags.global
    ? [{ layer: 'global', brainDir: selected.brainDir }]
    : flags.project || flags.brain
      ? [{ layer: 'project', brainDir: selected.brainDir }]
      : [
          { layer: 'project', brainDir: selected.brainDir },
          ...(brains.global && brains.global.brainDir !== selected.brainDir ? [{ layer: 'global', brainDir: brains.global.brainDir }] : []),
        ];
  const sinceMs = flags.since ? parseSinceDuration(flags.since) : null;
  const limit = flags.limit ? Number(flags.limit) : 50;
  const report = buildRuleChangelog({ brains: targets, sinceMs, stageFilter: flags.stage || null, limit });
  if (flags.json) { console.log(JSON.stringify(report, null, 2)); return; }
  const s = report.summary;
  console.log(`Rule enshrinement changelog (${report.returned}/${report.total_events} events)`);
  console.log(`  stages: candidate ${s.stage_counts.candidate}, universal ${s.stage_counts.universal}, scoped ${s.stage_counts.scoped}, codified ${s.stage_counts.codified}, retired ${s.stage_counts.retired}`);
  console.log(`  tokens: active ${s.active_current_tokens}/${s.active_original_tokens} (concise saved ${s.concise_saved_tokens} across ${s.concise_verified_rules} rules; codified saved ${s.codified_saved_tokens}; retired saved ${s.retired_saved_tokens})`);
  for (const e of report.events) {
    const delta = e.saved_tokens > 0 ? ` (-${e.saved_tokens} tok)` : '';
    const why = e.rationale ? ` — ${e.rationale}` : '';
    console.log(`  ${e.at} [${e.layer}:${e.stage}] ${e.action} ${e.slug}${delta}${why}`);
  }
}

export default async function rules(args = []) {
  const [cmd, ...rest] = args;
  if (!cmd || cmd === '--help' || cmd === 'help') return help();
  if (cmd === 'concise') return concise(rest);
  if (cmd === 'audit') return audit(rest);
  if (cmd === 'check') return check(rest);
  if (cmd === 'draft') return draft(rest);
  if (cmd === 'apply') return apply(rest);
  if (cmd === 'verify') return verify(rest);
  if (cmd === 'prune') return prune(rest);
  if (cmd === 'sort') return sort(rest);
  if (cmd === 'show') return show(rest);
  if (cmd === 'history') return history(rest);
  if (cmd === 'changelog') return changelog(rest);
  throw new Error(`Unknown rules command: ${cmd}. Run total-recall rules --help`);
}
