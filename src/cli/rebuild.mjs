import fs from 'fs';
import path from 'path';
import { compileSurface } from '../core/surface.mjs';
import { detectIndexDrift } from '../core/drift-detector.mjs';
import { resolveAgentDir, resolveBrainDir, resolveSurfaceDir, parseLayerFlag } from './agent-dir.mjs';
import { logger } from '../core/logger.mjs';
import { listLocalBrains } from '../core/brain-registry.mjs';

/**
 * SSSS Projection Rebuild Command
 *
 * Implements the rebuild operation required by §10 of the SSSS spec.
 * Discards derived indexes and rebuilds them deterministically from
 * the canonical vault state.
 */

export async function runRebuild(options = {}) {
  const layer = options.layer || 'auto';
  const agentDir = resolveAgentDir(layer);
  const brainDir = resolveBrainDir(layer);
  const vaultDir = path.join(brainDir, 'memory-vault');
  const skillsDir = path.join(agentDir, 'skills');
  const derivedDir = path.join(brainDir, 'memory-derived');
  // The surface belongs at the workspace root, which is the repo root for a
  // project brain -- not `<repo>/.agent`. Writing it into the agent dir left
  // `<repo>/INSTRUCTIONS.md` (what harnesses read) frozen for months while the
  // rebuild still reported "0 drift".
  const instructionsFile = path.join(resolveSurfaceDir(layer), 'INSTRUCTIONS.md');



  console.log('🔄 SSSS Projection Rebuild');
  console.log('==========================');
  console.log(`Vault:    ${vaultDir}`);
  console.log(`Derived:  ${derivedDir}`);
  console.log('--------------------------');

  if (options.check) {
    console.log('Detecting drift...');
    const drift = detectIndexDrift(vaultDir, derivedDir);
    if (!drift.drifted) {
      console.log('✅ Indexes are fully synchronized. No drift detected.');
      return 0;
    } else {
      console.log('⚠️ Drift detected between canonical vault and derived indexes:');
      if (drift.missing_in_index.length > 0) {
        console.log(`   - ${drift.missing_in_index.length} nodes missing in index`);
      }
      if (drift.stale_in_index.length > 0) {
        console.log(`   - ${drift.stale_in_index.length} nodes out of sync in index`);
      }
      if (drift.missing_in_vault.length > 0) {
        console.log(`   - ${drift.missing_in_vault.length} ghost records in index (deleted from vault)`);
      }
      console.log('\nRun `total-recall rebuild` (without --check) to repair.');
      return 1;
    }
  }

  // Perform full rebuild
  // Discard the cheap, fully-derivable indexes — but NOT embeddings.db.
  //
  // `fs.rmSync(derivedDir)` used to take the whole directory, which threw away
  // every vector. Embeddings are not free to re-derive: each one is a provider
  // call. Worse, the rebuild that followed was fire-and-forget, so the process
  // exited before replacing them and the index stayed empty — that is how this
  // brain ended up with 520 nodes and 0 embeddings while reporting success.
  //
  // The index is content-hash incremental and prunes slugs no longer in the
  // vault, so keeping it across a rebuild is correct as well as cheap.
  console.log('🗑️  Discarding existing derived indexes...');
  if (fs.existsSync(derivedDir)) {
    for (const entry of fs.readdirSync(derivedDir)) {
      if (entry.startsWith('embeddings.db')) continue; // also skips -wal / -shm
      if (entry === 'cli-semantic-index.json') continue;
      fs.rmSync(path.join(derivedDir, entry), { recursive: true, force: true });
    }
  }

  console.log('🏗️  Recompiling surface from canonical vault...');
  try {
    const stats = await compileSurface({ vaultDir, skillsDir, derivedDir, instructionsFile, force: Boolean(options.force) });
    if (stats.reason === 'stale-surface-code') throw new Error('Compiler source changed; restart this process before rebuilding instruction surfaces.');
    console.log(`✅ Processed ${stats.nodesProcessed} canonical memory nodes.`);
    console.log(`✅ Rebuilt graph-index.jsonl and memory-layers.jsonl.`);

    // Report vector coverage explicitly. "Post-build verification passed: 0 drift"
    // checks the jsonl indexes only — it passed happily on a brain with 520 nodes
    // and 0 embeddings, i.e. keyword-only recall that returns plausible-looking
    // results from the wrong places.
    if (stats.semanticUnavailable) {
      console.log(`⚠️  Vector search is OFF — embeddings unavailable${stats.semanticError ? `: ${stats.semanticError}` : ''}.`);
      console.log(`   Recall will fall back to keyword matching.`);
    } else {
      console.log(`✅ Embeddings: ${stats.semanticIndexed} built, ${stats.semanticSkipped} unchanged${stats.semanticFailed ? `, ${stats.semanticFailed} FAILED` : ''}.`);
    }


    // Verify
    const drift = detectIndexDrift(vaultDir, derivedDir);

    // The surface must exist where the harness reads it. Drift detection only
    // compares the vault to the jsonl indexes, so it reported "0 drift" for
    // months while the compiled surface was being written to a directory no
    // harness reads and the real one stayed frozen. Exit code was not evidence
    // of a write either. Assert the artifact itself.
    const surfaceStat = fs.statSync(instructionsFile, { throwIfNoEntry: false });
    if (!surfaceStat || !surfaceStat.isFile() || surfaceStat.size === 0) {
      console.error(`❌ No instruction surface was written to ${instructionsFile}.`);
      console.error('   Harnesses read this file; the vault and indexes are otherwise consistent.');
      logger.error('rebuild', `Instruction surface missing or empty after compile: ${instructionsFile}`);
      return 1;
    }
    console.log(`✅ Surface written: ${instructionsFile} (${surfaceStat.size} bytes)`);

    if (!drift.drifted) {
      console.log('✅ Post-build verification passed: 0 drift.');
      logger.info('rebuild', `Rebuild completed successfully. Processed ${stats.nodesProcessed} nodes.`);
      return 0;
    } else {
      console.error('❌ Post-build verification failed! Drift remains.');
      return 1;
    }
  } catch (err) {
    console.error(`❌ Rebuild failed: ${err.message}`);
    logger.error('rebuild', `Rebuild failed: ${err.message}`);
    return 1;
  }
}

