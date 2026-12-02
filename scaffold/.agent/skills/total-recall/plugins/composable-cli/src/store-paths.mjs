import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';

export const groupIdPattern = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/;
export const sha256 = content => createHash('sha256').update(content).digest('hex');

export function globalAgentDir() {
  // Match core's local-config.mjs, including the isolated test runner.
  return path.resolve(process.env.AGENT_DIR || process.env._TR_TEST_AGENT_DIR || path.join(os.homedir(), '.agent'));
}

export function globalBrain() {
  return path.join(globalAgentDir(), 'skills', 'total-recall');
}

function inside(root, file) {
  const relative = path.relative(root, file);
  return relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

// Resolve the existing prefix too, so a new file cannot slip through a linked parent.
function physicalPath(file) {
  try {
    return fs.realpathSync(file);
  } catch (error) {
    if (error.code !== 'ENOENT' || fs.lstatSync(file, { throwIfNoEntry: false })) throw error;
    return path.join(physicalPath(path.dirname(file)), path.basename(file));
  }
}

function withinGitCheckout(dir) {
  for (let current = dir; current !== path.dirname(current); current = path.dirname(current)) {
    if (fs.existsSync(path.join(current, '.git'))) return true;
  }
  return false;
}

function isRepositoryAgent(dir) {
  const parent = path.dirname(dir);
  if (withinGitCheckout(parent) || withinGitCheckout(physicalPath(parent))) return true;
  try {
    const config = JSON.parse(fs.readFileSync(path.join(dir, 'skills/total-recall/config/brain.json'), 'utf8'));
    return typeof config?.project_id === 'string' && config.project_id.trim() !== '';
  } catch {
    return false;
  }
}

export function assertOutsideRepoAgent(file) {
  const absolute = path.resolve(file);
  const physical = physicalPath(absolute);
  const globalAgent = physicalPath(globalAgentDir());
  for (const candidate of new Set([absolute, physical])) {
    for (let current = candidate; current !== path.dirname(current); current = path.dirname(current)) {
      if (path.basename(current).toLowerCase() === '.agent' &&
          (physicalPath(current) !== globalAgent || isRepositoryAgent(current))) {
        throw new Error(`Refusing to write under a repository .agent directory: ${file}`);
      }
    }
  }
  return physical;
}

export function storeRoot() {
  const logicalBrain = globalBrain();
  // Total Recall supports relocating global skills through a linked skills directory.
  const brain = assertOutsideRepoAgent(logicalBrain);
  // A directory provider can run inside another plugin's process.
  const { TR_PLUGIN_ID: pluginId, TR_PLUGIN_STATE_DIR: stateDir, TR_COMMAND_STORE: store } = process.env;
  const ownStateDir = !pluginId || pluginId === 'composable-cli' ? stateDir : undefined;
  const configured = store || (ownStateDir && path.join(ownStateDir, 'commands'));
  if (configured) {
    const absolute = path.resolve(configured);
    const target = inside(logicalBrain, absolute) ? path.join(brain, path.relative(logicalBrain, absolute)) : absolute;
    if (inside(brain, target)) {
      try { if (assertOutsideRepoAgent(target) === target) return target; }
      catch { /* An invalid override does not change the default store. */ }
    }
  }
  const fallback = path.join(brain, 'plugin-state', 'composable-cli', 'commands');
  if (assertOutsideRepoAgent(fallback) !== fallback) throw new Error('Unsafe command store path');
  return fallback;
}

export function assertStoreWrite(file) {
  const root = storeRoot();
  const target = path.resolve(file);
  if ((target !== root && !inside(root, target)) || assertOutsideRepoAgent(target) !== target) {
    throw new Error(`Unsafe command store write path: ${file}`);
  }
  return target;
}

export function bucketName({ scope, project, group }) {
  if (scope === 'global') return 'global';
  if (scope === 'group' && typeof group === 'string' && groupIdPattern.test(group)) return `group-${group}`;
  if (scope === 'project' && typeof project === 'string' && project.trim()) {
    return `project-${sha256(project).slice(0, 16)}`;
  }
  throw new Error('Command metadata needs a valid scope and owner');
}

export function bucketFor(metadata) {
  return path.join(storeRoot(), bucketName(metadata));
}

export function atomicStoreWrite(file, data, mode = 0o600) {
  const target = assertStoreWrite(file);
  const temporary = `${target}.tmp-${randomUUID()}`;
  fs.mkdirSync(path.dirname(target), { recursive: true });
  try {
    fs.writeFileSync(temporary, data, { flag: 'wx', mode });
    fs.renameSync(temporary, target);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}
