/**
 * Rule sorting (R-RB10): every rule ends in exactly one place.
 *
 *   core            every task                       `context:universal`
 *   act:<a,b>       a kind of work                   `context:action:<a>` tags
 *   skill:<x,y>     with a skill                     `routes_to_skills`, delivered when the skill loads
 *   written:<x>     written into a skill's own text  archived, pointing at the skill
 *   repo:<brain>    one repository's brain           saved there, this copy archived with `superseded_by`
 *   fact            not a rule                       saved as a fact, the rule archived
 *   merge:<slug>    said by another rule             archived with the keeper as successor
 *   archive         no longer applies                archived
 *
 * A plan is a reviewed text file with one rule per line. Nothing is deleted: a rule that leaves is
 * archived and names what replaced it. The plan is checked whole before anything is written.
 */
import fs from 'node:fs';
import path from 'node:path';
import matter from './frontmatter.mjs';
import { CONTEXT_ACTIONS, RULE_CATEGORIES, conciseSourceHash, currentConciseReview, ruleBody, ruleRoutes } from './context-policy.mjs';
import { isSafeVaultName, loadNodes } from './vault.mjs';

const ID = /^[a-z0-9][\w.-]*$/i;
const list = (text) => String(text || '').split(',').map(item => item.trim().toLowerCase()).filter(Boolean);

/** One plan line's destination, or throws with what is wrong with it. */
export function parseDestination(text) {
  const parts = String(text || '').split('|').map(part => part.trim()).filter(Boolean);
  if (!parts.length) throw new Error('no destination');
  const out = { kind: null, actions: [], skills: [], repo: null, keeper: null, keeperLayer: null, kept: false, shared: false };
  const kind = (value) => { if (out.kind && out.kind !== value) throw new Error(`${out.kind} cannot be combined with ${value}`); out.kind = value; };
  for (const part of parts) {
    const [head, ...tail] = part.split(':');
    const value = tail.join(':');
    if (part === 'core') kind('core');
    else if (part === 'fact') kind('fact');
    else if (part === 'archive') kind('archive');
    else if (part === 'kept') out.kept = true;
    else if (part === 'shared') out.shared = true;
    else if (head === 'act') {
      out.actions = list(value);
      const unknown = out.actions.filter(action => !CONTEXT_ACTIONS.has(action));
      if (!out.actions.length || unknown.length) throw new Error(`unknown action: ${unknown.join(', ') || '(none)'}`);
      if (!out.repo) kind(out.kind === 'skill' ? 'skill' : 'act');
    } else if (head === 'skill') {
      out.skills = list(value);
      if (!out.skills.length || out.skills.some(id => !ID.test(id))) throw new Error('skill needs one or more skill ids');
      if (!out.repo) { if (out.kind === 'act') out.kind = null; kind('skill'); }
    } else if (head === 'written') {
      out.skills = list(value);
      if (out.skills.length !== 1 || !ID.test(out.skills[0])) throw new Error('written needs exactly one skill id');
      kind('written');
    } else if (head === 'repo') {
      if (!ID.test(value)) throw new Error('repo needs a brain name');
      if (out.kind && !['act', 'skill'].includes(out.kind)) throw new Error(`${out.kind} cannot be combined with repo`);
      out.kind = 'repo';
      out.repo = value;
    } else if (head === 'merge') {
      const [layer, slug] = tail.length > 1 ? [tail[0], tail.slice(1).join(':')] : [null, value];
      if (layer && layer !== 'global') throw new Error('merge names a keeper in this brain, or merge:global:<slug>');
      if (!isSafeVaultName(slug)) throw new Error('merge needs the keeper slug');
      kind('merge');
      out.keeper = slug;
      out.keeperLayer = layer;
    } else throw new Error(`unknown destination: ${part}`);
  }
  if (!out.kind) throw new Error('no destination');
  if (out.kept && out.kind !== 'skill' && !(out.kind === 'repo' && out.skills.length)) throw new Error('kept applies to a rule routed to a skill');
  if (out.shared && !(out.kind === 'act' && out.actions.length)) throw new Error('shared applies only with act:<a,b>');
  if (out.actions.length && out.skills.length) throw new Error('a rule goes to a kind of work or to a skill, not both');
  return out;
}

