import { describe, it, expect, vi, afterEach } from 'vitest';
vi.mock('./agent-dir.mjs', () => ({
  parseLayerFlag: args => ({ layer: 'project', remainingArgs: args }),
  getBothBrains: () => ({ project: { brainDir: '/fixture/brain' } }),
}));
vi.mock('../core/vault-cache.mjs', () => ({ getNodes: () => Array.from({ length: 40 }, (_, i) => ({
  slug: `rule-${i}`, category: 'invariants', status: 'active', priority: i < 5 ? 'absolute' : 'normal',
  body: `Rule ${i} must hold. ${`filler${i} `.repeat(120)}`,
})) }));
vi.mock('../core/surface.mjs', () => ({ mergeGlobalRuleNodes: nodes => nodes, legacyRuleContributions: () => [] }));
vi.mock('../core/brain-registry.mjs', () => ({ isBrainEnabled: () => true }));
vi.mock('../core/command-surface.mjs', () => ({ surfaceInputsHash: () => 'fixture' }));
vi.mock('./config.mjs', () => ({ readConfigValue: () => 20000 }));
vi.mock('../core/context-providers.mjs', () => ({ retrievePluginContext: async () => ({ candidates: [], diagnostics: [], coverage: [] }) }));
vi.mock('../core/context-telemetry.mjs', () => ({ recordCapsule: vi.fn() }));
vi.mock('../core/cli-semantic-index.mjs', () => ({ queryCliSemanticIndex: async () => [{
  verb: 'total-recall context', description: 'Check task context.', usage: 'OVERSIZED_USAGE_FIXTURE', vectorScore: null,
}] }));
import context, { CAPSULE_LIMIT } from './context.mjs';
import { estimateTokens } from '../core/context-policy.mjs';
import { recordCapsule } from '../core/context-telemetry.mjs';

const originalExitCode = process.exitCode;
// R-37: no embedding kill switch. The spec mocks cli-semantic-index.mjs above,
// so no provider is ever reached without an environment override.
afterEach(() => { vi.restoreAllMocks(); vi.clearAllMocks(); process.exitCode = originalExitCode; });
const run = async (...args) => {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  await context(args);
  return log.mock.calls.at(-1)[0];
};

describe('context automatic compaction', () => {
  it('compacts over budget and keeps every rule accounted for', async () => {
    const output = await run('rule 7', '--budget', '2000');
    expect(output).toMatch(/^ready:true compacted:true tokens:\d+ budget:2000 version:[0-9a-f]+ rules:40 /);
    expect(estimateTokens(`${output}\n`)).toBeLessThanOrEqual(2000);
    expect(recordCapsule).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ overflow_tokens: expect.any(Number) }), expect.objectContaining({ delivery: {
      ready: true, compacted: true, budget: 2000, outputTokens: estimateTokens(`${output}\n`), outputBytes: Buffer.byteLength(`${output}\n`),
    } }));
    for (let i = 0; i < 5; i++) expect(output).toContain(`Rule ${i} must hold.`);
    for (let i = 0; i < 40; i++) expect(output).toContain(`rule-${i}`);
    expect(process.exitCode).toBe(originalExitCode);
  });
  // R-RB1: the operator's setting is a soft cap that is honored as set; 7000 is only the default.
  it('honors a larger configured budget as set, and an explicit one prints the full capsule', async () => {
    expect(CAPSULE_LIMIT).toBe(7000);
    const configured = await run('rule 7');
    expect(configured).toMatch(/^ready:true tokens:/);
    expect(configured).not.toContain('compacted:true');
    expect(recordCapsule.mock.lastCall[1].delivery).toMatchObject({ ready: true, compacted: false, budget: 20000 });
    const full = await run('rule 7', '--budget', '60000');
    expect(full).toMatch(/^ready:true tokens:/);
    expect(full).not.toContain('compacted:true');
    expect(recordCapsule.mock.lastCall[1].delivery).toMatchObject({ ready: true, compacted: false, budget: 60000 });
  });
  it('stays within budget in JSON and reports what it kept', async () => {
    const output = await run('rule 7', '--budget', '2000', '--format', 'json');
    const parsed = JSON.parse(output);
    expect(parsed).toMatchObject({ ready: true, compacted: true });
    expect(parsed.counts.omitted).toBe(0);
    expect(parsed.context).toContain('Recommended task commands (lexical)');
    expect(parsed.context).toContain('`total-recall context` — Check task context.');
    expect(parsed.context).not.toContain('OVERSIZED_USAGE_FIXTURE');
    expect(parsed.stats.retrieval.commandReferences).toEqual({ count: 1, mode: 'lexical' });
    expect(parsed.stats.total_tokens).toBe(estimateTokens(`${output}\n`));
    expect(recordCapsule.mock.lastCall[1].delivery).toMatchObject({ ready: true, outputTokens: parsed.stats.total_tokens, outputBytes: Buffer.byteLength(`${output}\n`) });
    expect(estimateTokens(`${output}\n`)).toBeLessThanOrEqual(2000);
  });
  it('exits 2 with a required budget that then succeeds', async () => {
    for (const format of ['text', 'json']) {
      const failed = await run('rule 7', '--budget', '100', '--format', format);
      expect(process.exitCode).toBe(2);
      expect(recordCapsule.mock.lastCall[1].delivery).toMatchObject({ ready: false, budget: 100, outputBytes: Buffer.byteLength(`${failed}\n`) });
      process.exitCode = originalExitCode;
      const required = format === 'json' ? JSON.parse(failed).stats.required_budget : Number(failed.match(/required_budget:(\d+)/)[1]);
      expect(required).toBeGreaterThan(100);
      const admitted = await run('rule 7', '--budget', String(required), '--format', format);
      expect(admitted).toMatch(/ready"?:true/);
      expect(process.exitCode).toBe(originalExitCode);
    }
  });
});
