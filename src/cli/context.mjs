import { existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { getBothBrains, parseLayerFlag } from './agent-dir.mjs';
import { getNodes } from '../core/vault-cache.mjs';
import { mergeGlobalRuleNodes, legacyRuleContributions, ruleSourceRevision } from '../core/rule-source.mjs';
import { compileContext, capsuleResponse, renderCapsule, CONTEXT_PROFILES } from '../core/context-compiler.mjs';
import { isBrainEnabled, resolveRegisteredRepoRoot } from '../core/brain-registry.mjs';
import { surfaceInputsHash } from '../core/command-surface.mjs';
import { readConfigValue } from './config.mjs';
import { recordCapsule } from '../core/context-telemetry.mjs';
import { curatedRules, estimateTokens, renderRule, routedRuleIndex, selectSkillRules } from '../core/context-policy.mjs';
import { findRoot, lastCapsuleDelivery, recordCapsuleDelivery, recordSkillRuleDelivery, skillHashes, takeCaller, writeSkillRuleIndex } from '../core/preflight-receipt.mjs';
import { changedTaskSkills, resolveTaskSkills, taskSkillBindings, withStartupSkill } from '../core/task-skills.mjs';
import { isLessonsPaused, lessonsHeldUntil } from '../core/internal-sessions.mjs';
import { globalBrainDirFor } from '../core/brain-registry.mjs';
import { readActivationRecord, projectActivationOverride } from '../core/plugin-state.mjs';

/** The merged rule nodes a capsule draws from, for the selected layer. */
export function promptBrainScope(brains, repositoryRoot) {
  return { ...brains, project: brains.project?.projectRoot === repositoryRoot ? brains.project : null };
}

export function loadContextNodes(layer, targetPath = process.cwd(), { strictRepoScope = false } = {}) {
  const detectedBrains = getBothBrains(targetPath);
  const brains = strictRepoScope ? promptBrainScope(detectedBrains, findRoot(targetPath)) : detectedBrains;
  const own = layer !== 'global' && brains.project && isBrainEnabled(brains.project.brainDir) ? brains.project.brainDir : null;
  const global = layer !== 'project' && brains.global && isBrainEnabled(brains.global.brainDir) ? brains.global.brainDir : null;
  if (!own && !global) throw new Error('No enabled brain in selected scope');
  const nodes = own ? mergeGlobalRuleNodes(getNodes(path.join(own, 'memory-vault')), global ? getNodes(path.join(global, 'memory-vault')) : []) :
    getNodes(path.join(global, 'memory-vault')).map(n => ({ ...n, _layer: 'global' }));
  // The repository is the brain's root, not this folder: a subfolder or a nested checkout has the same rules.
  const root = brains.project?.projectRoot || findRoot(targetPath);
  const checkout = existsSync(path.join(root, '.git'));
  const projectRoot = brains.project?.projectRoot || (checkout ? root : targetPath);
  const globalScope = layer === 'global' || (!brains.project && !checkout);
  const skillsDir = path.dirname(own || global);
  return { own, global, nodes, projectRoot, globalScope, skillsDir, legacySkillsDir: own || globalScope ? skillsDir : null,
    derivedDirs: [own, global].filter(Boolean).map(dir => path.join(dir, 'memory-derived')),
    indexScopes: [own && { layer: 'project', derivedDir: path.join(own, 'memory-derived') },
      global && { layer: 'global', derivedDir: path.join(global, 'memory-derived') }].filter(Boolean) };
}

/**
 * One-line project brief for the repository the capsule is for, from the Project Manager owner
 * (`project-manager summary --json`). Best-effort: a missing or failing Project Manager must not
 * fail the capsule; the section is a pointer, not an authority.
 */
/**
 * The Metaharness on/off state for this repository, read exactly as the gate reads it (shared
 * activation record + repository override). Shown in the capsule so the agent knows whether
 * dispatch is possible without being denied first.
 */
function metaharnessState(projectRoot) {
  try {
    let enabled = true;
    try {
      const record = readActivationRecord(path.join(globalBrainDirFor(), 'memory-vault', 'system', 'plugins', 'meta-harness.md'), 'meta-harness');
      enabled = record?.runtime_enabled !== false;
    } catch { return { state: 'unknown' }; }
    try {
      const override = projectActivationOverride('meta-harness', projectRoot).record;
      if (typeof override?.runtime_enabled === 'boolean') enabled = override.runtime_enabled;
    } catch { return { state: 'unknown' }; }
    return enabled ? { state: 'enabled' } : { state: 'paused' };
  } catch { return null; }
}

function projectSummary(projectRoot) {
  try {
    const bin = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'bin', 'total-recall.mjs');
    const out = spawnSync(process.execPath, [bin, 'project-manager', 'summary', '--checkout', projectRoot, '--json'],
      { encoding: 'utf8', timeout: 8000, cwd: projectRoot, env: process.env });
    if (out.status !== 0) return null;
    const parsed = JSON.parse(String(out.stdout || '').trim().split('\n').pop());
    return parsed?.ok ? parsed : null;
  } catch { return null; }
}

