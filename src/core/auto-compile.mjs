import path from 'node:path';
import { resolveAgentDir, resolveBrainDir, resolveSurfaceDir } from '../cli/agent-dir.mjs';
import { compileSurface } from './surface.mjs';
import { invalidate } from './vault-cache.mjs';
import { compileRegisteredProjects } from '../cli/rebuild.mjs';

/**
 * Automatically recompile instruction surfaces and local indexes.
 * Used by all CLI commands that modify memory nodes, rules, plugins, or skills.
 *
 * @param {Object} options
 * @param {'global'|'project'|'auto'} [options.layer='auto']
 * @param {boolean} [options.semantic=true] - Whether to generate vector embeddings
 * @param {boolean} [options.force=false] - Explicit repair override; normally use projection hashes
 * @param {boolean} [options.silent=false] - Suppress console output
 * @returns {Promise<boolean>}
 *
 * R-37: `semantic` defaults to true and must never be used as an environment
 * kill switch. Every command that mutates memory, rules, plugins or skills
 * recompiles through here, so defaulting to false silently starved the vector
 * index on the exact writes that changed it. When no embedding provider is
 * available the build degrades to the labelled lexical fallback on its own.
 */
export async function autoCompileSurfaces({ layer = 'auto', semantic = true, force = false, silent = false } = {}, { compile = compileSurface, compileProjects = compileRegisteredProjects } = {}) {
  try {
    const resolvedAgentDir = resolveAgentDir(layer);
    const resolvedBrainDir = resolveBrainDir(layer);
    const skillsDir = path.join(resolvedAgentDir, 'skills');
    const vaultDir = path.join(resolvedBrainDir, 'memory-vault');
    const derivedDir = path.join(resolvedBrainDir, 'memory-derived');
    // The surface belongs at the workspace root, which is the repo root for a
    // project brain -- not `<repo>/.agent`. Using `resolvedAgentDir` here wrote
    // `<repo>/.agent/INSTRUCTIONS.md` while harnesses read
    // `<repo>/INSTRUCTIONS.md`, so every rule edit and plugin install refreshed
    // nothing the agent loads, and still reported success.
    const instructionsFile = path.join(resolveSurfaceDir(layer), 'INSTRUCTIONS.md');

    invalidate(vaultDir);
    const result = await compile({ vaultDir, skillsDir, derivedDir, instructionsFile, semantic, force, rebuildVectors: false });
    if (result.skipped && result.reason !== 'vault-hash-unchanged') {
      throw new Error(`Instruction compilation skipped: ${result.reason || 'unknown reason'}`);
    }

    // A global write compiles ONLY the global brain by default. Each project
    // surface is regenerated from (global + project) rules the next time that
    // project is used (resolveAgentDir prefers the project brain), so eagerly
    // rebuilding every registered repo here only dirties their working trees and
    // costs minutes. Opt in with TR_COMPILE_PROJECTS=1 to fan a global change out
    // to every project surface immediately.
    if (layer === 'global' && process.env.TR_COMPILE_PROJECTS === '1') {
      const failed = await compileProjects();
      if (failed !== 0) throw new Error('One or more requested project compilations failed');
    }

    if (!silent) {
      console.log('  ✅ Instruction surfaces and local indexes automatically compiled.');
    }
    return true;
  } catch (err) {
    if (!silent) {
      console.error(`  ⚠️  Auto-compile failed: ${err.message}`);
    }
    return false;
  }
}
