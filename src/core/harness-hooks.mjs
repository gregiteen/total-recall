import fs from 'node:fs';
import path from 'node:path';
import { installCodexDeliveryHooks } from './codex-preflight-hooks.mjs';
import { loadHarnessProviders } from './harness-providers.mjs';

const BUILTIN_BINARIES = {
  claude: 'claude',
  agy: 'agy',
  codex: 'codex',
  dsh: 'dsh',
  hermes: 'hermes',
  openclaw: 'openclaw',
  cursor: 'cursor-agent',
  devin: 'devin',
  grok: 'grok',
  cline: 'cline',
  pi: 'pi',
};

function findBinaryInPath(binary, env = process.env) {
  if (!binary || typeof binary !== 'string') return false;
  if (path.isAbsolute(binary)) {
    try {
      fs.accessSync(binary, process.platform === 'win32' ? fs.constants.F_OK : fs.constants.X_OK);
      return true;
    } catch { return false; }
  }
  const pathEnv = env?.PATH || env?.Path || '';
  for (const dir of String(pathEnv).split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, binary);
    try {
      fs.accessSync(candidate, process.platform === 'win32' ? fs.constants.F_OK : fs.constants.X_OK);
      return true;
    } catch { /* try next PATH entry */ }
  }
  return false;
}

/**
 * Compose plugin-provided gate adapters on top of built-in adapters from meta-harness.
 * Plugin-provided gate adapters take precedence over built-ins for matching ids and aliases,
 * while built-ins remain available as fallbacks whenever no matching plugin is installed.
 */
export function composeGateAdapters(baseAdapters, providers = []) {
  const pluginByKey = new Map();
  const pluginEntries = [];

  for (const provider of providers) {
    if (!provider?.gateAdapter) continue;
    const adapter = provider.gateAdapter.id ? provider.gateAdapter : { id: provider.id, ...provider.gateAdapter };
    const id = String(adapter.id || provider.id).toLowerCase();
    const binary = provider.executionAdapter?.binary || adapter.binary || BUILTIN_BINARIES[id] || id;
    const entry = { id, adapter, binary, provider };
    pluginEntries.push(entry);
    pluginByKey.set(id, entry);
    if (provider.id && String(provider.id).toLowerCase() !== id) {
      pluginByKey.set(String(provider.id).toLowerCase(), entry);
    }
    for (const alias of [...(provider.aliases || []), ...(adapter.aliases || [])]) {
      if (alias) pluginByKey.set(String(alias).toLowerCase(), entry);
    }
  }

  function get(harnessId) {
    if (!harnessId) return null;
    const key = String(harnessId).toLowerCase();
    const fromPlugin = pluginByKey.get(key);
    if (fromPlugin) return fromPlugin.adapter;
    return baseAdapters?.get?.(harnessId) || null;
  }

  function list() {
    const seen = new Set();
    const result = [];
    for (const base of baseAdapters?.list?.() || []) {
      const baseId = String(base.id).toLowerCase();
      const override = pluginByKey.get(baseId);
      const chosen = override ? override.adapter : base;
      const chosenId = String(chosen.id).toLowerCase();
      if (!seen.has(chosenId)) {
        seen.add(chosenId);
        result.push(chosen);
      }
    }
    for (const { id, adapter } of pluginEntries) {
      if (!seen.has(id)) {
        seen.add(id);
        result.push(adapter);
      }
    }
    return result;
  }

  function install(harnessId, opts = {}) {
    const adapter = get(harnessId);
    if (!adapter) throw new Error(`Unknown harness adapter: ${harnessId}`);
    if (typeof adapter.install !== 'function') {
      throw new Error(`Harness adapter ${harnessId} does not support installation`);
    }
    return adapter.install(opts);
  }

  function verify(harnessId, opts = {}) {
    const adapter = get(harnessId);
    if (!adapter) throw new Error(`Unknown harness adapter: ${harnessId}`);
    if (typeof adapter.verify !== 'function') {
      throw new Error(`Harness adapter ${harnessId} does not support verification`);
    }
    return adapter.verify(opts);
  }

  async function installAll({ home, env = process.env, dryRun = false } = {}) {
    const rows = [];
    for (const adapter of list()) {
      const id = String(adapter.id).toLowerCase();
      const entry = pluginByKey.get(id);
      const binary = entry?.binary || adapter.binary || BUILTIN_BINARIES[id] || id;
      const present = typeof adapter.isPresent === 'function'
        ? await adapter.isPresent({ home, env })
        : findBinaryInPath(binary, env);
      if (!present) {
        rows.push({ harness: adapter.id, status: 'not-present' });
        continue;
      }
      try {
        const result = await adapter.install({ ...(home ? { home } : {}), dryRun });
        if (result?.unsupported) {
          rows.push({ harness: adapter.id, status: 'unsupported', reason: result.unsupported });
        } else {
          rows.push({
            harness: adapter.id,
            status: dryRun ? 'would-install' : 'installed',
            settings: result?.settings,
            ...(result?.note ? { note: result.note } : {}),
          });
        }
      } catch (err) {
        rows.push({ harness: adapter.id, status: 'failed', error: err.message });
      }
    }
    return { ok: rows.every((row) => row.status !== 'failed'), rows };
  }

  async function removeAll({ home, env, dryRun = false } = {}) {
    const rows = [];
    for (const adapter of list()) {
      try {
        const result = await adapter.install({ ...(home ? { home } : {}), ...(env ? { env } : {}), dryRun, remove: true });
        const removed = result?.removed || [];
        rows.push({
          harness: adapter.id,
          status: removed.length ? 'removed' : 'absent',
          removed,
          ...(result?.note ? { note: result.note } : {}),
        });
      } catch (err) {
        rows.push({ harness: adapter.id, status: 'failed', error: err.message });
      }
    }
    return { ok: rows.every((row) => row.status !== 'failed'), rows };
  }

  const adaptersMap = { ...(baseAdapters?.adapters || {}) };
  for (const { id, adapter } of pluginEntries) {
    adaptersMap[id] = adapter;
  }

  return {
    get,
    list,
    install,
    installAll,
    removeAll,
    verify,
    adapters: adaptersMap,
  };
}

