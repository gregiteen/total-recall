/**
 * Dynamic discovery and loading of per-harness Total Recall plugins (`tr-plugin-<harness>`).
 *
 * Any installed plugin whose `plugin.json` declares:
 *   "harness": { "id": "<id>", "provider": "./src/harness-provider.mjs", ... }
 * is discovered automatically and may supply:
 *   - gateAdapter       (PreToolUse / lifecycle hook adapter)
 *   - executionAdapter  (CLI binary, headless args, auth/version probe)
 *   - connectSurface    (Total Recall `connect` instruction & skills surface)
 *   - docSource         (Official documentation index/repo metadata)
 *   - preferencesSchema (Typed user preferences schema)
 *   - hooksInstaller   (Per-harness preflight-hook installation/removal for this harness; core falls back to its built-in installer when absent)
 *   - delivery         (Per-harness native acknowledgment delivery: plan/check/confirm/continue)
 *
 * Plugin-owned providers take precedence over built-in fallbacks.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const ID_RE = /^[a-z][a-z0-9-]{0,63}$/;
const moduleCache = new Map();

export function defaultPluginDirs(env = process.env) {
  const dirs = [];
  if (env.TR_PLUGINS_DIR) {
    for (const entry of String(env.TR_PLUGINS_DIR).split(path.delimiter)) {
      if (entry.trim()) {
        const resolved = path.resolve(entry.trim());
        if (!dirs.includes(resolved)) dirs.push(resolved);
      }
    }
  }
  if (env.TR_RUNTIME_PLUGINS_DIR) {
    const runtimeDir = path.resolve(env.TR_RUNTIME_PLUGINS_DIR);
    if (!dirs.includes(runtimeDir)) dirs.push(runtimeDir);
  }
  const agentDir = env.AGENT_DIR || env._TR_TEST_AGENT_DIR || path.join(env.HOME || os.homedir(), '.agent');
  const globalPlugins = path.join(agentDir, 'skills', 'total-recall', 'plugins');
  if (!dirs.includes(globalPlugins)) dirs.push(globalPlugins);
  return dirs;
}

/**
 * Synchronously scan plugin directories for manifests declaring `harness.provider`.
 * Safe for hot paths: ignores unreadable or malformed manifests without throwing.
 */
export function discoverHarnessProviderManifests({ pluginDirs, env = process.env } = {}) {
  const dirs = Array.isArray(pluginDirs) ? pluginDirs : defaultPluginDirs(env);
  const found = [];
  const seenIds = new Set();

  for (const root of dirs) {
    let entries;
    try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      const pluginDir = path.join(root, entry.name);
      const manifestPath = path.join(pluginDir, 'plugin.json');
      let manifest;
      try { manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')); } catch { continue; }
      const harness = manifest?.harness;
      if (!harness || typeof harness !== 'object' || typeof harness.provider !== 'string') continue;
      const id = String(harness.id || manifest.id || '').toLowerCase();
      if (!ID_RE.test(id) || seenIds.has(id)) continue;

      // Resolve provider path and ensure it stays inside the plugin directory.
      let realPluginDir;
      let providerPath;
      try {
        realPluginDir = fs.realpathSync(pluginDir);
        providerPath = fs.realpathSync(path.resolve(realPluginDir, harness.provider));
      } catch { continue; }
      const rel = path.relative(realPluginDir, providerPath);
      if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) continue;

      seenIds.add(id);
      found.push({
        id,
        pluginId: String(manifest.id || id),
        name: String(harness.name || manifest.name || id),
        version: String(manifest.version || '0.0.0'),
        aliases: Array.isArray(harness.aliases) ? harness.aliases.map(a => String(a).toLowerCase()).filter(a => ID_RE.test(a)) : [],
        capabilities: harness.capabilities && typeof harness.capabilities === 'object' ? { ...harness.capabilities } : {},
        pluginDir: realPluginDir,
        providerPath,
      });
    }
  }
  return found;
}

