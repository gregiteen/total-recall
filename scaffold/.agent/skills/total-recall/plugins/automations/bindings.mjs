import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { parseCron } from './cron.mjs';
import { redactCredentialDiagnostics } from './diagnostics.mjs';

const NAME = /^[a-z][a-z0-9-]{0,63}$/;
const ID = /^binding-[a-f0-9]{20}$/;
export const RUN_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const MONTH = /^[0-9]{4}-(0[1-9]|1[0-2])$/;
const COMMAND_TIMEOUT_MS = 110_000;
const MAX_COMMAND_TIMEOUT_MS = 585_000;
const RUNNER_OVERHEAD_MS = 15_000;
const validTimeout = value => Number.isInteger(value) && value >= 1000 && value <= MAX_COMMAND_TIMEOUT_MS;
const STDERR_TAIL_LENGTH = 1000;
const digest = value => createHash('sha256').update(value).digest('hex');
const bindingRevision = binding => digest(JSON.stringify(binding));
const validRecovery = value => value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).sort().join(',') === 'digest,name,source' && NAME.test(value.name ?? '') && typeof value.source === 'string' && /^[a-f0-9]{64}$/.test(value.digest);
const bindingId = (cwd, name) => 'binding-' + digest(JSON.stringify([cwd, name])).slice(0, 20);
const fileFor = (directory, id) => path.join(directory, id + '.json');
const directoryFor = home => path.join(home, '.total-recall', 'automations', 'commands');
const validArgs = args => Array.isArray(args) && args.length <= 64 && args.every(arg =>
  typeof arg === 'string' && arg.length <= 4096 && !arg.includes('\0') && !['--yes', '-y'].includes(arg));

