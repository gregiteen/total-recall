import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { detectProjectBrain } from './brain-locate.mjs';
import { globalBrainDirFor, isBrainEnabled } from './brain-registry.mjs';
import { conciseSourceHash, curatedRules, renderRule, RULE_CATEGORIES, ruleRoutes, selectRules, selectSkillRules } from './context-policy.mjs';
import { loadNodes } from './vault.mjs';

/** Resolve the layers exactly as the CLI capsule does, including checkout and brain scope. */
export function contextRuleScope(root, { cwd = root, layer = 'auto', project = detectProjectBrain(cwd), globalDir = globalBrainDirFor() } = {}) {
  const own = layer !== 'global' && project && isBrainEnabled(project.brainDir) ? project.brainDir : null;
  const global = layer !== 'project' && globalDir && isBrainEnabled(globalDir) ? globalDir : null;
  if (!own && !global) throw new Error('No enabled brain in selected scope');
  const checkout = fs.existsSync(path.join(project?.projectRoot || root, '.git'));
  const projectRoot = project?.projectRoot || (checkout ? root : cwd);
  const globalScope = layer === 'global' || (!project && !checkout);
  const skillsDir = path.dirname(own || global);
  return { own, global, projectRoot, globalScope, skillsDir, legacySkillsDir: own || globalScope ? skillsDir : null };
}

/** Project rule slugs shadow shared rule slugs before curation and scope selection. */
export function mergeGlobalRuleNodes(projectNodes, globalNodes) {
  const own = new Set(projectNodes.filter(node => RULE_CATEGORIES.has(node.category)).map(node => node.slug));
  const inherited = globalNodes.filter(node => RULE_CATEGORIES.has(node.category) && !own.has(node.slug))
    .map(node => ({ ...node, _layer: 'global' }));
  return [...projectNodes, ...inherited];
}

export function loadScopedRuleNodes({ own, global }, read = loadNodes) {
  const nodes = dir => dir ? read(path.join(dir, 'memory-vault')) : [];
  return own ? mergeGlobalRuleNodes(nodes(own), nodes(global)) : nodes(global).map(node => ({ ...node, _layer: 'global' }));
}

const legacyFile = (skillsDir, name) => path.join(skillsDir, 'total-recall', 'rules', `${name}.md`);

export function legacyRuleContributions(skillsDir) {
  if (!skillsDir) return [];
  return ['invariants', 'preferences', 'corrections'].map(name => {
    const file = legacyFile(skillsDir, name);
    if (!fs.existsSync(file)) return null;
    const body = fs.readFileSync(file, 'utf8');
    const parts = body.split('---');
    const text = (parts.length >= 3 ? parts.slice(2).join('---') : body).trim();
    return text ? { id: `legacy:${name}`, required: true, text } : null;
  }).filter(Boolean);
}

// SSSS replaces a committed document atomically. Its file generation distinguishes a rewrite
// back to identical rule bytes. Use only files that contribute to the effective scope.
function fileGeneration(file) {
  if (!file) return null;
  const stat = fs.statSync(file, { bigint: true });
  return [stat.dev, stat.ino, stat.ctimeNs].map(String);
}

/** Fingerprint applicable source rules, without knowledge, providers or capsule assembly. */
export function ruleSourceRevision(scope, nodes, contributions, now = Date.now()) {
  const curated = curatedRules(nodes, now);
  const options = { projectRoot: scope.projectRoot, globalScope: scope.globalScope, now };
  // Include conditional rules even if an acknowledgment requested a narrower action list.
  const general = selectRules(curated, { ...options, includeSuperseded: true });
  const held = selectSkillRules(curated, curated.flatMap(ruleRoutes), options);
  const documents = [...general, ...held].map(node => JSON.stringify([
    node._layer || 'project', conciseSourceHash(node), node._contextTags, renderRule(node), ruleRoutes(node),
    fileGeneration(node._filePath),
  ])).sort();
  const legacy = contributions.map(({ id, text }) => [id, text, fileGeneration(legacyFile(scope.legacySkillsDir, id.slice('legacy:'.length)))]);
  return crypto.createHash('sha256').update(JSON.stringify([scope.own, scope.global, scope.projectRoot, scope.globalScope, documents, legacy])).digest('hex');
}

export function currentRuleRevision(root) {
  try {
    const scope = contextRuleScope(root);
    return ruleSourceRevision(scope, loadScopedRuleNodes(scope), legacyRuleContributions(scope.legacySkillsDir));
  } catch {
    return null;
  }
}

export const coversWorkingActions = actions => ['read', 'edit', 'test'].every(action => actions.includes(action));
