/**
 * Review model calls that work without Metaharness.
 *
 * Lesson Review (the transcript review and the rule-contradiction judge) is a text-in,
 * JSON-out inference job with fixed instructions. Metaharness owns the harness pool, but
 * a review must not stop working when the orchestrator is paused. When Metaharness is
 * unavailable, call the configured model directly through the ai-models plugin
 * (provider API + Auth key, profile-managed), the same way any other application does.
 *
 * No harness, no agent dispatch: only a model call for a bounded review. Code changes
 * still happen in a harness so preflight gates them.
 */
import { loadPluginModule } from './plugin-runtime.mjs';

const DEFAULT_APP = 'total-recall';
const DEFAULT_USE = 'lessons';

let inferenceOwner;
async function inferenceRuntime() {
  if (inferenceOwner !== undefined) return inferenceOwner;
  try {
    inferenceOwner = await loadPluginModule('ai-models', 'inference-runtime');
  } catch {
    inferenceOwner = null;
  }
  return inferenceOwner;
}

/** Test seam: drop the cached ai-models runtime (used after configuration changes). */
export function resetReviewModel() {
  inferenceOwner = undefined;
}

/**
 * Run one review through the configured API model. Returns the raw text.
 * Throws when no endpoint, credential or profile can answer — the caller decides what
 * a missing review means (draft/uncertain), never silently activating anything.
 */
export async function callReviewModel(prompt, system, {
  app = process.env.TR_REVIEW_APP || DEFAULT_APP,
  use = process.env.TR_REVIEW_USE || DEFAULT_USE,
  maxTokens = 8000,
  timeoutMs = 120_000,
  invokeInference,
} = {}) {
  const runtime = invokeInference ? { invokeInference } : await inferenceRuntime();
  if (!runtime?.invokeInference) throw new Error('The ai-models inference runtime is unavailable');
  const result = await runtime.invokeInference({
    app, use,
    messages: [
      ...(system ? [{ role: 'system', content: String(system) }] : []),
      { role: 'user', content: String(prompt) },
    ],
    maxTokens, timeoutMs,
    requirements: { toolFree: true },
  });
  const text = typeof result === 'string' ? result : (result?.text ?? result?.output ?? result?.content);
  if (!text || !String(text).trim()) throw new Error('The review model returned no text');
  return String(text);
}

/**
 * Review a bounded prompt: Metaharness first while it is active, then the direct model
 * call. `primary` is the Metaharness path (a function returning a promise of text); any
 * failure falls back. Throws with the primary failure when neither path answers.
 */
export async function reviewWithFallback(prompt, system, { primary, ...options } = {}) {
  let firstError = null;
  if (typeof primary === 'function') {
    try {
      return await primary(prompt, system);
    } catch (error) {
      firstError = error;
    }
  }
  try {
    return await callReviewModel(prompt, system, options);
  } catch (fallbackError) {
    const error = firstError || fallbackError;
    error.fallback = fallbackError;
    throw error;
  }
}
