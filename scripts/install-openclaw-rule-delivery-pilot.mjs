import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';

const cli = fileURLToPath(new URL('../bin/total-recall.mjs', import.meta.url));
const files = ['package.json', 'openclaw.plugin.json', 'index.js', 'gate-client.js', 'gate.json'];
const digest = record => createHash('sha256').update(JSON.stringify(record)).digest('hex');

export async function run(mode, project, owner) {
  assert(['plan', 'apply', 'check', 'rollback'].includes(mode));
  const scope = await fs.realpath(project);
  const home = os.homedir();
  const state = path.join(home, '.openclaw');
  const dir = path.join(state, 'total-recall-gate');
  const manifest = path.join(state, 'total-recall-gate.before-native-rule-delivery.json');
  const { openclawAdapter } = await import(pathToFileURL(path.join(owner, 'src', 'gate-adapters', 'openclaw.mjs')).href);
  const env = { ...process.env };
  delete env.OPENCLAW_STATE_DIR;
  delete env.OPENCLAW_CONFIG_PATH;
  const snapshot = async () => Object.fromEntries(await Promise.all(files.map(async name =>
    [name, await fs.readFile(path.join(dir, name), 'utf8')])));
  const executable = () => {
    const checked = openclawAdapter.verify({ home, env });
    assert(checked.installed, checked.note || 'OpenClaw did not load the gate.');
  };
  const reload = () => {
    const result = spawnSync('openclaw', ['plugins', 'reload', 'total-recall-gate', '--accept-capabilities', '--json'],
      { env, encoding: 'utf8', timeout: 25000 });
    if (result.status !== 0) throw new Error('OpenClaw could not reload the gate: ' + (result.stderr || result.error?.message || 'no result'));
  };
  async function restore(original) {
    for (const [name, contents] of Object.entries(original)) {
      const pending = path.join(dir, name + '.rollback-' + process.pid);
      await fs.writeFile(pending, contents, { flag: 'wx' });
      await fs.rename(pending, path.join(dir, name));
    }
    reload();
    assert.equal(digest(await snapshot()), digest(original));
    executable();
  }
  const current = await snapshot();
  if (mode === 'check' || mode === 'rollback') {
    const saved = JSON.parse(await fs.readFile(manifest, 'utf8'));
    assert.equal(saved.scope, scope);
    assert.equal(saved.installedHash, digest(current), 'OpenClaw gate files changed since activation');
    if (mode === 'rollback') await restore(saved.original);
    else {
      assert.deepEqual(JSON.parse(current['gate.json']).nativePilot, { scope, cli });
      executable();
    }
    console.log(JSON.stringify({ harness: 'openclaw', scope, installed: mode === 'check', manifest }));
    return;
  }
  executable();
  if (mode === 'plan') {
    console.log(JSON.stringify({ harness: 'openclaw', scope, file: dir, manifest, action: 'reload the existing gate plugin' }));
    return;
  }
  const saved = { scope, original: current };
  await fs.writeFile(manifest, JSON.stringify(saved), { mode: 0o600, flag: 'wx' });
  try {
    const result = openclawAdapter.install({ home, env, nativeDelivery: true, nativePilot: { scope, cli } });
    assert.equal(result.note, 'Loaded into the running gateway.', result.note || result.unsupported);
    executable();
    const installed = await snapshot();
    assert.deepEqual(JSON.parse(installed['gate.json']).nativePilot, { scope, cli });
    await fs.writeFile(manifest, JSON.stringify({ ...saved, installedHash: digest(installed) }), { mode: 0o600 });
    console.log(JSON.stringify({ harness: 'openclaw', scope, installed: true, manifest }));
  } catch (error) {
    await restore(current);
    throw error;
  }
}
