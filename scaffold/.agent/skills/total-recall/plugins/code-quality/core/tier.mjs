/** Accept the former top tier at input boundaries without advertising it. */
export function normalizeTier(tier) {
  if (tier === 'remote') return 'full';
  if (tier === 'fast' || tier === 'full') return tier;
}
