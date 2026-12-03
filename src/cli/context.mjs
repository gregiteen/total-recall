import path from 'node:path';
import { getBothBrains, parseLayerFlag } from './agent-dir.mjs';
import { getNodes } from '../core/vault-cache.mjs';
import { mergeGlobalRuleNodes, legacyRuleContributions } from '../core/surface.mjs';
import { compileContext, capsuleResponse, renderCapsule } from '../core/context-compiler.mjs';
import { surfaceInputsHash } from '../core/command-surface.mjs';
import { readConfigValue } from './config.mjs';
import { recordCapsule } from '../core/context-telemetry.mjs';
import { curatedRules, estimateTokens, renderRule, routedRuleIndex, selectSkillRules } from '../core/context-policy.mjs';
import { callerIsCurrent, findRoot, recordCapsuleDelivery, recordSkillRuleDelivery, skillHashes, takeCaller, writeSkillRuleIndex } from '../core/preflight-receipt.mjs';
import { changedTaskSkills, resolveTaskSkills, taskSkillBindings } from '../core/task-skills.mjs';
import { contextRuleScope, coversWorkingActions, currentRuleRevision, ruleSourceRevision } from '../core/rule-source.mjs';

/** The merged rule nodes a capsule draws from, for the selected layer. */
export function loadContextNodes(layer) {
  const brains = getBothBrains();
  const scope = contextRuleScope(findRoot(), { cwd: process.cwd(), layer, project: brains.project, globalDir: brains.global?.brainDir ?? null });
  const { own, global } = scope;
  const nodes = own ? mergeGlobalRuleNodes(getNodes(path.join(own, 'memory-vault')), global ? getNodes(path.join(global, 'memory-vault')) : []) :
    getNodes(path.join(global, 'memory-vault')).map(n => ({ ...n, _layer: 'global' }));
  return { nodes, ...scope,
    derivedDirs: [own, global].filter(Boolean).map(dir => path.join(dir, 'memory-derived')),
    indexScopes: [own && { layer: 'project', derivedDir: path.join(own, 'memory-derived') },
      global && { layer: 'global', derivedDir: path.join(global, 'memory-derived') }].filter(Boolean) };
}

/** Record a complete destination capsule for the current session and rule revision. */
function noteDelivery(root, caller, query, rulesHash, taskSkills, heldSkills, delivery) {
  try {
    if (!caller || !callerIsCurrent(caller)) return;
    const { session, prompt, compaction } = caller;
    if (delivery?.revision && delivery.revision === currentRuleRevision(root) &&
        delivery.skills.missing.length === 0 && JSON.stringify(skillHashes(root).hashes) === JSON.stringify(delivery.skills.hashes)) {
      recordCapsuleDelivery(root, session, { rulesHash, skills: delivery.skills.hashes, task: query, taskSkills,
        revision: delivery.revision, full: true, actions: delivery.actions, prompt, compaction });
    }
    if (Object.keys(heldSkills).length) recordSkillRuleDelivery(root, session, heldSkills);
  } catch { /* the only cost is one more printed capsule */ }
}

/** One line naming the skills that hold rules, so an agent knows they exist before the gate asks for them. */
export function skillRulesLine(index) {
  const ids = Object.keys(index).sort();
  if (!ids.length) return '';
  return `Skill rules, not in this capsule: ${ids.map(id => `${id} ${index[id].count}`).join(', ')}. The gate requires a skill's rules before its commands run: total-recall context --skill <id>`;
}

/**
 * Deliver the rules held for skills (R-RB10). They are read from the vault now, never copied into
 * a skill package, so they cannot go stale there. The session is recorded as having received them.
 */
function deliverSkillRules(skills, layer, args) {
  const { nodes, projectRoot } = loadContextNodes(layer);
  const curated = curatedRules(nodes);
  const index = routedRuleIndex(curated, { projectRoot });
  const root = findRoot();
  try { writeSkillRuleIndex(root, Object.fromEntries(Object.entries(index).map(([id, entry]) => [id, { hash: entry.hash, count: entry.count }]))); } catch { /* the gate then asks for nothing */ }
  const delivered = {};
  for (const skill of skills) {
    const rules = selectSkillRules(curated, [skill], { projectRoot });
    const entry = index[skill];
    console.log(`skill-rules:${skill} rules:${rules.length} tokens:${entry?.tokens || 0}${entry ? ` rules_hash:${entry.hash}` : ''}`);
    if (rules.length) console.log(`${rules.map(node => renderRule(node)).join('\n\n---\n\n')}\n`);
    if (entry) delivered[skill] = entry.hash;
  }
  try {
    const caller = takeCaller(root, 'context', args);
    if (caller && callerIsCurrent(caller) && Object.keys(delivered).length) recordSkillRuleDelivery(root, caller.session, delivered);
  } catch { /* the only cost is being asked again */ }
}

