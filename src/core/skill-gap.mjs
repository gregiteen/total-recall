import { discoverPlugins } from './plugin-loader.mjs';
import { runPluginCommand } from './plugin-runner.mjs';

/** Skill engineering belongs to skill-manager. Missing operations fail closed. */
export async function requestSkillGap(topic, evidence, { projectRoot = process.cwd(), discover = discoverPlugins, run = runPluginCommand, lessonModels } = {}) {
  if (typeof topic !== 'string' || !topic.trim() || typeof evidence !== 'string' || !evidence.trim()) {
    throw new Error('Skill gap requires a topic and an evidence reference');
  }
  const plugin = discover(projectRoot).find(item => item.id === 'skill-manager' && item.valid);
  if (!plugin?.manifest.cli?.subcommands?.some(item => item.name === 'gap')) {
    throw new Error('Skill-manager gap is unavailable. Install an owner version that provides: total-recall skill-manager gap "<topic>" --evidence <ref>');
  }
  const args = [topic.trim(), '--evidence', evidence];
  if (lessonModels) args.push('--lesson-models', JSON.stringify(lessonModels));
  const result = await run(plugin, { subcommand: 'gap', args, cwd: projectRoot });
  if (!result.ok && !result.truncated) {
    let report;
    try { report = JSON.parse(result.stdout || result.output); } catch { /* Keep the owner diagnostic below. */ }
    if (report?.status === 'deferred' && Date.parse(report.retryAt) > Date.now()) {
      return { success: false, error: report.error, retryAt: report.retryAt, executor: 'skill-manager' };
    }
  }
  if (!result.ok || result.truncated) throw new Error(`Skill-manager gap failed: ${result.stderr || result.output || result.exitCode}`);
  return { success: true, output: result.stdout || result.output, executor: 'skill-manager' };
}
