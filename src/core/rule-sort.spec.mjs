import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { carryConciseReview, mergedKeeper, parseDestination, parseSortPlan, placeRule, planRow, runSortPlan, sortStatus } from './rule-sort.mjs';
import { conciseSourceHash, currentConciseReview, selectRules, selectSkillRules } from './context-policy.mjs';
import { writeNodeValidatedAsync } from './validated-write.mjs';
import { loadNodes } from './vault.mjs';

const rule = (slug, extra = {}) => ({ slug, category: 'invariants', status: 'active', title: slug, body: `Do ${slug}.`, tags: ['topic'], ...extra });
const NOW = '2026-12-02T00:00:00.000Z';

describe('a sort plan', () => {
  it('reads each destination', () => {
    expect(parseDestination('core')).toMatchObject({ kind: 'core' });
    expect(parseDestination('act:edit,publish')).toMatchObject({ kind: 'act', actions: ['edit', 'publish'], shared: false });
    expect(parseDestination('act:publish|shared')).toMatchObject({ kind: 'act', actions: ['publish'], shared: true });
    expect(parseDestination('skill:Plugin,security')).toMatchObject({ kind: 'skill', skills: ['plugin', 'security'], kept: false });
    expect(parseDestination('skill:plugin|kept')).toMatchObject({ kind: 'skill', kept: true });
    expect(parseDestination('written:plugin')).toMatchObject({ kind: 'written', skills: ['plugin'] });
    expect(parseDestination('repo:example-app')).toMatchObject({ kind: 'repo', repo: 'example-app', actions: [], skills: [] });
    expect(parseDestination('repo:example-app|act:edit')).toMatchObject({ kind: 'repo', actions: ['edit'] });
    expect(parseDestination('act:edit|repo:example-app')).toMatchObject({ kind: 'repo', actions: ['edit'] });
    expect(parseDestination('repo:example-app|skill:storage')).toMatchObject({ kind: 'repo', skills: ['storage'] });
    expect(parseDestination('merge:keeper')).toMatchObject({ kind: 'merge', keeper: 'keeper', keeperLayer: null });
    expect(parseDestination('merge:global:keeper')).toMatchObject({ kind: 'merge', keeper: 'keeper', keeperLayer: 'global' });
    expect(parseDestination('fact').kind).toBe('fact');
    expect(parseDestination('archive').kind).toBe('archive');
  });
  it('refuses a destination that is unknown or names two places', () => {
    for (const bad of ['', 'somewhere', 'act:', 'act:fly', 'skill:', 'written:a,b', 'repo:', 'merge:', 'merge:other:x', 'core|fact', 'core|act:edit', 'act:edit|skill:plugin', 'fact|repo:x', 'core|kept', 'shared', 'core|shared']) {
      expect(() => parseDestination(bad), bad).toThrow();
    }
  });
  it('reads lines, skips comments and reports every bad line', () => {
    const plan = parseSortPlan('# heading\n\na\tcore\nb\tact:edit\tbecause\nb\tcore\nbad slug!\tcore\nc\tnowhere\n');
    expect(plan.rows.map(row => [row.slug, row.kind, row.note])).toEqual([['a', 'core', ''], ['b', 'act', 'because']]);
    expect(plan.errors).toEqual(['line 5: b is listed twice', 'line 6: not a rule slug: bad slug!', 'line 7: c: unknown destination: nowhere']);
  });
});

describe('placing a rule', () => {
  const node = rule('r', { tags: ['topic', 'context:universal', 'context:action:edit'], routes_to_skills: ['old'] });
  it('gives it exactly one applicability and keeps its other tags', () => {
    expect(placeRule(node, parseDestination('core'))).toMatchObject({ tags: ['topic', 'context:universal'] });
    expect(placeRule(node, parseDestination('core')).routes_to_skills).toBeUndefined();
    expect(placeRule(node, parseDestination('act:test,deploy')).tags).toEqual(['topic', 'context:action:test', 'context:action:deploy']);
    expect(placeRule(node, parseDestination('act:publish|shared')).tags).toEqual(['topic', 'context:shared', 'context:action:publish']);
    const routed = placeRule(node, parseDestination('skill:plugin'));
    expect(routed).toMatchObject({ tags: ['topic'], routes_to_skills: ['plugin'] });
    expect(placeRule(node, parseDestination('skill:plugin|kept')).x_skill_review).toBe('kept');
  });
  it('makes the capsule and the skill delivery follow', () => {
    const act = placeRule(node, parseDestination('act:deploy'));
    const routed = placeRule(node, parseDestination('skill:plugin'));
    expect(selectRules([act, routed], { actions: ['edit'], projectRoot: '/x' })).toEqual([]);
    expect(selectRules([act, routed], { actions: ['deploy'], projectRoot: '/x' }).map(n => n.slug)).toEqual(['r']);
    expect(selectSkillRules([act, routed], ['plugin'], { projectRoot: '/x' })).toHaveLength(1);
  });
  it('keeps a verified short wording when only the place changes, and drops it when the text does', () => {
    const reviewed = { ...node, x_context_concise: { verdict: 'verified', directive: 'Do r.' } };
    reviewed.x_context_concise.source_hash = conciseSourceHash(reviewed);
    const moved = carryConciseReview(reviewed, placeRule(reviewed, parseDestination('act:test')));
    expect(currentConciseReview(moved)?.directive).toBe('Do r.');
    expect(currentConciseReview(carryConciseReview(reviewed, { ...placeRule(reviewed, parseDestination('act:test')), body: 'Other.' }))).toBeNull();
    expect(carryConciseReview(node, { ...node, tags: [] }).x_context_concise).toBeUndefined();
  });
});