export function validateHarnessProvider(provider, fallbackMeta = {}) {
  if (!provider || typeof provider !== 'object') {
    throw new Error('Harness provider module must export an object');
  }
  const id = String(provider.id || fallbackMeta.id || '').toLowerCase();
  if (!ID_RE.test(id)) throw new Error(`Invalid harness provider id: ${id}`);

  const aliases = Array.isArray(provider.aliases)
    ? provider.aliases.map(a => String(a).toLowerCase()).filter(a => ID_RE.test(a))
    : (fallbackMeta.aliases || []);

  if (provider.gateAdapter) {
    for (const fn of ['parse', 'emit', 'install', 'verify']) {
      if (typeof provider.gateAdapter[fn] !== 'function') {
        throw new Error(`Harness provider "${id}" gateAdapter is missing required function "${fn}"`);
      }
    }
  }
  if (provider.executionAdapter) {
    const exec = provider.executionAdapter;
    if (typeof exec.binary !== 'string' || !exec.binary.trim()) {
      throw new Error(`Harness provider "${id}" executionAdapter requires a non-empty binary`);
    }
    if (!Array.isArray(exec.args)) {
      throw new Error(`Harness provider "${id}" executionAdapter requires an args array`);
    }
  }
  if (provider.connectSurface) {
    const conn = provider.connectSurface;
    if (typeof conn.mode !== 'string' || !conn.mode.trim()) {
      throw new Error(`Harness provider "${id}" connectSurface requires a mode`);
    }
  }
  if (provider.hooksInstaller) {
    if (typeof provider.hooksInstaller.install !== 'function') {
      throw new Error(`Harness provider "${id}" hooksInstaller requires an install function`);
    }
  }

  const gateAdapter = provider.gateAdapter
    ? (provider.gateAdapter.id ? provider.gateAdapter : { id, ...provider.gateAdapter })
    : null;

  return {
    id,
    name: String(provider.name || fallbackMeta.name || id),
    pluginId: String(fallbackMeta.pluginId || id),
    version: String(fallbackMeta.version || '0.0.0'),
    aliases,
    gateAdapter,
    executionAdapter: provider.executionAdapter ? { id, name: provider.name || fallbackMeta.name || id, ...provider.executionAdapter, fromPlugin: true } : null,
    connectSurface: provider.connectSurface || null,
    hooksInstaller: provider.hooksInstaller || null,
    delivery: provider.delivery || null,
    docSource: provider.docSource ? { id, ...provider.docSource } : null,
    preferencesSchema: provider.preferencesSchema || null,
    pluginDir: fallbackMeta.pluginDir || null,
    providerPath: fallbackMeta.providerPath || null,
  };
}

/**
 * Load and validate all discovered harness provider modules.
 * Broken plugins are recorded in `errors` and never crash discovery of healthy plugins.
 */
export async function loadHarnessProviders({ pluginDirs, env = process.env, bustCache = false } = {}) {
  const manifests = discoverHarnessProviderManifests({ pluginDirs, env });
  const providers = [];
  const errors = [];

  for (const meta of manifests) {
    try {
      const stat = fs.statSync(meta.providerPath);
      const cacheKey = `${meta.providerPath}:${stat.mtimeMs}`;
      let mod = !bustCache ? moduleCache.get(cacheKey) : null;
      if (!mod) {
        const specifier = process.env.VITEST
          ? meta.providerPath
          : `${pathToFileURL(meta.providerPath).href}?v=${stat.mtimeMs}`;
        mod = await import(/* @vite-ignore */ specifier);
        moduleCache.set(cacheKey, mod);
      }
      const raw = mod.harnessProvider || mod.default;
      const validated = validateHarnessProvider(raw, meta);
      providers.push(validated);
    } catch (err) {
      errors.push({ id: meta.id, pluginId: meta.pluginId, providerPath: meta.providerPath, error: err.message });
    }
  }

  return { providers, errors };
}

export function clearHarnessProviderCache() {
  moduleCache.clear();
}
