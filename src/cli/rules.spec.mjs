import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { ruleFingerprint, legacyRuleFingerprint } from '../core/context-policy.mjs';

const nodes = [
  { slug: 'long-rule', category: 'invariants', status: 'active', body: 'Never deploy on Fridays. '.repeat(40), _layer: 'project' },
  { slug: 'short-rule', category: 'preferences', status: 'active', body: 'Keep copy plain.', _layer: 'project' },
  { slug: 'dup-rule', category: 'preferences', status: 'active', body: 'Keep copy plain.', _layer: 'project' },
];
const writes = [];
const project = { brainDir: '/fixture/brain' };
let brains = { project };
let disabledBrain;
let sharedNodes;
vi.mock('./agent-dir.mjs', () => ({ getBothBrains: () => brains }));
vi.mock('../core/vault-cache.mjs', () => ({
  getNodes: dir => sharedNodes && dir === '/fixture/global/memory-vault' ? sharedNodes : nodes,
}));
vi.mock('../core/surface.mjs', () => ({
  mergeGlobalRuleNodes: (local, global) => [...local, ...global.map(node => ({ ...node, _layer: 'global' }))],
  legacyRuleContributions: () => [],
}));
vi.mock('../core/brain-registry.mjs', () => ({ isBrainEnabled: dir => dir !== disabledBrain }));
let applicability = { total: 3, reviewed: 0, rules: {} };
const queued = [];
vi.mock('../core/rule-applicability-review.mjs', () => ({
  queueRuleApplicabilityReview: options => { queued.push(options); return 'rule-applicability-review-fixture'; },
  ruleApplicabilityStatus: () => applicability,
}));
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
  sharedNodes = undefined;
});