/** Plan text to rows. Lines are `slug<TAB>destination<TAB>note`; `#` starts a comment. */
export function parseSortPlan(text) {
  const rows = [];
  const errors = [];
  const seen = new Set();
  String(text || '').split('\n').forEach((line, index) => {
    if (!line.trim() || line.trimStart().startsWith('#')) return;
    const [slug, destination, ...note] = line.split('\t').map(cell => cell.trim());
    const where = `line ${index + 1}`;
    if (!isSafeVaultName(slug)) return errors.push(`${where}: not a rule slug: ${slug}`);
    if (seen.has(slug)) return errors.push(`${where}: ${slug} is listed twice`);
    seen.add(slug);
    try { rows.push({ slug, ...parseDestination(destination), note: note.join(' ') }); }
    catch (err) { errors.push(`${where}: ${slug}: ${err.message}`); }
  });
  return { rows, errors };
}

const plainTags = (node) => (Array.isArray(node.tags) ? node.tags : []).filter(tag => !String(tag).startsWith('context:'));
const contextTags = (row) => (row.kind === 'core'
  ? ['context:universal']
  : [...(row.shared ? ['context:shared'] : []), ...row.actions.map(action => `context:action:${action}`)]);
const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/** The rule as it should be once it applies where the row says. */
export function placeRule(node, row) {
  if (row.kind === 'merge') return retire(node, { superseded_by: row.keeper }, row.now || new Date().toISOString());
  const placed = { ...node, tags: [...plainTags(node), ...contextTags(row)] };
  if (row.skills.length && row.kind !== 'written') {
    placed.routes_to_skills = row.skills;
    if (row.kept) placed.x_skill_review = 'kept';
    else delete placed.x_skill_review;
  } else delete placed.routes_to_skills;
  return placed;
}

/**
 * A verified short wording was checked against the rule's text. Moving the rule to another place
 * leaves the text alone, so the review moves with it instead of being paid for again.
 */
export function carryConciseReview(before, after) {
  const review = currentConciseReview(before);
  if (!review || ['body', 'title', 'category', 'priority', 'modality', 'immutable', 'slug'].some(key => !same(before[key], after[key]))) return after;
  return { ...after, x_context_concise: { ...review, source_hash: conciseSourceHash(after) } };
}

const retire = (node, fields, now) => ({ ...node, status: 'archived', updated: now, x_sorted_at: now, ...fields });

/**
 * What applying one row means, as a list of writes: `{ where: 'here'|'global'|<brain>, node, why }`.
 * `find(slug, where)` answers the stored node or null. Throws with the reason when the row cannot apply.
 */
export function planRow(row, { find, wording = {}, now = new Date().toISOString() }) {
  const node = find(row.slug, 'here');
  if (!node) throw new Error('not found in this brain');
  if (!RULE_CATEGORIES.has(node.category)) throw new Error(`is a ${node.category} node, not a rule`);
  if (node.status !== 'active' || node.superseded_by) return [];
  const writes = [];
  const change = (where, next, why, before) => { if (!before || !same(before, next)) writes.push({ where, node: next, why }); };
  if (row.kind === 'core' || row.kind === 'act' || row.kind === 'skill') {
    const placed = placeRule(node, row);
    if (!same({ ...node, updated: null }, { ...placed, updated: null })) writes.push({ where: 'here', node: carryConciseReview(node, { ...placed, updated: now }), why: row.kind });
  } else if (row.kind === 'written') {
    change('here', retire(node, { x_written_into_skill: row.skills[0] }, now), 'written into the skill');
  } else if (row.kind === 'archive') {
    change('here', retire(node, { x_archived_reason: row.note || 'sorted out' }, now), 'archive');
  } else if (row.kind === 'repo') {
    if (find(row.slug, row.repo)) throw new Error(`${row.repo} already has a node with this slug`);
    const { _filePath, _filepath, _layer, ...copy } = placeRule(node, row);
    change(row.repo, carryConciseReview(node, { ...copy, project: row.repo, updated: now, x_moved_from: 'global' }), `saved in ${row.repo}`);
    change('here', retire(node, { superseded_by: row.slug, x_moved_to: row.repo }, now), `moved to ${row.repo}`);
  } else if (row.kind === 'fact') {
    const slug = `${row.slug}-fact`;
    if (find(slug, 'here')) throw new Error(`${slug} already exists`);
    const { _filePath, _filepath, _layer, routes_to_skills: _routes, modality: _modality, priority: _priority, immutable: _immutable, ...copy } = node;
    change('here', { ...copy, slug, category: 'facts', tags: plainTags(node), modality: 'descriptive', updated: now, x_was_rule: row.slug }, 'saved as a fact');
    change('here', retire(node, { superseded_by: slug }, now), 'is a fact, not a rule');
  } else if (row.kind === 'merge') {
    const where = row.keeperLayer || 'here';
    const keeper = find(row.keeper, where);
    if (!keeper) throw new Error(`keeper ${row.keeper} not found in ${where === 'here' ? 'this brain' : `the ${where} brain`}`);
    if (keeper.status !== 'active' || keeper.superseded_by) throw new Error(`keeper ${row.keeper} is not active`);
    change('here', placeRule(node, { ...row, now }), `merged into ${row.keeper}`);
  }
  return writes;
}

