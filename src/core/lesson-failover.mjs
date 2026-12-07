import { MAX_LESSON_HOLD_MS } from './internal-sessions.mjs';

/** Canonical ordered failover pool for background Lesson Review harnesses. */
export const LESSON_FAILOVER_HARNESSES = Object.freeze(['codex', 'agy', 'dsh', 'hermes', 'pi', 'claude']);

export const HARNESS_PROVIDERS = Object.freeze({
  codex: Object.freeze(['openai', 'codex']),
  agy: Object.freeze(['google', 'gemini', 'antigravity', 'agy']),
  dsh: Object.freeze(['deepseek', 'dsh']),
  hermes: Object.freeze(['hermes', 'openrouter']),
  pi: Object.freeze(['pi', 'openrouter']),
  claude: Object.freeze(['anthropic', 'claude']),
});

export function isInactivePluginError(error) {
  const message = String(error?.message || error || '');
  return /\bplugin\s+[a-z0-9_-]+\s+is\s+inactive\b/i.test(message);
}

export function isFailoverEligibleError(error) {
  if (!error) return false;
  if (error.code === 'REASONING_DEFERRED' || error.code === 'CIRCUIT_BREAKER_TRIPPED') return true;
  const kind = String(error.failureKind || '').toLowerCase();
  if (['quota', 'circuit-breaker', 'auth', 'not-ready', 'billing-policy', 'rate-limit', 'usage-hold'].includes(kind)) return true;
  const message = String(error.message || error);
  return isInactivePluginError(error) ||
    /\b(usage\s+(?:is|threshold|limit|hold)|quota|exhausted|rate[\s-]*limit|circuit[\s-]*breaker|needs_auth|not\s+ready|no\s+configured\s+cli\s+agent\s+is\s+ready|billing[\s-]*policy|included\s+usage\s+exhausted|authentication|unauthorized|timed?\s*out)\b/i.test(message);
}

/**
 * Execute a Lesson Review reasoning call with immediate failover across all approved
 * harnesses in runtimeConfig.agents. Only defers when every eligible harness defers.
 */
export async function runWithLessonFailover(prompt, system, runtimeConfig, {
  invoke,
  maxHoldMs = MAX_LESSON_HOLD_MS,
} = {}) {
  const agents = (runtimeConfig?.agents || []).filter(agent => agent && agent.enabled !== false && agent.name);
  if (agents.length <= 1) {
    return invoke(prompt, system, { ...runtimeConfig, lessonReview: true });
  }
  const deferredHarnesses = [];
  const reasons = [];
  const delays = [];
  for (const agent of agents) {
    try {
      return await invoke(prompt, system, { ...runtimeConfig, agents: [agent], lessonReview: true });
    } catch (error) {
      if (!isFailoverEligibleError(error)) throw error;
      deferredHarnesses.push(agent.name);
      reasons.push(`${agent.name}: ${error.message || 'deferred'}`);
      if (Number.isFinite(error.retryAfterMs) && error.retryAfterMs > 0) {
        delays.push(error.retryAfterMs);
      }
    }
  }
  const retryAfterMs = delays.length ? Math.min(maxHoldMs, Math.min(...delays)) : maxHoldMs;
  throw Object.assign(
    new Error(`Background reasoning held across all ready harnesses (${reasons.join('; ')})`),
    { code: 'REASONING_DEFERRED', retryAfterMs, heldHarnesses: deferredHarnesses },
  );
}
