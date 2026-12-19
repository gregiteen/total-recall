import { it, expect } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { bundledSkillManifest, sha256 } from 'tr-plugin-skill-manager/bundled-skills';
import { readScaffoldSkillArtifact } from '../../scripts/scaffold-skill-artifact.mjs';
import { syncScaffold } from '../../scripts/sync-scaffold.mjs';

const root = resolve(import.meta.dirname, '../..');

it('checks the published projection against every tracked scaffold asset', () => {
  const manifest = bundledSkillManifest();
  const differences = [];
  for (const skill of manifest.skills) for (const file of skill.files) {
    const name = join(manifest.prefix, skill.skillId, file.path);
    if (sha256(readFileSync(join(root, name))) !== file.sha256) differences.push(name);
  }
  expect(differences).toEqual([]);
  expect(syncScaffold(root, { check: true }).drift).toEqual([]);
});

it('rejects a stale package even with a matching dependency version', () => {
  const fixture = mkdtempSync(join(tmpdir(), 'artifact-'));
  try {
    const lock = JSON.parse(readFileSync(join(root, 'package-lock.json')));
    lock.packages['node_modules/tr-plugin-skill-manager'].integrity = 'stale';
    writeFileSync(join(fixture, 'package-lock.json'), JSON.stringify(lock));
    writeFileSync(join(fixture, 'package.json'), readFileSync(join(root, 'package.json')));
    expect(() => readScaffoldSkillArtifact(fixture)).toThrow(/integrity differs/);
  } finally { rmSync(fixture, { recursive: true, force: true }); }
});
