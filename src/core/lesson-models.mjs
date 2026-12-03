import { discoverPlugins } from './plugin-loader.mjs';
import { runPluginCommand } from './plugin-runner.mjs';

// A reasoning pin selects a model for that harness. The Lessons profile separately approves its use.
export function selectLessonRuntime(config, profile) {
  const approved = new Set([profile?.primary, ...(profile?.fallbacks || [])].map(target => target?.model).filter(Boolean));
  const agents = (config?.agents || []).filter(agent =>
    agent.enabled !== false && agent.name && agent.model && approved.has(agent.model));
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
