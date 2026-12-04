/** Model-family rules apply to exact catalog IDs and to operator-facing aliases. */
const modelWords = model => String(model ?? '').toLowerCase().split(/[^a-z0-9]+/);
export const isFable = model => modelWords(model).includes('fable');
export const isHaiku = model => modelWords(model).includes('haiku');
const isOpus = model => modelWords(model).includes('opus');

export function isReviewRole(role) {
  return ['review', 'reviewer', 'verifier'].includes(String(role).toLowerCase());
}

export function reviewModelRefusal(harness, model, role) {
  if (!isReviewRole(role)) return null;
  if (isFable(model)) return 'Fable is disabled for review.';
  if (harness === 'claude' && !isHaiku(model) && !isOpus(model)) {
    return 'Claude reviews require a Haiku or Opus model.';
  }
  return null;
}
