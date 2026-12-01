import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { builtinCommandNames } from './command.mjs';
import { isV2Command } from './contract.mjs';
import { parseDocument } from './ssss-documents.mjs';
import { globalAgentDir, globalBrain, groupIdPattern, bucketFor, bucketName, storeRoot } from './store-paths.mjs';
import { brainProjectId, projectIdentity, projectRoot } from './project-identity.mjs';

export { storeRoot, bucketFor, assertOutsideRepoAgent } from './store-paths.mjs';
export { brainProjectId, projectIdentity, projectRoot } from './project-identity.mjs';
export const commandNamePattern = /^[a-z][a-z0-9-]{0,63}$/;
export const scopes = ['project', 'group', 'global'];

export function directoryEntries(dir) {
  try { return fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
}

export function nodeId(explicit) {
  return explicit || process.env.TR_NODE_ID || os.hostname();
}

export function targetsNode({ nodes }, node) {
  return nodes === undefined || (Array.isArray(nodes) &&
    nodes.every(id => typeof id === 'string' && id.trim()) &&
    (nodes.length === 0 || nodes.includes(node)));
}

export function groupIds(cwd, identity = projectIdentity(cwd)) {
  const project = brainProjectId(projectRoot(cwd));
  return directoryEntries(path.join(globalBrain(), 'groups')).flatMap(entry => {
    if (!entry.isFile() || !entry.name.endsWith('.md')) return [];
    const id = entry.name.slice(0, -3);
    if (!groupIdPattern.test(id)) return [];
    try {
      const { data } = parseDocument(fs.readFileSync(path.join(entry.parentPath, entry.name), 'utf8'));
      return Array.isArray(data.members) && data.members.some(member => member && (member === project || member === identity))
        ? [id] : [];
    } catch { return []; }
  });
}

export function legacyGroupDir(id) {
  return path.join(globalAgentDir(), 'commands', 'groups', id);
}

export function releasedGeneration(root = storeRoot()) {
  const pointer = path.join(root, 'released');
  const stat = fs.lstatSync(pointer, { throwIfNoEntry: false });
  if (!stat) return null;
  if (stat.isDirectory()) return pointer;
  if (stat.isSymbolicLink()) {
    const target = fs.readlinkSync(pointer);
    if (/^\.release-[a-f0-9-]{36}$/.test(target)) {
      const generation = path.join(root, target);
      if (fs.lstatSync(generation, { throwIfNoEntry: false })?.isDirectory()) return generation;
    }
  }
  throw new Error('Unsafe released command store');
}

export function storeEntries(root = storeRoot()) {
  const result = [];
  for (const bucket of directoryEntries(root)) {
    if (!bucket.isDirectory() || !/^(?:global|project-[a-f0-9]{16}|group-[a-z0-9_-]+)$/i.test(bucket.name)) continue;
    const dir = path.join(root, bucket.name);
    for (const file of directoryEntries(dir)) {
      if (!file.isFile() || !file.name.endsWith('.md')) continue;
      const name = file.name.slice(0, -3);
      if (!commandNamePattern.test(name) || builtinCommandNames().has(name)) continue;
      const documentPath = path.join(dir, file.name);
      const commandPath = path.join(dir, `${name}.mjs`);
      try {
        const { data: metadata } = parseDocument(fs.readFileSync(documentPath, 'utf8'));
        if (metadata.type !== 'cli_command' || metadata.name !== name || !fs.lstatSync(commandPath, { throwIfNoEntry: false })?.isFile()) continue;
        bucketName(metadata); // Validate ownership without trusting the directory's name.
        result.push({ scope: metadata.scope, dir, name, path: commandPath, documentPath, metadata });
      } catch { /* Ignore incomplete or invalid registrations during discovery. */ }
    }
  }
  return result;
}

export function scopedStoreEntries({ cwd = process.cwd(), node, groups, localOnly = false } = {}) {
  const root = storeRoot();
  const identity = projectIdentity(cwd);
  const targetNode = nodeId(node);
  const groupOrder = groups ?? groupIds(cwd, identity);
  const local = storeEntries(root);
  const generation = localOnly ? null : releasedGeneration(root);
  const released = generation ? storeEntries(generation) : [];
  return scopes.flatMap(scope => [local, released].flatMap(entries => entries
    .filter(entry => {
      const meta = entry.metadata;
      return meta.scope === scope && targetsNode(meta, targetNode) &&
        (scope !== 'project' || meta.project === identity) &&
        (scope !== 'group' || groupOrder.includes(meta.group));
    })
    .sort((a, b) => groupOrder.indexOf(a.metadata.group) - groupOrder.indexOf(b.metadata.group))));
}

export function entryTargets(entries) {
  const targets = new Map();
  for (const entry of entries) {
    const key = `${entry.scope}:${entry.dir}`;
    if (!targets.has(key)) {
      targets.set(key, { scope: entry.scope, dir: entry.dir, names: new Set() });
    }
    targets.get(key).names.add(entry.name);
  }
  return [...targets.values()];
}

export function storeCommandDirectories(cwd = process.cwd(), options = {}) {
  // Core invokes these files with argv. Composition supplies the v2 context and risk gate.
  const entries = scopedStoreEntries({ ...options, cwd }).filter(({ metadata, path: file }) =>
    (metadata.risk === 'read' || metadata.risk === 'write') && !isV2Command(file));
  return entryTargets(entries);
}

export function resolveStoreCommand(name, options = {}) {
  const found = scopedStoreEntries(options).find(entry => entry.name === name && (!options.owner ||
    (entry.scope === options.owner.scope && (entry.scope !== 'group' || entry.metadata.group === options.owner.group))));
  return { path: found?.path ?? null, scope: found?.scope ?? null };
}
