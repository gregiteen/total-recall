import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const hook = fileURLToPath(new URL('./native-rule-delivery-pilot-hook.mjs', import.meta.url));
const quote = text => "'" + text.replaceAll("'", "'\\''") + "'";
const digest = text => createHash('sha256').update(text).digest('hex');
const settingsPath = (harness, home) => {
  if (harness === 'claude') return path.join(home, '.claude', 'settings.json');
  if (harness === 'grok') return path.join(home, '.grok', 'hooks', 'total-recall-preflight.json');
  return path.join(home, '.pi', 'agent', 'extensions', 'total-recall-preflight.ts');
};

async function replace(file, text) {
  const pending = file + '.rule-delivery-' + process.pid;
  const mode = (await fs.stat(file)).mode & 0o777;
  try {
    await fs.writeFile(pending, text, { flag: 'wx', mode });
    await fs.rename(pending, file);
  } finally { await fs.rm(pending, { force: true }); }
}

export async function settingsFor(harness, original, { owner, scope, installed }) {
  const adapterPath = name => pathToFileURL(path.join(owner, 'src', 'gate-adapters', name + '.mjs')).href;
  if (harness === 'pi') {
    const { makePiPilotExtension } = await import(adapterPath(harness));
    assert(original.startsWith('// Total Recall preflight gate.'), 'Pi extension is not the managed Total Recall gate');
    return makePiPilotExtension(hook, scope, installed);
  }
  const module = await import(adapterPath(harness));
  const adapter = module.default;
  const settings = JSON.parse(original);
  const currentGate = settings.hooks?.PreToolUse?.flatMap(group => group.hooks || [])
    .filter(item => item.command === 'total-recall preflight gate --harness ' + harness);
  assert.equal(currentGate?.length, 1, 'Expected exactly one existing managed ' + harness + ' gate');
  const staging = await fs.mkdtemp(path.join(os.tmpdir(), 'tr-native-hooks-'));
  try {
    const file = settingsPath(harness, staging);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, original, { mode: 0o600 });
    const commandFor = operation => ['node', hook, scope, installed, harness, operation].map(quote).join(' ');
    adapter.install({ home: staging, nativeDelivery: true, commandFor });
    return await fs.readFile(file, 'utf8');
  } finally { await fs.rm(staging, { recursive: true, force: true }); }
}

export async function run(mode, harness, project, owner, installedPath, home = os.homedir()) {
  assert(['plan', 'apply', 'check', 'rollback'].includes(mode));
  assert(['claude', 'pi', 'grok'].includes(harness));
  const scope = await fs.realpath(project);
  const installed = await fs.realpath(installedPath);
  assert(/^\/[\w./-]+$/.test(hook), 'The native pilot CLI requires a shell-safe path');
  const file = settingsPath(harness, home);
  const backup = file + '.before-native-rule-delivery.json';
  const current = await fs.readFile(file, 'utf8');
  if (mode === 'rollback' || mode === 'check') {
    const saved = JSON.parse(await fs.readFile(backup, 'utf8'));
    assert.equal(saved.scope, scope);
    if (mode === 'check') {
      assert.equal(digest(current), saved.installedHash, 'Pilot settings differ from the verified configuration');
      console.log(JSON.stringify({ harness, scope, installed: true, file, backup }));
    } else {
      assert.equal(digest(current), saved.installedHash, 'Hook settings changed since installation');
      await replace(file, saved.original);
      assert.equal(await fs.readFile(file, 'utf8'), saved.original);
      console.log(JSON.stringify({ harness, scope, restored: file }));
    }
    return;
  }
  const proposed = await settingsFor(harness, current, { owner, scope, installed });
  assert.notEqual(proposed, current, 'Nothing to install');
  if (mode === 'plan') {
    console.log(JSON.stringify({ harness, scope, file, backup, planned: true }));
    return;
  }
  const record = JSON.stringify({ scope, original: current, installedHash: digest(proposed) });
  try { await fs.writeFile(backup, record, { mode: 0o600, flag: 'wx' }); }
  catch (error) {
    if (error.code !== 'EEXIST') throw error;
    assert.equal(await fs.readFile(backup, 'utf8'), record, 'A different rollback baseline exists');
  }
  assert.equal(await fs.readFile(file, 'utf8'), current, 'Hook settings changed while staging the pilot');
  await replace(file, proposed);
  assert.equal(await fs.readFile(file, 'utf8'), proposed);
  console.log(JSON.stringify({ harness, scope, installed: true, file, backup }));
}
