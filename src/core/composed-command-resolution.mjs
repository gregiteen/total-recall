import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { types } from 'node:util';
import { detectProjectBrain } from './brain-locate.mjs';
import { globalAgentDir, resolveBrainLayer } from './local-config.mjs';
import { commandNameAllowed, commandScopeDirectories, COMPOSED_COMMAND_NAME } from './command-surface.mjs';
import { discoverPlugins, PACKAGE_ROOT, resolvePluginFile } from './plugin-loader.mjs';
import { pluginExecutionEnabled } from './plugin-state.mjs';

const SCOPES = ['project', 'group', 'global'];
const warnedProviders = new Set();

/** Execution and invoke discovery use the same selected brain as the CLI. */
export function composedCommandDirectories(target = process.cwd()) {
  let projectAgentDir = null;
  try { projectAgentDir = resolveBrainLayer('project', undefined, target).agentDir; } catch {}
  return commandScopeDirectories(target, globalAgentDir, { projectAgentDir });
}

function normalizeProviderEntry(entry) {
  const { scope, dir, names } = entry ?? {};
  if (!SCOPES.includes(scope) || typeof dir !== 'string' || !path.isAbsolute(dir) || dir.includes('\0')) {
    throw new Error('expected a project, group or global scope and an absolute directory');
  }
  if (names === undefined) return { scope, dir };
  if (!Array.isArray(names) && !types.isSet(names)) throw new Error('expected a Set or array of command names');
  const allowlist = new Set(names);
  if ([...allowlist].some(name => typeof name !== 'string' || !COMPOSED_COMMAND_NAME.test(name))) {
    throw new Error('expected lowercase kebab-case command names');
  }
  return { scope, dir, names: allowlist };
}

async function readProviderDirectories(plugin, cwd, projectRoot) {
  const declaration = plugin.manifest.cli?.command_directories;
  if (!plugin.valid || declaration === undefined) return [];
  let problem = 'could not read activation policy';
  try {
    if (!pluginExecutionEnabled(plugin, { projectRoot })) return [];
    problem = 'expected a relative module and export in the form <module>#<export>';
    const spec = typeof declaration === 'string' && /^([^#]+)#([^#\s]+)$/.exec(declaration);
    if (!spec) throw new Error(problem);
    const [, module, exportName] = spec;
    problem = 'could not load the declared plugin module';
    // A provider runs in this process, not under the plugin runner, so it gets the same host
    // identity the runner passes to a child: plugins resolve core modules through it.
    process.env.TR_PACKAGE_ROOT ||= PACKAGE_ROOT;
    const exports = await import(pathToFileURL(resolvePluginFile(plugin.dir, module)).href);
    problem = 'declared export is not a function';
    const provide = exports[exportName];
    if (typeof provide !== 'function') throw new Error(problem);
    problem = 'provider threw';
    const rows = await provide(cwd, {});
    problem = 'provider returned invalid directories';
    if (!Array.isArray(rows)) throw new Error(problem);
    return Array.from(rows, normalizeProviderEntry);
  } catch {
    const key = JSON.stringify([plugin.dir, plugin.id, declaration]);
    if (!warnedProviders.has(key)) {
      warnedProviders.add(key);
      console.warn(`Ignoring cli.command_directories for plugin ${plugin.id}: ${problem}.`);
    }
    return [];
  }
}

/** Resolve provider directories for the target while preserving legacy scope order. */
export async function composedCommandDirectoriesWithProviders(target = process.cwd(), {
  legacyDirs = composedCommandDirectories(target), discover = discoverPlugins,
} = {}) {
  const cwd = path.resolve(target);
  const projectRoot = detectProjectBrain(cwd)?.projectRoot ?? cwd;
  const provided = (await Promise.all(discover(projectRoot).map(plugin => readProviderDirectories(plugin, cwd, projectRoot)))).flat();
  return SCOPES.flatMap(scope => [
    ...provided.filter(entry => entry.scope === scope),
    ...legacyDirs.filter(entry => entry.scope === scope),
  ]);
}

/**
 * Answer `--help` for a composed command that does not handle it itself, from its source text and
 * without importing it. Instruction surfaces tell agents to run `<name> --help` before using a
 * command, so a body that ignores the flag would otherwise do its real work on that first look.
 * Returns the help text, or null when the command should run: no help flag was passed, the source
 * mentions `--help` and so answers for itself, or the file cannot be read.
 */
export function composedCommandHelp(name, file, args = []) {
  if (!args.some(arg => arg === '--help' || arg === '-h')) return null;
  let source;
  try { source = fs.readFileSync(file, 'utf8'); } catch { return null; }
  if (source.includes('--help')) return null;
  const description = /@description[ \t]+(.+)/.exec(source)?.[1]?.trim();
  return [
    `total-recall ${name}${description ? ` — ${description}` : ''}`,
    '',
    `Usage: total-recall ${name}`,
    '',
    'This composed command declares no options of its own.',
    `Source: ${file}`,
  ].join('\n');
}

/** Resolve the first eligible command and its scope without importing it. */
export function resolveComposedCommandEntry(name, dirs) {
  if (!COMPOSED_COMMAND_NAME.test(name)) return null;
  for (const { scope, dir, names } of dirs) {
    if (!commandNameAllowed(name, names)) continue;
    const file = path.join(dir, `${name}.mjs`);
    try { if (fs.statSync(file).isFile()) return { path: file, scope }; } catch {}
  }
  return null;
}

export function resolveComposedCommand(name, dirs = composedCommandDirectories()) {
  return resolveComposedCommandEntry(name, dirs)?.path ?? null;
}
