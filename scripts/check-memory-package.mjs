#!/usr/bin/env node
/** Inspect npm's actual artifact inventory and required native runtime; never publish or modify the package. */
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import Database from 'better-sqlite3';
import bcrypt from 'bcrypt';
import { scaffoldVaultSeeds, syncScaffold } from './sync-scaffold.mjs';
import { parseNpmPackInventory } from '../src/core/npm-pack-inventory.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { manifest } = syncScaffold(root, { check: true });
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
// A matching package.json version is not evidence that npm ran its native
// lifecycle build. Fail the fast release gate before starting the full suite.
const lock = JSON.parse(fs.readFileSync(path.join(root, 'package-lock.json'), 'utf8'));
for (const name of ['better-sqlite3', 'bcrypt']) {
  const version = lock.packages?.[`node_modules/${name}`]?.version;
  assert(version && pkg.allowScripts?.[`${name}@${version}`] === true,
    `Missing exact-version native install-script approval: ${name}@${version ?? 'unknown'}`);
}
const db = new Database(':memory:');
try {
  assert.equal(db.prepare('SELECT 1 AS ready').get().ready, 1, 'SQLite native runtime unavailable');
} finally { db.close(); }
const probe = 'total-recall-native-check';
assert(bcrypt.compareSync(probe, bcrypt.hashSync(probe, 4)), 'bcrypt native runtime unavailable');
const packed = spawnSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], { cwd: root, encoding: 'utf8' });
if (packed.error || packed.status !== 0) throw new Error(packed.error?.message || packed.stderr);
const inventory = parseNpmPackInventory(packed.stdout, pkg.name);
assert.equal(inventory.version, pkg.version);
const files = new Map(inventory.files.map(entry => [entry.path, entry]));
const memoryFiles = JSON.parse(fs.readFileSync(path.join(root, 'scripts', 'memory-package-files.json'), 'utf8'));
assert.equal(pkg.bin['total-recall'], 'bin/total-recall.mjs');
assert.equal(pkg.bin['total-recall-memory'], 'bin/total-recall-memory.mjs');
assert.equal(pkg.exports['.'], './src/server/index.mjs');
assert.equal(pkg.exports['./memory'], './src/server/memory-app.mjs');
for (const file of memoryFiles) {
  assert(files.has(file), `Missing declared file: ${file}`);
}
for (const file of ['src/cli/plugin/create.mjs', 'src/cli/update.mjs', 'src/server/routes/update.mjs', 'src/core/package-version.mjs', 'metadata.plugin.schema.json', 'scaffold/.agent/skills/total-recall/SKILL.md', 'scaffold/.agent/skills/total-recall/scripts/brain-state.json', 'frontend/dist/index.html']) {
  assert(files.has(file), `Missing compatible release surface: ${file}`);
}
for (const file of files.keys()) {
  assert(!/(^|\/)(node_modules|memory-derived|memory-inbox|logs)(\/|$)/.test(file), `Private state in package: ${file}`);
  assert(!/(^|\/)(secrets\.enc|\.env|\.npmrc)$/.test(file), `Credential state in package: ${file}`);
  assert(!/^(src|frontend)\/.*\.(spec|test)\./.test(file), `Runtime test in package: ${file}`);
  assert(!/^src\/server\/semantic-mesh-.*\.mjs$/.test(file), `Deferred Semantic Mesh runtime in base package: ${file}`);
  if (!file.endsWith('.mjs')) continue;
  const source = fs.readFileSync(path.join(root, file), 'utf8');
  // Literal relative imports only; computed child/template paths are checked below.
  const imports = source.matchAll(/(?:\bfrom\s+|\bimport\s*\(\s*|^\s*import\s+|\brequire\s*\(\s*)['"](\.[^'"\n]+)['"]/gm);
  for (const [, imported] of imports) {
    const target = path.posix.normalize(path.posix.join(path.posix.dirname(file), imported));
    if (memoryFiles.includes(file)) assert(files.has(target), `Missing memory import: ${file} -> ${target}`);
  }
  assert(!/\/Users\/[a-zA-Z0-9._-]+\//.test(source), `Private path in packed source: ${file}`);
}
for (const required of ['src/core/plugin-runner-child.mjs', 'templates/memory/SKILL.md']) assert(files.has(required));
const skillManager = `${manifest.prefix}/total-recall/plugins/skill-manager`;
for (const file of scaffoldVaultSeeds) assert(files.has(`${manifest.prefix}/${file}`), `Missing Core scaffold seed: ${file}`);
for (const { skillId, files: assets } of manifest.skills) {
  for (const { path: relative, mode } of assets) {
    const file = `${manifest.prefix}/${skillId}/${relative}`;
    assert.equal(files.get(file)?.mode, mode, `Missing skill asset or incorrect packaged mode: ${file}`);
  }
}
assert(![...files.keys()].some(file => file.startsWith(skillManager + '/')), 'Packed Core contains a duplicate Skill Manager runtime');
const authRoot = 'scaffold/.agent/skills/total-recall/plugins/auth';
for (const relative of ['plugin.json', 'src/server-auth.mjs', 'src/session-credentials.mjs', 'src/access-keys.mjs', 'src/google-oauth.mjs', 'src/routes/auth.mjs', 'src/routes/keys.mjs', 'src/secrets-gateway.mjs']) assert(files.has(`${authRoot}/${relative}`), `Missing bundled shared auth: ${relative}`);
for (const file of files.keys()) assert(!/^scaffold\/\.agent\/skills\/total-recall\/plugins\/[^/]+\/(?:.*\/)?\.(?:agent|agents|ssss|tr)(?:\/|$)/.test(file), `Private plugin brain in package: ${file}`);
for (const exported of Object.values(pkg.exports).filter(value => !value.includes('*'))) assert(files.has(exported.replace(/^\.\//, '')));
console.log(JSON.stringify({ ok: true, version: pkg.version, files: files.size, memoryFiles: memoryFiles.length, compatiblePluginScaffold: true, nativeDependencies: ['better-sqlite3', 'bcrypt'], unpackedBytes: inventory.unpackedSize }));
