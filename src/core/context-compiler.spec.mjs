import { describe, it, expect, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
vi.mock('./logger.mjs', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock('./context-providers.mjs', () => ({ retrievePluginContext: async () => ({ candidates: [], diagnostics: [], coverage: [] }) }));
vi.mock('./embeddings.mjs', async original => ({ ...await original(), getEmbedding: async () => { throw new Error('fixture provider unavailable'); } }));
import { compileContext, planInstructionDelivery, previewContext, capsuleResponse } from './context-compiler.mjs';
import { ruleFingerprint } from './context-policy.mjs';

describe('verified native instruction delivery', () => {
  const rule = { slug: 'stable', category: 'invariants', status: 'active', body: 'Keep the stable rule.' };
  const editRule = { ...rule, slug: 'z-edit', body: 'Keep the edit rule.', tags: ['context:action:edit'] };
  const host = { session: 'native-session', generation: 'native-generation' };
  it('delivers startup text before a rule larger than the first page', async () => {
    const result = await compileContext({
      nodes: [{ ...rule, body: 'Large rule. '.repeat(1200) }], actions: ['read'],
      includeKnowledge: false, includeInstructionDelivery: true,
      skillSelection: { skills: [], installedMain: 'Complete startup instructions.' },
    });
    expect(result.context).toContain('Large rule.');
    expect(result.context.slice(0, 4000)).toContain('Complete startup instructions.');
    expect(result.instructionDelivery.instructions[0].id).toBe('skill:installed:total-recall');
  });
  const compile = (nodes, actions = ['read'], projectRoot = '/project') => compileContext({
    nodes, actions, projectRoot, includeKnowledge: false, includeInstructionDelivery: true,
  });

  it('marks only a rendered project brief for native confirmation', async () => {
    const result = await compileContext({
      nodes: [rule], actions: ['read'], projectRoot: '/project', includeKnowledge: false,
      includeInstructionDelivery: true, project: { ok: true, repo: 'fixture', project: 'PLAN', state: 'ready', docsFolder: '/project/docs' },
    });
    const planned = planInstructionDelivery(result.instructionDelivery, host);
    expect(planned.supporting).toContain('## Project: fixture/PLAN');
    expect(planned.projectBriefDelivered).toBe(true);
    expect((await compile([rule])).instructionDelivery.projectBriefDelivered).toBe(false);
  });

  it('reuses unchanged instructions across tasks and sends only newly applicable text', async () => {
    const original = await compile([rule, editRule]);
    const first = planInstructionDelivery(original.instructionDelivery, host);
    expect(first).toMatchObject({ mode: 'full', text: original.context });

    const next = await compile([rule, editRule]);
    expect(planInstructionDelivery(next.instructionDelivery, { ...host, retained: first.receipt }))
      .toMatchObject({ mode: 'reuse', text: '' });

    const edit = await compile([rule, editRule], ['read', 'edit']);
    const added = planInstructionDelivery(edit.instructionDelivery, { ...host, retained: first.receipt });
    expect(added).toMatchObject({ mode: 'append', text: '## z-edit [z-edit]\n\nKeep the edit rule.' });
    expect(added.receipt.instructions).toHaveLength(2);
    expect(planInstructionDelivery(original.instructionDelivery, { ...host, retained: added.receipt }))
      .toMatchObject({ mode: 'replace', text: original.context });
  });

  it('requires fresh trusted context for a changed revision, scope, or lost generation', async () => {
    const original = await compile([rule]);
    const { receipt } = planInstructionDelivery(original.instructionDelivery, host);
    const changed = await compile([{ ...rule, body: 'Use the revised rule.' }]);
    const newScope = await compile([rule], ['read'], '/another-project');
    const retained = { ...host, retained: receipt };

    expect(planInstructionDelivery(changed.instructionDelivery, retained))
      .toMatchObject({ mode: 'replace', text: changed.context });
    expect(planInstructionDelivery(newScope.instructionDelivery, retained).mode).toBe('replace');
    expect(planInstructionDelivery(original.instructionDelivery, { ...retained, generation: 'after-compact' }).mode)
      .toBe('replace');
    expect(planInstructionDelivery(original.instructionDelivery, { ...retained, session: 'another-session' }).mode)
      .toBe('replace');
    expect(planInstructionDelivery(original.instructionDelivery).mode).toBe('full');
  });

  it('rebuilds when adding an earlier rule would change the order in retained context', async () => {
    const original = await compile([rule]);
    const { receipt } = planInstructionDelivery(original.instructionDelivery, host);
    const revised = await compile([{ ...editRule, slug: 'a-edit' }, rule], ['read', 'edit']);
    expect(planInstructionDelivery(revised.instructionDelivery, { ...host, retained: receipt }))
      .toMatchObject({ mode: 'replace', text: revised.context });
  });

  it('refreshes and clears scoped alert evidence without invalidating retained instructions', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-alert-context-'));
    try {
      const derivedDir = path.join(root, 'memory-derived');
      const alertDir = path.join(root, 'alerts');
      fs.mkdirSync(alertDir);
      const alertFile = path.join(alertDir, 'emergency.md');
      const compile = () => compileContext({ nodes: [rule], projectRoot: root, derivedDir,
        includeKnowledge: false, includeInstructionDelivery: true, budget: { total: 1 } });
      const original = await compile();
      const { receipt } = planInstructionDelivery(original.instructionDelivery, host);
      fs.writeFileSync(alertFile, 'Temporary failure');
      const active = await compile();
      expect(active.context).toMatch(/^## Live emergency alert snapshot/);
      expect(active.context).toContain('> Temporary failure');
      expect(active.stats.rules_hash).toBe(original.stats.rules_hash);
      expect(planInstructionDelivery(active.instructionDelivery, { ...host, retained: receipt }))
        .toMatchObject({ mode: 'reuse', text: '', supporting: expect.stringContaining('Temporary failure') });
      fs.unlinkSync(alertFile);
      const cleared = await compile();
      expect(cleared.context).not.toContain('Temporary failure');
      expect(cleared.context).toContain('No active emergency alerts');
      expect(cleared.stats.rules_hash).toBe(original.stats.rules_hash);
      fs.mkdirSync(alertFile);
      expect((await compile()).context).toContain('Alert status unavailable');
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  it('includes only explicitly selected brain alert snapshots', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-alert-scopes-'));
    try {
      const project = path.join(root, 'project');
      const global = path.join(root, 'global');
      for (const [dir, message] of [[project, 'Project incident'], [global, 'Global incident']]) {
        fs.mkdirSync(path.join(dir, 'alerts'), { recursive: true });
        fs.writeFileSync(path.join(dir, 'alerts', 'emergency.md'), message);
      }
      const own = { layer: 'project', derivedDir: path.join(project, 'memory-derived') };
      const shared = { layer: 'global', derivedDir: path.join(global, 'memory-derived') };
      const options = { nodes: [rule], projectRoot: project, derivedDir: own.derivedDir, includeKnowledge: false };
      const both = await compileContext({ ...options, indexScopes: [own, shared] });
      expect(both.context).toContain('Project incident');
      expect(both.context).toContain('Global incident');
      const local = await compileContext({ ...options, indexScopes: [own] });
      expect(local.context).toContain('Project incident');
      expect(local.context).not.toContain('Global incident');
      expect((await compileContext({ ...options, indexScopes: [] })).context).not.toContain('incident');
      expect(both.stats.rules_hash).toBe(local.stats.rules_hash);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  it('refreshes local owner attention without changing retained rule revisions or leaking to other contexts', async () => {
    const attentionProvider = vi.fn(async () => [{ id: 'attention:plugin:fixture', attention: true, retain: true, text: 'Observed project revision A' }]);
    const options = {nodes:[rule], projectRoot:'/project', includeKnowledge:false,
      includeInstructionDelivery:true, includeLocalAttention:true, attentionProvider,
      indexScopes:[{layer:'project'}]};
    const original = await compileContext(options);
    expect(original.context).toMatch(/^Observed project revision A/);
    const {receipt} = planInstructionDelivery(original.instructionDelivery,host);
    attentionProvider.mockResolvedValue([{ id:'attention:plugin:fixture', attention:true, retain:true, text:'Observed project revision B' }]);
    const updated = await compileContext(options);
    expect(updated.context).not.toContain('revision A');
    expect(updated.stats.rules_hash).toBe(original.stats.rules_hash);
    expect(updated.stats.attention_hash).not.toBe(original.stats.attention_hash);
    expect((await compileContext(options)).stats.attention_hash).toBe(updated.stats.attention_hash);
    expect(planInstructionDelivery(updated.instructionDelivery,{...host,retained:receipt})).toMatchObject({
      mode:'reuse',text:'',supporting:expect.stringContaining('revision B')});
    for (const overrides of [{includeLocalAttention:false},{globalScope:true},{indexScopes:[]}]) {
      expect((await compileContext({...options,...overrides})).context).not.toContain('Observed project revision');
    }
    expect(attentionProvider).toHaveBeenCalledTimes(3);
  });

  it('includes recent effective lesson notices in local attention revisions without adding rule authority', async () => {
    const lessonAttentionProvider = vi.fn(async () => [{id:'attention:effective-lessons',attention:true,retain:true,text:'Verified lesson marker A'}]);
    const options = {nodes:[rule], projectRoot:'/project', includeKnowledge:false,
      includeInstructionDelivery:true, includeLocalAttention:true, attentionProvider:async()=>[], lessonAttentionProvider,
      indexScopes:[{layer:'project'}]};
    const first=await compileContext(options);
    expect(first.context).toMatch(/^Verified lesson marker A/);
    expect(lessonAttentionProvider.mock.calls[0][0].map(n=>n.slug)).toEqual([rule.slug]);
    const {receipt}=planInstructionDelivery(first.instructionDelivery,host);
    lessonAttentionProvider.mockResolvedValue([]);
    const second=await compileContext(options);
    expect(second.context).not.toContain('Verified lesson marker A');
    expect(second.stats.rules_hash).toBe(first.stats.rules_hash);
    expect(second.stats.attention_hash).not.toBe(first.stats.attention_hash);
    expect(planInstructionDelivery(second.instructionDelivery,{...host,retained:receipt}).mode).toBe('reuse');
    await compileContext({...options,includeLocalAttention:false});
    expect(lessonAttentionProvider).toHaveBeenCalledTimes(2);
  });

  it('delivers fresh supporting text independently of unchanged instructions', async () => {
    const original = await compile([rule]);
    const { receipt } = planInstructionDelivery(original.instructionDelivery, host);
    const next = await compileContext({
      nodes: [rule], actions: ['read'], projectRoot: '/project', includeKnowledge: false,
      includeInstructionDelivery: true, contributions: [{ id: 'fresh-evidence', text: 'New task evidence.' }],
    });
    expect(planInstructionDelivery(next.instructionDelivery, { ...host, retained: receipt }))
      .toMatchObject({ mode: 'reuse', text: '', supporting: 'New task evidence.' });
  });
});

describe('context compiler required coverage', () => {
  it('keeps all required categories and reports a complete-render overflow', async () => {
    const nodes = ['invariants', 'preferences', 'anti-patterns'].map((category, i) => ({ slug: `n${i}`, category, status: 'active', body: 'constraint '.repeat(100), modality: 'must' }));
    const result = await compileContext({ nodes, budget: { total: 10 } });
    expect(result.ready).toBe(true);
    expect(result.stats.required_ids).toHaveLength(3);
    expect(result.context.match(/constraint/g)).toHaveLength(300);
    expect(result.stats.total_tokens).toBe(Math.ceil(result.context.length / 4));
  });
  it('keeps conditional rules out of an unrelated action but preserves unknown ones', async () => {
    const nodes = [{ slug: 'unknown', category: 'invariants', status: 'active', body: 'always' }, { slug: 'publish', category: 'invariants', status: 'active', body: 'publish only', tags: ['context:action:publish'] }];
    const result = await compileContext({ nodes, actions: ['edit'] });
    expect(result.stats.required_ids).toEqual(['project:unknown']);
    expect(result.context).not.toContain('publish only');
  });
  it('exports a local preview', () => expect(typeof previewContext).toBe('function'));
  it('keeps required instructions and one sourced result when rules exhaust the budget', async () => {
    const nodes = [{ slug: 'policy', category: 'invariants', status: 'active', body: 'Keep all rules.' },
      ...['alpha', 'beta', 'gamma'].map(slug => ({ slug, category: 'facts', status: 'active', body: 'deploy ' + slug }))];
    const compile = total => compileContext({ nodes, semantic: false, query: 'deploy', budget: { total } });
    const small = await compile(1);
    const large = await compile(7000);
    expect(small.stats.rules_hash).toBe(large.stats.rules_hash);
    expect(small.context).toContain('Keep all rules.');
    expect(small.stats.retrieval.selected).toBe(1);
    expect(large.stats.retrieval.selected).toBeGreaterThan(1);
  });
  it('adds bounded supporting task knowledge by default and preserves explicit rules-only consumers', async () => {
    const nodes = [{ slug: 'rule', category: 'invariants', status: 'active', body: 'Keep data.' },
      { slug: 'manual', category: 'facts', status: 'active', body: 'deployment '.repeat(500) }];
    expect((await compileContext({ nodes, query: 'deployment' })).context).toContain('manual');
    expect((await compileContext({ nodes, query: 'deployment', includeKnowledge: false })).context).not.toContain('manual');
    expect((await compileContext({ nodes, query: 'deployment', includeKnowledge: true })).context).toContain('manual');
  });
  it('uses explicit curation only while the canonical source still matches', async () => {
    const rule = { slug: 'release', category: 'invariants', status: 'active', body: 'Full release constraint.', _layer: 'global',
      tags: ['context:universal'] };
    const policy = { slug: 'routing', category: 'decisions', status: 'active', tags: ['context:policy'],
      body: JSON.stringify({ rules: { 'global:release': { source_hash: ruleFingerprint(rule), actions: ['publish'], directive: 'Release constraint.' } } }) };
    expect((await compileContext({ nodes: [rule, policy], actions: ['read'] })).context).toBe('');
    expect((await compileContext({ nodes: [rule, policy], actions: ['publish'] })).context).toContain('Full release constraint.');
    expect((await compileContext({ nodes: [{ ...rule, body: 'Changed release constraint.' }, policy], actions: ['read'] })).context).toContain('Changed release constraint.');
    expect((await compileContext({ nodes: [rule, policy], actions: ['unknown'] })).context).toContain('Full release constraint.');
  });
  it('rejects invalid, conflicting and expired curation conservatively', async () => {
    const rule = { slug: 'r', category: 'invariants', status: 'active', body: 'Never lose this.' };
    const policy = extra => ({ slug: 'routing', category: 'decisions', status: 'active', tags: ['context:policy'],
      body: JSON.stringify({ rules: { 'project:r': { source_hash: ruleFingerprint(rule), actions: ['publish'], directive: 'Keep this.' } } }), ...extra });
    for (const nodes of [[rule, policy({ expires_at: '2020-01-01' })], [rule, policy({ body: '{}' })],
      [rule, policy({}), policy({ slug: 'conflict' })]]) {
      expect((await compileContext({ nodes, actions: ['read'] })).context).toContain('Never lose this.');
    }
  });
  it('requires a reason and matching source for explicit local exclusions', async () => {
    const rule = { slug: 'foreign', category: 'invariants', status: 'active', body: 'Other product rule.' };
    const policy = reason => ({ slug: 'routing', category: 'decisions', status: 'active', tags: ['context:policy'],
      body: JSON.stringify({ rules: { 'project:foreign': { source_hash: ruleFingerprint(rule), enabled: false, reason } } }) });
    expect((await compileContext({ nodes: [rule, policy('Different product; explicitly disabled locally.')], actions: ['read'] })).context).toBe('');
    expect((await compileContext({ nodes: [rule, policy('')], actions: ['read'] })).context).toContain('Other product rule.');
    expect((await compileContext({ nodes: [{ ...rule, body: 'Changed rule.' }, policy('Different product.')], actions: ['read'] })).context).toContain('Changed rule.');
  });
  it('budgets serialized output and leaves inventories behind an explicit debug flag', async () => {
    const result = await compileContext({ nodes: [{ slug: 'r', category: 'invariants', status: 'active', body: 'Keep data.' }] });
    result.stats.excluded_ids = Array.from({ length: 1000 }, (_, i) => `unused-${i}`);
    const compact = capsuleResponse(result, { total: 300 });
    expect(compact.ready).toBe(true);
    expect(compact.stats.excluded_ids).toBeUndefined();
    expect(compact.stats.total_tokens).toBe(Math.ceil((JSON.stringify(compact).length + 1) / 4));
    const debug = capsuleResponse(result, { total: 300, debug: true });
    expect(debug.ready).toBe(true);
    expect(debug.context).toBe(result.context);
    expect(debug.stats.overflow_tokens).toBeGreaterThan(0);
  });
});

describe('rules_hash', () => {
  const rule = { slug: 'rule', category: 'invariants', status: 'active', body: 'Keep data.' };
  const fact = { slug: 'fact', category: 'facts', status: 'active', body: 'A deployment note.' };
  const hash = async (options) => (await compileContext({ nodes: [rule, fact], includeKnowledge: false, ...options })).stats.rules_hash;
  it('ignores the task and the rest of the vault, which version does not', async () => {
    const first = await compileContext({ nodes: [rule, fact], query: 'one task', includeKnowledge: false });
    const second = await compileContext({ nodes: [rule, { ...fact, body: 'A new note.' }], query: 'another task', includeKnowledge: false });
    expect(first.stats.rules_hash).toMatch(/^[0-9a-f]{16}$/);
    expect(second.stats.rules_hash).toBe(first.stats.rules_hash);
    expect(second.stats.version).not.toBe(first.stats.version);
  });
  it('changes when a rule changes, or a rule stops applying', async () => {
    const original = await hash({});
    expect(await hash({ nodes: [{ ...rule, body: 'Keep all data.' }] })).not.toBe(original);
    expect(await hash({ nodes: [rule, { ...rule, slug: 'second' }] })).not.toBe(original);
    const scoped = { slug: 'publish', category: 'invariants', status: 'active', body: 'publish only', tags: ['context:action:publish'] };
    expect(await hash({ nodes: [rule, scoped], actions: ['publish'] })).not.toBe(await hash({ nodes: [rule, scoped], actions: ['edit'] }));
  });
  it('counts a legacy rule file and not supporting text', async () => {
    const original = await hash({});
    expect(await hash({ contributions: [{ id: 'legacy:invariants', required: true, text: 'Old rule.' }] })).not.toBe(original);
    expect(await hash({ contributions: [{ id: 'evidence', required: false, text: 'Some evidence.' }] })).toBe(original);
  });
});

describe('Lesson Review status in the capsule', () => {
  const rule = { slug: 'stable', category: 'invariants', status: 'active', body: 'Keep the stable rule.' };
  const compile = (lessonReview) => compileContext({ nodes: [rule], actions: ['read'], projectRoot: '/project', includeKnowledge: false, lessonReview });
  it.each(['running', 'paused'])('reports %s and how to flag', async (state) => {
    const out = await compile({ state });
    expect(out.context).toContain(`## Lesson Review: ${state} —`);
    expect(out.context).toContain('total-recall flag');
  });
  it.each(['enabled', 'paused', 'inactive', 'unknown'])('reports Metaharness %s', async (state) => {
    const out = await compileContext({ nodes: [rule], actions: ['read'], projectRoot: '/project', includeKnowledge: false, metaharness: { state } });
    expect(out.context).toContain(`## Metaharness: ${state} —`);
  });
  it('leaves the rule set and its hash unchanged', async () => {
    const plain = await compile(null);
    const withStatus = await compile({ state: 'paused' });
    expect(withStatus.stats.rules_hash).toBe(plain.stats.rules_hash);
    expect(Object.keys(withStatus.stats.rules_map)).toEqual(Object.keys(plain.stats.rules_map));
  });
});
