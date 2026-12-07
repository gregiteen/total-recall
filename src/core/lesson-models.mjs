import { discoverPlugins } from './plugin-loader.mjs';
import { runPluginCommand } from './plugin-runner.mjs';

// A reasoning pin selects a model for that harness. The Lessons profile separately approves its use.
//
// DSH is the exception that must not be pinned. It selects its model through its headless profile and its
// OpenRouter binding, and `meta-harness reasoning-config` refuses to set a model for it. Requiring
// `agent.model` here therefore made Lesson Review impossible whenever DSH is the configured reasoning
// harness: the profile approved `deepseek/deepseek-v4.1-flash`, the pin was refused, and every review failed
// with "Lessons needs an explicit Metaharness model approved in the AI Models total-recall/lessons profile."
// For a DSH agent with no pin, use the model the profile approves for the OpenRouter provider it runs on.
export function selectLessonRuntime(config, profile) {
  const targets = [profile?.primary, ...(profile?.fallbacks || [])].filter(Boolean);
  const approved = new Set(targets.map(target => target?.model).filter(Boolean));
  const openRouter = targets.find(target => target?.provider === 'openrouter')?.model ?? null;
  const agents = (config?.agents || []).flatMap(agent => {
    if (agent.enabled === false || !agent.name) return [];
    if (agent.model) return approved.has(agent.model) ? [agent] : [];
    return agent.name === 'dsh' && openRouter ? [{ ...agent, model: openRouter }] : [];
  });
  if (!agents.length) throw new Error('Lessons needs an explicit Metaharness model approved in the AI Models total-recall/lessons profile.');
  return { ...config, agents };
}

export async function resolveLessonRuntime(config, { discover = discoverPlugins, run = runPluginCommand } = {}) {
  const cwd = process.cwd();
  const owner = discover(cwd).find(plugin => plugin.id === 'ai-models' && plugin.valid);
  if (!owner) throw new Error('The AI Models plugin must be available to verify the Lessons model profile.');
  const result = await run(owner, { subcommand: 'profile', args: ['get', '--app', 'total-recall', '--use', 'lessons', '--json'], cwd });
  if (!result.ok || result.truncated) throw new Error('Could not read the approved AI Models total-recall/lessons profile.');
  const reply = JSON.parse(result.stdout || result.output);
  if (reply?.ok !== true || reply.profile?.key !== 'total-recall/lessons') {
    throw new Error('The AI Models plugin did not return the Lessons model profile.');
  }
  return selectLessonRuntime(config, reply.profile);
}
