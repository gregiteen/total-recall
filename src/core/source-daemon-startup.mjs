// The daemon module is also imported by tests and maintenance helpers.
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { acquireSourceRuntimeLease } from './source-runtime-guard.mjs';
if(process.argv[1]&&fs.existsSync(process.argv[1])&&fs.realpathSync(process.argv[1])===fileURLToPath(new URL('./daemon-loop.mjs',import.meta.url))){
  acquireSourceRuntimeLease(fileURLToPath(new URL('../../',import.meta.url)));
}
