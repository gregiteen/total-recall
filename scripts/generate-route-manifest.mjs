/**
 * Regenerate src/server/route-manifest.json from the default Express router.
 *
 * Run after any intentional route change:
 *   npm run routes:manifest
 *
 * Reuses the same extraction the drift spec uses, so a regenerated manifest
 * always matches what the spec will compare against. Prints the delta rather
 * than writing silently — a manifest update should be a reviewable diff, since
 * the whole point of the file is to make route changes visible.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MANIFEST_PATH, extractRoutes, sortRoutes } from '../src/server/route-inventory.mjs';

// Match the suite's clean brain so local plugins and overrides cannot change the inventory.
const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-route-inventory-'));
let live;
try {
  process.env._TR_TEST_AGENT_DIR = fixture;
  process.env.TR_SECRETS_NO_KEYCHAIN = '1';
  const { default: restRouter } = await import('../src/server/rest.mjs');
  live = sortRoutes(extractRoutes(restRouter));
} finally {
  fs.rmSync(fixture, { recursive: true, force: true });
}

let previous = [];
try {
  previous = sortRoutes(JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8')));
} catch {
  console.log('No readable existing manifest — writing a fresh one.');
}

const key = (route) => `${route.method} ${route.path}`;
const previousKeys = new Set(previous.map(key));
const liveKeys = new Set(live.map(key));

const added = live.filter((route) => !previousKeys.has(key(route)));
const removed = previous.filter((route) => !liveKeys.has(key(route)));

for (const route of added) console.log(`  + ${key(route)}`);
for (const route of removed) console.log(`  - ${key(route)}`);

if (!added.length && !removed.length) {
  console.log(`Manifest already matches the live router (${live.length} routes).`);
  process.exit(0);
}

fs.writeFileSync(MANIFEST_PATH, `${JSON.stringify(live, null, 2)}\n`);
console.log(
  `\nWrote ${live.length} routes to route-manifest.json ` +
    `(+${added.length}/-${removed.length}). Commit it with the route change.`,
);
