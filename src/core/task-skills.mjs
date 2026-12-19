import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { discoverPlugins, resolvePluginFile } from './plugin-loader.mjs';
import { loadPluginModule } from './plugin-runtime.mjs';
import { runPluginCommand } from './plugin-runner.mjs';
import { readSkillPackage } from './skills-registry.mjs';
import { readPluginRecord } from './plugin-store.mjs';
import { pluginActivation } from './plugin-state.mjs';
import * as optimizer from './skill-optimizer.mjs';
import { tokenize } from './duplicate-guard.mjs';

const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const isId = value => typeof value === 'string' && /^[a-z0-9][a-z0-9._-]*$/.test(value) && !value.includes('..');
const isScope = value => ['global', 'repository'].includes(value);
const isRepositoryFile = file => !file.path.startsWith('core/');

function readSelection({ skillId, scope, source, content }) {
  if (!isId(skillId) || !isScope(scope) || !path.isAbsolute(source?.path || '') ||
      !/^[a-f0-9]{64}$/.test(source?.revision || '') || typeof content !== 'string' || !content.trim()) {
    throw new Error('Skill Manager returned an invalid skill source');
  }
  if (source.view !== undefined && (source.view !== 'repository-layer' || scope !== 'repository' ||
      !Array.isArray(source.files) || !source.files.every(isRepositoryFile))) {
    throw new Error(`Skill Manager returned an invalid source view for ${skillId}`);
  }
  const entrypoint = Array.isArray(source.files) && source.files.find(file => file.path === 'SKILL.md');
  if (entrypoint?.sha256 !== digest(content) || digest(JSON.stringify(source.files)) !== source.revision) {
    throw new Error(`Skill Manager content did not match its source revision for ${skillId}`);
  }
  return { skillId, scope, source, content };
}

function readLogicalSkill(skill) {
  if (skill.layers === undefined) return readSelection(skill);
  const { skillId, layers } = skill;
  if (!Array.isArray(layers) || layers.length < 1 || layers.length > 2 ||
      (layers.length === 2 && (layers[0]?.scope !== 'global' || layers[1]?.scope !== 'repository' || layers[0]?.source?.path === layers[1]?.source?.path))) {
    throw new Error(`Skill Manager returned invalid source layers for ${skillId}`);
  }
  return { skillId, layers: layers.map(layer => readSelection({ ...layer, skillId })) };
}

export function taskSkillLayers(skills) {
  return skills.flatMap(skill => skill.layers ?? [skill]);
}

function ownerPlugin(projectRoot, discover = discoverPlugins) {
  return discover(projectRoot).find(item => item.id === 'skill-manager' && item.valid);
}

async function runReadOperation(plugin, subcommand, args, projectRoot, run = runPluginCommand) {
  if (!plugin?.manifest.cli?.subcommands?.some(item => item.name === subcommand && item.effect === 'read')) {
    throw new Error(`Skill Manager does not expose its read-only ${subcommand} operation`);
  }
  const result = await run(plugin, { subcommand, args: [...args, '--json'], cwd: projectRoot, projectRoot });
  if (result.truncated) throw new Error('Skill Manager returned a truncated report');
  let report;
  try { report = JSON.parse(result.stdout || result.output); }
  catch (error) {
    if (result.ok) throw new Error('Skill Manager returned invalid JSON', { cause: error });
  }
  if (!result.ok || report?.ok === false) {
    throw Object.assign(new Error(report?.error || result.stderr?.trim() || 'Skill Manager operation failed'), { code: report?.code });
  }
  return report;
}

function scopeArgs(skillId, scope, projectRoot) {
  return [skillId, '--scope', scope, ...(scope === 'repository' ? ['--repo', projectRoot] : [])];
}

export async function readOwnerSkill(skillId, scope, projectRoot = process.cwd(), { discover, run } = {}) {
  if (!isId(skillId) || !isScope(scope)) throw new Error('A valid Skill Manager ID and scope are required');
  const data = await runReadOperation(ownerPlugin(projectRoot, discover), 'export', scopeArgs(skillId, scope, projectRoot), projectRoot, run);
  if (data.status !== 'exported' || data.skillId !== skillId || data.scope !== scope) throw new Error('Skill Manager exported a different target');
  return readSelection(data);
}

