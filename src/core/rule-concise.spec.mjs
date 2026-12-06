import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { conciseCoverage, queueConciseRules, queueMissingConciseRules, runConciseRules, runQueuedConciseRules } from './rule-concise.mjs';
import { conciseSourceHash, currentConciseReview, renderRule } from './context-policy.mjs';
import { compileContext, capsuleResponse, renderCapsule } from './context-compiler.mjs';
import { acknowledge, SKILLS } from './preflight-receipt.mjs';
import { listTasks } from './task-envelope.mjs';
import { getNodes } from './vault-cache.mjs';
import { writeNodeValidatedAsync } from './validated-write.mjs';

vi.mock('./plugin-runtime.mjs', async importOriginal => {
  const real = await importOriginal();
  return { ...real, loadPluginModule: vi.fn((id, capability, options) => {
    if (id === 'meta-harness' && capability === 'reasoning-runtime' && options?.activeRequired) {
      throw new Error('Rule maintenance tests must provide an isolated reasoning owner');
    }
    return real.loadPluginModule(id, capability, options);
  }) };
});

let brain;
let vault;
const source = {
  slug: 'rule', category: 'invariants', status: 'active', title: 'Preserve original retention',
  body: 'Operators must retain every record for exactly 90 days before removing any record.',
};
const answer = rules => JSON.stringify({ rules });
const model = ({ directive = 'Operators must retain every record for exactly 90 days before removal.', accepted = true } = {}) =>
  vi.fn(async (prompt, system) => answer(JSON.parse(prompt).map(({ id }) =>
    system.startsWith('Independently') ? { id, accepted } : { id, directive })));

beforeEach(() => {
  brain = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-rule-concise-'));
  vault = path.join(brain, 'memory-vault');
  fs.mkdirSync(vault);
});
afterEach(() => fs.rmSync(brain, { recursive: true, force: true }));
async function seed(node = source) {
  const write = await writeNodeValidatedAsync(node, vault);
  expect(write.validation?.errors || []).toEqual([]);
  expect(write.success).toBe(true);
  return getNodes(vault)[0];
}

