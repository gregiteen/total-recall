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
export function legacyRuleContributions(skillsDir) {
  if (!skillsDir) return [];
  return ['invariants', 'preferences', 'corrections'].flatMap(name => {
    const file = legacyFile(skillsDir, name);
    if (!fs.existsSync(file)) return [];
    const body = fs.readFileSync(file, 'utf8');
    const parts = body.split('---');
    const text = (parts.length >= 3 ? parts.slice(2).join('---') : body).trim();
    return text ? [{ id: 'legacy:' + name, required: true, text }] : [];
  });
}

function generation(file) {
  if (!file) return null;
  const stat = fs.statSync(file, { bigint: true });
  return [stat.dev, stat.ino, stat.ctimeNs].map(String);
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

export function currentRuleRevision(root) {
  try {
    const scope = contextRuleScope(root);
    const read = dir => dir ? loadNodes(path.join(dir, 'memory-vault')) : [];
    const nodes = scope.own ? mergeGlobalRuleNodes(read(scope.own), read(scope.global)) : read(scope.global).map(node => ({ ...node, _layer: 'global' }));
    return ruleSourceRevision(scope, nodes, legacyRuleContributions(scope.legacySkillsDir));
  } catch { return null; }
}