export async function previewOwnerSkillEdit(target, patch) {
  const { skillId, scope, projectRoot = process.cwd() } = target;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lesson-skill-preview-'));
  try {
    const file = path.join(dir, 'patch.json');
    fs.writeFileSync(file, JSON.stringify(patch), { mode: 0o600, flag: 'wx' });
    return await runReadOperation(ownerPlugin(projectRoot), 'update', [...scopeArgs(skillId, scope, projectRoot), '--patch', file], projectRoot);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const GENERIC_TASK_SKILL_WORDS = new Set((
  'across all also and any are before can each every for from has have how into its more now only other our should that the their then these this through when where which will without your ' +
  'about action actions add agent agents api apply audit build capsule change changes channel channels chat check cli client code ' +
  'command commands component config configuration context create current daemon dashboard data debug delete delivery deploy diff ' +
  'doc docs document documentation edit entry entries error errors event events example export file files filter find fix fixing ' +
  'form format gate gateway get global guidance handle handling harness help hook hooks host implement implementation import ' +
  'improve index init input inspect install instructions integration item items job jobs json key keys layout list local log logs ' +
  'machine manage management memory merge message messages messaging model models module network new node nodes notification ' +
  'notifications option options output owning package page panel parse patch path permission permissions platform plugin plugins ' +
  'policy preflight process profile project prompt publish query queue read readme receive record records refactor release relevant ' +
  'remote remove render repo report repository request restart result review route routing rule rules run running schema scope ' +
  'search secret secrets selected send server service session sessions setting settings setup show skill skills source spec specs ' +
  'start state status stop storage store support sync system task tasks test testing tests tighten token tokens tool tools update ' +
  'use user users using verify version view webhook webhooks with work worker workflow workspace write'
).split(' '));

const skillWords = text => String(text || '').toLowerCase().match(/[a-z][a-z0-9]*/g) || [];
const specificWords = text => skillWords(text).filter(word => word.length > 2 && !GENERIC_TASK_SKILL_WORDS.has(word));

function skillDescriptions(skill) {
  const descriptions = [];
  for (const layer of taskSkillLayers([skill])) {
    try {
      const meta = optimizer.skillMetadata(layer.content);
      if (typeof meta?.description === 'string' && meta.description.trim()) descriptions.push(meta.description);
    } catch { /* synthetic/plain skill content without frontmatter */ }
  }
  return descriptions;
}

/**
 * Precision gate for passive task-skill selection:
 * - Always allow when the query explicitly names the skill (or "<id> skill" / "skill <id>").
 * - Otherwise require specific non-generic domain overlap from the skill's description:
 *   at least 2 specific terms for repository-scoped skills, and at least 3 specific terms
 *   for global-only skills so unrelated global skills (e.g. hermes) never match generic
 *   words like "messaging" in another plugin repository.
 */
export function matchesTaskSkillQuery(skill, query) {
  const queryTokens = skillWords(query);
  if (!queryTokens.length) return false;
  const queryPhrase = ` ${queryTokens.join(' ')} `;
  const identity = skillWords(skill.skillId);
  const identityPhrase = identity.join(' ');
  const explicitlyNamed = identity.length > 0 && (
    queryPhrase.includes(` ${identityPhrase} skill `) ||
    queryPhrase.includes(` skill ${identityPhrase} `) ||
    (queryPhrase.includes(` ${identityPhrase} `) && (identity.length > 1 || !GENERIC_TASK_SKILL_WORDS.has(identity[0])))
  );
  if (explicitlyNamed) return true;

  const querySpecific = new Set(specificWords(query));
  if (!querySpecific.size) return false;
  const isRepoScoped = taskSkillLayers([skill]).some(layer => layer.scope === 'repository');
  const minOverlap = isRepoScoped ? 2 : 3;
  const descriptions = skillDescriptions(skill);
  const maxOverlap = descriptions.reduce((best, description) => {
    const overlap = new Set(specificWords(description).filter(word => querySpecific.has(word))).size;
    return Math.max(best, overlap);
  }, 0);
  return maxOverlap >= minOverlap;
}

async function resolveOwnerRoute(plugin, { query, projectRoot }, read) {
  // The checkout's CLI uses this same exported resolver and then records its result.
  // Context consumes the resolver directly to keep task reads passive.
  const { routeMetadata } = await import(pathToFileURL(resolvePluginFile(plugin.dir, 'route.mjs')).href);
  const config = readPluginRecord(plugin)?.optimizer_config;
  if (!config?.roots?.length) throw new Error('Skill Manager has no authorized roots for routing');
  const task = [...tokenize(query)].filter(word => /[a-z]/.test(word) && !GENERIC_TASK_SKILL_WORDS.has(word)).join(' ');
  if (!task) return [];
  const { selected } = await routeMetadata(task, config, optimizer, { repoRoot: projectRoot });
  if (!selected) return [];
  try {
    return [await read(selected, 'repository', projectRoot)];
  } catch (error) {
    if (!['SOURCE_NOT_REGISTERED', 'UNAUTHORIZED_SCOPE'].includes(error.code)) throw error;
    return [await read(selected, 'global', projectRoot)];
  }
}

/** The owner selects from its catalog and returns revision-bearing content, without recording a route. */
export async function resolveTaskSkills({ query, actions, projectRoot }, {
  load = loadPluginModule, discover, resolveRoute = resolveOwnerRoute, read = readOwnerSkill,
} = {}) {
  if (!query.trim()) return { status: 'ready', skills: [] };
  try {
    const plugin = ownerPlugin(projectRoot, discover);
    if (!plugin || !pluginActivation(plugin, { projectRoot }).enabled) throw new Error('Skill Manager is unavailable for this project');
    const request = { query, actions, projectRoot };
    let selected;
    if (plugin.manifest.runtime?.modules?.['task-skills']) {
      const owner = await load('skill-manager', 'task-skills', { projectRoot, activeRequired: true });
      const result = await owner.resolveTaskSkills(request);
      if (result?.status !== 'ready' || !Array.isArray(result.skills)) throw new Error(result?.detail || 'Skill Manager did not return a task selection');
      selected = result.skills;
    } else {
      selected = await resolveRoute(plugin, request, read);
    }
    const validated = selected.map(readLogicalSkill);
    if (new Set(validated.map(skill => skill.skillId)).size !== validated.length) throw new Error('Skill Manager returned an ambiguous task selection');
    const skills = validated.filter(skill => matchesTaskSkillQuery(skill, query));
    return { status: 'ready', skills };
  } catch (error) {
    return { status: 'unavailable', skills: [], detail: error.message };
  }
}

// Passive routing selects specialists. The global startup skill is independent
// of the query and shares the same revision checks as every other owner skill.
export async function withStartupSkill(selection, projectRoot, read = readOwnerSkill) {
  const resolved = await selectStartupOwner(selection, projectRoot, read);
  if (taskSkillLayers(resolved.skills).some(s => s.skillId === 'total-recall' && s.scope === 'global')) return resolved;
  // A project wrapper can predate the installed package. Preserve its repository layer.
  const file = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../scaffold/.agent/skills/total-recall/SKILL.md');
  const installedMain = fs.readFileSync(file, 'utf8').trim();
  if (!installedMain) throw new Error('The bundled Total Recall skill is empty');
  return { ...resolved, installedMain };
}

async function selectStartupOwner(selection, projectRoot, read) {
  const id = 'total-recall';
  const existing = selection.skills.find(skill => skill.skillId === id);
  const others = selection.skills.filter(skill => skill.skillId !== id);
  const layers = existing ? taskSkillLayers([existing]) : [];
  if (layers.some(layer => layer.scope === 'global')) {
    return { ...selection, skills: [existing, ...others] };
  }
  if (selection.status === 'unavailable') return selection;
  try {
    const global = await read(id, 'global', projectRoot);
    const main = existing ? { skillId: id, layers: [global, ...layers] } : global;
    return { ...selection, skills: [main, ...others] };
  } catch (error) {
    if (error.code === 'SOURCE_NOT_REGISTERED') return selection;
    return { ...selection, status: 'unavailable', detail: error.message };
  }
}

export function taskSkillBindings(skills) {
  return taskSkillLayers(skills).map(({ skillId, scope, source }) => ({
    skillId, scope, path: source.path, revision: source.revision, ...(source.view && { view: source.view }),
  }))
    .sort((a, b) => a.skillId.localeCompare(b.skillId));
}

/** Verify the exact packages the owner selected. This reads those sources without routing or discovery. */
export function changedTaskSkills(bindings) {
  return bindings.filter(({ path: source, revision, view }) => {
    try {
      const entries = readSkillPackage(source, { strictLinks: true });
      const files = (view === 'repository-layer' ? entries.filter(isRepositoryFile) : entries)
        .map(({ path, mode, data }) => ({ path, mode, sha256: digest(data) }));
      return digest(JSON.stringify(files)) !== revision;
    } catch { return true; }
  });
}
