import { describe, it, expect } from 'vitest';
import { selectRules, selectSkillRules, routedRuleIndex, ruleRoutes, ruleMatchesRuntimeContext, assembleContext, ruleFingerprint, legacyRuleFingerprint, curationMatches, curatedRules } from './context-policy.mjs';
const rule = (slug, tags = [], extra = {}) => ({ slug, category: 'invariants', status: 'active', tags, body: slug, ...extra });
describe('curation fingerprint (R-RB6)', () => {
  const node = { slug: 'r', category: 'invariants', status: 'active', title: 'T', body: 'Do the thing.', tags: ['a'], updated: '2026-11-01', last_accessed: '2026-01-01', decay: { access_count: 1 }, confidence: 1 };
  it('ignores bookkeeping and changes with the text, tags, status or scope', () => {
    const touched = { ...node, updated: '2026-12-01', last_accessed: '2026-12-01', decay: { access_count: 9 }, confidence: 0.9, x_citations: [{ source: 'x' }] };
    expect(ruleFingerprint(touched)).toBe(ruleFingerprint(node));
    expect(legacyRuleFingerprint(touched)).not.toBe(legacyRuleFingerprint(node));
    for (const change of [{ body: 'Do another thing.' }, { tags: ['b'] }, { status: 'archived' }, { project: 'other' }, { title: 'U' }, { superseded_by: 'x' }]) {
      expect(ruleFingerprint({ ...node, ...change })).not.toBe(ruleFingerprint(node));
    }
  });
  it('honours an entry stored with the earlier whole-node hash until the node changes', () => {
    const entry = { source_hash: legacyRuleFingerprint(node), actions: ['universal'], directive: 'Short.' };
    expect(curationMatches(entry, node)).toBe(true);
    expect(curationMatches(entry, { ...node, body: 'Changed.' })).toBe(false);
    expect(curationMatches({}, node)).toBe(false);
    const policy = { slug: 'p', category: 'decisions', status: 'active', tags: ['context:policy'], body: JSON.stringify({ rules: { 'project:r': entry } }) };
    expect(curatedRules([node, policy]).find(n => n.slug === 'r')._contextTags).toEqual(['a', 'context:universal']);
  });
});
describe('explicit context policy', () => {
  it('admits shared rules only when they have a repository grant before applying action scope', () => {
    const global = (slug, tags = [], extra = {}) => rule(slug, tags, { _layer: 'global', ...extra });
    const source = [
      rule('local'),
      global('unscoped', [], { priority: 'absolute' }),
      global('action-only', ['context:action:read']),
      global('shared-universal', ['context:universal']),
      global('shared-here', [], { project: 'current' }),
      global('shared-elsewhere', ['context:universal'], { project: 'elsewhere' }),
      global('local-grant'),
      global('applicability-only'),
      global('stale-grant'),
    ];
    const entries = {
      'global:local-grant': { enabled: true, actions: ['edit'], source_hash: ruleFingerprint(source[6]) },
      'global:applicability-only': { actions: ['read'], source_hash: ruleFingerprint(source[7]) },
      'global:stale-grant': { enabled: true, actions: ['read'], source_hash: ruleFingerprint({ ...source[8], body: 'prior' }) },
    };
    const policy = rule('policy', ['context:policy'], { category: 'decisions', body: JSON.stringify({ rules: entries }) });
    const nodes = curatedRules([...source, policy]);
    const options = { projectRoot: '/fixture/current' };
    const slugs = opts => selectRules(nodes, { ...options, ...opts }).map(node => node.slug);

    expect(slugs({ actions: ['read'] })).toEqual(['local', 'shared-here', 'shared-universal']);
    expect(slugs({ actions: ['edit'] })).toEqual(['local', 'local-grant', 'shared-here', 'shared-universal']);
    expect(slugs({ bootstrap: true })).toEqual(['shared-universal']);
    expect(slugs({ actions: ['read'], globalScope: true })).toContain('unscoped');
    expect(selectRules(curatedRules([...source, policy, { ...policy, slug: 'duplicate-policy' }]),
      { ...options, actions: ['edit'] }).map(node => node.slug)).not.toContain('local-grant');
  });

  it('separates modality from activation and preserves unknown rules', () => {
    const nodes = [rule('unknown'), rule('universal', ['context:universal']), rule('publish', ['context:action:publish'], { modality: 'must' })];
    expect(selectRules(nodes, { actions: ['edit'] }).map(n => n.slug)).toEqual(['universal', 'unknown']);
    expect(selectRules(nodes, { actions: ['publish'] })).toHaveLength(3);
    expect(selectRules(nodes, { bootstrap: true }).map(n => n.slug)).toEqual(['universal']);
    expect(selectRules(nodes, { actions: ['unrecognized'] })).toHaveLength(3);
  });
  it('preserves shared-prefix identities and requires explicit same-subject supersession', () => {
    const body = 'same prefix '.repeat(30);
    const nodes = [rule('a', [], { body, subject: 'one' }), rule('b', [], { body, subject: 'two', supersedes: ['a'] })];
    expect(selectRules(nodes)).toHaveLength(2);
  });
  it('excludes rules whose title is marked SUPERSEDED:', () => {
    const nodes = [
      rule('live-rule', ['context:universal'], { title: 'Active invariant' }),
      rule('old-rule', ['context:universal'], { title: 'SUPERSEDED: Old invariant replaced by live-rule' }),
      rule('old-dash', ['context:universal'], { title: '  Superseded — legacy workflow' }),
    ];
    expect(selectRules(nodes, { actions: ['read'] }).map(n => n.slug)).toEqual(['live-rule']);
  });
  it('orders rules only by absolute priority, importance, then slug', () => {
    const nodes = [
      rule('zeta', [], { importance: 2 }),
      rule('alpha', [], { importance: 5 }),
      rule('mid', [], { importance: 3 }),
      rule('absolute', [], { priority: 'absolute', importance: 1 }),
      rule('default', []),
    ];
    // Missing importance defaults to 3, so 'default' ties 'mid' and both sort by slug.
    expect(selectRules(nodes).map(n => n.slug)).toEqual(['absolute', 'alpha', 'default', 'mid', 'zeta']);
  });
  it('treats no slug as special: every rule ranks by its fields alone', () => {
    const formerCritical = ['invariants-8cd098fd', 'invariants-dc116371', 'never-ask-for-a-secret-before-searching-all-tr-stores',
      'push-only-on-request', 'report-breakage-then-fix-at-the-source', 'invariants-bbbbec36', 'invariants-5d8df45d',
      'invariants-7780389f', 'rule-total-recall-for-everything-always'];
    for (const slug of formerCritical) {
      const nodes = [rule(slug, [], { importance: 1 }), rule('plain', [], { importance: 5 })];
      expect(selectRules(nodes).map(n => n.slug)).toEqual(['plain', slug]);
      const absolute = [rule(slug), rule('plain', [], { priority: 'absolute' })];
      expect(selectRules(absolute).map(n => n.slug)).toEqual(['plain', slug]);
    }
  });
  it('is stable regardless of input order', () => {
    const nodes = [rule('c', [], { importance: 2 }), rule('a', [], { importance: 2 }), rule('b', [], { priority: 'absolute' }),
      rule('d', [], { importance: 4 }), rule('e', [], { importance: 2 })];
    const forward = selectRules(nodes).map(n => n.slug);
    const reverse = selectRules([...nodes].reverse()).map(n => n.slug);
    expect(forward).toEqual(['b', 'd', 'a', 'c', 'e']);
    expect(reverse).toEqual(forward);
  });
  it('does not drop any required text or falsely claim compliance', () => {
    const result = assembleContext([{ id: 'required', text: 'x'.repeat(100), required: true }], { total: 10 });
    expect(result.ready).toBe(false);
    expect(result.context).toBe('x'.repeat(100));
    expect(result.stats.required_ids).toEqual(['required']);
  });
  it('accounts complete render and excludes optional contributions as units', () => {
    const result = assembleContext([{ id: 'a', text: '## Rules\n\nabc', required: true }, { id: 'plugin', text: 'x'.repeat(100) }], { total: 10 });
    expect(result.stats.total_tokens).toBe(Math.ceil(result.context.length / 4));
    expect(result.stats.excluded_ids).toEqual(['plugin']);
    expect(result.ready).toBe(true);
    const duplicate = assembleContext([{ id: 'plugin:a', text: 'identical' }, { id: 'plugin:a', text: 'identical' }]);
    expect(duplicate.stats.contributions).toHaveLength(1);
  });
  it.each(['read', 'edit', 'test', 'build', 'publish', 'deploy', 'secrets', 'network', 'memory', 'skills', 'project'])('covers all applicable required IDs for %s', action => {
    const nodes = [rule('unknown'), rule('universal', ['context:universal']), rule('specific', [`context:action:${action}`]),
      rule('other-project', [], { project: 'foreign' }), rule('expired', [], { expires_at: '2020-01-01' })];
    const result = selectRules(nodes, { actions: [action], projectRoot: '/fixture/current' });
    expect(new Set(result.map(n => n.slug))).toEqual(new Set(['unknown', 'universal', 'specific']));
  });
});

