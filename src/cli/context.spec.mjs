import { describe, it, expect, vi, afterEach } from 'vitest';
const extraNodes = vi.hoisted(() => []);
const globalNodes = vi.hoisted(() => []);
const brainConfig = vi.hoisted(() => ({ projectRoot: undefined }));
vi.mock('./agent-dir.mjs', () => ({
  parseLayerFlag: args => ({ layer: args.includes('--global') ? 'global' : 'auto', remainingArgs: args.filter(arg => arg !== '--global') }),
  getBothBrains: () => ({ project: { brainDir: '/fixture/brain', ...(brainConfig.projectRoot && { projectRoot: brainConfig.projectRoot }) }, global: { brainDir: '/fixture/global' } }),
}));
vi.mock('../core/vault-cache.mjs', () => ({ getNodes: dir => dir === '/fixture/global/memory-vault' ? globalNodes : [
  { slug: 'required', category: 'invariants', status: 'active', body: 'Preserve records.' },
  { slug: 'manual', category: 'facts', status: 'active', body: 'deployment '.repeat(500) },
  ...extraNodes,
] }));
vi.mock('../core/surface.mjs', () => ({
  mergeGlobalRuleNodes: (nodes, shared) => [...nodes, ...shared.map(node => ({ ...node, _layer: 'global' }))],
  legacyRuleContributions: () => [],
}));
vi.mock('../core/brain-registry.mjs', () => ({ isBrainEnabled: () => true }));
vi.mock('../core/command-surface.mjs', () => ({ surfaceInputsHash: () => 'fixture' }));
vi.mock('../core/context-providers.mjs', () => ({ retrievePluginContext: async () => ({ candidates: [], diagnostics: [], coverage: [] }) }));
vi.mock('../core/context-telemetry.mjs', () => ({ recordCapsule: vi.fn(() => { receipts.order.push('capsule'); }) }));
vi.mock('../core/embeddings.mjs', async original => ({ ...await original(), getEmbedding: async () => { throw new Error('fixture provider unavailable'); } }));
const receipts = vi.hoisted(() => ({ index: [], delivered: [], capsules: [], order: [], session: null }));
// The real ones write under the developer's home folder, where the live gate reads them.
vi.mock('../core/preflight-receipt.mjs', async original => ({ ...await original(),
  writeSkillRuleIndex: (root, skills) => { receipts.index.push(skills); },
  recordSkillRuleDelivery: (root, session, hashes) => { receipts.delivered.push({ session, hashes }); },
  recordCapsuleDelivery: (root, session, delivery) => { receipts.order.push('delivery'); receipts.capsules.push({ root, session, delivery }); },
  takeCaller: () => { receipts.order.push('claim'); return receipts.session; } }));
