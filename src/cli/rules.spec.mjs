import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { ruleFingerprint } from '../core/context-policy.mjs';

const nodes = [
  { slug: 'long-rule', category: 'invariants', status: 'active', body: 'Never deploy on Fridays. '.repeat(40), _layer: 'project' },
  { slug: 'short-rule', category: 'preferences', status: 'active', body: 'Keep copy plain.', _layer: 'project' },
  { slug: 'dup-rule', category: 'preferences', status: 'active', body: 'Keep copy plain.', _layer: 'project' },
];
const writes = [];
const project = { brainDir: '/fixture/brain' };
let brains = { project };
let disabledBrain;
vi.mock('./agent-dir.mjs', () => ({ getBothBrains: () => brains }));
vi.mock('../core/vault-cache.mjs', () => ({ getNodes: () => nodes }));
vi.mock('../core/surface.mjs', () => ({
  mergeGlobalRuleNodes: (local, global) => [...local, ...global.map(node => ({ ...node, _layer: 'global' }))],
  legacyRuleContributions: () => [],
}));
vi.mock('../core/brain-registry.mjs', () => ({ isBrainEnabled: dir => dir !== disabledBrain }));
vi.mock('./remember.mjs', () => ({ default: async args => { writes.push(['remember', args]); } }));
vi.mock('./edit.mjs', () => ({ default: async args => { writes.push(['edit', args]); } }));
import rules, { validatePolicyFile } from './rules.mjs';

const tmp = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'rules-')), 'p.json');
afterEach(() => {
  vi.restoreAllMocks();
  writes.length = 0;
  process.exitCode = undefined;
  brains = { project };
  disabledBrain = undefined;
});

