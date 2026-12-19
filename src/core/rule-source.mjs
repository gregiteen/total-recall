/** Read-only effective rule revision shared by capsule compilation and gates. */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { detectProjectBrain } from './brain-locate.mjs';
import { globalBrainDirFor, isBrainEnabled, readBrainToggles } from './brain-registry.mjs';
import { conciseSourceHash, curatedRules, renderRule, RULE_CATEGORIES, ruleRoutes, selectRules, selectSkillRules } from './context-policy.mjs';
import { loadNodes } from './vault.mjs';
import { findRoot } from './preflight-stamps.mjs';

export function contextRuleScope(root, { layer = 'auto', project = detectProjectBrain(root), globalDir = globalBrainDirFor() } = {}) {
  // Standing is an authorization decision: unreadable or malformed toggle metadata
  // cannot be interpreted as every brain being enabled. Use one strict snapshot.
  const toggles = readBrainToggles(globalDir || globalBrainDirFor(), { strict: true });
  const own = layer !== 'global' && project && isBrainEnabled(project.brainDir, { toggles }) ? project.brainDir : null;
  const global = layer !== 'project' && globalDir && isBrainEnabled(globalDir, { toggles }) ? globalDir : null;
  if (!own && !global) throw new Error('No enabled brain in selected scope');
  const checkout = fs.existsSync(path.join(project?.projectRoot || findRoot(root), '.git'));
  const projectRoot = project?.projectRoot || (checkout ? findRoot(root) : root);
  const globalScope = layer === 'global' || (!project && !checkout);
  const skillsDir = path.dirname(own || global);
  return { own, global, projectRoot, globalScope, skillsDir, legacySkillsDir: own || globalScope ? skillsDir : null };
}

export function mergeGlobalRuleNodes(projectNodes, globalNodes) {
  const own = new Set(projectNodes.filter(node => RULE_CATEGORIES.has(node.category)).map(node => node.slug));
  return [...projectNodes, ...globalNodes.filter(node => RULE_CATEGORIES.has(node.category) && !own.has(node.slug)).map(node => ({ ...node, _layer: 'global' }))];
}

const legacyFile = (skillsDir, name) => path.join(skillsDir, 'total-recall', 'rules', name + '.md');
const legacyRuleHash = text => crypto.createHash('sha256').update(String(text)).digest('hex');
export function legacyRuleContributions(skillsDir) {
  if (!skillsDir) return [];
  return ['invariants', 'preferences', 'corrections'].flatMap(name => {
    const file = legacyFile(skillsDir, name);
    if (!fs.existsSync(file)) return [];
    const body = fs.readFileSync(file, 'utf8');
    const parts = body.split('---');
    const text = (parts.length >= 3 ? parts.slice(2).join('---') : body).trim();
    return text ? [{ id: 'legacy:' + name, required: true, text, file, generation: generationOf(file) }] : [];
  });
}

function generation(file) {
  if (!file) return null;
  const stat = fs.statSync(file, { bigint: true });
  return [stat.dev, stat.ino, stat.ctimeNs].map(String);
}

// A file's identity on disk, stable across a content edit in place and different after an
// atomic replace (same bytes, new inode). A receipt binds it so a replacement of a delivered
// rule is still a new source generation, exactly as the aggregate rule revision treated it.
export function generationOf(file) {
  try { return generation(file); } catch { return null; }
}

/** Include all action restrictions and routed skill rules, not unrelated knowledge. */
export function ruleSourceRevision(scope, nodes, contributions, now = Date.now()) {
  const curated = curatedRules(nodes, now);
  const options = { projectRoot: scope.projectRoot, globalScope: scope.globalScope, now };
  const general = selectRules(curated, options);
  const held = selectSkillRules(curated, curated.flatMap(ruleRoutes), options);
  const documents = [...general, ...held].map(node => JSON.stringify([
    node._layer || 'project', conciseSourceHash(node), node._contextTags, renderRule(node), ruleRoutes(node),
    generation(node._filePath),
  ])).sort();
  const legacy = contributions.map(({ id, text }) => [id, text, generation(legacyFile(scope.legacySkillsDir, id.slice('legacy:'.length)))]);
  return crypto.createHash('sha256').update(JSON.stringify([scope.own, scope.global, scope.projectRoot, scope.globalScope, documents, legacy])).digest('hex');
}

