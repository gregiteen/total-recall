// @vitest-environment node
// SM1 native replay feasibility. No live brain, credential, network, subscriber or provider.
// This is not a production subscription implementation.
import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { JsonlEventStore, createCanonicalEvent, exportEventBatch, verifyEventBatch, postQuantumEventResolver } from '@ssss/cli/events';
import { processViaPackageKernel } from './ssss-kernel-bridge.mjs';

const { fixture } = vi.hoisted(() => ({ fixture: {} }));
vi.mock('./plugin-runtime.mjs', () => ({
  loadPluginModule: async (_id, name) => name === 'host-secrets-store'
    ? { hostSecretsBrainDir: () => '/fixture' }
    : { getSecret: async () => ({ found: true, value: fixture.pem }) },
}));
const roots = [];
function tempRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-sm1-replay-'));
  roots.push(root);
  return root;
}
afterEach(() => {
  vi.unstubAllEnvs();
  delete fixture.pem;
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});
function setup() {
  const root = tempRoot();
  const keys = crypto.generateKeyPairSync('ml-dsa-87');
  fixture.pem = keys.privateKey.export({ type: 'pkcs8', format: 'pem' });
  const pin = 'sha256:' + crypto.createHash('sha256').update(keys.publicKey.export({ type: 'spki', format: 'der' })).digest('hex');
  vi.stubEnv('TR_SSSS_PQ_MODE', 'required');
  vi.stubEnv('TR_SSSS_PQ_KEY_REF', 'fixture');
  vi.stubEnv('TR_SSSS_PQ_PUBLIC_KEY_SHA256', pin);
  const workspaceId = 'sm1-fixture';
  const subject = 'patterns/fixture-valid-memory.md';
  const content = fs.readFileSync(new URL('../../fixtures/valid/memory-node.md', import.meta.url), 'utf8');
  const resolveKey = postQuantumEventResolver((id, ws) => id === pin && ws === workspaceId ? keys.publicKey : null);
  const run = (type, key, extras = {}, opts = {}) => processViaPackageKernel({
    type, workspace_id: workspaceId, idempotency_key: key, path: subject, ...extras,
  }, root, { agentRole: 'admin', ...opts });
  const store = () => new JsonlEventStore(path.join(root, '.events'));
  return { root, workspaceId, subject, content, resolveKey, run, store };
}

describe('SM1 native signed event replay baseline', () => {
  it('commits a memory, excludes dry-run and failed CAS, resumes correction and retraction by signed checkpoint', async () => {
    const f = setup();
    const create = await f.run('operation', 'sm1-create', { content: f.content });
    expect(create.success, JSON.stringify(create)).toBe(true);
    const first = await exportEventBatch(f.store(), { workspaceId: f.workspaceId, limit: 1, resolveKey: f.resolveKey });
    expect(first.events).toHaveLength(1);
    expect(first.events[0]).toMatchObject({ action: 'create', payload: null, seq: 1, signature: { alg: 'ML-DSA-87' } });
    const checkpoint = verifyEventBatch(first, { workspaceId: f.workspaceId, after: null, resolveKey: f.resolveKey }).checkpoint;
    const retried = await f.run('operation', 'sm1-create', { content: f.content });
    expect(retried.success).toBe(true);
    const dry = await f.run('patch', 'sm1-dry', { patches: { title: 'Dry run title' }, dry_run: true });
    expect(dry.success, JSON.stringify(dry)).toBe(true);
    const bad = await f.run('patch', 'sm1-bad', { patches: { title: 'Invalid CAS' }, expected_before_hash: 'sha256:' + '0'.repeat(64) });
    expect(bad.success).toBe(false);
    const corrected = await f.run('patch', 'sm1-amend', { patches: { title: 'Corrected memory title' } });
    expect(corrected.success, JSON.stringify(corrected)).toBe(true);
    const deleted = await f.run('delete', 'sm1-delete');
    expect(deleted.success, JSON.stringify(deleted)).toBe(true);

    // Fresh event store instances simulate a disconnected reader.
    const p2 = await exportEventBatch(f.store(), { workspaceId: f.workspaceId, after: checkpoint, limit: 1, resolveKey: f.resolveKey });
    expect(p2.more).toBe(true);
    const c2 = verifyEventBatch(p2, { workspaceId: f.workspaceId, after: checkpoint, resolveKey: f.resolveKey }).checkpoint;
    const p3 = await exportEventBatch(f.store(), { workspaceId: f.workspaceId, after: c2, limit: 1, resolveKey: f.resolveKey });
    expect(p3.more).toBe(false);
    const c3 = verifyEventBatch(p3, { workspaceId: f.workspaceId, after: c2, resolveKey: f.resolveKey }).checkpoint;
    const caughtUp = await exportEventBatch(f.store(), { workspaceId: f.workspaceId, after: c3, resolveKey: f.resolveKey });
    expect(caughtUp.events).toEqual([]);
    expect(caughtUp.end).toEqual(c3);
    const history = [...first.events, ...p2.events, ...p3.events];
    expect(history.map(e => e.action)).toEqual(['create', 'patch', 'delete']);
    expect(history.map(e => e.seq)).toEqual([1, 2, 3]);
    expect(new Set(history.map(e => e.event_id)).size).toBe(3);
    expect(history.every(e => e.payload === null)).toBe(true);
    expect(history[1].before_hash).toEqual(history[0].after_hash);
    expect(history[2].before_hash).toEqual(history[1].after_hash);
    expect(history[2].after_hash).toBeNull();
    expect(fs.existsSync(path.join(f.root, f.subject))).toBe(false);
    // Chain state can converge; historical memory bodies cannot be recovered from these events.
    expect(c3.seq).toBe(3);
    const report = await f.store().verify({ workspaceId: f.workspaceId, resolveKey: f.resolveKey, requirePostQuantum: true });
    expect(report.ok).toBe(true);
    expect(report.checkpoint).toEqual(c3);
    console.log('SM1_NATIVE_LIFECYCLE ' + JSON.stringify({ events: history.map(e => ({ action: e.action, seq: e.seq, payloadPresent: e.payload !== null, signature: e.signature.alg })), replayedEvents: 3, historicalBodyReconstructable: false, rejectedCas: true, dryRunExcluded: true, duplicateExcluded: true }));
  });
  it('rejects unknown signer, wrong checkpoint, tampered body and oversize record', async () => {
    const f = setup();
    expect((await f.run('operation', 'sm1-create', { content: f.content })).success).toBe(true);
    const batch = await exportEventBatch(f.store(), { workspaceId: f.workspaceId, resolveKey: f.resolveKey });
    await expect(exportEventBatch(f.store(), { workspaceId: f.workspaceId, resolveKey: () => null })).rejects.toThrow();
    await expect(exportEventBatch(f.store(), { workspaceId: f.workspaceId, after: { ...batch.end, hash: '0'.repeat(64) }, resolveKey: f.resolveKey })).rejects.toThrow();
    await expect(exportEventBatch(f.store(), { workspaceId: f.workspaceId, maxBytes: 100, resolveKey: f.resolveKey })).rejects.toThrow();
    const forged = structuredClone(batch);
    forged.events[0].subject = 'facts/forged.md';
    expect(() => verifyEventBatch(forged, { workspaceId: f.workspaceId, after: null, resolveKey: f.resolveKey })).toThrow();
    expect(() => verifyEventBatch(batch, { workspaceId: 'other-fixture', after: null, resolveKey: f.resolveKey })).toThrow();
  });
});

