import path from 'node:path';
import { runCore } from './run-core.mjs';
import { routeRun, readRoutePolicy } from './route.mjs';

function flagValue(args, flag) {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : undefined;
}

/**
 * total-recall code-quality-check [--tier fast|full] [--only <id>] [--repo <path>] [--route auto|mesh|cloudroom|local]
 *
 * A repository with a `route` policy (or an explicit --route) has its gates
 * dispatched as jobs to an open mesh machine or Cloudroom; otherwise gates run
 * on this host through the core runner.
 */
export default async function check(args = []) {
  const repo = flagValue(args, '--repo');
  const cwd = repo ? path.resolve(repo) : process.cwd();
  let policy = null;
  try { policy = readRoutePolicy(cwd).route; } catch { policy = null; }
  if (args.includes('--route') || policy) {
    const evidence = await routeRun(args, { cwd });
    const json = args.includes('--json');
    if (evidence.ok && evidence.local) {
      const tier = flagValue(args, '--tier') || 'fast';
      const only = flagValue(args, '--only');
      return runCore('check.mjs', ['--tier', tier, ...(only ? ['--only', only] : [])]);
    }
    if (json) console.log(JSON.stringify(evidence, null, 2));
    else if (!evidence.ok) console.error(evidence.error || 'Routed gate run failed');
    if (!evidence.ok) process.exitCode = evidence.exitCode || 2;
    return;
  }
  return runCore('check.mjs', args);
}
