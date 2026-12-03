#!/usr/bin/env node

/**
 * sync-scaffold.mjs
 *
 * Syncs the live .agent/skills/total-recall/ directory into scaffold/.agent/skills/total-recall/,
 * using an ALLOWLIST approach for the memory-vault (only curated template nodes ship).
 * Everything else (skills, references, scripts, evals, subagents, SKILL.md) syncs fully.
 *
 * Run this before every release to keep the scaffold in sync.
 * Also wired into the release.mjs pre-flight checks.
 */

import { execSync } from 'node:child_process';
import { rsyncExcludes } from '../src/core/brain-state.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SOURCE = path.join(ROOT, '.agent', 'skills', 'total-recall') + '/';
const TARGET = path.join(ROOT, 'scaffold', '.agent', 'skills', 'total-recall') + '/';

// ── Step 1: Sync everything EXCEPT per-brain state ──
// The exclusion list is NOT maintained here. It lives in src/core/brain-state.json
// because this file, sync-repo.mjs and the scaffold each used to keep their own
// copy, and every drift between them shipped or destroyed a file.
const EXCLUDES = [...rsyncExcludes(), '.extension-connected', 'graph.canvas'];

const excludeArgs = EXCLUDES.map(e => `--exclude='${e}'`).join(' ');

console.log('🔄 Syncing live .agent/ → scaffold/.agent/ ...');
console.log(`   Source: ${SOURCE}`);
console.log(`   Target: ${TARGET}`);

try {
  // Sync non-vault files (skills, references, scripts, SKILL.md, evals, subagents)
  const cmd1 = `rsync -av --delete ${excludeArgs} '${SOURCE}' '${TARGET}'`;
  execSync(cmd1, { encoding: 'utf8', cwd: ROOT });

  // ── Step 2: Preserve the checked-in public seed and sync curated template nodes ──
  // Installed projects may edit their own operating protocol. Those edits must
  // not replace the reviewed default that new projects receive.
  const OPERATING_PROTOCOL = 'invariants/operating-instructions.md';
  const CURATED_VAULT_NODES = [
    'preferences/always-websearch-gap.md',
    'preferences/topic-research-sop.md',
    'concepts/cli-help-reference.md',
  ];

  const vaultSrc = path.join(SOURCE, 'memory-vault');
  const vaultDst = path.join(TARGET, 'memory-vault');

  const operatingProtocol = path.join(vaultDst, OPERATING_PROTOCOL);
  if (!fs.lstatSync(operatingProtocol, { throwIfNoEntry: false })?.isFile()) {
    throw new Error(`Expected the checked-in scaffold protocol at ${operatingProtocol}`);
  }

  // Ensure target category dirs exist
  execSync(`mkdir -p '${vaultDst}/invariants' '${vaultDst}/preferences' '${vaultDst}/concepts'`, { encoding: 'utf8' });

  let vaultSynced = 0;
  for (const node of CURATED_VAULT_NODES) {
    const src = path.join(vaultSrc, node);
    const dst = path.join(vaultDst, node);
    try {
      execSync(`rsync -av '${src}' '${dst}'`, { encoding: 'utf8', cwd: ROOT });
      vaultSynced++;
    } catch {
      console.warn(`   ⚠ Curated node not found: ${node}`);
    }
  }

  // Clean up any vault files that are NOT in the curated list
  const curatedSet = new Set([OPERATING_PROTOCOL, ...CURATED_VAULT_NODES]);
  const findCmd = `find '${vaultDst}' -type f -name '*.md'`;
  const existingFiles = execSync(findCmd, { encoding: 'utf8' }).trim().split('\n').filter(Boolean);
  for (const absPath of existingFiles) {
    const rel = path.relative(vaultDst, absPath);
    if (!curatedSet.has(rel)) {
      execSync(`rm '${absPath}'`);
      console.log(`   🗑 Removed non-curated node: ${rel}`);
    }
  }

  // ── Step 3: Sync all other shipped scaffold skills ──
  const EXTRA_SCAFFOLD_SKILLS = [
    'start',
    'meta-harness',
    'decision',
    'plugin',
    'project-management'
  ];

  for (const skill of EXTRA_SCAFFOLD_SKILLS) {
    const sSrc = path.join(ROOT, '.agent', 'skills', skill) + '/';
    const sDst = path.join(ROOT, 'scaffold', '.agent', 'skills', skill) + '/';
    if (fs.existsSync(sSrc)) {
      execSync(`mkdir -p '${sDst}'`, { encoding: 'utf8', cwd: ROOT });
      execSync(`rsync -av --delete '${sSrc}' '${sDst}'`, { encoding: 'utf8', cwd: ROOT });
      console.log(`   ✓ Synced skill: ${skill}`);
    }
  }

  // ── Step 4: Strict Personal Information Audit ──
  // Ensure no user emails, local user home paths, or private credentials exist in scaffold.
  const auditRes = execSync(`grep -rniE "(Users/[a-zA-Z0-9_-]+|@[a-zA-Z0-9.-]+\\.(com|org|net)|xai-[a-zA-Z0-9]+|sk-ant-[a-zA-Z0-9]+|sk-proj-[a-zA-Z0-9]+)" '${path.join(ROOT, 'scaffold')}' || true`, { encoding: 'utf8' }).trim();
  const leakedLines = auditRes.split('\n').filter(Boolean).filter((l) => {
    // Whitelist public package URLs and documentation examples
    if (l.includes('github.com') || l.includes('schema.json') || l.includes('Users/<name>')) return false;
    return true;
  });

  if (leakedLines.length > 0) {
    console.error('❌ Personal information or credential pattern detected in scaffold:');
    for (const l of leakedLines) console.error(`   ${l}`);
    process.exit(1);
  } else {
    console.log('✅ Personal info audit clean: zero leaked identities or credentials in scaffold.');
  }

  // The manifest must travel with sync-repo.mjs: that script runs inside a
  // brain, where src/core is not importable. Copied after the rsync so the
  // canonical version wins over the live brain's copy.
  const manifestDst = path.join(TARGET, 'scripts', 'brain-state.json');
  fs.mkdirSync(path.dirname(manifestDst), { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'src', 'core', 'brain-state.json'), manifestDst);
  console.log('   \u2713 brain-state.json → scaffold/scripts/');

  console.log(`\n✅ Scaffold synced. ${vaultSynced} curated vault node(s) shipped.`);
} catch (err) {
  console.error('❌ Scaffold sync failed:', err.message);
  process.exit(1);
}