/**
 * Records that this session received the capsule. Only the gate knows the session, and it leaves that
 * knowledge in a note that lives for seconds: the caller claims that note when the command starts,
 * because building a capsule can outlive it.
 */
function noteDelivery(session, query, rulesHash, taskSkills, heldSkills, sourceRevision, fullScope, targetRoot = findRoot(), attentionHash, instructionDelivery = null) {
  try {
    if (!session) return;
    const root = targetRoot;
    recordCapsuleDelivery(root, session, { rulesHash, skills: skillHashes(root).hashes, task: query, taskSkills, sourceRevision, fullScope, attentionHash, instructionDelivery });
    if (Object.keys(heldSkills).length) recordSkillRuleDelivery(root, session, heldSkills);
  } catch { /* the only cost is one more printed capsule */ }
}

const escapeRegex = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Find routed skill ids in `skillIndex` that are clearly referenced by the task query,
 * repository basename (for example `tr-plugin-*` -> `plugin`, `"project management"` -> `project-management`),
 * or core workflow actions (`edit`/`test`/`publish` -> `git`; `test`/`build`/`publish` -> `code-quality`).
 */
export function matchRoutedSkills(query, projectRoot, skillIndex = {}, actions = []) {
  const ids = Object.keys(skillIndex || {});
  if (!ids.length) return [];
  const haystacks = [
    String(query || '').toLowerCase(),
    projectRoot ? path.basename(String(projectRoot)).toLowerCase() : '',
  ].filter(Boolean);
  const actionSet = new Set((Array.isArray(actions) ? actions : []).map(a => String(a || '').trim().toLowerCase()));
  const actionAutoSkills = new Set();
  if (actionSet.has('edit') || actionSet.has('test') || actionSet.has('publish')) actionAutoSkills.add('git');
  if (actionSet.has('test') || actionSet.has('build') || actionSet.has('publish')) actionAutoSkills.add('code-quality');
  return ids.filter(id => {
    const normalized = String(id).trim().toLowerCase();
    if (!normalized) return false;
    if (actionAutoSkills.has(normalized)) return true;
    if (!haystacks.length) return false;
    const segments = normalized.split(/[-_]+/).filter(Boolean);
    if (!segments.length) return false;
    const last = segments[segments.length - 1];
    const plural = last.length >= 4 && !last.endsWith('s') ? 's?' : '';
    const pattern = new RegExp(`(?<![a-z0-9])${segments.map(escapeRegex).join('[\\s_-]+')}${plural}(?![a-z0-9])`);
    return haystacks.some(text => pattern.test(text));
  }).sort();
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
function deliverSkillRules(skills, layer, args, targetPath = process.cwd()) {
  const { nodes, projectRoot } = loadContextNodes(layer, targetPath);
  const curated = curatedRules(nodes);
  const index = routedRuleIndex(curated, { projectRoot });
  const root = findRoot(targetPath);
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
    const session = takeCaller(root, 'context', { args });
    if (session && Object.keys(delivered).length) recordSkillRuleDelivery(root, session, delivered);
  } catch { /* the only cost is being asked again */ }
}

function takeRepoFlag(args) {
  let repo = null;
  const rest = [];
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--repo') {
      const val = args[++i];
      if (!val || val.startsWith('--')) throw new Error('--repo requires a registered repository name. Run `total-recall brain list` to see them.');
      repo = val;
    } else if (args[i].startsWith('--repo=')) {
      const val = args[i].slice('--repo='.length);
      if (!val) throw new Error('--repo requires a registered repository name. Run `total-recall brain list` to see them.');
      repo = val;
    } else {
      rest.push(args[i]);
    }
  }
  return { repo, rest };
}

