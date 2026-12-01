import { describe, it, expect } from 'vitest';
import { compactRules } from './context-compactor.mjs';
import { estimateTokens } from './context-policy.mjs';

const header = (counts, tokens) => `ready:true tokens:${tokens} rules:${counts.rules}`;
const rules = Array.from({ length: 320 }, (_, index) => ({
  slug: `rule-${index}`,
  text: `[rule-${index}] Preserve this identical directive in full.`,
  score: index,
}));

describe('compactRules', () => {
  it('ranks and delivers every rule including identical bodies, even at a one-token budget', () => {
    const { context, counts, tokens } = compactRules(rules, { budget: 1, header });
    expect(counts).toEqual({ rules: 320, full: 320, concise: 0, referenced: 0 });
    for (const rule of rules) expect(context).toContain(rule.text);
    expect(context.indexOf('[rule-319]')).toBeLessThan(context.indexOf('[rule-0]'));
    expect(context).not.toMatch(/^Referenced:|^Duplicates:|…/m);
    expect(tokens).toBe(estimateTokens(context + '\n'));
  });

  it('replaces the verified text with the full original on expansion', () => {
    const rule = { slug: 'one', concise: true, text: '[one] Keep data.', original: 'Original instruction to keep the data.' };
    expect(compactRules([rule], { budget: 1, header })).toMatchObject({ counts: { concise: 1, full: 0 } });
    const expanded = compactRules([rule], { budget: 1, header, expand: ['one'] });
    expect(expanded.context).toContain(rule.original);
    expect(expanded.counts).toMatchObject({ concise: 0, full: 1 });
  });

  it('rejects invalid budgets and unknown expansion slugs', () => {
    expect(() => compactRules(rules, { budget: 0, header })).toThrow(/positive/);
    expect(() => compactRules(rules, { budget: 1, header, expand: ['missing'] })).toThrow(/missing/);
  });
});