/**
 * The rules a capsule delivers for a task, keyed by the same `layer:slug` id the capsule uses,
 * with the hash of exactly the text the agent read. A receipt stores this map so a later check can
 * tell whether a rule the session received changed, instead of treating every rule edit as a
 * change to every session's receipt.
 */
export function currentRuleSet(root, { now = Date.now(), actions = [], skills = [], routedSkills = [] } = {}) {
  try {
    const scope = contextRuleScope(root);
    const read = dir => dir ? loadNodes(path.join(dir, 'memory-vault')) : [];
    const nodes = scope.own ? mergeGlobalRuleNodes(read(scope.own), read(scope.global)) : read(scope.global).map(node => ({ ...node, _layer: 'global' }));
    const curated = curatedRules(nodes, now);
    const options = { projectRoot: scope.projectRoot, globalScope: scope.globalScope, now, ...(actions.length ? { actions } : {}) };
    const general = selectRules(curated, options);
    // Match compileContext exactly: with actions the capsule adds the routed skills (git on
    // edit/test/publish, code-quality on test/build/publish) and task skills; without actions the
    // full skill-routed set (the old behaviour). Delivery and verification must see one set.
    const actionSet = new Set((Array.isArray(actions) ? actions : []).map(a => String(a || '').trim().toLowerCase()));
    const autoRouted = new Set(routedSkills);
    if (actionSet.has('edit') || actionSet.has('test') || actionSet.has('publish')) autoRouted.add('git');
    if (actionSet.has('test') || actionSet.has('build') || actionSet.has('publish')) autoRouted.add('code-quality');
    const held = actions.length
      ? selectSkillRules(curated, [...skills, ...autoRouted], options)
      : selectSkillRules(curated, curated.flatMap(ruleRoutes), options);
    const legacy = legacyRuleContributions(scope.legacySkillsDir);
    const rules = {};
    const generations = {};
    for (const node of [...general, ...held]) {
      const id = `${node._layer || 'project'}:${node.slug}`;
      rules[id] = conciseSourceHash(node);
      generations[id] = generationOf(node._filePath);
    }
    // A legacy rule file (`.agent/skills/total-recall/rules/*.md` without frontmatter) is not a
    // curated node, but the capsule still delivers it and a receipt must bind it like any other
    // rule. Hash the delivered body so a change to it invalidates only sessions that received it.
    for (const { id, text, generation: legacyGeneration } of legacy) {
      rules[id] = legacyRuleHash(text);
      generations[id] = legacyGeneration;
    }
    // Every active rule in scope, independent of action filtering or selection: a superset used
    // to tell "changed/removed" apart from "not selected for this action".
    const all = {};
    for (const node of curated) {
      if (RULE_CATEGORIES.has(node.category) && node.status === 'active' && !node.superseded_by && !node._contextExcluded) {
        all[`${node._layer || 'project'}:${node.slug}`] = conciseSourceHash(node);
      }
    }
    for (const { id, text } of legacy) {
      all[id] = legacyRuleHash(text);
    }
    return { rules, all, generations, revision: ruleSourceRevision(scope, nodes, legacy, now) };
  } catch { return { rules: null, all: null, generations: null, revision: null }; }
}

export function currentRuleRevision(root) {
  try {
    const scope = contextRuleScope(root);
    const read = dir => dir ? loadNodes(path.join(dir, 'memory-vault')) : [];
    const nodes = scope.own ? mergeGlobalRuleNodes(read(scope.own), read(scope.global)) : read(scope.global).map(node => ({ ...node, _layer: 'global' }));
    return ruleSourceRevision(scope, nodes, legacyRuleContributions(scope.legacySkillsDir));
  } catch { return null; }
}