import context, { matchRoutedSkills, skillRulesLine } from './context.mjs';
const originalExitCode = process.exitCode;
afterEach(() => { vi.restoreAllMocks(); process.exitCode = originalExitCode; extraNodes.length = 0; globalNodes.length = 0; brainConfig.projectRoot = undefined; receipts.index.length = 0; receipts.delivered.length = 0; receipts.capsules.length = 0; receipts.order.length = 0; receipts.session = null; });
describe('context CLI', () => {
  it('delivers project rules and explicit shared rules while preserving global inspection', async () => {
    globalNodes.push(
      { slug: 'personal', category: 'preferences', status: 'active', body: 'Keep the travel log.' },
      { slug: 'shared', category: 'invariants', status: 'active', tags: ['context:universal'], body: 'Respect consent.' },
    );
    extraNodes.push({ slug: 'project-edit', category: 'invariants', status: 'active', tags: ['context:action:edit'], body: 'Review pending changes.' });
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const args = ['report status', '--rules-only', '--format', 'json'];
    const read = async (...extra) => {
      await context([...args, ...extra]);
      return JSON.parse(log.mock.calls.at(-1)[0]).context;
    };

    const projectRead = await read('--action', 'read');
    expect(projectRead).toContain('Preserve records.');
    expect(projectRead).toContain('Respect consent.');
    expect(projectRead).not.toContain('Keep the travel log.');
    expect(projectRead).not.toContain('Review pending changes.');
    expect(await read('--action', 'edit')).toContain('Review pending changes.');
    expect(await read('--global', '--action', 'read')).toContain('Keep the travel log.');
  });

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
  it('claims the gate\'s session note before building the capsule, and records the delivery with it', async () => {
    receipts.session = 's1';
    vi.spyOn(console, 'log').mockImplementation(() => {});
    await context(['deployment', '--action', 'read']);
    // The note that names the session lives for seconds, and a capsule build outlives it in a real
    // repository (17s measured), so the claim cannot wait for the end of the command.
    expect(receipts.order[0]).toBe('claim');
    expect(receipts.order).toContain('capsule');
    expect(receipts.capsules).toEqual([{ root: expect.any(String), session: 's1', delivery: expect.objectContaining({ task: 'deployment' }) }]);
  });
  it('records no delivery for a session the gate never named', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    await context(['deployment', '--action', 'read']);
    expect(receipts.order).not.toContain('delivery');
    expect(receipts.capsules).toEqual([]);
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

describe('context delivers skill rules (R-RB10)', () => {
  const routed = { slug: 'plugin-rule', category: 'invariants', status: 'active', body: 'Declare real operations.', routes_to_skills: ['plugin'] };
  it('leaves a routed rule out of the task capsule and says where it is', async () => {
    extraNodes.push(routed);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    await context(['deployment', '--action', 'read']);
    const output = log.mock.calls.at(-1)[0];
    expect(output).toContain('Preserve records.');
    expect(output).not.toContain('Declare real operations.');
    expect(output).toContain('Skill rules, not in this capsule: plugin 1.');
    expect(output).toContain('total-recall context --skill <id>');
    expect(receipts.index.at(-1)).toEqual({ plugin: { count: 1, hash: expect.stringMatching(/^[0-9a-f]{16}$/) } });
  });
  it('says nothing about skill rules when there are none', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    await context(['deployment', '--action', 'read']);
    expect(log.mock.calls.at(-1)[0]).not.toContain('Skill rules');
    expect(skillRulesLine({})).toBe('');
  });
  it('prints the rules for a skill and records that this session received them', async () => {
    extraNodes.push(routed);
    receipts.session = 's1';
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    await context(['--skill', 'Plugin,none']);
    const printed = log.mock.calls.map(call => call[0]).join('\n');
    expect(printed).toMatch(/^skill-rules:plugin rules:1 tokens:\d+ rules_hash:[0-9a-f]{16}$/m);
    expect(printed).toContain('Declare real operations.');
    expect(printed).toContain('skill-rules:none rules:0 tokens:0');
    expect(receipts.delivered).toEqual([{ session: 's1', hashes: { plugin: receipts.index.at(-1).plugin.hash } }]);
  });
  it('records nothing when the session cannot be named, and refuses an empty skill list', async () => {
    extraNodes.push(routed);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    await context(['--skill', 'plugin']);
    expect(receipts.delivered).toEqual([]);
    await expect(context(['--skill'])).rejects.toThrow('needs a skill id');
  });
  it('always delivers absolute and immutable invariants even when routes_to_skills is set', async () => {
    extraNodes.push(
      { slug: 'abs-inv', category: 'invariants', status: 'active', priority: 'absolute', body: 'Never hide absolute invariants.', routes_to_skills: ['plugin'] },
      { slug: 'imm-inv', category: 'invariants', status: 'active', immutable: true, body: 'Never hide immutable invariants.', routes_to_skills: ['push'] },
    );
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    await context(['deployment', '--action', 'read']);
    const output = log.mock.calls.at(-1)[0];
    expect(output).toContain('Never hide absolute invariants.');
    expect(output).toContain('Never hide immutable invariants.');
    expect(output).not.toContain('Skill rules, not in this capsule');
    expect(receipts.index.at(-1)).toEqual({});
  });
  it('auto-includes routed skill rules and records heldSkills when the query references a routed skill id', async () => {
    extraNodes.push(
      routed,
      { slug: 'pm-rule', category: 'invariants', status: 'active', body: 'Track work in the owning project.', routes_to_skills: ['project-management'] },
      { slug: 'cq-rule', category: 'invariants', status: 'active', body: 'Run quality gates before delivery.', routes_to_skills: ['code-quality'] },
    );
    receipts.session = 's-query';
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    await context(['update project management tracker and run code-quality checks', '--action', 'read']);
    const output = log.mock.calls.at(-1)[0];
    expect(output).toContain('Track work in the owning project.');
    expect(output).toContain('Run quality gates before delivery.');
    expect(output).not.toContain('Declare real operations.');
    expect(output).toContain('Skill rules, not in this capsule: plugin 1.');
    expect(output).not.toContain('project-management');
    expect(output).not.toContain('code-quality 1');
    const idx = receipts.index.at(-1);
    expect(receipts.delivered).toEqual([{ session: 's-query', hashes: { 'code-quality': idx['code-quality'].hash, 'project-management': idx['project-management'].hash } }]);
  });
  it('auto-includes routed skill rules and records heldSkills when projectRoot basename references a skill id', async () => {
    brainConfig.projectRoot = '/work/tr-plugin-auth';
    extraNodes.push(
      routed,
      { slug: 'mesh-rule', category: 'invariants', status: 'active', body: 'Use mesh exec for remote nodes.', routes_to_skills: ['mesh'] },
    );
    const prevReceiptEnv = process.env.TR_CONTEXT_RECEIPT;
    process.env.TR_CONTEXT_RECEIPT = '1';
    try {
      const log = vi.spyOn(console, 'log').mockImplementation(() => {});
      await context(['fix login handler', '--action', 'read']);
      const output = log.mock.calls.at(-1)[0];
      expect(output).toContain('Declare real operations.');
      expect(output).not.toContain('Use mesh exec for remote nodes.');
      expect(output).toContain('Skill rules, not in this capsule: mesh 1.');
      expect(output).not.toContain('plugin 1');
      const marker = /^TASK-SKILL-RECEIPT: ([\w-]+)$/m.exec(output);
      expect(marker).toBeTruthy();
      const decoded = JSON.parse(Buffer.from(marker[1], 'base64url').toString('utf8'));
      expect(decoded.heldSkills).toEqual({ plugin: receipts.index.at(-1).plugin.hash });
    } finally {
      if (prevReceiptEnv === undefined) delete process.env.TR_CONTEXT_RECEIPT;
      else process.env.TR_CONTEXT_RECEIPT = prevReceiptEnv;
    }
  });
  it('matches routed skill ids cleanly from query and projectRoot basename without substring false positives', () => {
    const index = { plugin: {}, 'project-management': {}, push: {}, mesh: {}, 'code-quality': {} };
    expect(matchRoutedSkills('audit tr-plugin-auth', '/work/total-recall', index)).toEqual(['plugin']);
    expect(matchRoutedSkills('fix bug', '/work/tr-plugin-mesh', index)).toEqual(['mesh', 'plugin']);
    expect(matchRoutedSkills('update project management and code quality', '/work/repo', index)).toEqual(['code-quality', 'project-management']);
    expect(matchRoutedSkills('/push changes over mesh', '/work/repo', index)).toEqual(['mesh', 'push']);
    expect(matchRoutedSkills('repush unmeshed deployment', '/work/total-recall', index)).toEqual([]);
  });
  it('auto-includes git and code-quality skill rules based on declared actions', () => {
    const index = { git: {}, 'code-quality': {}, plugin: {} };
    expect(matchRoutedSkills('inspect status', '/work/repo', index, ['read'])).toEqual([]);
    expect(matchRoutedSkills('fix bug', '/work/repo', index, ['read', 'edit'])).toEqual(['git']);
    expect(matchRoutedSkills('fix bug', '/work/repo', index, ['read', 'edit', 'test'])).toEqual(['code-quality', 'git']);
    expect(matchRoutedSkills('ship package', '/work/repo', index, ['publish'])).toEqual(['code-quality', 'git']);
    expect(matchRoutedSkills('fix bug', '/work/repo', { plugin: {} }, ['read', 'edit', 'test'])).toEqual([]);
  });
});