it('measures bounded replay under fixed synthetic workloads without silently losing events', async () => {
  const workspaceId = 'sm1-benchmark';
  const keys = crypto.generateKeyPairSync('ml-dsa-87');
  const resolveKey = postQuantumEventResolver((id, ws) => id === 'fixture' && ws === workspaceId ? keys.publicKey : null);
  const root = tempRoot();
  const store = new JsonlEventStore(root, { signing: { keyId: 'fixture', privateKey: keys.privateKey }, requirePostQuantum: true });
  const workload = [32, 128];
  const measures = [];
  const quantile = (values, p) => [...values].sort((a,b) => a-b)[Math.ceil(values.length*p)-1];
  let appended=0;
  for (const size of workload) {
    for (let i = appended; i < size; i++) {
      // Explicit deterministic identity; no user data or generated embedding.
      await store.append(createCanonicalEvent({
        event_id: 'sm1-benchmark-' + i, workspace_id: workspaceId,
        action: 'event', subject: 'events/fixture', operation_id: 'op-' + i,
        idempotency_key: 'key-' + i, principal: { id: 'fixture', kind: 'system' },
        timestamp: '2026-01-01T00:00:00Z', payload: { ordinal: i, text: 'synthetic measurement' },
      }));
    }
    appended=size;
    const full = await exportEventBatch(store, { workspaceId, limit: size, resolveKey });
    expect(full.events).toHaveLength(size);
    let after = null;
    const seen = [];
    const durations = [];
    do {
      const t = performance.now();
      const batch = await exportEventBatch(store, { workspaceId, after, limit: 16, resolveKey });
      const verified = verifyEventBatch(batch, { workspaceId, after, resolveKey });
      durations.push(performance.now()-t);
      seen.push(...verified.records.map(e => e.payload.ordinal));
      after = verified.checkpoint;
      if (!batch.more) break;
    } while (seen.length < size);
    expect(seen).toEqual(Array.from({ length: size }, (_, i) => i));
    expect(after).toEqual(full.end);
    // Ten independently timed caught-up reads; includes owner full-chain verification.
    const idle = [];
    for (let i=0;i<10;i++) {
      const t=performance.now();
      const empty=await exportEventBatch(store,{workspaceId,after,limit:16,resolveKey});
      idle.push(performance.now()-t);
      expect(empty.events).toHaveLength(0);
    }
    measures.push({ size, batchLimit:16, rawBatchMs:durations, rawCaughtUpMs:idle,
      batchP50Ms:quantile(durations,.5), batchP95Ms:quantile(durations,.95),
      caughtUpP50Ms:quantile(idle,.5), caughtUpP95Ms:quantile(idle,.95),
      rawFullBatchBytes:Buffer.byteLength(JSON.stringify(full)), recovered:seen.length,
      processRssBytes:process.memoryUsage().rss });
  }
  console.log('SM1_REPLAY_BENCHMARK ' + JSON.stringify({ workload, measures, node:process.version, platform:process.platform, arch:process.arch, cpu:os.cpus()[0]?.model, externalCalls:0 }));
}, 30000);
