import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { bundledSkillManifest } from 'tr-plugin-skill-manager/bundled-skills';
import { bundledPluginSource } from '../src/core/plugin-loader.mjs';

const name = 'tr-plugin-skill-manager';
const version = '1.2.14';
const integrity = 'sha512-PiqQRzKxdzKCNoosGwZ1bUd9xYJdhm9n9nZFyhWKiNjHIP5M7LOEBjS3gEhOHmd5nGIzD1QrcB450bSF50SjnQ==';
const revision = '9c08407628e22ad94d4488aa513483d1f044006916c6599e899c6fe0860e36f7';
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
