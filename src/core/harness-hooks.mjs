import { installCodexDeliveryHooks } from './codex-preflight-hooks.mjs';
import { loadHarnessProviders } from './harness-providers.mjs';

function normalizeId(value) {
  return String(value || '').trim().toLowerCase();
}

function buildPluginAdapterEntry(provider) {
  const id = normalizeId(provider.id);
  const aliases = (provider.aliases || []).map(normalizeId).filter(Boolean);
  return {
    id,
    aliases,
    fromPlugin: true,
    install: (opts = {}) => provider.gateAdapter.install(opts),
    verify: (opts = {}) => provider.gateAdapter.verify(opts),
  };
}

function mergeGateAdapters(pluginProviders, builtinAdapters) {
  const pluginById = new Map();
  const aliasToId = new Map();
  for (const provider of pluginProviders) {
    if (!provider.gateAdapter) continue;
    const entry = buildPluginAdapterEntry(provider);
    pluginById.set(entry.id, entry);
    for (const alias of entry.aliases) {
      aliasToId.set(alias, entry.id);
    }
  }

  const builtinList = typeof builtinAdapters?.list === 'function' ? builtinAdapters.list() : [];
  const mergedMap = new Map();
  for (const builtin of builtinList) {
    const id = normalizeId(builtin.id);
    if (!id) continue;
    if (!pluginById.has(id)) {
      mergedMap.set(id, builtin);
    }
  }
  for (const [id, entry] of pluginById.entries()) {
    mergedMap.set(id, entry);
  }

  if (mergedMap.size === 0 && !builtinAdapters) return null;

  const resolvePluginEntry = (harness) => {
    const key = normalizeId(harness);
    return pluginById.get(key) || pluginById.get(aliasToId.get(key)) || null;
  };

  const runBatch = async (opts = {}, remove = false) => {
    const rows = [];
    let ok = true;
    for (const entry of mergedMap.values()) {
      try {
        const res = await entry.install({ ...opts, ...(remove ? { remove: true } : {}) });
        const row = { harness: entry.id, ...res };
        if (row.status === 'failed') ok = false;
        rows.push(row);
      } catch (err) {
        ok = false;
        rows.push({ harness: entry.id, status: 'failed', error: err.message });
      }
    }
    return { ok, rows };
  };

  return {
    list: () => Array.from(mergedMap.values()),
    install: (harness, opts = {}) => {
      const pluginEntry = resolvePluginEntry(harness);
      if (pluginEntry) return pluginEntry.install(opts);
      if (typeof builtinAdapters?.install === 'function') return builtinAdapters.install(harness, opts);
      return { harness: normalizeId(harness), status: 'unsupported', unsupported: true };
    },
    installAll: (opts = {}) => runBatch(opts, false),
    removeAll: (opts = {}) => runBatch(opts, true),
  };
}

/**
 * Total Recall ships the hooks; per-harness plugins (or the meta-harness fallback)
 * ship the adapter for each harness. `init` and `update` call this so no machine
 * needs a manual step.
 */
export async function loadGateAdapters(projectRoot = process.cwd(), { env = process.env } = {}) {
  const { loadPluginModule } = await import('./plugin-runtime.mjs');
  const failures = [];
  let builtinAdapters = null;
  // `cli-agents` is the Metaharness plugin's CLI alias, never a plugin id (plugin.json:95).
  // Listing it as a second owner could only ever add "Required plugin cli-agents is missing
  // or invalid" after a real meta-harness failure, which hid the actual cause (A-032).
  for (const owner of ['meta-harness']) {
    try {
      const adapters = await loadPluginModule(owner, 'gate-adapters', { requireValid: false, projectRoot });
      if (adapters) {
        builtinAdapters = adapters;
        break;
      }
    } catch (err) { failures.push(`${owner}: ${err.message}`); }
  }

  let pluginProviders = [];
  try {
    const loaded = await loadHarnessProviders({ projectRoot, env });
    pluginProviders = loaded.providers || [];
    for (const err of loaded.errors || []) {
      failures.push(`${err.pluginId || err.id}: ${err.error}`);
    }
  } catch (err) {
    failures.push(`harness-providers: ${err.message}`);
  }

  const adapters = mergeGateAdapters(pluginProviders, builtinAdapters);
  return { adapters, failures };
}

export function installPreflightAdapter(adapters, harness, { dryRun = false } = {}) {
  const result = adapters.install(harness, { dryRun });
  if (String(harness).toLowerCase() !== 'codex' || result.unsupported) return result;
  const delivery = installCodexDeliveryHooks(result.settings, { dryRun });
  return { ...result, added: [...(result.added || []), ...delivery] };
}

/** Never throws: an install must finish, and a failure must be reported. */
export async function installHarnessHooks({ projectRoot, home, dryRun = false, log = (line) => console.error(line) } = {}) {
  try {
    const { adapters, failures } = await loadGateAdapters(projectRoot);
    if (!adapters?.installAll) {
      const cause = failures.join('; ') || 'the meta-harness plugin has no installAll';
      log(`  ✖ Harness hooks not installed: ${cause}`);
      return { ok: false, rows: [], error: cause };
    }
    const result = await adapters.installAll({ dryRun, ...(home ? { home } : {}) });
    const { installLessonHooks } = await import('./lesson-hooks.mjs');
    for (const row of result.rows) {
      try { row.lessons = installLessonHooks(row, { dryRun }); }
      catch (error) { row.lessons = { status: 'failed', error: error.message }; result.ok = false; }
      if (row.harness === 'codex' && ['installed', 'would-install'].includes(row.status)) {
        try { row.delivery = installCodexDeliveryHooks(row.settings, { dryRun }); }
        catch (error) { row.status = 'failed'; row.error = error.message; result.ok = false; }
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
export async function removeHarnessHooks({ projectRoot, dryRun = false, log = (line) => console.error(line) } = {}) {
  try {
    const { adapters, failures } = await loadGateAdapters(projectRoot);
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
        if (adapter.id === 'codex') installCodexDeliveryHooks(existing.settings, { dryRun, remove: true });
      }
    }
    const result = await adapters.removeAll({ dryRun });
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
