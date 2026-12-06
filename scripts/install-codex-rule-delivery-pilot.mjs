import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const wrapper = fileURLToPath(new URL('./codex-rule-delivery-hook.mjs', import.meta.url));
const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";

export function pilotHookCommands(scope, installed) {
  return Object.fromEntries(['gate', 'session-start', 'codex-ack-post'].map(operation => [
    operation, ['node', wrapper, scope, installed, operation].map(quote).join(' '),
  ]));
}

async function withAppServer(scope, operation) {
  const child = spawn('codex', ['app-server'], { cwd: scope, stdio: ['pipe', 'pipe', 'pipe'] });
  const log = createInterface({ input: child.stdout });
  child.stderr.resume();
  let request = 0;
  const rpc = (method, params) => new Promise((resolve, reject) => {
    const id = ++request;
    const timeout = setTimeout(() => finish(reject, new Error(method + ' timed out')), 10000);
    function finish(callback, value) {
      clearTimeout(timeout);
      log.off('line', read);
      callback(value);
    }
    function read(raw) {
      let reply;
      try { reply = JSON.parse(raw); } catch { return; }
      if (reply.id !== id) return;
      if (reply.error) finish(reject, new Error(method + ': ' + reply.error.message));
      else finish(resolve, reply.result);
    }
    log.on('line', read);
    child.stdin.write(JSON.stringify({ id, method, params }) + '\n');
  });
  child.on('error', () => {});
  child.stdin.on('error', () => {});
  try {
    await rpc('initialize', { clientInfo: { name: 'total-recall-codex-rule-delivery', version: '1' },
      capabilities: { experimentalApi: true } });
    child.stdin.write(JSON.stringify({ method: 'initialized' }) + '\n');
    return await operation(rpc);
  } finally {
    log.close();
    child.stdin.end();
    child.kill();
  }
}

async function replaceFile(file, contents) {
  const staging = file + '.rule-delivery-' + process.pid;
  try {
    await fs.writeFile(staging, contents, { flag: 'wx', mode: (await fs.stat(file)).mode & 0o777 });
    await fs.rename(staging, file);
  } finally { await fs.rm(staging, { force: true }); }
}

