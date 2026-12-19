/** Generic, derived discovery metadata. Command files are inspected without importing them. */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { discoverPlugins, resolvePluginFile } from './plugin-loader.mjs';
import { globalAgentDir } from './local-config.mjs';
import { listSurfaceCommands, commandScopeDirectories } from './command-surface.mjs';
import { composedCommandDirectoriesWithProviders, resolveComposedCommand } from './composed-command-resolution.mjs';
import { pluginActivation } from './plugin-state.mjs';
import { pluginCapabilities, sanitizeDeclaration, fingerprint } from './plugin-capabilities.mjs';

// Generated wrappers can outlive temporary worktrees. Inspect literal local
// targets without loading the module or exposing its path in the inventory.
const localImport = /\bimport\s*\(\s*(['"])((?:file:\/\/)?\/[^'"\n]+)\1\s*\)/g;
// Only inspect the script slot of generated Node and isolated Python calls.
// Later arguments may be output paths that do not exist yet.
const localScript = /\bspawnSync\s*\(\s*(?:process\.execPath\s*,\s*\[|args\[0\]\s*,\s*\[\s*["']-I["']\s*,)\s*(['"])(\/[^'"\n]+)\1\s*[,\]]/g;
function missingWorktreeTarget(code, pattern) {
  for (const [, , spec] of code.matchAll(pattern)) {
    if (!spec.includes('/worktrees/')) continue;
    try {
      const file = spec.startsWith('file:') ? fileURLToPath(spec) : spec;
      if (file.startsWith('//')) continue;
      if (!fs.statSync(file).isFile()) return true;
    } catch { return true; }
  }
  return false;
}

export function buildPluginCatalog(projectRoot = process.cwd(), {
  discover = discoverPlugins, commandDirs = commandScopeDirectories(projectRoot, globalAgentDir),
} = {}) {
  const capabilities = [];
  const plugins = discover(projectRoot).map(plugin => {
    const manifest = sanitizeDeclaration(plugin.manifest || {});
    const activation = pluginActivation(plugin, { projectRoot });
    capabilities.push(...pluginCapabilities({ ...plugin, manifest }, activation));
    let callable = false;
    try { callable = plugin.valid && Boolean(manifest.cli?.handler) && fs.statSync(resolvePluginFile(plugin.dir, manifest.cli.handler)).isFile(); } catch {}
    return {
      id: plugin.id, name: manifest.name || plugin.id, version: manifest.version || null,
      scope: plugin.scope, valid: plugin.valid === true, errors: plugin.errors || [],
      declaration: manifest,
      activation,
      description: manifest.description || '', namespace: manifest.cli?.command || null,
      callable, operations: [...(manifest.cli?.subcommands || []).filter(command => !['on', 'off'].includes(command.name)),
        ...['on', 'off'].map(name => ({ name, description: `${name === 'on' ? 'Enable' : 'Disable'} host execution and compile surfaces`, effect: 'write', output: 'json', args: [] }))].map(command => ({
        name: command.name, description: command.description || '',
        effect: command.effect || null, output: command.output || null,
        args: Array.isArray(command.args) ? command.args : null,
        timeoutMs: command.timeout_ms || null,
      })),
      composedCommands: (manifest.commands || []).map(command => ({ name: command.name, description: command.description || '' })),
    };
  }).sort((a, b) => a.id.localeCompare(b.id));
  const commands = plugins.filter(plugin => plugin.valid && plugin.callable && plugin.namespace).flatMap(plugin => plugin.operations.map(operation => ({
    plugin: plugin.id, namespace: plugin.namespace, command: `total-recall ${plugin.namespace} ${operation.name}`,
    callable: plugin.activation.enabled, activation: plugin.activation,
    ...operation, declarationComplete: Boolean(operation.effect && operation.output && operation.args !== null),
  })));
  const composedCommands = listSurfaceCommands(commandDirs).map(command => ({ ...command, command: `total-recall ${command.name}` }));
  for (const command of composedCommands) {
    const file = resolveComposedCommand(command.name, commandDirs);
    const source = file && resolvePluginFile(path.dirname(file), path.basename(file));
    const code = source ? fs.readFileSync(source, 'utf8') : '';
    const provenance = { scope: command.scope, ...(source && { source, fingerprint: fingerprint(code) }),
      ...(missingWorktreeTarget(code, localImport) && { missingImport: true }),
      ...(missingWorktreeTarget(code, localScript) && { missingScript: true }) };
    const owners = plugins.filter(plugin => plugin.composedCommands.some(c => c.name === command.name));
    if (owners.length > 1) throw new Error('Composed capability ownership collision');
    const owner = owners[0];
    const activation = owner?.activation || { state: 'active', enabled: true };
    const callable = (!owner || owner.valid) && activation.enabled;
    capabilities.push({ ...command, id: `composed:${command.name}`, plugin: owner?.id || null, kind: 'composed', usage: command.command, schema: null, args: null,
      effect: command.risk || null, declarationComplete: false, callable, activation, state: callable ? 'callable' : 'inactive', readiness: 'not-probed',
      provenance, sourceIdentity: `composed:${command.scope}:${command.name}`, fingerprint: fingerprint({ command, activation, source: provenance }) });
  }
  capabilities.sort((a, b) => a.id.localeCompare(b.id));
  if (new Set(capabilities.map(c => c.id)).size !== capabilities.length) throw new Error('Duplicate capability identity');
  const namespaces = plugins.map(p => p.namespace).filter(Boolean);
  if (new Set(namespaces).size !== namespaces.length) throw new Error('Plugin CLI namespace collision');
  const content = { schemaVersion: 1, plugins, commands, composedCommands, capabilities };
  return { ...content, fingerprint: crypto.createHash('sha256').update(JSON.stringify(content)).digest('hex') };
}

export function missingComposedFields(command) {
  const missing = ['description', 'effect'].filter(key => typeof command[key] !== 'string' || !command[key].trim());
  if (command.provenance?.missingImport) missing.push('import');
  if (command.provenance?.missingScript) missing.push('script');
  return missing;
}

/** Passive inventory only. A handler on disk does not establish runtime permissions. */
export function compactPluginCatalog(catalog, pluginId) {
  const plugins = catalog.plugins.filter(p => !pluginId || p.id === pluginId).map(p => {
    const gate = p.declaration?.gate;
    const owned = gate?.owned_commands;
    const tasks = Array.isArray(gate?.tasks) && gate.tasks.some(t => typeof t === 'string' && t.trim());
    const state = !p.valid ? 'invalid' : !p.activation.enabled ? 'inactive'
      : p.callable && p.namespace ? 'callable' : 'incomplete';
    return { id: p.id, scope: p.scope, namespace: p.namespace, state,
      ...(p.declaration?.cli?.alias && { alias: p.declaration.cli.alias }),
      ...(p.activation.overridden && { override: p.activation.source }),
      tasks: Boolean(tasks), owned: Array.isArray(owned) ? owned.length : null };
  });
  const composed = catalog.capabilities.filter(c => c.kind === 'composed' && (!pluginId || c.plugin === pluginId))
    .map(c => {
      const missing = missingComposedFields(c);
      return { name: c.name, scope: c.scope, owner: c.plugin, shadows: c.shadows, effect: c.effect,
        state: !c.callable ? c.state : missing.length ? 'incomplete' : 'callable', missing };
    });
  return { fingerprint: catalog.fingerprint, readiness: 'not-probed', plugins, composed };
}

export async function buildPluginCatalogWithProviders(projectRoot = process.cwd(), {
  discover = discoverPlugins, commandDirs,
} = {}) {
  const installed = discover(projectRoot);
  const snapshot = () => installed;
  const dirs = await (commandDirs ?? composedCommandDirectoriesWithProviders(projectRoot, { discover: snapshot }));
  return buildPluginCatalog(projectRoot, { discover: snapshot, commandDirs: dirs });
}

export function refreshPluginCatalog(derivedDir, projectRoot = process.cwd(), options = {}) {
  const catalog = options.catalog || buildPluginCatalog(projectRoot, options);
  fs.mkdirSync(derivedDir, { recursive: true });
  const write = (name, data) => {
    const target = path.join(derivedDir, name);
    const temporary = `${target}.${crypto.randomUUID()}.tmp`;
    try {
      fs.writeFileSync(temporary, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
      fs.renameSync(temporary, target);
    } finally { fs.rmSync(temporary, { force: true }); }
  };
  write('plugin-inventory.json', { schemaVersion: 1, fingerprint: catalog.fingerprint, plugins: catalog.plugins });
  write('cli-library.json', catalog);
  return catalog;
}