describe('rules CLI', () => {
  it('checks draft text using project rules and explicitly shared global rules', async () => {
    brains = { project: { ...project, projectRoot: '/fixture/repository' }, global: { brainDir: '/fixture/global' } };
    sharedNodes = [
      { ...nodes[1], slug: 'shared', tags: ['context:universal'] },
      { ...nodes[1], slug: 'private' },
      { ...nodes[1], slug: 'other-repository', project: 'different-repo' },
    ];
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    await rules(['check', 'Keep copy plain.', '--json']);
    const result = JSON.parse(log.mock.calls.at(-1)[0]);
    expect(result.matches.map(({ id }) => id)).toEqual(['global:shared', 'project:dup-rule', 'project:short-rule']);
    expect(result.matches.every(({ kind }) => kind === 'possible_equivalent')).toBe(true);
    expect(writes).toEqual([]);
  });

  it('shows a rule change history from the SSSS events', async () => {
    const brainDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rules-history-'));
    const events = path.join(brainDir, 'memory-vault', '.events');
    fs.mkdirSync(events, { recursive: true });
    fs.writeFileSync(path.join(events, 'default.jsonl'), [
      JSON.stringify({ event_type: 'ssss.mutation', timestamp: '2026-12-01T00:00:00.000Z', action: 'create', subject: 'invariants/long-rule.md', before_hash: '', after_hash: 'sha256:aaaaaaaa', event_id: 'e1' }),
      JSON.stringify({ event_type: 'ssss.mutation', timestamp: '2026-12-02T00:00:00.000Z', action: 'replace', subject: 'invariants/long-rule.md', before_hash: 'sha256:aaaaaaaa', after_hash: 'sha256:bbbbbbbb', event_id: 'e2' }),
    ].join('\n'));
    brains = { project: { brainDir } };
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    await rules(['history', 'long-rule', '--json']);
    const out = JSON.parse(log.mock.calls.at(-1)[0]);
    expect(out.events.map(e => e.action)).toEqual(['create', 'replace']);
    expect(out.events[1]).toMatchObject({ before: 'aaaaaaaa', after: 'bbbbbbbb' });
  });

  it('shows one rule by slug, and fails for an unknown slug', async () => {
    const brainDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rules-show-'));
    fs.mkdirSync(path.join(brainDir, 'memory-vault'));
    brains = { project: { brainDir, projectRoot: '/fixture/repository' } };
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await rules(['show', 'long-rule']);
    const text = log.mock.calls.map(c => c.join(' ')).join('\n');
    expect(text).toContain('long-rule');
    expect(text).toContain('Never deploy on Fridays.');
    log.mockClear();
    await rules(['show', 'no-such-rule']);
    expect(process.exitCode).toBe(1);
  });

  it('drafts a scaffold with every rule, largest first, without a hand-written directive', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const out = tmp();
    await rules(['draft', '--out', out]);
    const draft = JSON.parse(fs.readFileSync(out, 'utf8')).rules;
    expect(Object.keys(draft)[0]).toBe('project:long-rule');
    expect(draft['project:long-rule'].source_hash).toBe(ruleFingerprint(nodes[0]));
    expect(draft['project:long-rule'].directive).toBeUndefined();
  });

  it('draft --propose queues the review and writes a proposed policy without applying it', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const out = tmp();
    applicability = { total: 3, reviewed: 1, rules: {
      'project:long-rule': { source_hash: ruleFingerprint(nodes[0]), actions: ['deploy'], title: 'long-rule' } } };
    try {
      await rules(['draft', '--propose', '--out', out, '--json']);
      expect(JSON.parse(log.mock.calls.flat().join('\n'))).toEqual({ task: 'rule-applicability-review-fixture',
        rules_total: 3, rules_reviewed: 1, read_rules_now: 3, read_rules_proposed: 2, applied: false });
      const proposal = JSON.parse(fs.readFileSync(out, 'utf8'));
      expect(proposal.rules['project:long-rule'].actions).toEqual(['deploy']);
      expect(queued.at(-1)).toMatchObject({ brainDir: project.brainDir });
      expect(writes).toEqual([]);
      // The proposal is a valid policy file for a later, separate apply.
      await rules(['apply', out, '--dry-run']);
      expect(writes).toEqual([]);
      await expect(rules(['draft', '--propose', '--all'])).rejects.toThrow('without --all or --actions');
    } finally { applicability = { total: 3, reviewed: 0, rules: {} }; }
  });

  it('rejects stale hashes, unsupported actions and reasonless exclusions without writing', async () => {
    const f = tmp();
    fs.writeFileSync(f, JSON.stringify({ rules: {
      'project:long-rule': { source_hash: 'old', actions: ['edit'], directive: 'x' },
      'project:short-rule': { source_hash: ruleFingerprint(nodes[1]), actions: ['unknown'] },
      'project:dup-rule': { source_hash: ruleFingerprint(nodes[2]), enabled: false },
    } }));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(rules(['apply', f])).rejects.toThrow(/3 invalid entries/);
    expect(writes).toEqual([]);
  });

  it('refuses to exclude a rule and informs the operator that manual directives are ignored', async () => {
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
    expect(warnings.join(' ')).toMatch(/hand-written wording is ignored/);
  });

  it('applies valid action scopes by creating the single context:policy decision', async () => {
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
    expect(body.rules['project:long-rule']).toEqual({ source_hash: ruleFingerprint(nodes[0]), actions: ['deploy'] });
  });

  it('validatePolicyFile reports ignored legacy wording', () => {
    const f = tmp();
    fs.writeFileSync(f, JSON.stringify({ rules: { 'project:short-rule': { source_hash: ruleFingerprint(nodes[1]), actions: ['edit'], directive: 'Keep copy plain, always, everywhere.' } } }));
    const state = { ids: new Map([['project:short-rule', nodes[1]]]) };
    expect(validatePolicyFile(f, state).warnings[0]).toMatch(/hand-written wording is ignored/);
  });

  it('preserves an explicitly enabled sharing grant when saving policy', () => {
    const f = tmp();
    try {
      const global = { ...nodes[1], _layer: 'global' };
      const entry = { source_hash: ruleFingerprint(global), actions: ['edit'], enabled: true };
      fs.writeFileSync(f, JSON.stringify({ rules: { 'global:short-rule': entry } }));
      const state = { ids: new Map([['global:short-rule', global]]) };
      expect(validatePolicyFile(f, state)).toEqual({ clean: { 'global:short-rule': entry }, errors: [], warnings: [] });
    } finally {
      fs.rmSync(path.dirname(f), { recursive: true });
    }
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

  it('verify without --budget passes a capsule that exceeds the budget and reports growth', async () => {
    const original = nodes.splice(0, nodes.length, ...Array.from({ length: 40 }, (_, i) => ({ slug: `big-${i}`, category: 'preferences', status: 'active', body: `Rule ${i} text. `.repeat(200), _layer: 'project' })));
    try {
      const log = vi.spyOn(console, 'log').mockImplementation(() => {});
      await rules(['verify', '--json']);
      const report = JSON.parse(log.mock.calls.flat().join('\n'));
      expect(report.budget).toBeGreaterThan(0);
      expect(report.capsules.some(c => c.tokens > report.budget && c.grows && !c.withinBudget)).toBe(true);
      expect(report.ok).toBe(true);
      expect(process.exitCode).toBeUndefined();
    } finally { nodes.splice(0, nodes.length, ...original); }
  });

  // R-RB1: `context` grows past its budget to serve every rule, so verify must not fail what context serves.
  it('verify without --budget passes and warns, naming the size, when even compaction needs more than the budget', async () => {
    const original = nodes.splice(0, nodes.length, ...Array.from({ length: 1500 }, (_, i) => ({ slug: `a-very-long-rule-slug-number-${i}`, category: 'preferences', status: 'active', body: `Rule ${i} text.`, _layer: 'project' })));
    try {
      const log = vi.spyOn(console, 'log').mockImplementation(() => {});
      await rules(['verify', '--json']);
      const report = JSON.parse(log.mock.calls.flat().join('\n'));
      expect(report.ok).toBe(true);
      expect(report.problems).toEqual([]);
      expect(report.warnings.join(' ')).toMatch(/use \d+ tokens \(target \d+\); context serves every rule/);
      expect(process.exitCode).toBeUndefined();
    } finally { nodes.splice(0, nodes.length, ...original); }
  });

  it('verify text output prints growth as a ⚠ line and still passes', async () => {
    const original = nodes.splice(0, nodes.length, ...Array.from({ length: 1500 }, (_, i) => ({ slug: `a-very-long-rule-slug-number-${i}`, category: 'preferences', status: 'active', body: `Rule ${i} text.`, _layer: 'project' })));
    try {
      const log = vi.spyOn(console, 'log').mockImplementation(() => {});
      await rules(['verify']);
      const lines = log.mock.calls.flat().join('\n').split('\n');
      expect(lines.some(l => l.startsWith('⚠ rules for '))).toBe(true);
      expect(lines.some(l => l.startsWith('✖ '))).toBe(false);
      expect(lines.at(-1)).toMatch(/^✔ policy .*grow past \d+ tokens/);
      expect(process.exitCode).toBeUndefined();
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
      const elsewhere = JSON.parse(log.mock.calls.flat().join('\n'));
      expect(elsewhere.orphan).toEqual(['project:scoped-rule']);
      expect(elsewhere.ok).toBe(true);
    } finally { nodes.splice(nodes.indexOf(scoped), 2); }
  });

  // R-RB6: an out-of-date short version is already ignored, so it fails nothing and is reported once.
  it('verify passes with stale and archived-rule entries, keeps a legacy hash valid, and says so in one line', async () => {
    const edited = { slug: 'edited-rule', category: 'invariants', status: 'active', body: 'New text.', updated: '2026-12-01', _layer: 'project' };
    const legacy = { slug: 'legacy-rule', category: 'invariants', status: 'active', body: 'Same text.', last_accessed: '2026-01-01', _layer: 'project' };
    const archived = { slug: 'archived-rule', category: 'invariants', status: 'archived', body: 'Gone.', _layer: 'project' };
    const policy = { slug: 'policy', category: 'decisions', status: 'active', tags: ['context:policy'], _layer: 'project',
      body: JSON.stringify({ rules: {
        'project:edited-rule': { source_hash: ruleFingerprint({ ...edited, body: 'Old text.' }), actions: ['edit'], directive: 'Old.' },
        'project:legacy-rule': { source_hash: legacyRuleFingerprint(legacy), actions: ['edit'], directive: 'Same.' },
        'project:archived-rule': { source_hash: ruleFingerprint(archived), actions: ['edit'], directive: 'Gone.' },
      } }) };
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    nodes.push(edited, legacy, archived, policy);
    try {
      await rules(['verify', '--budget', '100000', '--json']);
      const report = JSON.parse(log.mock.calls.flat().join('\n'));
      expect(report).toMatchObject({ ok: true, problems: [], stale: ['project:edited-rule'], orphan: ['project:archived-rule'] });
      expect(process.exitCode).toBeUndefined();
      log.mockClear();
      await rules(['verify', '--budget', '100000']);
      const text = log.mock.calls.flat().join('\n');
      expect(text).toContain('ℹ 2 short rule version(s) are out of date and ignored');
      expect(text).not.toContain('✖');
    } finally { nodes.splice(nodes.indexOf(edited), 4); }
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
    const exists = fs.existsSync;
    const checkout = vi.spyOn(fs, 'existsSync').mockImplementation(file =>
      file === path.join(process.cwd(), '.git') ? false : exists(file));
    try {
      fs.mkdirSync(path.join(brainDir, 'memory-vault'));
      brains = { global: { brainDir }, project: null };
      await rules(['verify', '--budget', '100000', '--json']);
      const report = JSON.parse(log.mock.calls.flat().join('\n'));
      expect(report.ok).toBe(true);
      expect(report.capsules.some(capsule => capsule.rules > 0)).toBe(true);
      checkout.mockRestore();
      log.mockClear();
      await rules(['verify', '--budget', '100000', '--json']);
      const repository = JSON.parse(log.mock.calls.flat().join('\n'));
      expect(repository.capsules.every(capsule => capsule.rules === 0)).toBe(true);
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

  it('prune --archive --json archives the candidates and reports them as one JSON document', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    await rules(['prune', '--archive', '--json']);
    expect(writes).toContainEqual(['edit', ['dup-rule', '--status', 'archived', '--project']]);
    const report = JSON.parse(log.mock.calls.flat().join('\n'));
    expect(report.archived).toContain('dup-rule');
  });
});
