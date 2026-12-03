import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { hostPackageRoot } from './executor.mjs';
import { createJobsRouter } from './jobs-router.mjs';

const root = hostPackageRoot();
const { Router } = createRequire(path.join(root, 'package.json'))('express');
const { requireAuth, requireScope } = await import(pathToFileURL(path.join(root, 'src/server/auth.mjs')).href);
export default createJobsRouter({ Router, requireAuth, requireScope });
