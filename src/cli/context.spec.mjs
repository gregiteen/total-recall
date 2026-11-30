import { describe, it, expect, vi, afterEach } from 'vitest';
const extraNodes = vi.hoisted(() => []);
vi.mock('./agent-dir.mjs', () => ({
  parseLayerFlag: args => ({ layer: 'project', remainingArgs: args }),
  getBothBrains: () => ({ project: { brainDir: '/fixture/brain' } }),
}));
vi.mock('../core/vault-cache.mjs', () => ({ getNodes: () => [
  { slug: 'required', category: 'invariants', status: 'active', body: 'Preserve records.' },
  { slug: 'manual', category: 'facts', status: 'active', body: 'deployment '.repeat(500) },
  ...extraNodes,
] }));
vi.mock('../core/surface.mjs', () => ({ mergeGlobalRuleNodes: nodes => nodes, legacyRuleContributions: () => [] }));
vi.mock('../core/brain-registry.mjs', () => ({ isBrainEnabled: () => true }));
vi.mock('../core/command-surface.mjs', () => ({ surfaceInputsHash: () => 'fixture' }));
vi.mock('../core/context-providers.mjs', () => ({ retrievePluginContext: async () => ({ candidates: [], diagnostics: [], coverage: [] }) }));
vi.mock('../core/context-telemetry.mjs', () => ({ recordCapsule: vi.fn() }));
vi.mock('../core/embeddings.mjs', async original => ({ ...await original(), getEmbedding: async () => { throw new Error('fixture provider unavailable'); } }));
import context from './context.mjs';
import { recordCapsule } from '../core/context-telemetry.mjs';
const originalExitCode = process.exitCode;
afterEach(() => { vi.restoreAllMocks(); process.exitCode = originalExitCode; extraNodes.length = 0; });
describe('context CLI', () => {
  it('emits only a budget diagnostic on failure, then all required instructions after explicit retry', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    await context(['deployment', '--format', 'json', '--budget', '2']);
    const failed = JSON.parse(log.mock.calls.at(-1)[0]);
    expect(failed).toMatchObject({ ready: false, reason: 'budget-overflow', context: '' });
    expect(failed.stats.required_budget).toBeGreaterThan(2);
    expect(failed.stats.overage).toBe(failed.stats.required_budget - 2);
    expect(Array.isArray(failed.stats.required_ids)).toBe(true);
    expect(failed.stats.required_ids.length).toBeGreaterThan(0);
    expect(JSON.stringify(failed)).not.toContain('Preserve records.');
    expect(process.exitCode).toBe(2);
    process.exitCode = originalExitCode;
    await context(['deployment', '--format', 'json', '--budget', String(failed.stats.required_budget)]);
    const admitted = JSON.parse(log.mock.calls.at(-1)[0]);
    expect(admitted.ready).toBe(true);
    expect(admitted.context).toContain('Preserve records.');
    expect(process.exitCode).toBe(originalExitCode);
  });
  it('keeps default failed text bounded without emitting rule bodies', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    await context(['deployment', '--budget', '2']);
    const text = log.mock.calls.at(-1)[0];
    expect(text).toMatch(/^ready:false reason:budget-overflow/);
    expect(text).toContain('required_budget:');
    expect(text).toContain('overage:');
    expect(text).toContain('required_set:');
    expect(text).not.toContain('Preserve records.');
    expect(text.length).toBeLessThan(512);
  });
  it('grows the default budget instead of refusing the rules, and keeps an explicit budget exact', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    for (let i = 0; i < 400; i++) extraNodes.push({ slug: `absolute-rule-${i}`, category: 'invariants', status: 'active', priority: 'absolute', body: `Absolute rule ${i}: ${'keep this constraint '.repeat(6)}` });
    for (const format of ['json', 'text']) {
      await context(['deployment', '--format', format]);
      const text = log.mock.calls.at(-1)[0];
      expect(text.slice(0, 40)).toContain(format === 'json' ? '"ready":true' : 'ready:true');
      const budget = format === 'json' ? JSON.parse(text).stats.budget : Number(text.match(/budget:(\d+)/)[1]);
      expect(budget).toBeGreaterThan(7000);
      expect(recordCapsule.mock.lastCall[1].delivery).toMatchObject({ ready: true, compacted: true, budget });
      for (const i of [0, 199, 399]) expect(text).toContain(`absolute-rule-${i}`);
      expect(process.exitCode).toBe(originalExitCode);
    }
    await context(['deployment', '--budget', '7000']);
    expect(log.mock.calls.at(-1)[0]).toMatch(/^ready:false reason:budget-overflow/);
  });
  it('provides a local action capsule entrypoint', () => expect(typeof context).toBe('function'));
  it('defaults to bounded task knowledge and accounts for everything printed', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    await context(['deployment', '--action', 'read']);
    const output = log.mock.calls.at(-1)[0];
    expect(output).toMatch(/^ready:true tokens:\d+ version:/);
    expect(output).toContain('Preserve records.');
    expect(output).toContain('manual');
    expect(Number(output.match(/tokens:(\d+)/)[1])).toBe(Math.ceil((output.length + 1) / 4));
  });
  it.each([[12000, false], [1000, true]])('marks the evidence suffix in a budgeted JSON capsule (%i)', async (budget, compacted) => {
    extraNodes.push({
      slug: 'long-rule', category: 'invariants', status: 'active', priority: 'absolute',
      body: `Preserve 🧭 authoritative rules.\n\n## Task knowledge\n${'Additional rule detail. '.repeat(400)}`,
    });
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    await context(['deployment', '--format', 'json', '--budget', String(budget)]);
    const wire = log.mock.calls.at(-1)[0];
    const capsule = JSON.parse(wire);
    expect(capsule.ready).toBe(true);
    expect(Boolean(capsule.compacted)).toBe(compacted);
    expect(Number.isInteger(capsule.evidence_start)).toBe(true);
    expect(capsule.context.slice(0, capsule.evidence_start)).toContain('Preserve 🧭 authoritative rules.');
    const evidence = capsule.context.slice(capsule.evidence_start);
    expect(evidence).toMatch(/^## Task knowledge\nSupporting evidence/);
    expect(evidence).toContain('Source: memory project:manual (body)');
    expect(evidence).not.toContain('Preserve 🧭 authoritative rules.');
    expect(capsule.stats.total_tokens).toBe(Math.ceil((wire.length + 1) / 4));
    expect(capsule.stats.total_tokens).toBeLessThanOrEqual(budget);
  });
  it('puts the preflight rule on the second line, ahead of every rule body, and counts it', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    await context(['deployment', '--action', 'read']);
    const lines = log.mock.calls.at(-1)[0].split('\n');
    expect(lines[0]).toMatch(/^ready:true tokens:\d+ version:/);
    expect(lines[1]).toMatch(/^PREFLIGHT: .*never pipe or truncate it.*total-recall tr-preflight --ack/);
    expect(lines.slice(2).join('\n')).toContain('Preserve records.');
    // A reader that keeps only the first 3 lines still gets the rule.
    expect(lines.slice(0, 3).join('\n')).toContain('tr-preflight --ack');
  });
  it('prints a rules hash that stays the same across tasks', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    await context(['deployment', '--action', 'read']);
    const first = log.mock.calls.at(-1)[0].split('\n')[0].match(/ rules_hash:([0-9a-f]{16})( |$)/)?.[1];
    await context(['something else entirely', '--action', 'read']);
    expect(first).toBeTruthy();
    expect(log.mock.calls.at(-1)[0].split('\n')[0]).toContain(`rules_hash:${first}`);
  });
  it('accepts boolean flags without consuming the following option and preserves overflow', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    await context(['deployment', '--knowledge', '--format', 'json', '--debug', '--action', 'read', '--budget', '2']);
    const output = JSON.parse(log.mock.calls.at(-1)[0]);
    expect(output.ready).toBe(false);
    expect(output.context).toContain('Preserve records.');
    expect(output.stats.curation_sources).toHaveLength(1);
    expect(process.exitCode).toBe(2);
  });
});