export default async function context(args = []) {
  if (!args.length || args.includes('--help')) {
    console.log(`Usage: total-recall context "task" [--action edit,test,publish] [--profile full|delta|focused|mesh-worker|audit] [--harness ID] [--node ID] [--env KIND] [--budget N] [--format text|json] [--rules-only] [--debug] [--repo <name>] [--project|--global]
       total-recall context --skill <id>[,<id>] [--repo <name>]   Deliver the rules held for those skills. The gate requires this before a skill's commands run.
Delivers each applicable rule as verified concise wording or its full original, with task evidence. Repository context includes explicitly shared global rules. Use --global to inspect the global brain. Use --repo <name> to target a registered repository without changing directory. --budget and context_budget are size targets for reporting. Capsules stay ready when they grow past the target. Use compact --expand <slug> to see an original. --debug requires JSON format. Refresh on task, action, project or policy changes.`);
    return;
  }
  const { repo, rest: argsWithoutRepo } = takeRepoFlag(args);
  let targetPath = process.cwd();
  if (repo) {
    const resolved = resolveRegisteredRepoRoot(repo);
    if (!resolved) {
      throw new Error(`Registered repository "${repo}" not found. Run \`total-recall brain list\` to see registered repositories.`);
    }
    targetPath = resolved;
  }
  const targetRoot = findRoot(targetPath);
  const { layer, remainingArgs } = parseLayerFlag(argsWithoutRepo);
  const skillFlag = remainingArgs.indexOf('--skill');
  if (skillFlag !== -1) {
    const skills = String(remainingArgs[skillFlag + 1] || '').split(',').map(id => id.trim().toLowerCase()).filter(Boolean);
    if (!skills.length) throw new Error('context --skill needs a skill id');
    return deliverSkillRules(skills, layer, args, targetPath);
  }
  const query = remainingArgs[0];
  // The gate names the session that is about to run this command in a note that lives for seconds,
  // and a capsule build can outlive it. Claim the note now, and record the delivery with it below.
  const caller = takeCaller(targetRoot, 'context', { args });
  const configuredBudget = (() => {
    for (const candidate of [layer === 'global' ? 'global' : 'project', 'global']) {
      try {
        const value = readConfigValue('context_budget', candidate);
        if (Number.isFinite(value) && value > 0) return value;
      } catch { /* fall through to the next layer */ }
    }
    return undefined;
  })();
  let actions = [], budget = configuredBudget ?? 4000, format = 'text', includeKnowledge = true, debug = false, profile = 'full';
  let runtimeHarness = null, runtimeNode = null, runtimeEnv = null;
  const receiptMetadata = process.env.TR_CONTEXT_RECEIPT === '1';
  const includeInstructionDelivery = receiptMetadata && process.env.TR_CONTEXT_INSTRUCTION_DELIVERY === '1';
  for (let i = 1; i < remainingArgs.length; i++) {
    const flag = remainingArgs[i];
    if (flag === '--rules-only') { includeKnowledge = false; continue; }
    if (flag === '--knowledge') { includeKnowledge = true; continue; }
    if (flag === '--debug') { debug = true; continue; }
    const value = remainingArgs[++i];
    if (flag === '--action') actions = value?.split(',').filter(Boolean) || [];
    else if (flag === '--budget') budget = Number(value);
    else if (flag === '--format' && ['json', 'text'].includes(value)) format = value;
    else if (flag === '--profile') {
      const normalized = String(value || '').trim().toLowerCase();
      if (!CONTEXT_PROFILES.includes(normalized)) throw new Error(`Unknown --profile "${value}". Expected one of: ${CONTEXT_PROFILES.join(', ')}`);
      profile = normalized;
    } else if (flag === '--harness') runtimeHarness = value || null;
    else if (flag === '--node') runtimeNode = value || null;
    else if (flag === '--env') runtimeEnv = value || null;
    else throw new Error(`Unknown context option: ${flag}`);
  }
  const runtimeContext = (runtimeHarness || runtimeNode || runtimeEnv)
    ? { ...(runtimeHarness && { harness: runtimeHarness }), ...(runtimeNode && { node: runtimeNode }), ...(runtimeEnv && { environment: runtimeEnv }) }
    : null;
  const scope = loadContextNodes(layer, targetPath);
  const { nodes, projectRoot, globalScope, skillsDir, legacySkillsDir, derivedDirs, indexScopes, own, global } = scope;
  const derivedDir = derivedDirs[0];
  const contributions = legacyRuleContributions(legacySkillsDir);
  const sourceRevision = receiptMetadata || (caller && layer === 'auto') ? ruleSourceRevision(scope, nodes, contributions) : null;
  let skillIndex = {};
  try {
    skillIndex = routedRuleIndex(curatedRules(nodes), { projectRoot });
  } catch { /* no routed skill index */ }
  const routedSkills = matchRoutedSkills(query, projectRoot, skillIndex, actions);
  const skillSelection = await withStartupSkill(await resolveTaskSkills({ query, actions, projectRoot }), projectRoot);
  // Lesson Review is a background process on the brain this capsule is for. Say whether it is
  // running so the agent knows to flag problems in this repository checkout (never leave the repo).
  const lessonBrain = own || global;
  let lessonReview = null;
  try {
    if (lessonBrain) {
      const heldUntil = lessonsHeldUntil(lessonBrain);
      lessonReview = { state: isLessonsPaused(lessonBrain) ? 'paused' : heldUntil ? 'held' : 'running', ...(heldUntil ? { heldUntil: new Date(heldUntil).toISOString() } : {}) };
    }
  } catch { /* unknown state is not a reason to fail the capsule */ }
  const project = projectRoot && layer !== 'global' ? projectSummary(projectRoot) : null;
  const metaharness = metaharnessState(projectRoot);
  const retainedDelivery = profile === 'delta' && caller
    ? lastCapsuleDelivery(targetRoot, caller)?.instruction_delivery || null
    : null;
  const result = await compileContext({ query, actions, nodes, includeKnowledge, budget: { total: budget }, projectRoot, globalScope, consumer: 'cli',
    derivedDir, indexScopes, contributions, versionInputs: surfaceInputsHash({ skillsDir }), skillSelection, routedSkills,
    includeInstructionDelivery, includeLocalAttention: true, lessonReview, project, metaharness,
    profile, runtimeContext, retainedDelivery, deliverySession: caller || 'cli', deliveryGeneration: '1' });
  const taskSkills = taskSkillBindings(skillSelection.skills);
  if (changedTaskSkills(taskSkills).length) throw new Error('A selected skill changed while building this capsule. Run context again.');
  if (debug && format === 'text') throw new Error('--debug requires --format json');
  const response = capsuleResponse(result, { total: budget, debug, format, profile });
  let output;
  if (result.deltaDelivery && (result.deltaDelivery.mode === 'reuse' || result.deltaDelivery.mode === 'append')) {
    const compactBody = [result.deltaDelivery.text, result.deltaDelivery.supporting].filter(Boolean).join('\n\n---\n\n');
    const compactTokens = estimateTokens(compactBody);
    if (format === 'text') {
      output = `ready:${response.ready} profile:delta mode:${result.deltaDelivery.mode} retained_count:${result.deltaDelivery.retained_count} delta_count:${result.deltaDelivery.delta_count} tokens:${compactTokens} budget:${budget} rules_hash:${result.stats.rules_hash} version:${result.stats.version}\n${compactBody}`;
    } else {
      output = JSON.stringify({ ...response, context: compactBody, stats: { ...response.stats, total_tokens: compactTokens } });
    }
  } else {
    output = renderCapsule(response, format);
  }
  try {
    writeSkillRuleIndex(targetRoot, Object.fromEntries(Object.entries(skillIndex).map(([id, entry]) => [id, { hash: entry.hash, count: entry.count }])));
  } catch { /* the gate then asks for nothing */ }
  const heldSkillIds = [...new Set([...taskSkills.map(({ skillId }) => skillId), ...routedSkills])].filter(id => Object.hasOwn(skillIndex, id));
  const heldSkills = Object.fromEntries(heldSkillIds.map(id => [id, skillIndex[id].hash]));
  const line = format === 'text' ? skillRulesLine(Object.fromEntries(Object.entries(skillIndex).filter(([id]) => !Object.hasOwn(heldSkills, id)))) : '';
  if (line) output = `${output}\n\n---\n\n${line}`;
  if (format === 'text' && receiptMetadata) {
    // Acknowledgement verifies these local source bindings and removes the private line before printing.
    const encoded = Buffer.from(JSON.stringify({ taskSkills, heldSkills, sourceRevision, attentionHash: result.stats.attention_hash,
      ...(result.stats.rules_map && { rulesMap: result.stats.rules_map }),
      ...(result.stats.rule_generations && { ruleGenerations: result.stats.rule_generations }),
      ...(includeInstructionDelivery && { instructionDelivery: result.instructionDelivery }) })).toString('base64url');
    output = output.replace('\n', `\nTASK-SKILL-RECEIPT: ${encoded}\n`);
  }
  console.log(output);
  const wire = `${output}\n`;
  recordCapsule(result.stats, { derivedDir, action: actions, query, consumer: 'cli', delivery: {
    ready: response.ready, compacted: response.counts.concise > 0, budget,
    outputTokens: estimateTokens(wire), outputBytes: Buffer.byteLength(wire),
  } });
  if (!response.ready) process.exitCode = 2;
  else if (!receiptMetadata) noteDelivery(caller, query, result.stats.rules_hash, taskSkills, heldSkills, sourceRevision,
    layer === 'auto' && includeKnowledge && ['read', 'edit', 'test'].every(action => actions.includes(action)), targetRoot, result.stats.attention_hash,
    result.deltaDelivery?.receipt || null);
}
