// The daemon module is also imported by tests and maintenance helpers.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { acquireSourceRuntimeLease } from './source-runtime-guard.mjs';
const startupDir = import.meta.url.startsWith('file:') ? path.dirname(fileURLToPath(import.meta.url)) : null;
if (startupDir && process.argv[1] && fs.existsSync(process.argv[1]) && fs.realpathSync(process.argv[1]) === path.join(startupDir, 'daemon-loop.mjs')) {
  acquireSourceRuntimeLease(path.resolve(startupDir, '../..'));
}
