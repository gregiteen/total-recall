// Disposable brains for specs: a global brain and registered project brains
// under one temporary root. Never an operational brain.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { buildLocalSearchIndex } from '../../src/core/fast-recall.mjs';
import { safeStringify } from '../../src/core/vault.mjs';

/** Write memories ([slug, title, body]) into a brain and build its local index. */
export function writeBrain(brainDir, memories) {
  const vaultDir = path.join(brainDir, 'memory-vault');
  const derivedDir = path.join(brainDir, 'memory-derived');
  fs.mkdirSync(vaultDir, { recursive: true });
  const nodes = memories.map(([slug, title, body]) => {
    const node = { type: 'memory', slug, title, body, category: 'facts', importance: 3, priority: 'normal',
      status: 'active', tags: [], created: '2026-01-01T00:00:00Z', updated: '2026-01-01T00:00:00Z' };
    const file = path.join(vaultDir, 'facts', `${slug}.md`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, safeStringify(body, node));
    return { ...node, _filePath: file };
  });
  buildLocalSearchIndex(nodes, { vaultDir, derivedDir });
  return { brainDir, vaultDir, derivedDir };
}

/** A global brain plus one registered project brain per entry of `projects`. */
export function createBrains(root, { global = [], projects = {} } = {}) {
  const agentDir = path.join(root, 'agent');
  const globalBrainDir = path.join(agentDir, 'skills', 'total-recall');
  writeBrain(globalBrainDir, global);
  const registry = [];
  const brains = {};
  for (const [name, memories] of Object.entries(projects)) {
    const repo = path.join(root, 'repos', name);
    const brainDir = path.join(repo, '.agent', 'skills', 'total-recall');
    brains[name] = { repo, ...writeBrain(brainDir, memories) };
    registry.push({ name, path: repo, brainDir });
  }
  fs.mkdirSync(path.join(globalBrainDir, 'config'), { recursive: true });
  fs.writeFileSync(path.join(globalBrainDir, 'config', 'project-registry.json'), JSON.stringify(registry));
  return { agentDir, globalBrainDir, brains };
}

/** Every file under a directory with its content hash and modification time. */
export function snapshot(dir) {
  const out = {};
  const walk = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else out[path.relative(dir, full)] = `${crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex')}:${fs.statSync(full).mtimeMs}`;
    }
  };
  walk(dir);
  return out;
}