/** Stage three exact hook entries and trust only those commands via the native config API. */
export async function run(mode, project, installedPath) {
  assert(['plan', 'apply', 'check', 'rollback'].includes(mode));
  const scope = await fs.realpath(project);
  const installed = await fs.realpath(installedPath);
  assert(/^\/[\w./-]+$/.test(wrapper), 'The pilot CLI must have a shell-safe path');
  const home = await fs.realpath(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'));
  const file = path.join(home, 'hooks.json');
  const backup = path.join(home, 'hooks.before-total-recall-rule-delivery.json');
  const trustBackup = path.join(home, 'hooks.before-total-recall-rule-delivery.trust.json');
  const current = await fs.readFile(file, 'utf8');
  const commands = pilotHookCommands(scope, installed);
  const changed = new Set(Object.values(commands));
  const discover = () => withAppServer(scope, async rpc =>
    (await rpc('hooks/list', { cwds: [scope] })).data[0].hooks.filter(hook => hook.sourcePath === file));
  const inspect = hooks => hooks.filter(hook => changed.has(hook.command));
  const summary = hooks => ({ scope, hooks: hooks.map(({ eventName, trustStatus, command }) => ({
    event: eventName, operation: Object.keys(commands).find(key => commands[key] === command), trust: trustStatus,
  })) });
  const writeTrust = async (rpc, hooks) => {
    if (!hooks.length) return;
    await rpc('config/batchWrite', { reloadUserConfig: true, edits: hooks.map(hook => ({
      keyPath: 'hooks.state.' + JSON.stringify(hook.key) + '.trusted_hash', value: hook.currentHash, mergeStrategy: 'upsert',
    })) });
  };
  const restore = async original => {
    await replaceFile(file, original);
    const saved = JSON.parse(await fs.readFile(trustBackup, 'utf8'));
    await withAppServer(scope, async rpc => {
      const hooks = (await rpc('hooks/list', { cwds: [scope] })).data[0].hooks;
      await writeTrust(rpc, hooks.filter(hook => saved.some(old => old.key === hook.key && old.currentHash === hook.currentHash)));
    });
  };
  function patch(original) {
    const settings = JSON.parse(original);
    const replacing = [
      ['PreToolUse', 'gate', 'total-recall preflight gate --harness codex'],
      ['SessionStart', 'session-start', 'total-recall preflight session-start --harness codex'],
    ];
    for (const [event, operation, old] of replacing) {
      const groups = settings.hooks[event];
      const matches = groups.filter(group => group.hooks.some(hook => hook.command === old));
      assert.equal(matches.length, 1, 'Expected exactly one existing ' + event + ' gate');
      const group = matches[0];
      assert.equal(group.hooks.length, 1, 'The existing gate shares its hook group');
      group.hooks[0].command = commands[operation];
      if (event === 'SessionStart') delete group.matcher;
    }
    (settings.hooks.PostToolUse ??= []).push({ matcher: 'Bash', hooks: [
      { type: 'command', command: commands['codex-ack-post'], timeout: 10 },
    ] });
    return JSON.stringify(settings, null, 2) + '\n';
  }
  if (mode === 'check') {
    const hooks = inspect(await discover());
    assert.equal(hooks.length, changed.size);
    assert(hooks.every(hook => hook.trustStatus === 'trusted'));
    console.log(JSON.stringify(summary(hooks)));
    return;
  }
  if (mode === 'rollback') {
    const original = await fs.readFile(backup, 'utf8');
    // Preserve any unrelated settings edited since activation.
    assert.equal(current, patch(original), 'Hooks changed since activation. Merge the saved entries by hand.');
    await restore(original);
    assert.equal(inspect(await discover()).length, 0);
    console.log(JSON.stringify({ scope, restored: file, backup }));
    return;
  }
  const proposed = patch(current);
  const before = await discover();
  if (mode === 'plan') {
    console.log(JSON.stringify({ scope, file, backup, operation: 'replace gate and lifecycle, add acknowledgment confirmation',
      existingHooks: before.length, plannedHooks: changed.size }));
    return;
  }
  const oldCommands = new Set(['total-recall preflight gate --harness codex', 'total-recall preflight session-start --harness codex']);
  const oldTrust = before.filter(hook => oldCommands.has(hook.command) && hook.trustStatus === 'trusted')
    .map(({ key, currentHash }) => ({ key, currentHash }));
  const backupOnce = async (destination, text) => {
    try { await fs.writeFile(destination, text, { mode: 0o600, flag: 'wx' }); }
    catch (error) {
      if (error.code !== 'EEXIST') throw error;
      assert.equal(await fs.readFile(destination, 'utf8'), text, 'A different rollback baseline exists');
    }
  };
  await backupOnce(backup, current);
  await backupOnce(trustBackup, JSON.stringify(oldTrust));
  assert.equal(await fs.readFile(file, 'utf8'), current, 'Hooks changed while staging the pilot');
  await replaceFile(file, proposed);
  try {
    await withAppServer(scope, async rpc => {
      const read = async () => (await rpc('hooks/list', { cwds: [scope] })).data[0].hooks.filter(hook => hook.sourcePath === file);
      const hooks = inspect(await read());
      assert.equal(hooks.length, changed.size);
      assert.equal(new Set(hooks.map(hook => hook.command)).size, changed.size);
      await writeTrust(rpc, hooks);
      const after = await read();
      assert(inspect(after).every(hook => hook.trustStatus === 'trusted'));
      const published = new Map(after.map(hook => [hook.key, hook]));
      for (const old of before) {
        const unchanged = published.get(old.key);
        if (unchanged?.command === old.command) assert.equal(unchanged.trustStatus, old.trustStatus);
      }
      console.log(JSON.stringify({ ...summary(inspect(after)), backup }));
    });
  } catch (error) {
    if (await fs.readFile(file, 'utf8') === proposed) await restore(current);
    throw error;
  }
}
