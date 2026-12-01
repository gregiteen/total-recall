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
const originalExitCode = process.exitCode;
afterEach(() => { vi.restoreAllMocks(); process.exitCode = originalExitCode; extraNodes.length = 0; });
describe('context CLI', () => {
  it('prints complete rule text at a one-token target in both formats', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    await context(['deployment', '--format', 'json', '--budget', '1']);
    const json = JSON.parse(log.mock.calls.at(-1)[0]);
    expect(json.ready).toBe(true);
    expect(json.stats.overflow_tokens).toBeGreaterThan(0);
    expect(json.context).toContain('Preserve records.');
    await context(['deployment', '--budget', '1']);
    expect(log.mock.calls.at(-1)[0]).toMatch(/^ready:true .*budget:1 /);
    expect(log.mock.calls.at(-1)[0]).toContain('Preserve records.');
    expect(process.exitCode).toBe(originalExitCode);
  });
  it('provides a local action capsule entrypoint', () => expect(typeof context).toBe('function'));
  it('defaults to bounded task knowledge and accounts for everything printed', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    await context(['deployment', '--action', 'read']);
    const output = log.mock.calls.at(-1)[0];
    expect(output).toMatch(/^ready:true tokens:\d+ budget:/);
    expect(output).toContain('Preserve records.');
    expect(output).toContain('manual');
    expect(Number(output.match(/tokens:(\d+)/)[1])).toBe(Math.ceil((output.length + 1) / 4));
  });
  it.each([12000, 1000])('marks the evidence suffix in a budgeted JSON capsule (%i)', async budget => {
    extraNodes.push({
      slug: 'long-rule', category: 'invariants', status: 'active', priority: 'absolute',
      body: `Preserve 🧭 authoritative rules.\n\n## Task knowledge\n${'Additional rule detail. '.repeat(400)}`,
    });
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    await context(['deployment', '--format', 'json', '--budget', String(budget)]);
    const wire = log.mock.calls.at(-1)[0];
    const capsule = JSON.parse(wire);
    expect(capsule.ready).toBe(true);
    expect(Number.isInteger(capsule.evidence_start)).toBe(true);
    expect(capsule.context.slice(0, capsule.evidence_start)).toContain('Preserve 🧭 authoritative rules.');
    const evidence = capsule.context.slice(capsule.evidence_start);
    expect(evidence).toMatch(/^## Task knowledge\nSupporting evidence/);
    expect(evidence).toContain('Source: memory project:manual (body)');
    expect(evidence).not.toContain('Preserve 🧭 authoritative rules.');
    expect(capsule.stats.total_tokens).toBe(Math.ceil((wire.length + 1) / 4));
    expect(capsule.stats.overflow_tokens).toBe(Math.max(0, capsule.stats.total_tokens - budget));
  });
  it('puts the preflight rule on the second line, ahead of every rule body, and counts it', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    await context(['deployment', '--action', 'read']);
    const lines = log.mock.calls.at(-1)[0].split('\n');
    expect(lines[0]).toMatch(/^ready:true tokens:\d+ budget:/);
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
    expect(output.ready).toBe(true);
    expect(output.context).toContain('Preserve records.');
    expect(output.stats.curation_sources).toHaveLength(1);
    expect(process.exitCode).toBe(originalExitCode);
  });
});
