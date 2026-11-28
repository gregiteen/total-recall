/**
 * Which brains recall reads.
 *
 * By default recall reads two brains: the global one and the project brain the
 * working directory resolves to. A selection replaces that default with any
 * registered brains: one, several, or all of them. It can be given on a call
 * or saved.
 *
 * A saved selection belongs to the place it was made. It is keyed by the
 * working directory's project brain (or the global brain when there is none),
 * so selecting brains in one repository does not change what recall reads in
 * another. It lives in the global brain's `config/brain-selection.json`,
 * beside the on/off switches.
 *
 * Selecting a brain only chooses what is read. Nothing here writes to, copies
 * or merges a brain. A brain that is switched off is never read.
 *
 * Portability (open source): no brain, repo or path is hardcoded.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { globalBrainDirFor, listLocalBrains, findLocalBrain, readBrainToggles } from './brain-registry.mjs';

function selectionPath(globalBrainDir) {
  return path.join(globalBrainDir, 'config', 'brain-selection.json');
}

function readAll(globalBrainDir) {
  try {
    const data = JSON.parse(fs.readFileSync(selectionPath(globalBrainDir), 'utf8'));
    return data && typeof data === 'object' && !Array.isArray(data) ? data : {};
  } catch {
    return {};
  }
}

/** The key a saved selection is stored under: the brain the caller works in. */
export function selectionScope({ globalBrainDir = globalBrainDirFor(), project = null } = {}) {
  return path.resolve(project?.brainDir || globalBrainDir);
}

/** `{ all, brains }` saved for a scope, or null when recall uses its default there. */
export function readBrainSelection(scope, { globalBrainDir = globalBrainDirFor() } = {}) {
  const entry = readAll(globalBrainDir)[path.resolve(scope)];
  if (!entry || typeof entry !== 'object') return null;
  const all = entry.all === true;
  const brains = Array.isArray(entry.brains)
    ? [...new Set(entry.brains.filter((dir) => typeof dir === 'string' && dir).map((dir) => path.resolve(dir)))]
    : [];
  return all || brains.length ? { all, brains: all ? [] : brains } : null;
}

/** Save a selection for a scope, or clear it with null. Written atomically. */
export function writeBrainSelection(scope, selection, { globalBrainDir = globalBrainDirFor() } = {}) {
  const data = readAll(globalBrainDir);
  const key = path.resolve(scope);
  const brains = selection?.all ? [] : [...new Set((selection?.brains || []).map((dir) => path.resolve(dir)))];
  if (!selection || (!selection.all && !brains.length)) delete data[key];
  else data[key] = { all: selection.all === true, brains };

  const file = selectionPath(globalBrainDir);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
  return readBrainSelection(key, { globalBrainDir });
}

function expandHome(value) {
  const text = String(value || '').trim();
  if (text === '~') return os.homedir();
  return text.startsWith('~/') ? path.join(os.homedir(), text.slice(2)) : text;
}

/** A path that holds a brain although nobody registered it. Read on request only. */
function unregisteredBrainAt(query, toggles) {
  const abs = path.resolve(expandHome(query));
  for (const [brainDir, root] of [[path.join(abs, '.agent', 'skills', 'total-recall'), abs], [abs, null]]) {
    if (!fs.existsSync(path.join(brainDir, 'memory-vault'))) continue;
    return { name: path.basename(root || brainDir), kind: 'project', brainDir, root,
      enabled: toggles[brainDir] !== false, active: false, exists: true, nodes: null, registered: false };
  }
  return null;
}

/** Find one brain by `global`, name, repository path or brain path. */
export function findBrain(brains, query, { toggles = {} } = {}) {
  const wanted = expandHome(query);
  return findLocalBrain(brains, wanted) || (wanted ? unregisteredBrainAt(wanted, toggles) : null);
}

/**
 * Resolve the brains one recall call reads.
 *
 * Precedence: brains named on the call (`named`, `all`, or a `--global` /
 * `--project` layer, which combine with `named`), then the saved selection for
 * this scope, then the default of global plus the working directory's project.
 *
 * @param {{ layer?: 'auto'|'global'|'project', named?: string[], all?: boolean,
 *   globalBrainDir?: string, project?: { brainDir: string, projectRoot?: string } | null }} [options]
 * @returns {{ targets: Array<object>, skipped: Array<object>, unknown: string[],
 *   source: 'call'|'selection'|'default', brains: Array<object> }}
 *   Each target carries `label` (`global`, `project` or the brain's name) and
 *   `home`: true for the global brain and the working directory's project
 *   brain, the only brains recall may write derived state to.
 */