export function readBindings(home = os.homedir()) {
  const directory = directoryFor(home);
  let names;
  try { names = fs.readdirSync(directory); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  return names.filter(name => ID.test(name.slice(0, -5)) && name.endsWith('.json')).sort()
    .flatMap(name => {
      let binding;
      try { binding = JSON.parse(fs.readFileSync(path.join(directory, name), 'utf8')); }
      catch (error) { if (error.code === 'ENOENT') return []; throw error; }
      if (binding?.version !== 1 || binding.id + '.json' !== name ||
          !NAME.test(binding.name ?? '') || !path.isAbsolute(binding.cwd ?? '') ||
          binding.id !== bindingId(binding.cwd, binding.name) ||
          typeof binding.source !== 'string' || !/^[a-f0-9]{64}$/.test(binding.digest) ||
          (binding.args !== undefined && !validArgs(binding.args)) ||
          (binding.timeout_ms !== undefined && !validTimeout(binding.timeout_ms)) ||
          (binding.recovery !== undefined && (!validRecovery(binding.recovery) || binding.recovery.name === binding.name || binding.recovery.source === binding.source)) ||
          !Number.isFinite(Date.parse(binding.createdAt))) throw new Error('Invalid automation binding: ' + name);
      parseCron(binding.schedule);
      return [binding];
    });
}

export function asTasks(bindings) {
  return bindings.map(binding => ({
    intent: 'Run composed command ' + binding.name,
    command: 'run ' + binding.id,
    schedule: binding.schedule,
    not_before: binding.createdAt,
    binding_id: binding.id,
    composed_command: binding.name,
    timeout_ms: (binding.timeout_ms ?? COMMAND_TIMEOUT_MS) + RUNNER_OVERHEAD_MS,
    ...(binding.recovery ? { recovery_revision: bindingRevision(binding) } : {}),
  }));
}

async function loadCommandOwner(packageRoot, cwd) {
  const core = name => import(pathToFileURL(path.join(packageRoot, 'src', 'core', name + '.mjs')).href);
  const [loader, activation, locator, dispatch, commands] = await Promise.all([
    core('plugin-loader'), core('plugin-state'), core('brain-locate'),
    core('composed-command-resolution'), core('cli-commands'),
  ]);
  const projectRoot = locator.detectProjectBrain(cwd)?.projectRoot ?? cwd;
  const plugin = loader.getPlugin('composable-cli', projectRoot);
  if (!plugin?.valid || !activation.pluginExecutionEnabled(plugin, { projectRoot: cwd })) {
    throw new Error('Composable CLI must be installed and enabled in the command workspace');
  }
  const owner = name => import(pathToFileURL(path.join(plugin.dir, 'src', name + '.mjs')).href);
  const [resolution, registry] = await Promise.all([owner('resolve'), owner('registry')]);
  // Cores before 3.52.10 have no plugin-provided command directories; resolve the way they dispatch.
  const providerAware = typeof dispatch.composedCommandDirectoriesWithProviders === 'function';
  const dirs = providerAware ? await dispatch.composedCommandDirectoriesWithProviders(cwd) : dispatch.composedCommandDirectories(cwd);
  const resolveCommand = name => {
    if (Object.hasOwn(commands.CLI_COMMANDS, name) || ['secret', 'secrets', 'analytics'].includes(name)) return null;
    if (loader.discoverPlugins(projectRoot).some(({ valid, manifest }) => valid && manifest.cli?.handler &&
        [manifest.cli.command, manifest.cli.alias].includes(name))) return null;
    if (typeof dispatch.resolveComposedCommandEntry === 'function') return dispatch.resolveComposedCommandEntry(name, dirs);
    const file = dispatch.resolveComposedCommand(name, dirs);
    return file ? { path: file, scope: dirs.find(entry => file.startsWith(entry.dir + path.sep))?.scope ?? null } : null;
  };
  return { ...resolution, ...registry, resolveCommand };
}

async function approvedCommand(root, cwd, name, loadOwner, readOnly = false) {
  const owner = await loadOwner(root, cwd);
  owner.detectShadow(name);
  const resolved = owner.resolveCommand(name, { cwd });
  if (!resolved?.path || !fs.lstatSync(resolved.path).isFile()) {
    throw new Error('No registered Composable CLI command named ' + name + ' in this workspace');
  }
  const source = fs.realpathSync(resolved.path);
  const record = owner.readRegistry(name, path.dirname(source));
  if (record?.name !== name || record.scope !== resolved.scope || !['read', 'write'].includes(record.risk)) {
    throw new Error('Scheduling requires a registered read or write command with matching scope');
  }
  if (readOnly && record.risk !== 'read') throw new Error('Reconciliation requires a registered read command');
  const sha256 = digest(fs.readFileSync(source));
  if (record.code_sha256 !== sha256) throw new Error('Command source differs from its registered digest');
  return { source, digest: sha256 };
}

// The recovery owner returns only scoped receipt metadata. Never persist raw child output.
export function projectRecovery(value, runId, month) {
  if (!value || value.run_id !== runId || value.month !== month || !Array.isArray(value.receipts) || value.receipts.length > 1000) return null;
  const expected = value.receipts.length === 0 ? 'not_observed' : value.receipts.length === 1 ? 'recorded' : 'multiple';
  if (value.state !== expected) return null;
  const seen = new Set();
  for (const row of value.receipts) {
    if (!row || typeof row.activity_id !== 'string' || !/^[a-f0-9]{32}$/.test(row.activity_id) || seen.has(row.activity_id) || !Number.isInteger(row.http_status) || row.http_status < 100 || row.http_status > 599) return null;
    seen.add(row.activity_id);
  }
  if (expected !== 'recorded') return { state: expected, count: seen.size };
  const row = value.receipts[0];
  return { state: row.http_status >= 200 && row.http_status < 300 ? 'recorded' : 'failed_receipt', count: 1, activity_id: row.activity_id, http_status: row.http_status };
}

async function readScheduledCheckpoint(root, cwd, binding) {
  const core = name => import(pathToFileURL(path.join(root, 'src', 'core', name + '.mjs')).href);
  const [loader, store] = await Promise.all([core('plugin-loader'), core('plugin-store')]);
  const plugin = loader.getPlugin('automations', cwd);
  if (!plugin?.valid) throw new Error('Automations owner unavailable');
  const record = store.readPluginRecord(plugin);
  const command = 'run ' + binding.id;
  const handled = record?.task_outcomes?.[command]?.handled;
  return handled?.slot === record?.task_runs?.[command] ? handled : null;
}

export async function manageBinding(root, request, {
  cwd = process.cwd(), home = os.homedir(), now = () => new Date(),
  loadOwner = loadCommandOwner, spawn = spawnSync, readCheckpoint = readScheduledCheckpoint,
} = {}) {
  const directory = directoryFor(home);
  const { command, name, schedule, args = [], timeout_ms, scheduled_run_id, reconcile_run_id, reconcile } = request;
  if (reconcile !== undefined && (command !== 'schedule' || typeof reconcile !== 'string' || !NAME.test(reconcile) || reconcile === name)) throw new Error('Schedule requires a separate registered read reconciler');
  if (reconcile_run_id !== undefined && (command !== 'run' || scheduled_run_id !== undefined || !ID.test(name ?? '') || typeof reconcile_run_id !== 'string' || !RUN_ID.test(reconcile_run_id))) throw new Error('Invalid reconciliation invocation identity');
  if (scheduled_run_id !== undefined && (command !== 'run' || !ID.test(name ?? '') || !RUN_ID.test(scheduled_run_id))) {
    throw new Error('Invalid scheduled invocation identity');
  }
  if (timeout_ms !== undefined && (command !== 'schedule' || !validTimeout(timeout_ms))) {
    throw new Error('Only schedule accepts a timeout from 1000 to 585000 ms');
  }
  if (command === 'schedule') {
    if (!NAME.test(name ?? '')) throw new Error('A composed command name is required');
    parseCron(schedule);
    if (!validArgs(args)) throw new Error('Invalid or risk-confirming command arguments');
    const workspace = fs.realpathSync(cwd);
    const approved = await approvedCommand(root, workspace, name, loadOwner);
    const recovery = reconcile === undefined ? undefined : { name: reconcile, ...await approvedCommand(root, workspace, reconcile, loadOwner, true) };
    if (recovery?.source === approved.source) throw new Error('Reconciler must have a separate source');
    const id = bindingId(workspace, name);
    const cron = schedule.trim().split(/\s+/).join(' ');
    const existing = readBindings(home).find(entry => entry.id === id);
    const reply = { ok: true, id, name, schedule: cron, timezone: Intl.DateTimeFormat().resolvedOptions().timeZone };
    if (existing?.schedule === cron && existing.source === approved.source && existing.digest === approved.digest &&
        (existing.timeout_ms ?? COMMAND_TIMEOUT_MS) === (timeout_ms ?? COMMAND_TIMEOUT_MS) &&
        JSON.stringify(existing.recovery ?? null) === JSON.stringify(recovery ?? null) &&
        JSON.stringify(existing.args ?? []) === JSON.stringify(args)) return reply;
    const binding = { version: 1, id, name, cwd: workspace, ...approved, args,
      schedule: cron, createdAt: now().toISOString(),
      ...(timeout_ms !== undefined ? { timeout_ms } : {}),
      ...(recovery ? { recovery } : {}) };
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    const target = fileFor(directory, id);
    const staged = target + '.' + randomUUID() + '.tmp';
    try {
      fs.writeFileSync(staged, JSON.stringify(binding) + '\n', { flag: 'wx', mode: 0o600 });
      fs.renameSync(staged, target);
    } finally { fs.rmSync(staged, { force: true }); }
    return reply;
  }

  const id = ID.test(name ?? '') ? name : bindingId(fs.realpathSync(cwd), name);
  const binding = readBindings(home).find(entry => entry.id === id);
  if (!binding) throw new Error('No local schedule for ' + name);
  if (command === 'unschedule') {
    fs.unlinkSync(fileFor(directory, binding.id));
    return { ok: true, id: binding.id, name: binding.name, removed: true };
  }

  if (fs.realpathSync(binding.cwd) !== binding.cwd) throw new Error('The command workspace moved');
  const current = await approvedCommand(root, binding.cwd, binding.name, loadOwner);
  if (current.source !== binding.source || current.digest !== binding.digest) {
    throw new Error('The approved command changed. Schedule it again to approve this version.');
  }
  if (reconcile_run_id !== undefined) {
    if (!binding.recovery) throw new Error('No approved reconciliation command');
    const checkpoint = await readCheckpoint(root, cwd, binding);
    if (!['review', 'failed'].includes(checkpoint?.state) || checkpoint.run_id !== reconcile_run_id || !MONTH.test(checkpoint.run_month ?? '') || checkpoint.recovery_revision !== bindingRevision(binding)) throw new Error('Reconciliation checkpoint does not match approved binding revision');
    const recovery = await approvedCommand(root, binding.cwd, binding.recovery.name, loadOwner, true);
    if (recovery.source !== binding.recovery.source || recovery.digest !== binding.recovery.digest) throw new Error('Approved reconciliation command changed');
    const child = spawn(process.execPath, [path.join(root, 'bin', 'total-recall.mjs'), binding.recovery.name, ...(binding.args ?? [])], {
      cwd: binding.cwd, shell: false, encoding: 'utf8', timeout: binding.timeout_ms ?? COMMAND_TIMEOUT_MS,
      maxBuffer: 256 * 1024, windowsHide: true,
      env: { ...process.env, TR_AUTOMATION_RUN_ID: checkpoint.run_id, TR_AUTOMATION_RUN_MONTH: checkpoint.run_month, TR_AUTOMATION_BINDING_ID: binding.id },
    });
    let data;
    try { const parsed = JSON.parse(String(child.stdout).trim()); if (!child.error && !child.signal && child.status === 0 && parsed.ok === true) data = parsed.data; } catch {}
    const evidence = projectRecovery(data, checkpoint.run_id, checkpoint.run_month);
    return { ok: !!evidence, id: binding.id, run_id: checkpoint.run_id, run_month: checkpoint.run_month, reconciliation: evidence ?? { state: 'unavailable' } };
  }
  let run_id = randomUUID(), run_month = now().toISOString().slice(0, 7);
  if (scheduled_run_id !== undefined) {
    const checkpoint = await readCheckpoint(root, cwd, binding);
    if (checkpoint?.state !== 'review' || checkpoint.run_id !== scheduled_run_id || !MONTH.test(checkpoint.run_month ?? '') || checkpoint.recovery_revision !== (binding.recovery ? bindingRevision(binding) : undefined)) {
      throw new Error('Scheduled invocation checkpoint does not match');
    }
    run_id = checkpoint.run_id;
    run_month = checkpoint.run_month;
  }
  const deadline = binding.timeout_ms ?? COMMAND_TIMEOUT_MS;
  const result = spawn(process.execPath, [path.join(root, 'bin', 'total-recall.mjs'), binding.name, ...(binding.args ?? [])], {
    cwd: binding.cwd, shell: false, encoding: 'utf8', timeout: deadline,
    maxBuffer: 512 * 1024, windowsHide: true,
    env: { ...process.env, TR_AUTOMATION_RUN_ID: run_id, TR_AUTOMATION_RUN_MONTH: run_month, TR_AUTOMATION_BINDING_ID: binding.id },
  });
  if (result.error || result.status !== 0) {
    let error = `Composed command exited with code ${result.status}`;
    if (result.error?.code === 'ETIMEDOUT') {
      error = `Composed command timed out after ${deadline} ms`;
    } else if (result.error) {
      error = `Composed command runner failed (${result.error.code ?? result.error.name})`;
    } else if (result.signal) {
      error = `Composed command terminated by ${result.signal}`;
    }
    const stderrTail = binding.recovery ? '' : redactCredentialDiagnostics(String(result.stderr ?? '').trim()).slice(-STDERR_TAIL_LENGTH).trim();
    return {
      ok: false, id: binding.id, name: binding.name, run_id, run_month, exit_code: result.status || 1,
      error, stderr_tail: stderrTail || null,
    };
  }
  if (binding.recovery) {
    let data;
    try { const parsed = JSON.parse(String(result.stdout).trim()); if (parsed.ok === true) data = parsed.data; } catch {}
    const receipt = data?.receipt;
    if (data?.run_id !== run_id || data?.month !== run_month || receipt?.run_id !== run_id || receipt?.status !== 'recorded' || typeof receipt.activity_id !== 'string' || !/^[a-f0-9]{32}$/.test(receipt.activity_id)) {
      return { ok: false, id: binding.id, name: binding.name, run_id, run_month, exit_code: 1, error: 'Composed workflow receipt not confirmed; reconciliation required' };
    }
    return { ok: true, id: binding.id, name: binding.name, run_id, run_month, exit_code: 0, receipt: { activity_id: receipt.activity_id, status: 'recorded' } };
  }
  return { ok: true, id: binding.id, name: binding.name, run_id, run_month, exit_code: 0 };
}
