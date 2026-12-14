#!/usr/bin/env node
/** Prepublication gate: prove all shipped defaults can use the installed host. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_PLUGIN_IDS } from '../src/core/default-plugins.mjs';
import { bundledPluginSource } from '../src/core/plugin-loader.mjs';
import { preparePluginDependencies } from '../src/core/plugin-dependencies.mjs';

const results = [];
for (const id of DEFAULT_PLUGIN_IDS) {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-default-compat-'));
  try {
    const source = bundledPluginSource(id);
    const manifest = JSON.parse(fs.readFileSync(path.join(source, 'package.json'), 'utf8'));
    const plugin = JSON.parse(fs.readFileSync(path.join(source, 'plugin.json'), 'utf8'));
    if (plugin.id !== id || plugin.version !== manifest.version) throw new Error('Plugin identity/version differs from package metadata');
    fs.writeFileSync(path.join(fixture, 'package.json'), JSON.stringify(manifest));
    preparePluginDependencies(fixture);
    results.push({ id, version: manifest.version, ok: true });
  } catch (error) {
    results.push({ id, ok: false, error: error.message });
  } finally {
    fs.rmSync(fixture, { recursive: true, force: true });
  }
}
const failed = results.filter(result => !result.ok);
console.log(JSON.stringify({ ok: failed.length === 0, checked: results.length, passed: results.length - failed.length, failed: failed.length, results }, null, 2));
if (failed.length) process.exitCode = 1;