describe('rules CLI', () => {
  it('drafts a scaffold with every rule, largest first, keeping the original text', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const out = tmp();
    await rules(['draft', '--out', out]);
    const draft = JSON.parse(fs.readFileSync(out, 'utf8')).rules;
    expect(Object.keys(draft)[0]).toBe('project:long-rule');
    expect(draft['project:long-rule'].source_hash).toBe(ruleFingerprint(nodes[0]));
    expect(draft['project:long-rule'].directive).toContain('Never deploy on Fridays.');
  });

  it('rejects stale hashes, empty directives and reasonless exclusions without writing', async () => {
    const f = tmp();
    fs.writeFileSync(f, JSON.stringify({ rules: {
      'project:long-rule': { source_hash: 'old', actions: ['edit'], directive: 'x' },
      'project:short-rule': { source_hash: ruleFingerprint(nodes[1]), actions: ['edit'], directive: ' ' },
      'project:dup-rule': { source_hash: ruleFingerprint(nodes[2]), enabled: false },
    } }));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(rules(['apply', f])).rejects.toThrow(/3 invalid entries/);
    expect(writes).toEqual([]);
  });

  it('refuses to exclude a rule and warns when a directive drops numbers or paths', async () => {
    const f = tmp();
    fs.writeFileSync(f, JSON.stringify({ rules: {
      'project:dup-rule': { source_hash: ruleFingerprint(nodes[2]), enabled: false, reason: 'x' },
      'project:long-rule': { source_hash: ruleFingerprint(nodes[0]), actions: ['deploy'], directive: 'No Friday deploys.' },
    } }));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(rules(['apply', f])).rejects.toThrow(/1 invalid entry/);
    const changed = { ...nodes[0], body: 'Deploy only to 100.64.0.1 via scripts/ship.mjs, never before 9.' };
    fs.writeFileSync(f, JSON.stringify({ rules: { 'project:long-rule': { source_hash: ruleFingerprint(changed), actions: ['deploy'], directive: 'No Friday deploys.' } } }));
    const { warnings } = validatePolicyFile(f, { ids: new Map([['project:long-rule', changed]]) });
    expect(warnings.join(' ')).toMatch(/100\.64\.0\.1/);
  });

  it('applies a valid shortened policy by creating the single context:policy decision', async () => {
    const f = tmp();
    fs.writeFileSync(f, JSON.stringify({ rules: {
      'project:long-rule': { source_hash: ruleFingerprint(nodes[0]), actions: ['deploy'], directive: 'No Friday deploys.', original_tokens: 250, title: 't' },
    } }));
    vi.spyOn(console, 'log').mockImplementation(() => {});
    await rules(['apply', f]);
    expect(writes).toHaveLength(1);
    const [kind, args] = writes[0];
    expect(kind).toBe('remember');
    expect(args).toContain('context:policy');
    const body = JSON.parse(args[1]);
    expect(body.rules['project:long-rule']).toEqual({ source_hash: ruleFingerprint(nodes[0]), actions: ['deploy'], directive: 'No Friday deploys.' });
  });

  it('validatePolicyFile warns when a directive is longer than the original', () => {
    const f = tmp();
    fs.writeFileSync(f, JSON.stringify({ rules: { 'project:short-rule': { source_hash: ruleFingerprint(nodes[1]), actions: ['edit'], directive: 'Keep copy plain, always, everywhere.' } } }));
    const state = { ids: new Map([['project:short-rule', nodes[1]]]) };
    expect(validatePolicyFile(f, state).warnings[0]).toMatch(/longer/);
  });

  it('verify exits 1 when the capsule is over budget', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    await rules(['verify', '--budget', '10']);
    expect(process.exitCode).toBe(1);
    expect(log.mock.calls.flat().join('\n')).toMatch(/> 10/);
  });

  it('prune lists duplicates as archive candidates and writes nothing by default', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    await rules(['prune']);
    expect(log.mock.calls.flat().join('\n')).toContain('dup-rule');
    expect(writes).toEqual([]);
  });

  it('verify --json emits machine-readable capsule sizes and keeps exit 1 when over budget', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    await rules(['verify', '--budget', '10', '--json']);
    const report = JSON.parse(log.mock.calls.flat().join('\n'));
    expect(report.ok).toBe(false);
    expect(report.budget).toBe(10);
    expect(report.problems.join(' ')).toMatch(/> 10/);
    expect(report.capsules.every(c => typeof c.tokens === 'number' && typeof c.rules === 'number' && typeof c.withinBudget === 'boolean')).toBe(true);
    expect(report.capsules.some(c => !c.withinBudget)).toBe(true);
    expect(process.exitCode).toBe(1);
  });

  it('verify without --budget passes a capsule that exceeds the budget but compacts, and says so', async () => {
    const original = nodes.splice(0, nodes.length, ...Array.from({ length: 40 }, (_, i) => ({ slug: `big-${i}`, category: 'preferences', status: 'active', body: `Rule ${i} text. `.repeat(200), _layer: 'project' })));
    try {
      const log = vi.spyOn(console, 'log').mockImplementation(() => {});
      await rules(['verify', '--json']);
      const report = JSON.parse(log.mock.calls.flat().join('\n'));
      expect(report.budget).toBeLessThanOrEqual(7000);
      expect(report.capsules.some(c => c.tokens > report.budget && c.compacted && c.withinBudget)).toBe(true);
      expect(report.ok).toBe(true);
      expect(process.exitCode).toBeUndefined();
    } finally { nodes.splice(0, nodes.length, ...original); }
  });

  it('verify without --budget fails, naming the required budget, when compaction cannot fit the capsule', async () => {
    const original = nodes.splice(0, nodes.length, ...Array.from({ length: 1500 }, (_, i) => ({ slug: `a-very-long-rule-slug-number-${i}`, category: 'preferences', status: 'active', body: `Rule ${i} text.`, _layer: 'project' })));
    try {
      const log = vi.spyOn(console, 'log').mockImplementation(() => {});
      await rules(['verify', '--json']);
      const report = JSON.parse(log.mock.calls.flat().join('\n'));
      expect(report.ok).toBe(false);
      expect(report.problems.join(' ')).toMatch(/cannot fit \d+ tokens even compacted; it needs \d+/);
      expect(process.exitCode).toBe(1);
    } finally { nodes.splice(0, nodes.length, ...original); }
  });

  it('verify --json reports ok and exits 0 when every capsule fits', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    await rules(['verify', '--budget', '100000', '--json']);
    const report = JSON.parse(log.mock.calls.flat().join('\n'));
    expect(report.ok).toBe(true);
    expect(report.problems).toEqual([]);
    expect(report.capsules.every(c => c.withinBudget)).toBe(true);
    expect(process.exitCode).toBeUndefined();
  });

  it('finds a repository\'s rules from a subfolder or nested checkout, by its brain\'s root', async () => {
    const scoped = { slug: 'scoped-rule', category: 'invariants', status: 'active', body: 'Scoped.', project: 'the-repo', _layer: 'project' };
    const policy = { slug: 'policy', category: 'decisions', status: 'active', tags: ['context:policy'], _layer: 'project',
      body: JSON.stringify({ rules: { 'project:scoped-rule': { source_hash: ruleFingerprint(scoped), directive: 'Scoped.' } } }) };
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    nodes.push(scoped, policy);
    try {
      brains = { project: { brainDir: '/fixture/brain', projectRoot: '/fixture/the-repo' } };
      await rules(['verify', '--budget', '100000', '--json']);
      expect(JSON.parse(log.mock.calls.flat().join('\n')).problems).toEqual([]);
      log.mockClear();
      brains = { project };
      await rules(['verify', '--budget', '100000', '--json']);
      expect(JSON.parse(log.mock.calls.flat().join('\n')).problems).toContain('orphan curation: project:scoped-rule (rule no longer exists)');
    } finally { nodes.splice(nodes.indexOf(scoped), 2); }
  });

  it('verifies the shared rules in a repository with no brain of its own', async () => {
    const brainDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-rules-global-'));
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      fs.mkdirSync(path.join(brainDir, 'memory-vault'));
      brains = { global: { brainDir }, project: null };
      await rules(['verify', '--budget', '100000', '--json']);
      expect(JSON.parse(log.mock.calls.flat().join('\n')).ok).toBe(true);
    } finally { fs.rmSync(brainDir, { recursive: true, force: true }); }
  });

  it('verifies the global rules at home and keeps project curation scoped', async () => {
    const brainDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-rules-global-'));
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(os, 'homedir').mockReturnValue(process.cwd());
    try {
      fs.mkdirSync(path.join(brainDir, 'memory-vault'));
      brains = { global: { brainDir }, project: null };
      await rules(['verify', '--budget', '100000', '--json']);
      const report = JSON.parse(log.mock.calls.flat().join('\n'));
      expect(report.ok).toBe(true);
      expect(report.capsules.some(capsule => capsule.rules > 0)).toBe(true);
      await expect(rules(['draft'])).rejects.toThrow('enabled project brain');

      brains.project = project;
      disabledBrain = project.brainDir;
      await expect(rules(['verify'])).rejects.toThrow('enabled project brain');
    } finally {
      fs.rmSync(brainDir, { recursive: true, force: true });
    }
  });

  it('prune --json emits candidates without the dry-run prose', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    await rules(['prune', '--json']);
    const report = JSON.parse(log.mock.calls.flat().join('\n'));
    expect(report.candidates.map(c => c.slug)).toContain('dup-rule');
    expect(report.counts.duplicate).toBe(1);
    expect(writes).toEqual([]);
  });

  it('prune --archive archives the duplicate it chose and names the rule that stays', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    await rules(['prune', '--archive']);
    expect(writes).toEqual([['edit', ['dup-rule', '--status', 'archived', '--project']]]);
    expect(log.mock.calls.flat().join('\n')).toContain('Archived project:dup-rule (kept project:short-rule)');
  });

  it('prune leaves a duplicate global rule alone unless --global is given', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    // A generated global rule repeating a named global rule: the generated one is the duplicate.
    const extra = [
      { slug: 'shared-rule', category: 'invariants', status: 'active', body: 'Ship on green only.', _layer: 'global' },
      { slug: 'invariants-0a1b2c3d', category: 'invariants', status: 'active', body: 'Ship on green only.', _layer: 'global' },
    ];
    nodes.push(...extra);
    try {
      await rules(['prune', '--archive']);
      expect(writes).toEqual([['edit', ['dup-rule', '--status', 'archived', '--project']]]);
      expect(log.mock.calls.flat().join('\n')).toContain('1 duplicate global rule(s) are not listed');
      writes.length = 0;
      await rules(['prune', '--archive', '--global']);
      expect(writes).toHaveLength(2);
      expect(writes).toEqual(expect.arrayContaining([
        ['edit', ['dup-rule', '--status', 'archived', '--project']],
        ['edit', ['invariants-0a1b2c3d', '--status', 'archived', '--global']],
      ]));
    } finally {
      nodes.splice(nodes.length - extra.length, extra.length);
    }
  });
});
