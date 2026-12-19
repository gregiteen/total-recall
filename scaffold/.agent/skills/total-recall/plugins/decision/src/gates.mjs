/**
 * Gate evaluator for decision outcomes
 * Evaluates whether confidence meets or exceeds configured thresholds.
 */
export function applyGates(decision, gates = {}) {
  if (!decision || typeof decision !== 'object') {
    return { ok: false, act: false, evaluations: {} };
  }

  const defaultGate = typeof gates['*'] === 'number' ? gates['*'] : 0.7;
  const evaluations = {};
  let allPass = true;

  for (const [key, answer] of Object.entries(decision.answers || {})) {
    const threshold = typeof gates[key] === 'number' ? gates[key] : defaultGate;
    const confidence = decision.confidence(key);
    const passes = confidence >= threshold;

    evaluations[key] = {
      value: typeof answer === 'object' ? (answer.value ?? answer.label) : answer,
      confidence,
      threshold,
      act: passes,
    };

    if (!passes) {
      allPass = false;
    }
  }

  return {
    ok: true,
    act: allPass,
    evaluations,
  };
}