/**
 * Recompile every registered project brain's surfaces. Each project's rules
 * are the global rules plus its own (see mergeGlobalRuleNodes), so a global
 * change is not done until every project has been rebuilt. Incremental: a
 * project whose vault and the global rules are unchanged is skipped.
 */
export async function compileRegisteredProjects({ brains = listLocalBrains(), compile = compileSurface } = {}) {
  let failed = 0;
  for (const brain of brains) {
    if (brain.kind !== 'project' || !brain.exists) continue;
    // `<root>/.agent/skills/total-recall` -> agentDir `<root>/.agent`, but the
    // surface belongs at `<root>`, one level further up. The registered project
    // root is what harnesses read `AGENTS.md` from.
    const agentDir = path.dirname(path.dirname(brain.brainDir));
    const surfaceDir = path.dirname(agentDir);
    try {
      const stats = await compile({
        vaultDir: path.join(brain.brainDir, 'memory-vault'),
        skillsDir: path.join(agentDir, 'skills'),
        derivedDir: path.join(brain.brainDir, 'memory-derived'),
        instructionsFile: path.join(surfaceDir, 'INSTRUCTIONS.md'),
      });
      if (stats.reason === 'stale-surface-code') throw new Error('Compiler source changed; restart this process before rebuilding instruction surfaces.');
      console.log(`✅ ${brain.name}: ${stats.skipped ? 'unchanged' : `rules recompiled (${stats.skillsInjected} surfaces)`}`);
    } catch (err) {
      failed += 1;
      console.error(`❌ ${brain.name}: ${err.message}`);
      logger.error('rebuild', `Project compile failed for ${brain.brainDir}: ${err.message}`);
    }
  }
  return failed;
}

/** Prepare only the selected brain's disposable CLI projection, not its vault or surfaces. */
export async function prepareLocalCliIndex({layer='auto',force=false,build}={}) {
  const derivedDir=path.join(resolveBrainDir(layer),'memory-derived');
  if(!fs.existsSync(derivedDir)||!fs.statSync(derivedDir).isDirectory())throw Error('Selected brain has no derived directory; initialize it first');
  const buildIndex=build??(await import('../core/cli-semantic-index.mjs')).buildCliSemanticIndex;
  return buildIndex({derivedDir,projectRoot:resolveSurfaceDir(layer),localOnly:true,semantic:true,force});
}

export default async function cli(args) {
  // `--help` must never execute the command. This parsed flags and went straight to a rebuild, so
  // `total-recall compile --help` (and rebuild) threw away the derived indexes and recompiled every
  // brain instead of printing usage.
  if (args.includes('--help') || args.includes('-h')) {
    console.log(`
  total-recall compile | rebuild — SSSS projection rebuild

  Discards the derived indexes and rebuilds them deterministically from the canonical vault,
  then recompiles instruction surfaces.

    total-recall compile [--check] [--force] [--all] [--global|--project]

    --check     Report drift between the vault and derived indexes; change nothing.
    --force     Rebuild even when nothing is stale.
    --all       Recompile every registered project brain as well.
    --global    Target the global brain (~/.agent).
    --project   Target this repository's brain (<cwd>/.agent).
    --cli-index-local  Prepare only the selected brain's CLI vector index with the local model. No vault or surface rebuild; does not accept --all or --check.

  A global compile is what \`remember --global\` runs, because global rules land in every project.
`);
    process.exit(0);
  }
  const { layer, remainingArgs } = parseLayerFlag(args);
  if(remainingArgs.includes('--cli-index-local')){
    if(remainingArgs.some(flag=>!['--cli-index-local','--force'].includes(flag))||args.includes('--global')&&args.includes('--project')){
      console.error('CLI index preparation accepts only --force and one brain layer');
      process.exitCode=1;return;
    }
    try{
      const result=await prepareLocalCliIndex({layer,force:remainingArgs.includes('--force')});
      console.log(JSON.stringify(result));
    }catch(error){
      console.error('Local CLI index preparation failed: '+error.message);
      process.exitCode=1;
    }
    return;
  }
  const options = {
    check: remainingArgs.includes('--check'),
    force: remainingArgs.includes('--force'),
    layer,
  };
  let code = await runRebuild(options);
  // Global rules land in every project's surfaces, so a global compile (what
  // `remember --global` runs) or an explicit --all rebuilds each project too.
  if (code === 0 && !options.check && (layer === 'global' || remainingArgs.includes('--all'))) {
    console.log('--------------------------');
    console.log('🔁 Recompiling registered project brains...');
    if (await compileRegisteredProjects()) code = 1;
  }
  process.exit(code);
}
