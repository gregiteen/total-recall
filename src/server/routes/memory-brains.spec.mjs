// @vitest-environment node
// R-41: server memory results name their brain, two project brains are never collapsed, an OFF brain is refused.
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import request from 'supertest';
import express from 'express';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const mocks = vi.hoisted(() => ({ getNodes: vi.fn(), semanticSearch: vi.fn() }));

vi.mock('../auth.mjs', () => ({
  requireAuth: (req, _res, next) => { req.user = { id: 'test' }; next(); },
  requireScope: () => (_req, _res, next) => next(),
}));
vi.mock('../../core/vault-cache.mjs', () => ({ getNodes: mocks.getNodes, invalidate: vi.fn() }));
vi.mock('../../core/search.mjs', () => ({ semanticSearch: mocks.semanticSearch }));
vi.mock('../../core/surface.mjs', () => ({ compileSurface: vi.fn() }));
vi.mock('../../core/embeddings.mjs', () => ({ buildEmbeddingsIndex: vi.fn(), buildSessionEmbeddingsIndex: vi.fn() }));
vi.mock('../../core/conflict-detector.mjs', () => ({ detectAndResolve: vi.fn() }));
vi.mock('../../core/validated-write.mjs', () => ({ writeNodeValidatedAsync: vi.fn() }));
vi.mock('../../core/research-queue.mjs', () => ({ listQueue: vi.fn(), updateQueueItem: vi.fn() }));

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-memory-brains-'));
const globalBrain = path.join(tmp, 'global');
const brainOf = name => path.join(tmp, name, '.agent', 'skills', 'total-recall');
const vaultOf = name => (name === 'global' ? path.join(globalBrain, 'memory-vault') : path.join(brainOf(name), 'memory-vault'));

const node = (slug, title) => ({ slug, title, category: 'facts', body: title, tags: [], _filePath: `/secret/${slug}.md` });
const NODES = {
  global: [node('only-global', 'Global fact'), node('shared', 'Global shared')],
  alpha: [node('only-alpha', 'Alpha fact'), node('shared', 'Alpha shared')],
  beta: [node('shared', 'Beta shared')],
  gamma: [node('only-gamma', 'Gamma fact')],
};

let app;
beforeAll(async () => {
  fs.mkdirSync(path.join(globalBrain, 'config'), { recursive: true });
  fs.mkdirSync(vaultOf('global'), { recursive: true });
  const registry = [];
  for (const name of ['alpha', 'beta', 'gamma']) {
    fs.mkdirSync(vaultOf(name), { recursive: true });
    registry.push({ name, path: path.join(tmp, name), brainDir: brainOf(name) });
  }
  fs.writeFileSync(path.join(globalBrain, 'config', 'project-registry.json'), JSON.stringify(registry));
  fs.writeFileSync(path.join(globalBrain, 'config', 'brain-toggles.json'), JSON.stringify({ [brainOf('gamma')]: false }));
  process.env.TR_DASHBOARD_BRAIN_DIR = globalBrain;
  const { memoryRouter } = await import('./memory.mjs');
  const { default: brainsRouter } = await import('./brains.mjs');
  app = express();
  app.use(express.json());
  app.use(memoryRouter);
  app.use(brainsRouter);
});
afterAll(() => {
  delete process.env.TR_DASHBOARD_BRAIN_DIR;
  fs.rmSync(tmp, { recursive: true, force: true });
});

beforeEach(() => {
  const byVault = Object.fromEntries(Object.keys(NODES).map(name => [vaultOf(name), NODES[name]]));
  mocks.getNodes.mockReset().mockImplementation(vaultDir => byVault[vaultDir] || []);
  mocks.semanticSearch.mockReset().mockImplementation(async (_q, { vaultDir }) =>
    (byVault[vaultDir] || []).map((n, i) => ({ ...n, score: 0.9 - i / 10 })));
});

const pick = (nodes, slug) => nodes.filter(n => n.slug === slug).map(n => ({ brain: n.brain, title: n.title }));

describe('GET /api/memory names the brain of every node', () => {
  it('labels global and project nodes, and a project still shadows global for one slug', async () => {
    const res = await request(app).get('/api/memory?brain=global,project:alpha');
    expect(res.status).toBe(200);
    expect(pick(res.body.nodes, 'only-global')).toEqual([{ brain: 'global', title: 'Global fact' }]);
    expect(pick(res.body.nodes, 'only-alpha')).toEqual([{ brain: 'alpha', title: 'Alpha fact' }]);
    expect(pick(res.body.nodes, 'shared')).toEqual([{ brain: 'alpha', title: 'Alpha shared' }]);
    expect(JSON.stringify(res.body)).not.toContain('/secret/');
  });

  it('never collapses two project brains that hold the same slug', async () => {
    const res = await request(app).get('/api/memory?brain=project:alpha,project:beta');
    expect(res.status).toBe(200);
    expect(pick(res.body.nodes, 'shared').sort((a, b) => a.brain.localeCompare(b.brain))).toEqual([
      { brain: 'alpha', title: 'Alpha shared' },
      { brain: 'beta', title: 'Beta shared' },
    ]);
    expect(res.body.total).toBe(3);
  });

  it('refuses a brain that is switched off', async () => {
    const res = await request(app).get('/api/memory?brain=project:gamma');
    expect(res.status).toBe(409);
    expect(res.body.error).toMatch(/switched off/i);
    expect(mocks.getNodes).not.toHaveBeenCalledWith(vaultOf('gamma'));
  });

  it('refuses the whole request when one named brain is switched off', async () => {
    expect((await request(app).get('/api/memory?brain=project:alpha,project:gamma')).status).toBe(409);
  });
});

describe('POST /api/memory/search/semantic names the brain of every result', () => {
  it('labels results from several brains and exposes no vault path', async () => {
    const res = await request(app).post('/api/memory/search/semantic?brain=project:alpha,project:beta').send({ query: 'shared', top_k: 10 });
    expect(res.status).toBe(200);
    const brains = new Set(res.body.results.map(r => r.brain));
    expect(brains).toEqual(new Set(['alpha', 'beta']));
    expect(res.body.results.every(r => !('_brainVault' in r))).toBe(true);
  });

  it('refuses a brain that is switched off', async () => {
    const res = await request(app).post('/api/memory/search/semantic?brain=project:gamma').send({ query: 'fact' });
    expect(res.status).toBe(409);
    expect(mocks.semanticSearch).not.toHaveBeenCalled();
  });
});

describe('GET /api/brains reports whether each brain is on', () => {
  it('marks a switched-off project brain', async () => {
    const res = await request(app).get('/api/brains');
    expect(res.status).toBe(200);
    const byName = Object.fromEntries(res.body.brains.map(b => [b.name, b.enabled]));
    expect(byName).toMatchObject({ alpha: true, beta: true, gamma: false });
    expect(res.body.brains.find(b => b.id === 'global').enabled).toBe(true);
  });
});
