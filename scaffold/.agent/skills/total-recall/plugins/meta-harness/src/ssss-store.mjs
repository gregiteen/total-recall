/** Bind only to the verified native Total Recall storage contract. */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { retryStoreBusy, retryStoreBusyAsync } from './store-busy.mjs';

function resolveStateStoreSource() {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const binRoots = (process.env.PATH || '').split(path.delimiter).filter(Boolean).flatMap(dir => {
    try { return [path.dirname(path.dirname(fs.realpathSync(path.join(dir, 'total-recall'))))]; } catch { return []; }
  });
  const candidates = [process.env.TR_PACKAGE_ROOT, path.resolve(here, '..', '..', 'total-recall'), path.resolve(process.cwd(), '..', 'total-recall'), ...binRoots, process.cwd()].filter(Boolean);
  for (const root of candidates) {
    try {
      if (JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).name !== 'total-recall-brain') continue;
      const file = path.join(root, 'src/core/plugin-state-store.mjs');
      if (fs.existsSync(file)) return file;
    } catch { /* try the next candidate */ }
  }
  return null;
}
const source = resolveStateStoreSource();
if (!source) throw new Error('Cannot bind the native Total Recall storage contract: no total-recall-brain host found. Run inside a Total Recall host or set TR_PACKAGE_ROOT.');
const { PluginStateStore: HostStateStore } = await import(pathToFileURL(source).href);

/** The host store, with one addition: a busy guard is waited out, so a loaded machine does not lose a record. */
export class PluginStateStore extends HostStateStore {
  write(value, options) { return retryStoreBusy(() => super.write(value, options)); }
  append(value, options) { return retryStoreBusy(() => super.append(value, options)); }
  appendAsync(value) { return retryStoreBusyAsync(() => super.appendAsync(value)); }
}
