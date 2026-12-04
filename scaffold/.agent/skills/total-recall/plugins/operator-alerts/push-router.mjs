import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadConfig } from './notify-core.mjs';
import { pushAuthority } from './push-auth.mjs';
import { mountPushRoutes } from './push-http.mjs';
import { nativeHostRoot } from './ssss-store.mjs';
import { loadPushKeys } from './webpush.mjs';

// The native router loader supplies the host root before importing this module.
const host = nativeHostRoot;
const requireHost = createRequire(path.join(host, 'package.json'));
const { Router } = requireHost('express');
const { requireAuth, requireScope } = await import(pathToFileURL(path.join(host, 'src/server/auth.mjs')));

async function startupKeys() {
  const { readSecret } = await pushAuthority();
  const keys = await loadPushKeys(readSecret);
  return { publicKey: keys.publicKey };
}

const keys = await startupKeys().catch(() => null);
export default mountPushRoutes(Router(), {
  requireAuth, requireScope, keys, config: () => loadConfig().webpush,
});
