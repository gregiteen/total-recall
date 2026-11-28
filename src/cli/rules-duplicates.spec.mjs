/**
 * Launch plan R-21 and R-24: `rules prune` decides which of two identical rules stays, with no
 * per-pair question, and never acts on rules that are only similar.
 */
import { describe, it, expect } from 'vitest';
import { findDuplicateRules, KEEP_RULES } from './rules.mjs';
import { findDuplicates, isDuplicateRule, similarRule } from '../core/context-compactor.mjs';

const state = (rules = {}, stale = []) => ({ policy: { rules }, stale });
const rule = (slug, body, extra = {}) => ({ slug, category: 'invariants', status: 'active', body, _layer: 'project', ...extra });
// Two unit vectors 0.95 alike, and one unrelated to both.
const A = [1, 0, 0];
const NEAR_A = [0.95, Math.sqrt(1 - 0.95 ** 2), 0];
const FAR = [0, 0, 1];
const SAME = 'Keep copy plain.';
const pair = (left, right, vectors = {}) => findDuplicateRules([left, right], state(), vectors);

describe('one duplicate test for the capsule, prune and the write guard', () => {
  it('matches identical text only, whatever the embeddings say', () => {
    expect(isDuplicateRule({ body: 'Keep  copy plain.' }, { body: 'keep copy plain.' })).toBe(true);
    expect(isDuplicateRule({ body: 'a', vector: A }, { body: 'b', vector: A })).toBe(false);
    expect(isDuplicateRule({ body: '' }, { body: '' })).toBe(false);
  });

  it('does not match the same text stated with another modality', () => {
    expect(isDuplicateRule({ body: 'Use tabs.', modality: 'must' }, { body: 'Use tabs.', modality: 'must_not' })).toBe(false);
    expect(isDuplicateRule({ body: 'Use tabs.', modality: 'must' }, { body: 'Use tabs.' })).toBe(true);
  });

  it('reports similar embeddings as a number and nothing else', () => {
    expect(similarRule({ vector: A }, { vector: NEAR_A })).toBeCloseTo(0.95);
    expect(similarRule({ vector: A }, { vector: FAR })).toBeNull();
    expect(similarRule({ vector: A }, {})).toBeNull();
  });

  it('keeps the first item of a group and never folds an absolute rule', () => {
    const items = [{ slug: 'first', body: SAME }, { slug: 'second', body: SAME }, { slug: 'pinned', body: SAME, priority: 'absolute' }];
    expect([...findDuplicates(items)]).toEqual([['second', 'first']]);
  });
});

describe('prune decides which identical rule stays', () => {
  it.each([
    ['higher priority', rule('a-rule', SAME, { priority: 'high' }), rule('b-rule', SAME, { priority: 'low' })],
    ['global rule over a project copy', rule('a-rule', SAME, { _layer: 'global' }), rule('b-rule', SAME)],
    ['named slug over a generated one', rule('named-rule', SAME), rule('invariants-0a1b2c3d', SAME)],
    ['higher importance', rule('a-rule', SAME, { importance: 5 }), rule('b-rule', SAME, { importance: 2 })],
    ['hand-written over a lesson rule', rule('invariants-0a1b2c3d', SAME), rule('lesson-rule-0a1b2c3d4e5f6071', SAME)],
    ['newer', rule('a-rule', SAME, { updated: '2026-11-20T00:00:00Z' }), rule('b-rule', SAME, { updated: '2026-01-01T00:00:00Z' })],
  ])('keeps by "%s"', (reason, keeper, loser) => {
    // The loser is listed first, so only the keep rule can put the keeper ahead.
    const report = pair(loser, keeper);
    expect(report.duplicates).toEqual([expect.objectContaining({ slug: loser.slug, keep: `${keeper._layer}:${keeper.slug}`, reason })]);
  });

  it('keeps a curated rule, unless its curation is stale', () => {
    const curated = rule('b-rule', SAME), plain = rule('a-rule', SAME);
    const policy = { 'project:b-rule': { directive: SAME } };
    expect(findDuplicateRules([plain, curated], state(policy)).duplicates[0]).toMatchObject({ slug: 'a-rule', reason: 'curated' });
    expect(findDuplicateRules([plain, curated], state(policy, ['project:b-rule'])).duplicates[0]).toMatchObject({ slug: 'b-rule', reason: 'listed first' });
  });

  it('applies the keep rules in order: priority outranks every later rule', () => {
    expect(KEEP_RULES.map(([name]) => name)).toEqual(['higher priority', 'global rule over a project copy', 'curated', 'named slug over a generated one', 'higher importance', 'hand-written over a lesson rule', 'newer']);
    const generatedButHigh = rule('lesson-rule-0a1b2c3d4e5f6071', SAME, { priority: 'high' });
    expect(pair(rule('named-rule', SAME, { importance: 5 }), generatedButHigh).duplicates[0]).toMatchObject({ slug: 'named-rule', reason: 'higher priority' });
  });

  it('never proposes an absolute rule', () => {
    const report = pair(rule('named-rule', SAME), rule('lesson-rule-0a1b2c3d4e5f6071', SAME, { priority: 'absolute' }));
    expect(report.duplicates).toEqual([{ id: 'project:named-rule', slug: 'named-rule', layer: 'project', keep: 'project:lesson-rule-0a1b2c3d4e5f6071', reason: 'higher priority' }]);
    const both = pair(rule('a-rule', SAME, { priority: 'absolute' }), rule('b-rule', SAME, { priority: 'absolute' }));
    expect(both.duplicates).toEqual([]);
  });
});

describe('prune only shows rules that are similar', () => {
  it.each([
    ['opposite', 'Share plugins over the private mesh.', 'Never share plugins over the private mesh.'],
    ['reworded', 'Run the tests before a release.', 'Always run tests before releasing.'],
    ['adding a constraint', 'Every plugin lives in its own repository.', 'Every plugin lives in its own repository, and its brain is never deleted.'],
    ['unrelated in words', 'One plan holds core work.', 'The scheduler plugin owns all scheduling.'],
  ])('never archives a rule that is %s, even with nearly equal embeddings', (_, first, second) => {
    const report = pair(rule('a-rule', first), rule('b-rule', second), { 'a-rule': A, 'b-rule': NEAR_A });
    expect(report.duplicates).toEqual([]);
    expect(report.similar).toEqual([{ id: 'project:b-rule', with: 'project:a-rule', similarity: 0.95 }]);
  });

  it('lists similar absolute rules too, since listing changes nothing', () => {
    const report = pair(rule('a-rule', 'One.', { priority: 'absolute' }), rule('b-rule', 'Two.', { priority: 'absolute' }), { 'a-rule': A, 'b-rule': NEAR_A });
    expect(report).toMatchObject({ duplicates: [], similar: [{ similarity: 0.95 }] });
  });

  it('does not list a duplicate again as similar', () => {
    const report = pair(rule('a-rule', SAME), rule('b-rule', SAME), { 'a-rule': A, 'b-rule': A });
    expect(report.duplicates).toHaveLength(1);
    expect(report.similar).toEqual([]);
  });

  it('lists nothing without an embeddings index, and says so', () => {
    expect(pair(rule('a-rule', 'One.'), rule('b-rule', 'Two.'))).toEqual({ duplicates: [], similar: [], semantic: false });
  });

  it('leaves unrelated rules alone', () => {
    expect(pair(rule('a-rule', 'One.'), rule('b-rule', 'Two.'), { 'a-rule': A, 'b-rule': FAR })).toMatchObject({ duplicates: [], similar: [] });
  });
});
