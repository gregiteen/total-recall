/** Bind only to an explicitly verified native Total Recall storage contract. */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
const require = createRequire(import.meta.url);
let hostRoot;
if (process.env.TR_PACKAGE_ROOT) {
  hostRoot = path.resolve(process.env.TR_PACKAGE_ROOT);
  if (JSON.parse(fs.readFileSync(path.join(hostRoot, 'package.json'), 'utf8')).name !== 'total-recall-brain') throw new Error('Invalid native Total Recall host');
}

function loadHostStore(module) {
  const relative = 'src/core/' + module + '.mjs';
  const source = hostRoot ? path.join(hostRoot, relative) : require.resolve('total-recall-brain/' + relative);
  return import(pathToFileURL(source).href);
}

export const { PluginStateStore } = await loadHostStore('plugin-state-store');
export function loadDocumentStore() { return loadHostStore('plugin-document-store'); }