describe('planning one row', () => {
  const store = (nodes) => (slug, where) => nodes[where]?.[slug] || null;
  const row = (slug, destination, note = '') => ({ slug, ...parseDestination(destination), note });
  it('writes nothing for a rule already in place, archived or superseded', () => {
    const find = store({ here: { a: rule('a', { tags: ['topic', 'context:universal'] }), b: rule('b', { status: 'archived' }) } });
    expect(planRow(row('a', 'core'), { find, now: NOW })).toEqual([]);
    expect(planRow(row('b', 'core'), { find, now: NOW })).toEqual([]);
  });
  it('refuses a missing rule and a node that is not a rule', () => {
    const find = store({ here: { f: { ...rule('f'), category: 'facts' } } });
    expect(() => planRow(row('nope', 'core'), { find })).toThrow('not found');
    expect(() => planRow(row('f', 'core'), { find })).toThrow('not a rule');
  });
  it('saves a rule in a repository brain and archives this copy with its successor', () => {
    const find = store({ here: { a: rule('a', { _filePath: '/x', _layer: 'global' }) } });
    const [copy, source] = planRow(row('a', 'repo:example-app|act:edit'), { find, now: NOW });
    expect(copy).toMatchObject({ where: 'example-app', node: { slug: 'a', status: 'active', project: 'example-app', tags: ['topic', 'context:action:edit'] } });
    expect(copy.node._filePath).toBeUndefined();
    expect(source).toMatchObject({ where: 'here', node: { status: 'archived', superseded_by: 'a', x_moved_to: 'example-app' } });
    expect(source.node.body).toBe('Do a.');
    expect(() => planRow(row('a', 'repo:example-app'), { find: store({ here: { a: rule('a') }, 'example-app': { a: rule('a') } }) })).toThrow('already has');
  });
  it('turns a rule into a fact and archives the rule', () => {
    const [fact, source] = planRow(row('a', 'fact'), { find: store({ here: { a: rule('a', { modality: 'must', priority: 'absolute', immutable: true, tags: ['topic', 'context:universal'] }) } }), now: NOW });
    expect(fact.node).toMatchObject({ slug: 'a-fact', category: 'facts', status: 'active', modality: 'descriptive', tags: ['topic'], body: 'Do a.', x_was_rule: 'a' });
    expect(fact.node.priority).toBeUndefined();
    expect(source.node).toMatchObject({ status: 'archived', superseded_by: 'a-fact' });
  });
  it('archives a merged rule with its keeper, which must be a live rule', () => {
    const find = store({ here: { a: rule('a'), k: rule('k'), dead: rule('dead', { status: 'archived' }) }, global: { g: rule('g') } });
    expect(planRow(row('a', 'merge:k'), { find, now: NOW })[0].node).toMatchObject({ status: 'archived', superseded_by: 'k' });
    expect(planRow(row('a', 'merge:global:g'), { find, now: NOW })[0].node.superseded_by).toBe('g');
    expect(() => planRow(row('a', 'merge:gone'), { find })).toThrow('not found');
    expect(() => planRow(row('a', 'merge:dead'), { find })).toThrow('not active');
  });
  it('archives with the reason, and records the skill a rule was written into', () => {
    const find = store({ here: { a: rule('a') } });
    expect(planRow(row('a', 'archive', 'obsolete'), { find, now: NOW })[0].node).toMatchObject({ status: 'archived', x_archived_reason: 'obsolete' });
    expect(planRow(row('a', 'written:plugin'), { find, now: NOW })[0].node).toMatchObject({ status: 'archived', x_written_into_skill: 'plugin' });
  });
});

describe('the keeper of a merge', () => {
  it('takes the agreed wording and lists what it stands for', () => {
    expect(mergedKeeper(rule('k', { supersedes: ['z'] }), ['b', 'a'], ' New text. ', NOW)).toMatchObject({ body: 'New text.', supersedes: ['a', 'b', 'z'], updated: NOW });
    expect(mergedKeeper(rule('k', { supersedes: ['a'] }), ['a'], '', NOW)).toBeNull();
  });
});

