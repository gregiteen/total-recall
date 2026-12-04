/** Model-family rules apply to exact catalog IDs and to operator-facing aliases. */
const modelWords = model => String(model ?? '').toLowerCase().split(/[^a-z0-9]+/);
export const isFable = model => modelWords(model).includes('fable');
export const isHaiku = model => modelWords(model).includes('haiku');
const isOpus = model => modelWords(model).includes('opus');

export function isReviewRole(role) {
  return ['review', 'reviewer', 'verifier', 'lesson review'].includes(String(role).toLowerCase());
}

/** System Monitor alert repairs run only on Claude Opus or Codex gpt-6.2-sol. */
export const REPAIR_ROLE = 'repair';
export const isRepairRole = role => String(role ?? '').toLowerCase() === REPAIR_ROLE;
export const isRepairModel = (harness, model) =>
  (harness === 'claude' && isOpus(model)) || (harness === 'codex' && String(model ?? '').toLowerCase() === 'gpt-6.2-sol');

export function repairModelRefusal(harness, model, role) {
  if (!isRepairRole(role) || harness === undefined) return null;
  // A harness default could be any model, so a repair names its exact model.
  return isRepairModel(harness, model) ? null : 'Repair jobs run only on Claude Opus or Codex gpt-6.2-sol.';
}

/** Every role-based model refusal, in one check for routing and dispatch. */
export function roleModelRefusal(harness, model, role) {
  return reviewModelRefusal(harness, model, role) || repairModelRefusal(harness, model, role);
}

export function reviewModelRefusal(harness, model, role) {
  if (!isReviewRole(role)) return null;
  if (isFable(model)) return 'Fable is disabled for review.';
  if (harness === 'claude' && !isHaiku(model) && !isOpus(model)) {
    return 'Claude reviews require a Haiku or Opus model.';
  }
  return null;
}