/** The keeper of a merge, with its agreed wording and the rules it now stands for. Null when nothing changes. */
export function mergedKeeper(keeper, absorbed, text, now = new Date().toISOString()) {
  const supersedes = [...new Set([...(Array.isArray(keeper.supersedes) ? keeper.supersedes : []), ...absorbed])].sort();
  const body = text && text.trim() ? text.trim() : keeper.body;
  if (body === keeper.body && same(supersedes, keeper.supersedes)) return null;
  return { ...keeper, body, supersedes, updated: now };
}

/** Where the live rules of one brain stand today. */
export function sortStatus(nodes) {
  const counts = { core: 0, action: 0, skill: 0, skill_unreviewed: 0, repository: 0, archived: 0, facts: 0 };
  const unreviewed = [];
  for (const node of nodes) {
    if (node.category === 'facts') { if (node.status === 'active') counts.facts += 1; continue; }
    if (!RULE_CATEGORIES.has(node.category)) continue;
    if (node.status !== 'active' || node.superseded_by) { counts.archived += 1; continue; }
    const tags = Array.isArray(node.tags) ? node.tags : [];
    if (ruleRoutes(node).length) {
      counts.skill += 1;
      if (node.x_skill_review !== 'kept') { counts.skill_unreviewed += 1; unreviewed.push(node.slug); }
    } else if (node.project) counts.repository += 1;
    else if (tags.includes('context:universal') || !tags.some(tag => String(tag).startsWith('context:action:'))) counts.core += 1;
    else counts.action += 1;
  }
  return { counts, unreviewed: unreviewed.sort() };
}