describe('running a plan', () => {
  const setup = (nodes) => {
    const written = [];
    const find = (where) => nodes[where] || null;
    return { written, options: {
      vaultOf: (where) => (find(where) ? where : null),
      write: async (node, vault, options) => { if (node.body === 'INVALID') return { success: false, validation: { errors: ['bad body'] } }; if (!options.dryRun) written.push([vault, node.slug, node.status]); return { success: true }; },
      now: NOW,
    } };
  };
  // readStoredNode reads disk, so these go through a real folder.
  it('is covered against real folders below', () => expect(typeof runSortPlan).toBe('function'));
  it('accepts a merge keeper that is itself written into a skill, and refuses one that is archived', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-sort-'));
    try {
      for (const slug of ['a', 'k']) { fs.mkdirSync(path.join(dir, 'invariants'), { recursive: true }); fs.writeFileSync(path.join(dir, 'invariants', `${slug}.md`), `---\nslug: ${slug}\ncategory: invariants\nstatus: active\ntitle: ${slug}\n---\nDo ${slug}.\n`); }
      const written = [];
      const options = { vaultOf: (where) => (where === 'here' ? dir : null), write: async (node, vault, o) => { if (!o.dryRun) written.push([node.slug, node.status, node.superseded_by || node.x_written_into_skill]); return { success: true }; }, now: NOW };
      const ok = await runSortPlan({ rows: parseSortPlan('a\tmerge:k\nk\twritten:plugin').rows, ...options, apply: true });
      expect(ok).toMatchObject({ ok: true, applied: true });
      expect(written.sort()).toEqual([['a', 'archived', 'k'], ['k', 'archived', 'plugin']]);
      const bad = await runSortPlan({ rows: parseSortPlan('a\tmerge:k\nk\tarchive').rows, ...options, apply: true });
      expect(bad.errors).toEqual(['k: is a merge keeper and is itself sent to archive']);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
  it('reports a brain that does not exist without writing', async () => {
    const { written, options } = setup({});
    const report = await runSortPlan({ rows: parseSortPlan('a\trepo:nowhere').rows, ...options, apply: true });
    expect(report).toMatchObject({ ok: false, applied: false, errors: ['a: no brain named nowhere'] });
    expect(written).toEqual([]);
  });

  it('refuses contradictory keeper wording and staged skill routes before applying the plan', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-sort-review-'));
    const vaultDir = path.join(dir, 'memory-vault');
    try {
      for (const node of [rule('keeper', { body: 'Keep the logs for seven days.' }), rule('old', { body: 'Keep the logs for seven days without exception.' })]) {
        expect((await writeNodeValidatedAsync(node, vaultDir)).success).toBe(true);
      }
      const judge = async payload => {
        const { candidate, neighbours, skillText } = JSON.parse(payload);
        return JSON.stringify({ contradicts: [...neighbours, ...skillText].map(item =>
          ({ slug: item.slug, quote_new: candidate.text, quote_old: item.text })) });
      };
      const base = { vaultOf: where => where === 'here' ? vaultDir : null, write: writeNodeValidatedAsync, apply: true };
      const refused = await runSortPlan({ ...base, rows: [], wording: { keeper: 'Erase the logs immediately.' }, reviewOptions: { reason: judge } });
      expect(refused).toMatchObject({ ok: false, applied: false, errors: [expect.stringContaining('[old] Keep the logs')] });
      const routed = await runSortPlan({ ...base, rows: parseSortPlan('old\tarchive\nkeeper\tskill:logs').rows,
        reviewOptions: { reason: judge, readSkills: async () => [{ slug: 'skill:logs:global', text: 'Erase the logs immediately.' }] } });
      expect(routed).toMatchObject({ ok: false, applied: false, errors: [expect.stringContaining('[skill:logs:global] Erase')] });
      const unavailable = await runSortPlan({ ...base, rows: [], wording: { keeper: 'Erase the logs immediately.' },
        reviewOptions: { reason: async () => { throw new Error('no model'); } } });
      expect(unavailable).toMatchObject({ ok: false, applied: false, errors: [expect.stringContaining('Draft')] });
      expect(loadNodes(vaultDir)).toEqual(expect.arrayContaining([
        expect.objectContaining({ slug: 'old', status: 'active' }),
        expect.objectContaining({ slug: 'keeper', status: 'active', body: 'Keep the logs for seven days.' }),
        expect.objectContaining({ status: 'draft', x_rule_revision_of: 'keeper', body: 'Erase the logs immediately.' }),
      ]));
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('where rules stand', () => {
  it('counts each destination once and lists routed rules not yet written into their skill', () => {
    const status = sortStatus([
      rule('untagged'), rule('universal', { tags: ['context:universal'] }), rule('action', { tags: ['context:action:edit'] }),
      rule('routed', { routes_to_skills: ['plugin'] }), rule('kept', { routes_to_skills: ['plugin'], x_skill_review: 'kept' }),
      rule('scoped', { project: 'x' }), rule('gone', { status: 'archived' }), rule('replaced', { superseded_by: 'x' }),
      { slug: 'f', category: 'facts', status: 'active' }, { slug: 'd', category: 'decisions', status: 'active' },
    ]);
    expect(status.counts).toEqual({ core: 2, action: 1, skill: 2, skill_unreviewed: 1, repository: 1, archived: 2, facts: 1 });
    expect(status.unreviewed).toEqual(['routed']);
  });
});
