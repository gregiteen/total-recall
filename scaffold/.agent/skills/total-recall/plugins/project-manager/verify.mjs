import { hostname } from 'node:os';
import { hostCore } from './host.mjs';

export async function verifyProject(discover, { repo, project, node }, {
  host = hostname, core = hostCore,
} = {}) {
  if (!repo || !project || !node) throw new Error('Supply --repo, --project and the sanctioned --node.');
  const portfolio = discover({ repo, project });
  const targets = portfolio.flatMap(repository => repository.projects
    .filter(entry => !repository.error && !entry.missing.length)
    .map(() => repository.path));
  if (targets.length !== 1) throw new Error('The scope must identify one complete registered project suite.');
  const [cwd] = targets;
  const [{ getPlugin }, { runPluginCommand }, { loadPluginModule }] = await Promise.all([
    core('plugin-loader'), core('plugin-runner'), core('plugin-runtime'),
  ]);
  const mesh = await loadPluginModule('mesh', 'mesh');
  await mesh.ensureMeshStatus?.();
  const target = mesh.findMeshNode(node);
  if (!target?.self) throw new Error('Run Project Manager verification on the selected sanctioned node.');
  const quality = getPlugin('code-quality', cwd);
  if (!quality?.valid) throw new Error('The registered checkout has no valid Code Quality plugin.');

  async function command(subcommand, args) {
    // The focused run can include multiple native engine checks; preserve bounded
    // headroom for the two receipt reads inside the 600-second owner deadline.
    const reply = await runPluginCommand(quality, { subcommand, args: [...args, '--json'], cwd, projectRoot: cwd,
      timeoutMs: subcommand === 'run' ? 480000 : 30000 });
    try { return { payload: JSON.parse(reply.stdout), exitCode: reply.exitCode }; }
    catch { throw new Error(`Code Quality ${subcommand} returned no structured receipt.`); }
  }

  const { payload: before } = await command('report', ['--runs']);
  const prior = new Set(before.runs.map(run => run.runId));
  const started = Date.now();
  const outcome = await command('run', ['--tier', 'fast']);
  const { payload: after } = await command('report', ['--runs']);
  const candidates = after.runs.filter(run => !prior.has(run.runId) && run.tier === 'fast' &&
    run.host === host() && Date.parse(run.startedAt) >= started && run.exitCode === outcome.exitCode);
  const receipt = candidates.length === 1 ? candidates[0] : null;
  const ok = outcome.payload.ok === true && outcome.exitCode === 0 && receipt !== null;
  return { ok, repo: cwd, project, node: target.hostname, tier: 'fast', receipt,
    exitCode: outcome.exitCode || (ok ? 0 : 1),
    ...(!receipt ? { error: outcome.payload.error || 'Code Quality produced no unique matching focused run receipt.' } : {}) };
}