describe('verified concise rules', () => {
  it('holds the same maintenance task while the reasoning owner is inactive and replays it after recovery', async () => {
    await seed();
    await import('./runtime.mjs');
    const { loadPluginModule } = await import('./plugin-runtime.mjs');
    const task = { slug: 'rule-concise-fixture', payload: { brainDir: brain } };
    const now = () => Date.parse('2026-12-01T21:00:00Z');

    loadPluginModule.mockRejectedValueOnce(Object.assign(new Error('Plugin meta-harness is inactive'), { code: 'PLUGIN_INACTIVE' }));
    await expect(runQueuedConciseRules(task, { now })).resolves.toEqual({
      success: false, error: 'Plugin meta-harness is inactive', retryAt: '2026-12-01T21:30:00.000Z',
    });
    expect(conciseCoverage(getNodes(vault))).toMatchObject({ pending: 1, verified: 0 });
    expect(renderRule(getNodes(vault)[0])).toContain(source.body);

    const reason = model();
    loadPluginModule.mockResolvedValueOnce({ callIncludedPlanRuntime: reason });
    loadPluginModule.mockResolvedValueOnce({ callIncludedPlanRuntime: reason });
    await expect(runQueuedConciseRules(task, { now })).resolves.toMatchObject({ success: true });
    expect(conciseCoverage(getNodes(vault))).toMatchObject({ pending: 0, verified: 1 });
    expect(reason).toHaveBeenCalledTimes(2);
    await seed({ ...source, body: source.body.replace('90', '120') });
    loadPluginModule.mockRejectedValueOnce(new Error('Reasoning module failed to load'));
    await expect(runQueuedConciseRules(task, { now })).rejects.toThrow('Reasoning module failed to load');
  });

  it('uses the reasoning owner retry time without reporting an attempt failure', async () => {
    const run = vi.fn().mockRejectedValue(Object.assign(new Error('Included plan held'), {
      code: 'REASONING_DEFERRED', retryAfterMs: 120_000,
    }));
    const now = () => Date.parse('2026-12-01T21:00:00Z');
    await expect(runQueuedConciseRules({ payload: { brainDir: brain } }, { run, now })).resolves.toEqual({
      success: false, error: 'Included plan held', retryAt: '2026-12-01T21:02:00.000Z',
    });
  });
  it('persists both-pass output on the source and regenerates only after a meaning-bearing edit', async () => {
    const original = await seed();
    const reason = model();
    expect(await runConciseRules(brain, { reason })).toMatchObject({ total: 1, verified: 1, processed: 1, fallback: 0 });
    expect(reason).toHaveBeenCalledTimes(2);
    const concise = getNodes(vault)[0];
    expect(concise.body).toBe(original.body);
    expect(currentConciseReview(concise)).toMatchObject({ source_hash: conciseSourceHash(original), verdict: 'verified' });
    expect(renderRule(concise)).toBe('[rule] Operators must retain every record for exactly 90 days before removal.');
    await seed({ ...concise, last_accessed: '2026-02-01T01:00:00.000Z' });
    await runConciseRules(brain, { reason });
    expect(reason).toHaveBeenCalledTimes(2);
    await seed({ ...concise, body: original.body.replace('90', '120') });
    expect(conciseCoverage(getNodes(vault))).toMatchObject({ pending: 1, verified: 0, fallback: 1 });
    expect(renderRule(getNodes(vault)[0])).toContain('120 days');
    const revised = model({ directive: 'Operators must retain every record for exactly 120 days before removal.' });
    expect(await runConciseRules(brain, { reason: revised })).toMatchObject({ verified: 1, processed: 1 });
    expect(revised).toHaveBeenCalledTimes(2);
    expect(renderRule(getNodes(vault)[0])).toContain('120 days');
  });

  it.each([
    { directive: 'Keep the records.', accepted: false },
    { directive: 'Operators must retain every record…', accepted: true },
  ])('falls back to the full original after a rejected rewrite', async option => {
    await seed();
    const reason = model(option);
    expect(await runConciseRules(brain, { reason })).toMatchObject({ total: 1, verified: 0, rejected: 1, fallback: 1 });
    expect(renderRule(getNodes(vault)[0])).toContain(source.body);
    await runConciseRules(brain, { reason });
    expect(reason).toHaveBeenCalledTimes(2);
  });

  it('keeps a source edit made during verification and does not publish the stale rewrite', async () => {
    await seed();
    const reason = model();
    const run = await runConciseRules(brain, { reason: async (prompt, system) => {
      if (system.startsWith('Independently')) await seed({ ...source, body: source.body.replace('90', '120') });
      return reason(prompt, system);
    } });
    expect(run).toMatchObject({ processed: 0, verified: 0, pending: 1 });
    expect(renderRule(getNodes(vault)[0])).toContain('120 days');
  });

  it('delivers the full original through preflight when plan generation fails', async () => {
    await seed();
    const reason = vi.fn(async () => { throw new Error('Included plan unavailable'); });
    await expect(runConciseRules(brain, { reason })).rejects.toThrow('Included plan unavailable');
    const result = await compileContext({ nodes: getNodes(vault), includeKnowledge: false, budget: { total: 1 } });
    const wire = renderCapsule(capsuleResponse(result, { total: 1, format: 'text' }), 'text');
    for (const skill of SKILLS) {
      const file = path.join(brain, skill);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, 'Required skill');
    }
    const ack = acknowledge({ root: brain, home: brain, run: args => ({
      ok: true, out: args[0] === 'context' ? wire : '✔ every rule served', code: 0,
    }) });
    expect(ack.ok).toBe(true);
    expect(ack.capsule).toContain(source.body);
    expect(ack.capsule).not.toMatch(/^Referenced:|…/m);
  });

  it('deduplicates durable write and maintenance requests for the same brain', async () => {
    await seed();
    const queue = path.join(brain, 'scheduler', 'queue');
    expect(queueConciseRules(brain, { globalDir: brain })).toBe(true);
    expect(queueConciseRules(brain, { globalDir: brain })).toBe(false);
    queueMissingConciseRules({ globalDir: brain });
    expect(listTasks(queue)).toMatchObject([{ executor: 'rule-concise', payload: { brainDir: brain } }]);
  });
});
