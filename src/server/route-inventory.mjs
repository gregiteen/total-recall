/**
 * Express route inventory.
 *
 * The committed `route-manifest.json` is a tripwire for accidental route
 * changes: anything added or removed shows up as a failing spec rather than as
 * a silent change to the public API surface.
 *
 * Extraction lives here, rather than inside the spec, because the manifest has
 * to be regenerated whenever a route legitimately changes. When the spec owned
 * the only copy of this logic the manifest could only be updated by hand, which
 * is how two real routes came to be missing from it — the tripwire failed, and
 * the failure was invisible to anyone running a subset of the suite.
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_PLUGIN_IDS } from '../core/default-plugins.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/** The single source of truth both the spec and the generator read/write. */
export const MANIFEST_PATH = path.join(__dirname, 'route-manifest.json');

const pluginRouters = new WeakSet();

/** Mount a standalone owner router without making its routes part of the Core API contract. */
export function mountOwnerRouter(coreRouter, pluginRouter) {
  pluginRouters.add(pluginRouter);
  coreRouter.use(pluginRouter);
}

/** Flatten an Express router stack into `{ method, path }` entries. */
export function extractRoutes(router, { includeOwnerRoutes = true } = {}) {
  const routes = [];

  function traverse(stack) {
    if (!stack || !Array.isArray(stack)) return;

    for (const layer of stack) {
      if (layer.route) {
        // Express keeps aliases and regular expressions in Route.path.
        const paths = [layer.route.path].flat(Infinity).map(String);
        const methods = Object.keys(layer.route.methods)
          .filter((method) => layer.route.methods[method])
          .map((method) => method.toUpperCase());

        for (const method of methods) {
          for (const path of paths) routes.push({ method, path });
        }
      } else if (layer.name === 'router' && layer.handle && layer.handle.stack) {
        // Sub-router mounted via router.use()
        if (includeOwnerRoutes || !pluginRouters.has(layer.handle)) traverse(layer.handle.stack);
      }
    }
  }

  traverse(router.stack);
  return routes;
}

/**
 * Inventory the shipped API from Core and the canonical bundled default owners.
 * Installed owner overrides, activation and optional plugins are runtime concerns.
 */
export async function extractDistributionRoutes(coreRouter) {
  const { bundledPluginsDir, readPluginsDir } = await import('../core/plugin-loader.mjs');
  const { loadPluginRouters } = await import('../core/plugin-runtime.mjs');
  const bundled = readPluginsDir(bundledPluginsDir(), 'scaffold')
    .filter(plugin => DEFAULT_PLUGIN_IDS.includes(plugin.id));
  const routers = await loadPluginRouters({
    discover: () => bundled,
    activation: () => ({ enabled: true }),
  });
  const failed = routers.find(router => router.stack.length === 0);
  if (failed) throw new Error(`Bundled router did not load: ${failed.pluginId}`);
  return [...extractRoutes(coreRouter, { includeOwnerRoutes: false }), ...routers.flatMap(router => extractRoutes(router))];
}

/**
 * Order routes deterministically.
 *
 * Router registration order is an implementation detail that shifts whenever
 * imports are reordered, so both sides sort before comparing.
 */
export function sortRoutes(routes) {
  return [...routes].sort((a, b) => {
    const byPath = a.path.localeCompare(b.path);
    return byPath !== 0 ? byPath : a.method.localeCompare(b.method);
  });
}
