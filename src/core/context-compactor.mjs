/** Rank complete rule text for inspection. The budget is a reporting target. */
import { estimateTokens } from './context-policy.mjs';

export function compactRules(items, { budget, expand = [], header }) {
  if (!Number.isFinite(budget) || budget < 1) throw new Error('Compact budget must be a positive token estimate');
  const ranked = [...items].sort((a, b) =>
    (b.score || 0) - (a.score || 0) ||
    (b.importance || 3) - (a.importance || 3) ||
    a.slug.localeCompare(b.slug));
  const expanded = new Set(expand);
  const known = new Set(ranked.map(item => item.slug));
  const unknown = expand.filter(slug => !known.has(slug));
  if (unknown.length) throw new Error(`Cannot expand rules outside this capsule: ${unknown.join(', ')}`);

  const tiers = Object.fromEntries(ranked.map(item => [
    item.slug, item.concise && !expanded.has(item.slug) ? 'concise' : 'full',
  ]));
  const concise = Object.values(tiers).filter(tier => tier === 'concise').length;
  const counts = { rules: ranked.length, concise, full: ranked.length - concise, referenced: 0 };
  const body = ranked.map(item => expanded.has(item.slug) ? (item.original ?? item.text) : item.text).join('\n\n---\n\n');
  let tokens = estimateTokens(body);
  let context;
  for (;;) {
    context = [header(counts, tokens), body].filter(Boolean).join('\n');
    const measured = estimateTokens(context + '\n');
    if (measured === tokens) return { context, counts, tokens, tiers };
    tokens = measured;
  }
}
