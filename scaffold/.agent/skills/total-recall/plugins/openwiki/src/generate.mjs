/**
 * Targeted On-Demand Generator for OpenWiki.
 *
 * Starts a background Metaharness wiki job for one repository: init when it has
 * no wiki (or with --force), update otherwise. The next `refresh --apply`
 * collects the job and brings its pages into the checkout.
 */
import fs from 'node:fs';
import path from 'node:path';
import { loadOpenWikiConfig } from './config.mjs';
import { hasWiki, readProjects } from './refresh.mjs';
import { DEFAULT_JOB_TIMEOUT_MS, pendingJob, resolveRunner, startJob } from './jobs.mjs';
import { execOnMeshNode, getMeshNodes } from './mesh-vaults.mjs';

export async function generateWiki({
  repo = null,
  targetPath = null,
  outputDir = null,
  focus = 'all',
  force = false,
  dryRun = false,
  node = null,
  onProgress = null,
} = {}) {
  // If remote mesh node specified, dispatch via mesh
  if (node && node !== 'local' && node !== 'self') {
    const nodes = getMeshNodes();
    const selfNode = nodes.find((n) => n.self);
    const isSelf = selfNode && (selfNode.ip === node || selfNode.hostname.toLowerCase() === node.toLowerCase());

    if (!isSelf) {
      const meshRes = execOnMeshNode(node, [
        'generate', ...(repo ? [`--repo=${repo}`] : []), ...(force ? ['--force'] : []),
        ...(dryRun ? ['--dry-run'] : []), '--json',
      ]);
      if (meshRes.ok) {
        try {
          return JSON.parse(meshRes.stdout);
        } catch {
          throw new Error('Mesh generation returned invalid JSON');
        }
      } else {
        throw new Error(`Mesh generation failed on node ${node}: ${meshRes.stderr || meshRes.error}`);
      }
    }
  }

  // Resolve target directory
  let resolvedTarget = process.cwd();
  let repoName = path.basename(resolvedTarget);

  if (repo) {
    let projects = [];
    try {
      projects = readProjects();
    } catch {
      projects = [];
    }
    const found = projects.find((p) => p.name === repo || p.root === repo);
    if (!found) {
      throw new Error(`Project '${repo}' not found in registered projects.`);
    }
    resolvedTarget = found.root;
    repoName = found.name;
  } else if (targetPath) {
    resolvedTarget = path.resolve(process.cwd(), targetPath);
    repoName = path.basename(resolvedTarget);
  }

  if (!fs.existsSync(resolvedTarget)) {
    throw new Error(`Target path does not exist: ${resolvedTarget}`);
  }

  // An excluded repository (an upstream clone, fork, backup or probe) is never
  // documented, even from inside its own checkout.
  if ((loadOpenWikiConfig().exclude || []).includes(path.resolve(resolvedTarget))) {
    throw new Error(`${repoName} is excluded from OpenWiki. To document it, first run: total-recall openwiki exclude --remove ${repoName}`);
  }

  const outPath = outputDir ? path.resolve(resolvedTarget, outputDir) : path.join(resolvedTarget, 'openwiki');

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      repoName,
      targetPath: resolvedTarget,
      outputDir: outPath,
      focus,
      message: `[Dry Run] Would generate documentation for ${repoName} at ${outPath}`,
    };
  }

  const pending = pendingJob(resolvedTarget);
  if (pending) throw new Error(`A wiki job for ${repoName} is already running (${pending.job}); collect it with: total-recall openwiki refresh --repo ${repoName} --apply`);
  const runner = resolveRunner();
  const config = loadOpenWikiConfig();
  const mode = force || !hasWiki(resolvedTarget) ? 'init' : 'update';
  if (typeof onProgress === 'function') onProgress(`Starting a ${mode} job for ${repoName} on ${runner.agent} ${runner.model}...`);
  const result = startJob({ name: repoName, root: resolvedTarget }, { mode, runner, timeoutMs: Number.isInteger(config.timeout_ms) ? config.timeout_ms : DEFAULT_JOB_TIMEOUT_MS });
  if (result.action !== 'dispatched') throw new Error(result.reason || `${repoName}: ${result.action}`);
  return {
    ok: true, repoName, targetPath: resolvedTarget, outputDir: outPath, mode,
    job: result.job, log: result.log, agent: result.agent, model: result.model,
    next: `total-recall openwiki refresh --repo ${repoName} --apply collects the job when it finishes`,
  };
}
