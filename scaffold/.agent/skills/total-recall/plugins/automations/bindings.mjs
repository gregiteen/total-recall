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
const COMMAND_TIMEOUT_MS = 110_000;
const STDERR_TAIL_LENGTH = 1000;
const digest = value => createHash('sha256').update(value).digest('hex');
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

async function approvedCommand(root, cwd, name, loadOwner) {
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
  const sha256 = digest(fs.readFileSync(source));
  if (record.code_sha256 !== sha256) throw new Error('Command source differs from its registered digest');
  return { source, digest: sha256 };
}

export async function manageBinding(root, request, {
  cwd = process.cwd(), home = os.homedir(), now = () => new Date(),
  loadOwner = loadCommandOwner, spawn = spawnSync,
} = {}) {
  const directory = directoryFor(home);
  const { command, name, schedule, args = [] } = request;
  if (command === 'schedule') {
    if (!NAME.test(name ?? '')) throw new Error('A composed command name is required');
    parseCron(schedule);
    if (!validArgs(args)) throw new Error('Invalid or risk-confirming command arguments');
    const workspace = fs.realpathSync(cwd);
    const approved = await approvedCommand(root, workspace, name, loadOwner);
    const id = bindingId(workspace, name);
    const cron = schedule.trim().split(/\s+/).join(' ');
    const existing = readBindings(home).find(entry => entry.id === id);
    const reply = { ok: true, id, name, schedule: cron, timezone: Intl.DateTimeFormat().resolvedOptions().timeZone };
    if (existing?.schedule === cron && existing.source === approved.source && existing.digest === approved.digest &&
        JSON.stringify(existing.args ?? []) === JSON.stringify(args)) return reply;
    const binding = { version: 1, id, name, cwd: workspace, ...approved, args,
      schedule: cron, createdAt: now().toISOString() };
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
  const result = spawn(process.execPath, [path.join(root, 'bin', 'total-recall.mjs'), binding.name, ...(binding.args ?? [])], {
    cwd: binding.cwd, shell: false, encoding: 'utf8', timeout: COMMAND_TIMEOUT_MS,
    maxBuffer: 512 * 1024, windowsHide: true,
  });
  if (result.error || result.status !== 0) {
    let error = `Composed command exited with code ${result.status}`;
    if (result.error?.code === 'ETIMEDOUT') {
      error = `Composed command timed out after ${COMMAND_TIMEOUT_MS} ms`;
    } else if (result.error) {
      error = `Composed command runner failed (${result.error.code ?? result.error.name})`;
    } else if (result.signal) {
      error = `Composed command terminated by ${result.signal}`;
    }
    const stderrTail = redactCredentialDiagnostics(String(result.stderr ?? '').trim()).slice(-STDERR_TAIL_LENGTH).trim();
    return {
      ok: false, id: binding.id, name: binding.name, exit_code: result.status || 1,
      error, stderr_tail: stderrTail || null,
    };
  }
  return { ok: true, id: binding.id, name: binding.name, exit_code: 0 };
}