describe('rules routed to a skill (R-RB10)', () => {
  const nodes = [
    rule('core', ['context:universal']),
    rule('routed', ['context:universal'], { routes_to_skills: ['Plugin', ' plugin ', ''] }),
    rule('two-skills', [], { routes_to_skills: ['plugin', 'security'], importance: 5 }),
    rule('other-repo', [], { routes_to_skills: ['plugin'], project: 'elsewhere' }),
    rule('retired', [], { routes_to_skills: ['plugin'], status: 'archived' }),
    { slug: 'a-fact', category: 'facts', status: 'active', body: 'x', routes_to_skills: ['plugin'] },
  ];
  const options = { projectRoot: '/work/here' };
  it('normalizes the skill list', () => {
    expect(ruleRoutes(nodes[1])).toEqual(['plugin']);
    expect(ruleRoutes(nodes[0])).toEqual([]);
    expect(ruleRoutes({ routes_to_skills: 'plugin' })).toEqual([]);
  });
  it('keeps a routed rule out of every task capsule, whatever its tags', () => {
    expect(selectRules(nodes, { ...options, actions: ['edit'] }).map(n => n.slug)).toEqual(['core']);
    expect(selectRules(nodes, { ...options, bootstrap: true }).map(n => n.slug)).toEqual(['core']);
  });
  it('delivers it with its skill, live rules of this repository only, most important first', () => {
    expect(selectSkillRules(nodes, ['PLUGIN'], options).map(n => n.slug)).toEqual(['two-skills', 'routed']);
    expect(selectSkillRules(nodes, ['security'], options).map(n => n.slug)).toEqual(['two-skills']);
    expect(selectSkillRules(nodes, ['none'], options)).toEqual([]);
    expect(selectSkillRules(nodes, ['plugin'], { projectRoot: '/work/elsewhere' }).map(n => n.slug)).toContain('other-repo');
  });
  it('indexes each skill with a count and a hash that follows the wording', () => {
    const index = routedRuleIndex(nodes, options);
    expect(Object.keys(index)).toEqual(['plugin', 'security']);
    expect(index.plugin).toMatchObject({ count: 2 });
    expect(index.plugin.hash).toMatch(/^[0-9a-f]{16}$/);
    const reworded = nodes.map(n => (n.slug === 'routed' ? { ...n, body: 'changed' } : n));
    expect(routedRuleIndex(reworded, options).plugin.hash).not.toBe(index.plugin.hash);
    expect(routedRuleIndex(reworded, options).security.hash).toBe(index.security.hash);
    expect(routedRuleIndex([rule('core')], options)).toEqual({});
  });
  it('never hides absolute or immutable invariants behind skill-only capsules', () => {
    const mixed = [
      ...nodes,
      rule('abs-invariant', ['context:universal'], { priority: 'absolute', routes_to_skills: ['plugin', 'only-abs'] }),
      rule('imm-invariant', [], { immutable: true, routes_to_skills: ['plugin', 'only-imm'] }),
      rule('abs-pref', [], { category: 'preferences', priority: 'absolute', routes_to_skills: ['pref-skill'] }),
    ];
    expect(selectRules(mixed, { ...options, actions: ['edit'] }).map(n => n.slug)).toEqual(['abs-invariant', 'core', 'imm-invariant']);
    expect(selectRules(mixed, { ...options, bootstrap: true }).map(n => n.slug)).toEqual(['abs-invariant', 'core', 'imm-invariant']);
    expect(selectSkillRules(mixed, ['plugin'], options).map(n => n.slug)).toEqual(['two-skills', 'routed']);
    expect(selectSkillRules(mixed, ['only-abs', 'only-imm'], options)).toEqual([]);
    expect(selectSkillRules(mixed, ['pref-skill'], options).map(n => n.slug)).toEqual(['abs-pref']);
    const index = routedRuleIndex(mixed, options);
    expect(Object.keys(index)).toEqual(['plugin', 'pref-skill', 'security']);
    expect(index.plugin.count).toBe(2);
    expect(index['only-abs']).toBeUndefined();
    expect(index['only-imm']).toBeUndefined();
  });
});

