/** Bind only to an explicitly verified native Total Recall storage contract. */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
const require = createRequire(import.meta.url);
let source;
if (process.env.TR_PACKAGE_ROOT) {
  const root = path.resolve(process.env.TR_PACKAGE_ROOT);
  if (JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).name !== 'total-recall-brain') throw new Error('Invalid native Total Recall host');
  source = path.join(root, 'src/core/plugin-state-store.mjs');
} else source = require.resolve('total-recall-brain/src/core/plugin-state-store.mjs');
const { PluginStateStore: NativePluginStateStore, executePluginState, listPluginStates } = await import(pathToFileURL(source).href);
export { listPluginStates };

export class PluginStateStore extends NativePluginStateStore {
  async writeInProcess(value) {
    if (this.version === undefined) this.read(null);
    return this.#mutate({ action: 'write', value, expectedVersion: this.version });
  }

  async appendInProcess(value) {
    return this.#mutate({ action: 'append', value });
  }

  async #mutate(change) {
    const result = await executePluginState({ file: this.file, plugin: this.plugin, ...change });
    this.version = result.version;
    return result.receipt;
  }
}

export const nativeHostRoot = path.resolve(path.dirname(source), '../..');
export const { globalPluginsDir } = await import(pathToFileURL(path.join(nativeHostRoot, 'src/core/plugin-loader.mjs')).href);
