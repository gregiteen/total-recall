/**
 * Express Route Inventory Spec
 *
 * Scans the live Express router stack exported by rest.mjs and validates
 * it against the committed src/server/route-manifest.json to ensure
 * documentation drift and stale route mutations are caught immediately in CI.
 *
 * When a route change is intentional, regenerate the manifest:
 *   npm run routes:manifest
 */

import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import express from 'express';
import restRouter from './rest.mjs';
import { MANIFEST_PATH, extractDistributionRoutes, extractRoutes, mountOwnerRouter, sortRoutes } from './route-inventory.mjs';

describe('Express Router Stack Inventory', () => {
  it('records each method for every alias and preserves regular expression paths', () => {
    const router = express.Router();
    const alias = /^\/version\/\d+$/i;
    const pattern = /^\/assets\/.+$/u;
    const handler = () => {};
    router.route(['/old', '/new', alias]).get(handler).post(handler);
    router.get(pattern, handler);

    expect(sortRoutes(extractRoutes(router))).toEqual(sortRoutes([
      { method: 'GET', path: '/old' },
      { method: 'GET', path: '/new' },
      { method: 'GET', path: String(alias) },
      { method: 'POST', path: '/old' },
      { method: 'POST', path: '/new' },
      { method: 'POST', path: String(alias) },
      { method: 'GET', path: String(pattern) },
    ]));
  });

  it('retires the seven one-off routes and append compaction while retaining dashboard routes and one SSSS reader', () => {
    const routes = extractRoutes(restRouter);
    for (const retired of ['/api/context/preview', '/api/context/stream', '/api/context/flash/health',
      '/api/brains/sync', '/api/tasks/cleanup', '/api/tasks/failed', '/api/vault/hash', '/api/vault/compact']) {
      expect(routes.filter(route => route.path === retired)).toEqual([]);
    }
    for (const kept of ['/api/context', '/api/tasks', '/api/vault/status', '/api/vault/compile', '/api/v1/ssss']) {
      expect(routes.some(route => route.path === kept)).toBe(true);
    }
    for (const kept of ['/api/ssss', '/api/ssss/instructions', '/api/ssss/skill/ssss',
      '/api/ssss/spec', '/api/ssss/references', '/api/ssss/references/:name']) {
      expect(routes.filter(route => route.method === 'GET' && route.path === kept)).toHaveLength(1);
    }
  });
  it('registers the authenticated Store path and leaves the Page Notes prototype unmounted', () => {
    const routes = extractRoutes(restRouter, { includeOwnerRoutes: false });
    expect(routes.filter(route => route.path === '/api/plugins/store/:id')).toEqual([
      { method: 'GET', path: '/api/plugins/store/:id' },
    ]);
    expect(routes.filter(route => route.path === '/api/plugins/store/:id/add')).toEqual([
      { method: 'POST', path: '/api/plugins/store/:id/add' },
    ]);
    expect(routes.filter(route => route.path.startsWith('/api/page-notes'))).toEqual([]);
  });

  it('excludes optional owner routes from the Core manifest while retaining them in the runtime inventory', () => {
    const core = express.Router();
    const owner = express.Router();
    core.get('/api/core-fixture', () => {});
    owner.get('/api/owner-fixture', () => {});
    mountOwnerRouter(core, owner);
    expect(extractRoutes(core, { includeOwnerRoutes: false })).toEqual([{ method: 'GET', path: '/api/core-fixture' }]);
    expect(extractRoutes(core)).toEqual([
      { method: 'GET', path: '/api/core-fixture' },
      { method: 'GET', path: '/api/owner-fixture' },
    ]);
  });

  it('exactly matches the committed route-manifest.json', async () => {
    const expectedRoutes = sortRoutes(JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8')));
    const liveRoutes = sortRoutes(await extractDistributionRoutes(restRouter));

    // Compared before the length assertion so a mismatch names the offending
    // routes instead of only reporting two numbers that differ.
    expect(liveRoutes).toEqual(expectedRoutes);
    expect(liveRoutes.length).toBe(expectedRoutes.length);
  });
});
