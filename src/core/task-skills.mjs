import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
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

const GENERIC_ROUTE_WORDS = new Set(['action', 'read', 'write', 'edit', 'change', 'review', 'check', 'run', 'task', 'work']);

async function resolveOwnerRoute(plugin, { query, projectRoot }, read) {
  // The checkout's CLI uses this same exported resolver and then records its result.
  // Context consumes the resolver directly to keep task reads passive.
  const { routeMetadata } = await import(pathToFileURL(resolvePluginFile(plugin.dir, 'route.mjs')).href);
  const config = readPluginRecord(plugin)?.optimizer_config;
  if (!config?.roots?.length) throw new Error('Skill Manager has no authorized roots for routing');
  const task = [...tokenize(query)].filter(word => /[a-z]/.test(word) && !GENERIC_ROUTE_WORDS.has(word)).join(' ');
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
    const skills = selected.map(readLogicalSkill);
    if (new Set(skills.map(skill => skill.skillId)).size !== skills.length) throw new Error('Skill Manager returned an ambiguous task selection');
    return { status: 'ready', skills };
  } catch (error) {
    return { status: 'unavailable', skills: [], detail: error.message };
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