/** Read one stored node as `{ ...frontmatter, body }`, or null. */
export function readStoredNode(slug, vaultDir) {
  if (!isSafeVaultName(slug) || !fs.existsSync(vaultDir)) return null;
  for (const entry of fs.readdirSync(vaultDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
    const file = path.join(vaultDir, entry.name, `${slug}.md`);
    if (!fs.existsSync(file)) continue;
    const { data, content } = matter(fs.readFileSync(file, 'utf8'));
    return { ...data, body: content.trim() };
  }
  return null;
}

/**
 * Check a whole plan, then write it. `vaults` maps 'here', 'global' and brain names to vault folders
 * (a function for names). `write(node, vaultDir, options)` is the validated writer.
 * Returns `{ ok, errors, writes: [{ where, slug, why }], counts }`. Nothing is written unless `apply` and no errors.
 */
export async function runSortPlan({ rows, wording = {}, vaultOf, write, apply = false, now = new Date().toISOString(),
  projectRootOf = () => process.cwd(), reviewOptions }) {
  const cache = new Map();
  const find = (slug, where) => {
    const key = `${where}\n${slug}`;
    if (!cache.has(key)) { const dir = vaultOf(where); cache.set(key, dir ? readStoredNode(slug, dir) : null); }
    return cache.get(key);
  };
  const errors = [];
  const writes = [];
  const counts = {};
  const absorbed = new Map();
  for (const row of rows) {
    try {
      if (row.repo && !vaultOf(row.repo)) throw new Error(`no brain named ${row.repo}`);
      const planned = planRow(row, { find, wording, now });
      if (!planned.length) { counts.unchanged = (counts.unchanged || 0) + 1; continue; }
      counts[row.kind] = (counts[row.kind] || 0) + 1;
      writes.push(...planned.map(item => ({ ...item, slug: item.node.slug, from: row.slug })));
      if (row.kind === 'merge') {
        const key = `${row.keeperLayer || 'here'}\n${row.keeper}`;
        absorbed.set(key, [...(absorbed.get(key) || []), row.slug]);
      }
    } catch (err) { errors.push(`${row.slug}: ${err.message}`); }
  }
  const sorted = new Map(rows.map(row => [row.slug, row]));
  // A keeper takes its agreed wording even when every rule it absorbs was archived by an earlier run.
  for (const slug of Object.keys(wording)) if (!absorbed.has(`here\n${slug}`) && !absorbed.has(`global\n${slug}`) && find(slug, 'here')) absorbed.set(`here\n${slug}`, []);
  for (const [key, slugs] of absorbed) {
    const [where, slug] = key.split('\n');
    const row = where === 'here' ? sorted.get(slug) : null;
    // A keeper written into a skill is archived pointing at the skill, and the rules it absorbed still name it.
    if (row?.kind === 'written') continue;
    if (row && !['core', 'act', 'skill', 'repo'].includes(row.kind)) { errors.push(`${slug}: is a merge keeper and is itself sent to ${row.kind}`); continue; }
    // A keeper that moves to a repository takes its wording there.
    const pending = writes.find(item => item.slug === slug && item.node.status === 'active' && (item.where === where || (where === 'here' && item.from === slug)));
    const keeper = pending?.node || find(slug, where);
    if (!keeper || keeper.status !== 'active') { if (slugs.length) errors.push(`${slug}: keeper is not an active rule`); continue; }
    const next = mergedKeeper(keeper, slugs, wording[slug], now);
    if (!next) continue;
    if (pending) pending.node = next;
    else writes.push({ where, node: next, why: 'keeper of a merge', slug, from: slug });
  }
  const report = { ok: !errors.length, errors, counts, writes: writes.map(({ where, slug, why, from }) => ({ where, slug, why, from })), applied: false };
  if (errors.length) return report;
  // Check every write before the first one lands, then write copies and keepers before the rules that point at them.
  const order = [...writes].sort((a, b) => Number(a.node.status !== 'active') - Number(b.node.status !== 'active'));
  for (const item of order) {
    const result = await write(item.node, vaultOf(item.where), { allowLong: true, dryRun: true });
    if (!result.success) errors.push(`${item.slug}: ${(result.validation?.errors || [result.error || 'validation failed']).join('; ')}`);
  }
  if (errors.length) return { ...report, ok: false, errors };
  const reviews = order.filter(({ where, node }) => {
    if (node.status !== 'active' || !RULE_CATEGORIES.has(node.category)) return false;
    const before = find(node.slug, where);
    return !before || ruleBody(node) !== ruleBody(before) || !same(ruleRoutes(node), ruleRoutes(before)) || !same(node.tags, before.tags);
  });
  if (reviews.length) {
    const { contradictionMessage, resolveContradiction, ruleRevisionDraft } = await import('./rule-contradiction.mjs');
    const globalVaultDir = vaultOf('global');
    const prospective = vaultDir => {
      const changes = new Map(writes.filter(item => vaultOf(item.where) === vaultDir).map(item => [item.slug, item.node]));
      const nodes = loadNodes(vaultDir).filter(node => !changes.has(node.slug));
      return { vaultDir, nodes: [...nodes, ...changes.values()] };
    };
    const drafts = [];
    for (const { where, node } of reviews) {
      const vaultDir = vaultOf(where);
      const decision = await resolveContradiction(node, { vaultDir, globalVaultDir, projectRoot: projectRootOf(where),
        brains: [...new Set([vaultDir, globalVaultDir].filter(Boolean))].map(prospective), ...reviewOptions });
      if (decision.action === 'active') continue;
      const draft = decision.action === 'draft' ? ruleRevisionDraft(node, decision) : null;
      errors.push(contradictionMessage(node, decision) + (draft && apply ? `. Draft [${draft.slug}].` : ''));
      if (draft) drafts.push({ vaultDir, draft });
    }
    if (errors.length) {
      if (apply) for (const { vaultDir, draft } of drafts) {
        const result = await write(draft, vaultDir, { allowLong: true });
        if (!result.success) errors.push(`Could not save draft ${draft.slug}: ${result.validation?.errors?.join('; ') || 'write failed'}`);
      }
      return { ...report, ok: false, errors };
    }
  }
  if (!apply) return report;
  // Retire rules removed by the reviewed plan before making reviewed wording or scope active.
  // A repository move still saves its copy before retiring the source.
  const deferred = new Set(reviews.filter(item => sorted.get(item.from)?.repo !== item.where));
  order.sort((a, b) => Number(deferred.has(a)) - Number(deferred.has(b)));
  for (const item of order) {
    const result = await write(item.node, vaultOf(item.where), { allowLong: true });
    if (!result.success) { errors.push(`${item.slug}: ${(result.validation?.errors || [result.error || 'write failed']).join('; ')}`); break; }
  }
  return { ...report, ok: !errors.length, errors, applied: !errors.length };
}
