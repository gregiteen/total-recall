import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { preparePluginDependencies } from './plugin-dependencies.mjs';
import { DEFAULT_PLUGIN_IDS } from './default-plugins.mjs';
import { bundledPluginSource } from './plugin-loader.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..', '..');

function tempPlugin(deps) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-plugindeps-'));
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'tr-plugin-fixture', version: '1.0.0', dependencies: deps }));
  return dir;
}

describe('preparePluginDependencies', () => {
  it('links a host dependency into the plugin without downloading it', () => {
    const dir = tempPlugin({ express: '^5.2.1' });
    preparePluginDependencies(dir);
    const linked = path.join(dir, 'node_modules', 'express');
    expect(fs.existsSync(linked)).toBe(true);
    // A symlink to the host copy, not a fresh install.
    expect(fs.lstatSync(linked).isSymbolicLink()).toBe(true);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('is idempotent when the dependency is already wired', () => {
    const dir = tempPlugin({ express: '^5.2.1' });
    preparePluginDependencies(dir);
    expect(() => preparePluginDependencies(dir)).not.toThrow();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('keeps a valid plugin-owned dependency when the host has a different version', () => {
    const dir = tempPlugin({ express: '1.0.0' });
    const owned = path.join(dir, 'node_modules', 'express');
    try {
      fs.mkdirSync(owned, { recursive: true });
      const manifest = path.join(owned, 'package.json');
      fs.writeFileSync(manifest, JSON.stringify({ name: 'express', version: '1.0.0' }));
      expect(() => preparePluginDependencies(dir)).not.toThrow();
      expect(fs.lstatSync(owned).isSymbolicLink()).toBe(false);
      expect(JSON.parse(fs.readFileSync(manifest, 'utf8')).version).toBe('1.0.0');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses to report success with an incompatible existing owner dependency', () => {
    const dir = tempPlugin({ express: '^5.2.1' });
    const owned = path.join(dir, 'node_modules', 'express');
    try {
      fs.mkdirSync(owned, { recursive: true });
      const manifest = path.join(owned, 'package.json');
      const original = JSON.stringify({ name: 'express', version: '1.0.0' });
      fs.writeFileSync(manifest, original);
      expect(() => preparePluginDependencies(dir)).toThrow(/existing plugin dependency/i);
      expect(fs.readFileSync(manifest, 'utf8')).toBe(original);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects a dependency the host cannot satisfy', () => {
    const dir = tempPlugin({ 'definitely-not-a-real-package-xyz': '^1.0.0' });
    // A dependency absent from the host surfaces as a module-resolution failure,
    // which is the intended fail-closed behavior.
    expect(() => preparePluginDependencies(dir)).toThrow(/Cannot find module|unavailable/);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('every scaffold plugin that declares deps gets them wired by init', () => {
    // init used to prepare only auth, so mesh shipped without express and every
    // plugin command in that scope died on an unrelated missing import.
    const src = fs.readFileSync(path.join(repoRoot, 'src', 'cli', 'init.mjs'), 'utf8');
    expect(src).toMatch(/installedPluginsDir/);
    expect(src).toMatch(/preparePluginDependencies\(target\)/);
    // The wiring must run after the skill tree is copied into the brain.
    const copyIdx = src.indexOf('copyDirMerge(skillSrc, skillDest');
    const wireIdx = src.indexOf('preparePluginDependencies(target)');
    expect(copyIdx).toBeGreaterThan(-1);
    expect(wireIdx).toBeGreaterThan(copyIdx);

  });

  // Test each actual default independently, including the npm-supplied owner.
  // A single stale pin must not hide the other incompatible defaults.
  const scaffoldPlugins = path.join(repoRoot, 'scaffold', '.agent', 'skills', 'total-recall', 'plugins');
  const ids = [...new Set([...DEFAULT_PLUGIN_IDS, ...fs.readdirSync(scaffoldPlugins).filter(id => fs.existsSync(path.join(scaffoldPlugins, id, 'package.json')))])];
  it.each(ids)('wires declared dependencies for %s from the actual host', (id) => {
    const source = bundledPluginSource(id);
    const manifest = JSON.parse(fs.readFileSync(path.join(source, 'package.json'), 'utf8'));
    const dir = tempPlugin(manifest.dependencies || {});
    try {
      expect(() => preparePluginDependencies(dir), `${id} declares unwireable deps`).not.toThrow();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
