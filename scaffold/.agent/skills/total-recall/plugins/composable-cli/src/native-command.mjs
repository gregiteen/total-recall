import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { EXIT_CODES } from './contract.mjs';
import { resolveHostModule } from './host-package.mjs';

function loadHostModule(file) {
  return import(pathToFileURL(resolveHostModule(file)).href);
}

export const { CLI_COMMANDS } = await loadHostModule('core/cli-commands.mjs');

function isHostScript(script, host) {
  try { return fs.realpathSync(script) === host; } catch { return false; }
}

export function isNativeCommandInvocation(argv) {
  if (argv[2] === 'command') return true;
  if (argv[2] !== 'composable-cli' || process.env.TR_PLUGIN_ID !== 'composable-cli' ||
      process.env.TR_PLUGIN_COMMAND_MODE !== 'cli' || !process.env.TOTAL_RECALL_BIN) return false;

  // The legacy runner forwards only the manifest's primary name. Recover the spelling
  // from the direct CLI parent for output formatting. The arguments stay in this process.
  try {
    const host = fs.realpathSync(process.env.TOTAL_RECALL_BIN);
    if (process.platform === 'linux') {
      const parent = fs.readFileSync(`/proc/${process.ppid}/cmdline`, 'utf8').split('\0');
      if (parent.at(-1) === '') parent.pop();
      const verbIndex = parent.length - (argv.length - 3) - 1;
      return parent[verbIndex] === 'command' && isHostScript(parent[verbIndex - 1], host);
    }
    if (process.platform === 'darwin') {
      const { status, stdout } = spawnSync('/bin/ps', ['-ww', '-p', String(process.ppid), '-o', 'command='],
        { encoding: 'utf8', timeout: 1000, maxBuffer: 1024 * 1024 });
      if (status !== 0) return false;
      const line = stdout.trimStart();
      const executableEnd = line.startsWith(process.execPath + ' ') ? process.execPath.length : line.indexOf(' ');
      if (executableEnd < 0) return false;
      const scriptAndArgs = line.slice(executableEnd + 1);
      for (const match of scriptAndArgs.matchAll(/ (command|composable-cli)(?= |\n|$)/g)) {
        const script = scriptAndArgs.slice(0, match.index);
        if (isHostScript(script, host)) return match[1] === 'command';
      }
    }
  } catch { /* The host process may no longer expose its arguments. */ }
  return false;
}

export async function printCommandHelp() {
  // Only ask the old handler for help. The plugin owns all command writes.
  const { default: nativeCommand } = await loadHostModule('cli/command.mjs');
  await nativeCommand(['--help']);
}

export async function printPluginOperationHelp(sub, args) {
  const { manifestHelp } = await loadHostModule('core/plugin-help.mjs');
  const manifest = JSON.parse(fs.readFileSync(new URL('../plugin.json', import.meta.url), 'utf8'));
  manifest.cli.answers_help = false;
  process.stdout.write(manifestHelp({ id: manifest.id, manifest }, { subcommand: sub, args }));
}

export async function nativeList(items, validName) {
  const { describeCommandFile } = await loadHostModule('core/command-surface.mjs');
  const commands = new Map();
  for (const { name, scope, path: file } of items) {
    if (!validName.test(name)) continue;
    let source;
    try { source = fs.readFileSync(file, 'utf8'); } catch { continue; }
    if (commands.has(name)) commands.get(name).shadows.push(scope);
    else commands.set(name, { name, scope, ...describeCommandFile(source, name), shadows: [] });
  }
  return [...commands.values()];
}

export const nativeCommands = new Set(['create', 'read', 'update', 'remove', 'list']);
const switches = new Set(['--global', '-g', '--json']);
const optionsWithValues = new Set(['--description', '--risk', '--group', '--node', '--from-plugin', '--config-for-skill']);

export function parseNativeCommand(rawArgs) {
  const named = [];
  const positional = [];
  for (let i = 0; i < rawArgs.length; i++) {
    const arg = rawArgs[i];
    if (switches.has(arg)) named.push(arg === '-g' ? '--global' : arg);
    else if (optionsWithValues.has(arg)) {
      named.push(arg);
      if (i + 1 < rawArgs.length && !switches.has(rawArgs[i + 1]) && !optionsWithValues.has(rawArgs[i + 1])) named.push(rawArgs[++i]);
    } else positional.push(arg);
  }
  const [sub, name, code] = positional;
  return { sub, name, code, args: [...positional.slice(1), ...named], named };
}

export function usageError(message) {
  return Object.assign(new Error(message), { exitCode: EXIT_CODES.USAGE });
}
