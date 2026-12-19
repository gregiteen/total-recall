import { describe, it, expect, vi, afterEach } from 'vitest';
vi.mock('./agent-dir.mjs', () => ({
  parseLayerFlag: args => ({ layer: 'project', remainingArgs: args }),
  getBothBrains: () => ({ project: { brainDir: '/fixture/brain' } }),
}));
vi.mock('../core/vault-cache.mjs', () => ({ getNodes: () => Array.from({ length: 320 }, (_, i) => ({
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
import context from './context.mjs';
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

describe('complete context delivery', () => {
  it('delivers all 320 rule bodies without excerpts or slug-only entries', async () => {
    const output = await run('rule 7', '--budget', '2000');
    expect(output).toMatch(/^ready:true tokens:\d+ budget:2000 over-budget:required=\d+ rules:320 concise:0 full:320 referenced:0 /);
    expect(estimateTokens(output + '\n')).toBeGreaterThan(2000);
    expect(output).not.toMatch(/^Referenced:|…/m);
    for (let i = 0; i < 320; i++) expect(output).toContain(`Rule ${i} must hold. ${`filler${i} `.repeat(120).trimEnd()}`);
    expect(process.exitCode).toBe(originalExitCode);
  });

  it('honors a configured target above 7000', async () => {
    expect(await run('rule 7')).toMatch(/budget:20000 /);
    expect(recordCapsule.mock.lastCall[1].delivery).toMatchObject({ ready: true, compacted: false, budget: 20000 });
  });

  it('reports JSON wire size and retains useful command references', async () => {
    const output = await run('rule 7', '--budget', '1', '--format', 'json');
    const parsed = JSON.parse(output);
    expect(parsed).toMatchObject({ ready: true, counts: { rules: 320, concise: 0, full: 320, referenced: 0 } });
    expect(parsed.context).toContain('Recommended task commands (lexical)');
    expect(parsed.context).toContain('`total-recall context` — Check task context.');
    expect(parsed.context).not.toContain('OVERSIZED_USAGE_FIXTURE');
    expect(parsed.stats.retrieval.commandReferences).toEqual({ count: 1, mode: 'lexical' });
    expect(parsed.stats.total_tokens).toBe(estimateTokens(output + '\n'));
    expect(recordCapsule.mock.lastCall[1].delivery).toMatchObject({ ready: true, outputTokens: parsed.stats.total_tokens, outputBytes: Buffer.byteLength(output + '\n') });
  });
});
