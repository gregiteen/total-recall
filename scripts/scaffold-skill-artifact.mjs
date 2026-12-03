import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { bundledSkillManifest } from 'tr-plugin-skill-manager/bundled-skills';
import { bundledPluginSource } from '../src/core/plugin-loader.mjs';

const name = 'tr-plugin-skill-manager';
const version = '1.2.6';
const integrity = 'sha512-k/Mx9566bDAToqfYUmQ1SwzD6qTvViaLte8PfyI8lHaRDS2O7FNCh2TY2rEu5vwYe4fX9G6frZ9EW4TnPfP3fg==';
const revision = '3d422461e2539e1ab5c0baef739aa72f357ebc341ccf84f4591ec5e3b48ec69e';
const json = file => JSON.parse(fs.readFileSync(file, 'utf8'));

export function readScaffoldSkillArtifact(root) {
  const source = bundledPluginSource('skill-manager');
  const pkg = json(path.join(root, 'package.json'));
  assert.equal(pkg.dependencies?.[name], version, 'Skill Manager must be an exact runtime dependency');
  assert(!pkg.devDependencies?.[name], 'Skill Manager must only be declared as a runtime dependency');
  const lock = json(path.join(root, 'package-lock.json')).packages;
  assert.equal(lock[''].dependencies?.[name], version, 'Skill Manager npm lock must require the runtime dependency');
  const locked = lock[`node_modules/${name}`];
  assert.equal(locked?.version, version, 'Skill Manager npm lock version differs from the scaffold pin');
  assert.equal(locked?.integrity, integrity, 'Skill Manager npm lock integrity differs from the scaffold pin');
  assert(!locked?.dev, 'Skill Manager npm lock marks the runtime as development only');
  const installed = json(path.join(source, 'package.json'));
  assert.equal(installed.name, name, 'Unexpected Skill Manager package');
  assert.equal(installed.version, version, 'Installed Skill Manager differs from the scaffold pin');
  const plugin = json(path.join(source, 'plugin.json'));
  assert.equal(plugin.id, 'skill-manager');
  assert.equal(plugin.version, version);
  assert(fs.statSync(path.join(source, 'LICENSE')).isFile(), 'Skill Manager runtime license is missing');
  const manifest = bundledSkillManifest();
  assert.equal(manifest.schema, 1, 'Unsupported Skill Manager projection schema');
  assert.equal(manifest.prefix, 'scaffold/.agent/skills', 'Unexpected Skill Manager projection prefix');
  assert.equal(manifest.revision, revision, 'Skill Manager projection differs from the scaffold pin');
  assert(!fs.lstatSync(path.join(root, manifest.prefix, 'total-recall', 'plugins', plugin.id), { throwIfNoEntry: false }),
    'Skill Manager runtime belongs in the npm dependency, outside the Core scaffold');
  return { source, manifest };
}