export default async function context(args = []) {
  if (!args.length || args.includes('--help')) {
    console.log(`Usage: total-recall context "task" [--action edit,test,publish] [--budget N] [--format text|json] [--rules-only] [--debug] [--project|--global]
       total-recall context --skill <id>[,<id>]   Deliver the rules held for those skills. The gate requires this before a skill's commands run.
Delivers each applicable rule as verified concise wording or its full original, with task evidence. Repository context includes explicitly shared global rules. Use --global to inspect the global brain. --budget and context_budget are size targets for reporting. Capsules stay ready when they grow past the target. Use compact --expand <slug> to see an original. --debug requires JSON format. Refresh on task, action, project or policy changes.`);
    return;
  }
  const { layer, remainingArgs } = parseLayerFlag(args);
  const skillFlag = remainingArgs.indexOf('--skill');
  if (skillFlag !== -1) {
    const skills = String(remainingArgs[skillFlag + 1] || '').split(',').map(id => id.trim().toLowerCase()).filter(Boolean);
    if (!skills.length) throw new Error('context --skill needs a skill id');
    return deliverSkillRules(skills, layer, args);
  }
  const query = remainingArgs[0];
  const configuredBudget = (() => {
    for (const candidate of [layer === 'global' ? 'global' : 'project', 'global']) {
      try {
        const value = readConfigValue('context_budget', candidate);
        if (Number.isFinite(value) && value > 0) return value;
      } catch { /* fall through to the next layer */ }
    }
    return undefined;
  })();
  let actions = [], budget = configuredBudget ?? 4000, format = 'text', includeKnowledge = true, debug = false;
  const receiptMetadata = process.env.TR_CONTEXT_RECEIPT === '1';
  for (let i = 1; i < remainingArgs.length; i++) {
    const flag = remainingArgs[i];
    if (flag === '--rules-only') { includeKnowledge = false; continue; }
    if (flag === '--knowledge') { includeKnowledge = true; continue; }
    if (flag === '--debug') { debug = true; continue; }
    const value = remainingArgs[++i];
    if (flag === '--action') actions = value?.split(',').map(action => action.trim()).filter(Boolean) || [];
    else if (flag === '--budget') budget = Number(value);
    else if (flag === '--format' && ['json', 'text'].includes(value)) format = value;
    else throw new Error(`Unknown context option: ${flag}`);
  }
  const root = findRoot();
  const caller = receiptMetadata ? null : takeCaller(root, 'context', args);
  const scope = loadContextNodes(layer);
  const { nodes, projectRoot, globalScope, skillsDir, legacySkillsDir, derivedDirs, indexScopes } = scope;
  const contributions = legacyRuleContributions(legacySkillsDir);
  const fullDelivery = Boolean(caller?.session && includeKnowledge && !remainingArgs.includes('--rules-only') &&
    layer === 'auto' && coversWorkingActions(actions));
  const revision = receiptMetadata || fullDelivery ? ruleSourceRevision(scope, nodes, contributions) : null;
  const delivery = fullDelivery ? { revision, skills: skillHashes(root), actions: actions.join(',') } : null;
  const derivedDir = derivedDirs[0];
  const skillSelection = await resolveTaskSkills({ query, actions, projectRoot });
  const result = await compileContext({ query, actions, nodes, includeKnowledge, budget: { total: budget }, projectRoot, globalScope,
    derivedDir, indexScopes, contributions, versionInputs: surfaceInputsHash({ skillsDir }), skillSelection });
  const taskSkills = taskSkillBindings(skillSelection.skills);
  if (changedTaskSkills(taskSkills).length) throw new Error('A selected skill changed while building this capsule. Run context again.');
  if (debug && format === 'text') throw new Error('--debug requires --format json');
  const response = capsuleResponse(result, { total: budget, debug, format });
  let output = renderCapsule(response, format);
  let skillIndex = {};
  try {
    skillIndex = routedRuleIndex(curatedRules(nodes), { projectRoot });
    writeSkillRuleIndex(findRoot(), Object.fromEntries(Object.entries(skillIndex).map(([id, entry]) => [id, { hash: entry.hash, count: entry.count }])));
  } catch { /* the gate then asks for nothing */ }
  const heldSkills = Object.fromEntries(taskSkills.filter(({ skillId }) => skillIndex[skillId]).map(({ skillId }) => [skillId, skillIndex[skillId].hash]));
  const line = format === 'text' ? skillRulesLine(Object.fromEntries(Object.entries(skillIndex).filter(([id]) => !Object.hasOwn(heldSkills, id)))) : '';
  if (line) output = `${output}\n\n---\n\n${line}`;
  if (format === 'text' && receiptMetadata) {
    // Acknowledgement verifies these local source bindings and removes the private line before printing.
    const encoded = Buffer.from(JSON.stringify({ taskSkills, heldSkills, revision })).toString('base64url');
    output = output.replace('\n', `\nTASK-SKILL-RECEIPT: ${encoded}\n`);
  }
  console.log(output);
  const wire = `${output}\n`;
  recordCapsule(result.stats, { derivedDir, action: actions, query, consumer: 'cli', delivery: {
    ready: response.ready, compacted: response.counts.concise > 0, budget,
    outputTokens: estimateTokens(wire), outputBytes: Buffer.byteLength(wire),
  } });
  if (!response.ready) process.exitCode = 2;
  else if (!receiptMetadata) noteDelivery(root, caller, query, result.stats.rules_hash, taskSkills, heldSkills, delivery);
}