/**
 * Total Recall ships the hooks; per-harness plugins (`manifest.harness.provider`)
 * and the meta-harness plugin ship the adapter for each harness. Plugin-provided
 * `gateAdapter`s take precedence over built-in fallbacks.
 * `init` and `update` call this so no machine needs a manual step.
 */
export async function loadGateAdapters(projectRoot = process.cwd(), { pluginDirs, env = process.env, bustCache = false } = {}) {
  const { loadPluginModule } = await import('./plugin-runtime.mjs');
  const failures = [];
  let baseAdapters = null;
  // `cli-agents` is the Metaharness plugin's CLI alias, never a plugin id (plugin.json:95).
  // Listing it as a second owner could only ever add "Required plugin cli-agents is missing
  // or invalid" after a real meta-harness failure, which hid the actual cause (A-032).
  for (const owner of ['meta-harness']) {
    try {
      const adapters = await loadPluginModule(owner, 'gate-adapters', { requireValid: false, projectRoot });
      if (adapters) { baseAdapters = adapters; break; }
    } catch (err) { failures.push(`${owner}: ${err.message}`); }
  }

  let gateProviders = [];
  let providers = [];
  try {
    const loaded = await loadHarnessProviders({ pluginDirs, env, bustCache });
    providers = loaded.providers;
    for (const err of loaded.errors) failures.push(`${err.pluginId}: ${err.error}`);
    gateProviders = providers.filter((p) => p.gateAdapter);
  } catch (err) {
    failures.push(`harness-providers: ${err.message}`);
  }

  if (gateProviders.length === 0) {
    return { adapters: baseAdapters, providers, failures };
  }
  return { adapters: composeGateAdapters(baseAdapters, gateProviders), providers, failures };
}

/** The plugin-provided hooks installer for a harness, when the harness plugin supplies one. */
function providerHooksInstaller(providers, harnessId) {
  const id = String(harnessId || '').toLowerCase();
  return (providers || []).find(p => String(p.id).toLowerCase() === id && p.hooksInstaller)?.hooksInstaller || null;
}

export function installPreflightAdapter(adapters, harness, { dryRun = false, providers = [] } = {}) {
  const result = adapters.install(harness, { dryRun });
  if (result.unsupported) return result;
  // Harness-specific extra hooks come from the harness plugin's hooksInstaller; the built-in
  // codex installer remains the fallback when the plugin does not provide one.
  const own = providerHooksInstaller(providers, harness);
  const extra = own ? own.install(result.settings, { dryRun }) : (String(harness).toLowerCase() === 'codex' ? installCodexDeliveryHooks(result.settings, { dryRun }) : []);
  return { ...result, added: [...(result.added || []), ...(extra || [])] };
}

