// Token counts arrive after a provider event. Never grant another launch on
// unknown usage, even when the previous request ended in a quota failure.
export function measuredTokens(usage) {
  const counts = [usage?.inputTokens, usage?.outputTokens];
  if (!counts.every(n => Number.isSafeInteger(n) && n >= 0)) return null;
  const total = counts[0] + counts[1];
  return Number.isSafeInteger(total) ? total : null;
}

export function tokenShare(max, spent, count) {
  if (![max, spent, count].every(Number.isSafeInteger) || spent < 0 || count < 1 || max - spent < count) return 0;
  return Math.floor((max - spent) / count);
}

export function tokenAllowance(max) {
  if (max === undefined) return null;
  if (!Number.isSafeInteger(max) || max < 1) throw new Error('Invalid token allowance');
  const ledger = { max, remaining: max, charges: [] };
  return {
    ledger,
    get remaining() { return ledger.remaining; },
    debit(stage, result) {
      if (result?.launchPrevented === true) return ledger.remaining > 0;
      const tokens = measuredTokens(result?.usage);
      ledger.charges.push({ stage, tokens });
      ledger.remaining = tokens === null ? 0 : Math.max(0, ledger.remaining - tokens);
      return ledger.remaining > 0;
    },
  };
}