describe('context:shared and runtime predicates', () => {
  it('shares global rules tagged context:shared across repos while filtering by action', () => {
    const shared = rule('shared-publish', ['context:shared', 'context:action:publish'], { _layer: 'global' });
    const unshared = rule('unshared-publish', ['context:action:publish'], { _layer: 'global' });
    expect(selectRules([shared, unshared], { actions: ['read'], projectRoot: '/fixture/repo' })).toEqual([]);
    expect(selectRules([shared, unshared], { actions: ['publish'], projectRoot: '/fixture/repo' }).map(n => n.slug)).toEqual(['shared-publish']);
  });

  it('prunes applies_when predicates only when a known runtime fact refutes them', () => {
    const agyOnly = rule('agy-only', ['context:universal'], { applies_when: { harnesses: ['agy'], plugins_active: ['mesh'] } });
    expect(ruleMatchesRuntimeContext(agyOnly, null)).toBe(true);
    expect(ruleMatchesRuntimeContext(agyOnly, {})).toBe(true);
    expect(ruleMatchesRuntimeContext(agyOnly, { harness: 'agy', activePlugins: ['mesh', 'auth'] })).toBe(true);
    expect(ruleMatchesRuntimeContext(agyOnly, { harness: 'codex' })).toBe(false);
    expect(ruleMatchesRuntimeContext(agyOnly, { harness: 'agy', activePlugins: ['auth'] })).toBe(false);
    expect(selectRules([agyOnly], { actions: ['read'], runtimeContext: { harness: 'codex' } })).toEqual([]);
    expect(selectRules([agyOnly], { actions: ['read'], runtimeContext: { harness: 'agy' } }).map(n => n.slug)).toEqual(['agy-only']);
  });
});