/** Never throws: an install must finish, and a failure must be reported. */
export async function installHarnessHooks({ projectRoot, home, dryRun = false, log = (line) => console.error(line), pluginDirs, env, bustCache } = {}) {
  try {
    const { adapters, providers, failures } = await loadGateAdapters(projectRoot, { pluginDirs, env, bustCache });
    if (!adapters?.installAll) {
      const cause = failures.join('; ') || 'the meta-harness plugin has no installAll';
      log(`  ✖ Harness hooks not installed: ${cause}`);
      return { ok: false, rows: [], error: cause };
    }
    const result = await adapters.installAll({ dryRun, ...(home ? { home } : {}), ...(env ? { env } : {}) });
    const { installLessonHooks } = await import('./lesson-hooks.mjs');
    for (const row of result.rows) {
      try { row.lessons = installLessonHooks(row, { dryRun }); }
      catch (error) { row.lessons = { status: 'failed', error: error.message }; result.ok = false; }
      if (['installed', 'would-install'].includes(row.status)) {
        const own = providerHooksInstaller(providers, row.harness);
        if (own || row.harness === 'codex') {
          try { row.delivery = own ? own.install(row.settings, { dryRun }) : installCodexDeliveryHooks(row.settings, { dryRun }); }
          catch (error) { row.status = 'failed'; row.error = error.message; result.ok = false; }
        }
      }
    }
    const active = result.rows.filter((row) => row.status !== 'not-present');
    log(`  ${result.ok ? '✔' : '✖'} Harness hooks: ${active.map((row) => `${row.harness} ${row.status}`).join(', ') || 'no harness on this machine'}`);
    for (const row of active) {
      const note = row.error || row.note || row.reason;
      if (note) log(`    ${row.harness}: ${note}`);
      if (row.lessons?.error || row.lessons?.note) log(`    ${row.harness} lessons: ${row.lessons.error || row.lessons.note}`);
    }
    return result;
  } catch (err) {
    log(`  ✖ Harness hooks not installed: ${err.message}`);
    return { ok: false, rows: [], error: err.message };
  }
}

/**
 * Take the gate out of every harness. Only `total-recall uninstall` calls this: a fail-closed hook
 * that outlives Total Recall would deny every call in that harness. Never throws, because a harness
 * that cannot be cleaned must not stop the uninstall; it is reported instead.
 */
export async function removeHarnessHooks({ projectRoot, dryRun = false, log = (line) => console.error(line), pluginDirs, env, bustCache } = {}) {
  try {
    const { adapters, providers, failures } = await loadGateAdapters(projectRoot, { pluginDirs, env, bustCache });
    if (!adapters?.removeAll) {
      const cause = failures.join('; ') || 'the meta-harness plugin has no removeAll';
      log(`  ✖ Harness hooks not removed: ${cause}`);
      return { ok: false, rows: [], error: cause };
    }
    const { installLessonHooks } = await import('./lesson-hooks.mjs');
    // Find each owner's settings before removal can remove the path.
    for (const adapter of adapters.list()) {
      const existing = await adapter.install({ dryRun: true, remove: true });
      if (existing.settings) {
        installLessonHooks({ harness: adapter.id, settings: existing.settings, status: 'installed' }, { dryRun, remove: true });
        const own = providerHooksInstaller(providers, adapter.id);
        if (own) own.remove?.(existing.settings, { dryRun });
        else if (adapter.id === 'codex') installCodexDeliveryHooks(existing.settings, { dryRun, remove: true });
      }
    }
    const result = await adapters.removeAll({ dryRun, ...(env ? { env } : {}) });
    const removed = result.rows.filter((row) => row.status === 'removed').map((row) => row.harness);
    log(`  ${result.ok ? '✔' : '✖'} Harness hooks: ${removed.length ? `removed from ${removed.join(', ')}` : 'none present'}`);
    for (const row of result.rows) {
      const note = row.note || row.error;
      if (note) log(`    ${row.harness}: ${note}`);
    }
    return result;
  } catch (err) {
    log(`  ✖ Harness hooks not removed: ${err.message}`);
    return { ok: false, rows: [], error: err.message };
  }
}
