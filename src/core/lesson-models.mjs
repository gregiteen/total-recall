import { discoverPlugins } from './plugin-loader.mjs';
import { runPluginCommand } from './plugin-runner.mjs';
import { MAX_LESSON_HOLD_MS } from './internal-sessions.mjs';
import { HARNESS_PROVIDERS, LESSON_FAILOVER_HARNESSES, isFailoverEligibleError, isInactivePluginError, runWithLessonFailover } from './lesson-failover.mjs';

export { HARNESS_PROVIDERS, LESSON_FAILOVER_HARNESSES, isFailoverEligibleError, isInactivePluginError, runWithLessonFailover };

function targetMatchesAgent(target, agent) {
  const targetHarness = target?.harness || target?.agent || null;
  if (targetHarness && targetHarness !== agent.name) return false;
  if (agent.model) return agent.model === target.model;
  if (targetHarness) return true;
  if (target?.provider) {
    const providers = HARNESS_PROVIDERS[agent.name] || [];
    return providers.includes(String(target.provider).toLowerCase());
  }
  return false;
}

// A reasoning pin selects a model for that harness. The Lessons profile separately approves its use.
export function selectLessonRuntime(config, profile) {
  const targets = [profile?.primary, ...(profile?.fallbacks || [])].filter(target => target?.model);
  const approvedModels = new Set(targets.map(target => target.model));
  const enabled = (config?.agents || []).filter(agent => agent && agent.enabled !== false && agent.name);
  const selected = [];
  const seen = new Set();

  // Preserve the Lessons profile ordering (primary then fallbacks) across all enabled harnesses.
  for (const target of targets) {
    for (const agent of enabled) {
      if (seen.has(agent.name)) continue;
      if (targetMatchesAgent(target, agent)) {
        seen.add(agent.name);
        selected.push(agent.model ? agent : { ...agent, model: target.model });
      }
    }
  }
  // Retain any remaining enabled harness whose explicit model pin is approved in the profile.
  for (const agent of enabled) {
    if (seen.has(agent.name)) continue;
    if (agent.model && approvedModels.has(agent.model)) {
      seen.add(agent.name);
      selected.push(agent);
    }
  }

  if (!selected.length) {
    throw new Error('Lessons needs an explicit Metaharness model approved in the AI Models total-recall/lessons profile.');
  }
  return { ...config, agents: selected };
}

export async function resolveLessonRuntime(config, { discover = discoverPlugins, run = runPluginCommand } = {}) {
  const cwd = process.cwd();
  const owner = discover(cwd).find(plugin => plugin.id === 'ai-models' && plugin.valid);
  if (!owner) throw new Error('The AI Models plugin must be available to verify the Lessons model profile.');
  const result = await run(owner, { subcommand: 'profile', args: ['get', '--app', 'total-recall', '--use', 'lessons', '--json'], cwd });
  if (!result.ok || result.truncated) {
    const detail = String(result.stderr || result.output || '').trim();
    if (isInactivePluginError(detail)) {
      throw Object.assign(new Error(detail), { code: 'REASONING_DEFERRED', retryAfterMs: MAX_LESSON_HOLD_MS });
    }
    throw new Error('Could not read the approved AI Models total-recall/lessons profile.');
  }
  const reply = JSON.parse(result.stdout || result.output);
  if (reply?.ok !== true || reply.profile?.key !== 'total-recall/lessons') {
    throw new Error('The AI Models plugin did not return the Lessons model profile.');
  }
  return selectLessonRuntime(config, reply.profile);
}
