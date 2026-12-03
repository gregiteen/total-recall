// @vitest-environment node
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import request from 'supertest';
import { exportBundle } from '@ssss/cli/bundle';
import { ensureProjectId } from '../../core/project-id.mjs';
import { projectPluginsDir } from '../../core/plugin-loader.mjs';
import { listVfsEvents } from '../../core/ssss-operation-service.mjs';
import { issueKey } from '../keys.mjs';
import router from './ui-layouts.mjs';

const app = express().use(express.json()).use(router);
const endpoint = '/api/layouts/hall-tablet/example';
const layout = { device_class: 'tablet', items: [
  { chunk: 'overview', size: 'wide', hidden: false },
  { chunk: 'other:status', size: 'glance', hidden: true },
] };
let reader, writer, root, vault, brainId;

beforeAll(() => {
  reader = issueKey('Layout reader', { scopes: ['config:read', 'brain:global'] });
  writer = issueKey('Layout writer', { scopes: ['config:read', 'config:write', 'brain:global'] });
});

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tr-ui-layouts-')));
  const agent = path.join(root, 'agent');
  const shared = path.join(agent, 'skills/total-recall');
  const projectRoot = path.join(root, 'project');
  const brainDir = path.dirname(projectPluginsDir(projectRoot));
  const { project_id } = ensureProjectId(brainDir);
  brainId = 'project:' + project_id;
  vault = path.join(shared, 'memory-vault');
  fs.mkdirSync(path.join(shared, 'config'), { recursive: true });
  fs.writeFileSync(path.join(shared, 'config/project-registry.json'), JSON.stringify([{ path: projectRoot, brainDir, project_id, name: 'Layout test' }]));
  vi.stubEnv('AGENT_DIR', agent);
  vi.stubEnv('TR_DASHBOARD_BRAIN_DIR', shared);
});

afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true });
});

const save = (value, url = endpoint) => request(app).put(url).auth(writer.token, { type: 'bearer' }).send(value);
const read = (url = endpoint) => request(app).get(url).auth(reader.token, { type: 'bearer' });

it('persists a versioned device and plugin override through SSSS without editing the owner or composition', async () => {
  const design = path.join(root, 'DESIGN.md');
  const composition = path.join(path.dirname(vault), 'config/example-composition.md');
  fs.writeFileSync(design, 'owner design');
  fs.writeFileSync(composition, 'published blocks');

  await read().expect(200, { layout: null, version: null });
  const created = await save({ ...layout, version: null }).expect(200).expect('Cache-Control', 'private, no-store');
  expect(created.body.layout).toMatchObject({ ...layout, type: 'ui-layout:layout', device: 'hall-tablet', plugin: 'example' });
  await read().expect(200, created.body);
  await read('/api/layouts/desk/example').expect(200, { layout: null, version: null });
  await read('/api/layouts/hall-tablet/other').expect(200, { layout: null, version: null });
  const results = await Promise.all([
    save({ ...layout, items: [], version: created.body.version }),
    save({ ...layout, device_class: 'desktop', version: created.body.version }),
  ]);
  expect(results.map(result => result.status).sort()).toEqual([200, 409]);
  await read().expect(200, results.find(result => result.status === 200).body);
  expect(fs.readFileSync(design, 'utf8')).toBe('owner design');
  expect(fs.readFileSync(composition, 'utf8')).toBe('published blocks');

  const target = 'system/layouts/hall-tablet/example.md';
  const events = await listVfsEvents({ vaultRoot: vault });
  expect(events).toEqual(['create', 'replace'].map(action => expect.objectContaining({
    action, primitive_id: 'ui-layout:layout', subject: target,
  })));
  expect(JSON.stringify(events)).not.toContain(writer.token);
  const registryDir = path.join(root, 'registry');
  fs.mkdirSync(path.join(registryDir, 'extensions'), { recursive: true });
  fs.copyFileSync(new URL('../../core/ui-layout.registry.json', import.meta.url), path.join(registryDir, 'extensions/ui-layout.json'));
  expect(exportBundle(vault, { registryDir, profile: 'backup' }).files.map(file => file.path)).toContain(target);
  for (const profile of ['template', 'sale']) expect(exportBundle(vault, { registryDir, profile }).files).toEqual([]);
});

it('validates identifiers, item shape and independent auth and brain scopes', async () => {
  await request(app).get(endpoint).set('Host', 'node.mesh.example.com').expect(401);
  await request(app).put(endpoint).auth(reader.token, { type: 'bearer' }).send(layout).expect(403);
  await read().query({ brain: brainId }).expect(403);
  await save(layout).set('x-total-recall-brain', brainId).expect(403);
  await save(layout, '/api/layouts/%2fetc/example').expect(400);
  await save({ ...layout, device_class: 'watch' }).expect(400);
  await save({ ...layout, items: [{ ...layout.items[0], size: 'large' }] }).expect(400);
  await save({ ...layout, items: [{ ...layout.items[0], hidden: 'true' }] }).expect(400);
  await save({ ...layout, items: [layout.items[0], { ...layout.items[0], chunk: 'example:overview' }] }).expect(400);
  await save({ ...layout, path: 'DESIGN.md' }).expect(400);
  await read().expect(200, { layout: null, version: null });
});
