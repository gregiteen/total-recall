/**
 * Typed Decision result container
 */
export class Decision {
  constructor(payload = {}, meta = {}) {
    this.answers = payload.answers || {};
    this.raw = payload;
    this.modelVersion = payload.model || meta.model || '';
    this.latencyMs = meta.latencyMs || 0;
    this.cost = meta.cost ?? payload.usage?.cost ?? 0;
    this.endpointUsed = meta.endpointUsed || '';
    this.inputTokens = payload.usage?.prompt_tokens ?? meta.inputTokens ?? 0;
  }

  /**
   * Access a choice answer by question key.
   */
  choice(key, defaultVal = '') {
    const ans = this.answers[key];
    if (!ans) return defaultVal;
    return typeof ans === 'string' ? ans : (ans.label || ans.value || defaultVal);
  }

  /**
   * Access a numeric score answer by question key.
   */
  score(key, defaultVal = 0.0) {
    const ans = this.answers[key];
    if (!ans) return defaultVal;
    const num = typeof ans === 'number' ? ans : Number(ans.value ?? ans.score);
    return Number.isFinite(num) ? num : defaultVal;
  }

  /**
   * Access a boolean / noul (yes-no) answer by question key.
   */
  noul(key, defaultVal = false) {
    const ans = this.answers[key];
    if (!ans) return defaultVal;
    if (typeof ans === 'boolean') return ans;
    const val = ans.value ?? ans.label;
    if (typeof val === 'boolean') return val;
    if (typeof val === 'string') {
      const lower = val.toLowerCase().trim();
      if (['yes', 'true', '1'].includes(lower)) return true;
      if (['no', 'false', '0'].includes(lower)) return false;
    }
    return defaultVal;
  }

  /**
   * Probability of yes for a noul answer (0-1). Read from the provider's own probability
   * when it gave one, otherwise reconstructed from the boolean and its confidence.
   */
  probability(key, defaultVal = null) {
    const ans = this.answers[key];
    if (!ans || typeof ans !== 'object') return defaultVal;
    if (typeof ans.probability === 'number' && Number.isFinite(ans.probability)) return ans.probability;
    if (typeof ans.value === 'boolean' && typeof ans.confidence === 'number') return ans.value ? ans.confidence : 1 - ans.confidence;
    return defaultVal;
  }

  /**
   * Retrieve the confidence score for an answer.
   */
  confidence(key) {
    const ans = this.answers[key];
    if (!ans || typeof ans !== 'object') return 1.0;
    const conf = ans.confidence ?? ans.prob ?? ans.probability;
    return typeof conf === 'number' && Number.isFinite(conf) ? conf : 1.0;
  }
}
