#!/usr/bin/env node
/** Build the checked-in public scaffold from Skill Manager and Core's own templates. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { projectBundledSkills, verifyBundledProjection } from 'tr-plugin-skill-manager/bundled-skills';
import { readScaffoldSkillArtifact } from './scaffold-skill-artifact.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const stateManifest = 'total-recall/scripts/brain-state.json';
export const scaffoldVaultSeeds = [
  'concepts/cli-help-reference.md',
  'invariants/operating-instructions.md',
  'preferences/always-websearch-gap.md',
  'preferences/topic-research-sop.md',
].map(file => `total-recall/memory-vault/${file}`);
const pluginRoot = 'total-recall/plugins';

// The plugin tree has its own release lock. Core keeps these adjacent files
// and directories outside the owner's public skill package.
function inspectTree(dir, files, relative = '') {
  const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (!stat) return;
  assert(stat.isDirectory(), `Unsafe scaffold directory: ${relative || dir}`);
  if (relative === pluginRoot) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const file = relative ? `${relative}/${entry.name}` : entry.name;
    if (entry.isDirectory() && (file === pluginRoot || [...files].some(expected => expected.startsWith(file + '/')))) {
      inspectTree(path.join(dir, entry.name), files, file);
    } else {
      assert(entry.isFile() && files.has(file), `Unexpected scaffold path: ${file}`);
    }
  }
}

export function syncScaffold(root, { check = false } = {}) {
  const { manifest } = readScaffoldSkillArtifact(root);
  for (const directory of ['scaffold', 'scaffold/.agent']) {
    const stat = fs.lstatSync(path.join(root, directory), { throwIfNoEntry: false });
    assert(!stat || stat.isDirectory(), `Unsafe scaffold directory: ${directory}`);
  }
  const target = path.join(root, manifest.prefix);
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-scaffold-'));
  const projection = path.join(scratch, 'owner');
  try {
    projectBundledSkills(projection, manifest.revision);
    verifyBundledProjection(projection, manifest.revision);
    const files = manifest.skills.flatMap(skill => skill.files.map(({ path: relative, mode }) => ({
      relative: `${skill.skillId}/${relative}`, mode,
      source: path.join(projection, manifest.prefix, skill.skillId, relative),
    })));
    const coreState = fs.readFileSync(path.join(root, 'src/core/brain-state.json'));
    const ownerState = fs.readFileSync(path.join(projection, manifest.prefix, stateManifest));
    assert(coreState.equals(ownerState), 'Skill Manager projection must carry the canonical Core brain-state manifest');
    inspectTree(target, new Set([
      ...files.map(file => file.relative), ...scaffoldVaultSeeds, 'total-recall/.gitignore',
    ]));
    for (const file of scaffoldVaultSeeds) assert(fs.existsSync(path.join(target, file)), `Missing Core scaffold seed: ${file}`);
    const drift = [];
    for (const { relative, mode, source } of files) {
      const file = path.join(target, relative);
      const stat = fs.lstatSync(file, { throwIfNoEntry: false });
      if (stat && (stat.mode & 0o777) === mode && fs.readFileSync(file).equals(fs.readFileSync(source))) continue;
      drift.push(relative);
      if (check) continue;
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.copyFileSync(source, file);
      fs.chmodSync(file, mode);
    }
    if (check) assert(!drift.length, `Scaffold differs from the pinned inputs. Run npm run sync:scaffold.\n${drift.join('\n')}`);
    return { manifest, drift };
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values: { check } } = parseArgs({ options: { check: { type: 'boolean' } } });
  const { manifest, drift } = syncScaffold(root, { check });
  const count = manifest.skills.reduce((total, skill) => total + skill.files.length, 0);
  console.log(`Skill Manager projection ${manifest.revision}: ${count} files verified, ${drift.length} projection files changed`);
}
