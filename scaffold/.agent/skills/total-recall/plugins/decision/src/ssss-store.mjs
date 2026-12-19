/** Bind only to an explicitly verified native Total Recall storage contract. */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
const require = createRequire(import.meta.url);

/**
 * Resolve the native storage contract.
 *
 * The plugin host always supplies TR_PACKAGE_ROOT, so that path is the normal
 * one. Without it the old code called require.resolve('total-recall-brain/...')
 * and threw MODULE_NOT_FOUND, because the plugin does not depend on the host
 * package — which broke the plugin's own test suite and any standalone CLI run.
 * Fall back through the locations that actually exist before giving up, and
 * keep the host-identity check: binding an unrelated package would be worse
 * than not binding at all.
 */
function resolveStateStoreSource() {
  const candidates = [];
  if (process.env.TR_PACKAGE_ROOT) candidates.push(path.resolve(process.env.TR_PACKAGE_ROOT));
  // Locate the installed host through its exported storage module.
  try {
    const file = require.resolve('total-recall-brain/src/core/plugin-state-store.mjs');
    candidates.push(path.resolve(path.dirname(file), '../..'));
  } catch { /* not a dependency */ }
  // A Total Recall checkout that owns this plugin, and a sibling checkout.
  candidates.push(path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', '..', '..', 'total-recall'));
  candidates.push(path.resolve(process.cwd(), '..', 'total-recall'));
  candidates.push(process.cwd());

  for (const root of candidates) {
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
      if (pkg.name !== 'total-recall-brain') continue;
      const file = path.join(root, 'src/core/plugin-state-store.mjs');
      if (fs.existsSync(file)) return file;
    } catch { /* try the next candidate */ }
  }
  return null;
}

const source = resolveStateStoreSource();
if (!source) {
  throw new Error('Cannot bind the native Total Recall storage contract: no total-recall-brain host found. Run this inside a Total Recall host or set TR_PACKAGE_ROOT.');
}
export const { PluginStateStore } = await import(pathToFileURL(source).href);