export function resolveRecallBrains(options = {}) {
  const globalBrainDir = path.resolve(options.globalBrainDir || globalBrainDirFor());
  const project = options.project || null;
  const projectDir = project ? path.resolve(project.brainDir) : null;
  const layer = options.layer || 'auto';
  const named = (options.named || []).filter(Boolean);
  const toggles = readBrainToggles(globalBrainDir);
  const brains = listLocalBrains({ globalBrainDir, activeProject: project });
  const globalBrain = brains.find((b) => b.kind === 'global');
  const projectBrain = projectDir ? brains.find((b) => b.brainDir === projectDir) : null;

  const picked = [];
  const unknown = [];
  const add = (brain) => {
    if (brain && !picked.some((b) => b.brainDir === brain.brainDir)) picked.push(brain);
  };
  const addAll = () => brains.filter((b) => b.exists).forEach(add);

  let source = 'default';
  if (options.all || named.length || layer !== 'auto') {
    source = 'call';
    if (options.all) addAll();
    else {
      if (layer === 'global') add(globalBrain);
      if (layer === 'project') add(projectBrain);
      for (const query of named) {
        const brain = findBrain(brains, query, { toggles });
        if (brain) add(brain);
        else unknown.push(query);
      }
    }
  } else {
    const saved = readBrainSelection(selectionScope({ globalBrainDir, project }), { globalBrainDir });
    if (saved) {
      source = 'selection';
      if (saved.all) addAll();
      else {
        for (const dir of saved.brains) {
          const brain = brains.find((b) => b.brainDir === dir) || unregisteredBrainAt(dir, toggles);
          if (brain) add(brain);
          else unknown.push(dir);
        }
      }
    } else {
      add(globalBrain);
      add(projectBrain);
    }
  }

  const describe = (brain) => {
    const isProject = brain.brainDir === projectDir && (layer === 'project' || brain.kind !== 'global');
    return { ...brain, home: brain.brainDir === globalBrainDir || brain.brainDir === projectDir,
      label: isProject ? 'project' : brain.kind === 'global' ? 'global' : brain.name };
  };
  return {
    targets: picked.filter((b) => b.enabled).map(describe),
    skipped: picked.filter((b) => !b.enabled).map(describe),
    unknown,
    source,
    brains,
  };
}

/**
 * Resolve the brains one write (remember, edit, forget) names with `--brain`.
 *
 * A write is always named on the call: the saved recall selection never
 * redirects one. Everything is checked before the first write, so a bad name
 * cannot leave a write half done across brains.
 *
 * @returns {Array<object>} Each target carries `layer` (`global` or `project`)
 *   and `cwd`: the repository the command must run in, or null for the global
 *   brain.
 */
export function resolveWriteBrains(named, options = {}) {
  const globalBrainDir = path.resolve(options.globalBrainDir || globalBrainDirFor());
  const toggles = readBrainToggles(globalBrainDir);
  const brains = listLocalBrains({ globalBrainDir, activeProject: options.project || null });
  const targets = [];
  for (const query of (named || []).filter(Boolean)) {
    const brain = findBrain(brains, query, { toggles });
    if (!brain) {
      throw new Error(`No single brain matches "${query}". Known brains: ${brains.map((b) => b.name).join(', ')}`);
    }
    if (!brain.enabled) {
      throw new Error(`The ${brain.name} brain is switched off. Switch it on first: total-recall brain on ${brain.kind === 'global' ? 'global' : brain.brainDir}`);
    }
    if (targets.some((t) => t.brainDir === brain.brainDir)) continue;
    if (brain.kind === 'global') { targets.push({ ...brain, layer: 'global', cwd: null }); continue; }
    const agentDir = path.dirname(path.dirname(brain.brainDir));
    const root = brain.root || (['.agent', '.agents'].includes(path.basename(agentDir)) ? path.dirname(agentDir) : null);
    if (!root || !fs.existsSync(root)) {
      throw new Error(`The ${brain.name} brain has no repository folder to write from: ${brain.brainDir}`);
    }
    targets.push({ ...brain, layer: 'project', cwd: path.resolve(root) });
  }
  return targets;
}
