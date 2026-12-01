import path from 'node:path';
import { getBothBrains, parseLayerFlag } from './agent-dir.mjs';
import { getNodes } from '../core/vault-cache.mjs';
import { mergeGlobalRuleNodes, legacyRuleContributions } from '../core/surface.mjs';
import { compileContext, capsuleResponse, renderCapsule } from '../core/context-compiler.mjs';
import { isBrainEnabled } from '../core/brain-registry.mjs';
import { surfaceInputsHash } from '../core/command-surface.mjs';
import { readConfigValue } from './config.mjs';
import { recordCapsule } from '../core/context-telemetry.mjs';
import { estimateTokens } from '../core/context-policy.mjs';
import { findRoot, recordCapsuleDelivery, skillHashes, takeCaller } from '../core/preflight-receipt.mjs';

/** The merged rule nodes a capsule draws from, for the selected layer. */
export function loadContextNodes(layer) {
  const brains = getBothBrains();
  const own = layer !== 'global' && brains.project && isBrainEnabled(brains.project.brainDir) ? brains.project.brainDir : null;
  const global = layer !== 'project' && brains.global && isBrainEnabled(brains.global.brainDir) ? brains.global.brainDir : null;
  if (!own && !global) throw new Error('No enabled brain in selected scope');
  const nodes = own ? mergeGlobalRuleNodes(getNodes(path.join(own, 'memory-vault')), global ? getNodes(path.join(global, 'memory-vault')) : []) :
    getNodes(path.join(global, 'memory-vault')).map(n => ({ ...n, _layer: 'global' }));
  // The repository is the brain's root, not this folder: a subfolder or a nested checkout has the same rules.
  return { nodes, projectRoot: (own && brains.project.projectRoot) || process.cwd(), skillsDir: path.dirname(own || global),
    derivedDirs: [own, global].filter(Boolean).map(dir => path.join(dir, 'memory-derived')),
    indexScopes: [own && { layer: 'project', derivedDir: path.join(own, 'memory-derived') },
      global && { layer: 'global', derivedDir: path.join(global, 'memory-derived') }].filter(Boolean) };
}

/**
 * Tells a later `ack` that this session already received the capsule, so it does not print it
 * again. Only the gate knows the session, and only for a command that ran alone.
 */
function noteDelivery(query, rulesHash) {
  try {
    const root = findRoot();
    const session = takeCaller(root, 'context', { task: query });
    if (session) recordCapsuleDelivery(root, session, { rulesHash, skills: skillHashes(root).hashes, task: query });
  } catch { /* the only cost is one more printed capsule */ }
}

export default async function context(args = []) {
  if (!args.length || args.includes('--help')) {
    console.log(`Usage: total-recall context "task" [--action edit,test,publish] [--budget N] [--format text|json] [--rules-only] [--debug] [--project|--global]
Delivers each applicable rule as verified concise wording or its full original, with task evidence. --budget and context_budget are size targets for reporting. Capsules stay ready when they grow past the target. Use compact --expand <slug> to see an original. --debug requires JSON format. Refresh on task, action, project or policy changes.`);
    return;
  }
  const { layer, remainingArgs } = parseLayerFlag(args);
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
  for (let i = 1; i < remainingArgs.length; i++) {
    const flag = remainingArgs[i];
    if (flag === '--rules-only') { includeKnowledge = false; continue; }
    if (flag === '--knowledge') { includeKnowledge = true; continue; }
    if (flag === '--debug') { debug = true; continue; }
    const value = remainingArgs[++i];
    if (flag === '--action') actions = value?.split(',').filter(Boolean) || [];
    else if (flag === '--budget') budget = Number(value);
    else if (flag === '--format' && ['json', 'text'].includes(value)) format = value;
    else throw new Error(`Unknown context option: ${flag}`);
  }
  const { nodes, projectRoot, skillsDir, derivedDirs, indexScopes } = loadContextNodes(layer);
  const derivedDir = derivedDirs[0];
  const result = await compileContext({ query, actions, nodes, includeKnowledge, budget: { total: budget }, projectRoot,
    derivedDir, indexScopes, contributions: legacyRuleContributions(skillsDir), versionInputs: surfaceInputsHash({ skillsDir }) });
  if (debug && format === 'text') throw new Error('--debug requires --format json');
  const response = capsuleResponse(result, { total: budget, debug, format });
  const output = renderCapsule(response, format);
  console.log(output);
  const wire = `${output}\n`;
  recordCapsule(result.stats, { derivedDir, action: actions, query, consumer: 'cli', delivery: {
    ready: response.ready, compacted: response.counts.concise > 0, budget,
    outputTokens: estimateTokens(wire), outputBytes: Buffer.byteLength(wire),
  } });
  if (response.ready) noteDelivery(query, result.stats.rules_hash);
  else process.exitCode = 2;
}
