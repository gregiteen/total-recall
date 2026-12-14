// Imported first by service entrypoints, ahead of application dependencies.
import { fileURLToPath } from 'node:url';
import { acquireSourceRuntimeLease } from './source-runtime-guard.mjs';
acquireSourceRuntimeLease(fileURLToPath(new URL('../../',import.meta.url)));
