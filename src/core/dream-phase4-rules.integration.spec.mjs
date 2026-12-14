import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import matter from 'gray-matter';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('./logger.mjs', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock('./session-watcher.mjs', () => ({
  scanAndIngest: vi.fn(() => ({ ingested: 0 })),
}));
vi.mock('./surface.mjs', async (original) => ({
  ...(await original()),
  compileSurface: vi.fn(async () => {}),
}));

import { runDreamCycle } from './dream.mjs';
import { reconfirmRule } from './optimizer.mjs';
import { listProposals } from './proposal-applier.mjs';
import { currentConciseReview } from './context-policy.mjs';
import { getNodes, invalidate } from './vault-cache.mjs';
import { writeNodeValidatedAsync } from './validated-write.mjs';
import { compileSurface } from './surface.mjs';

describe('Dream Phase 4 rule optimization and decay integration', () => {
  let root;
  let brainDir;
  let vaultDir;
  let derivedDir;
  let conflictsDir;
  let skillsDir;
  let instructionsFile;

  beforeEach(() => {
    vi.mocked(compileSurface).mockClear();
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tr-dream-p4-')));
    brainDir = path.join(root, 'brain');
    vaultDir = path.join(brainDir, 'memory-vault');
    derivedDir = path.join(brainDir, 'memory-derived');
    conflictsDir = path.join(brainDir, 'memory-inbox', 'conflicts');
    skillsDir = path.join(brainDir, 'skills');
    instructionsFile = path.join(root, 'INSTRUCTIONS.md');
    fs.mkdirSync(vaultDir, { recursive: true });
    fs.mkdirSync(derivedDir, { recursive: true });
    fs.mkdirSync(conflictsDir, { recursive: true });
    fs.mkdirSync(skillsDir, { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  async function seedRule({ slug, category = 'invariants', body, ...rest }) {
    const now = rest.created || '2025-01-01T00:00:00.000Z';
    const res = await writeNodeValidatedAsync({
      type: 'memory',
      schema_version: 2,
      slug,
      category,
      title: rest.title || slug,
      description: rest.description || slug,
      status: rest.status || 'active',
      confidence: rest.confidence ?? 0.9,
      importance: rest.importance ?? 4,
      modality: rest.modality || 'must',
      subject: rest.subject || 'agent',
      predicate: rest.predicate || 'follow',
      object: rest.object || slug,
      sentiment_polarity: 'directive_must',
      sentiment_target: slug,
      created: now,
      updated: rest.updated || now,
      last_accessed: rest.last_accessed || now,
      source: { type: 'test', session_id: 'sess-p4', agent: 'test', evidence_count: rest.evidence_count ?? 1 },
      decay: { half_life_days: 30, access_count: 0 },
      body,
      ...rest,
    }, vaultDir, { allowLong: true });
    expect(res.success).toBe(true);
  }

  function writeActiveDays(days, extra = {}) {
    fs.writeFileSync(
      path.join(derivedDir, 'access-ledger.json'),
      JSON.stringify({ _active_days: days, ...extra }),
    );
  }

  function makeStubReason() {
    return vi.fn(async (prompt, system) => {
      if (system.startsWith('Rewrite each rule')) {
        const items = JSON.parse(prompt);
        return JSON.stringify({
          rules: items.map(({ id, body }) => ({ id, directive: body.replace(/\s+/g, ' ').trim() })),
        });
      }
      if (system.startsWith('Independently verify')) {
        const items = JSON.parse(prompt);
        return JSON.stringify({
          rules: items.map(({ id }) => ({ id, accepted: true })),
        });
      }
      if (system.startsWith('Review candidate pairs')) {
        const pairs = JSON.parse(prompt);
        return JSON.stringify({
          pairs: pairs.map(pair => ({
            id: pair.id,
            merged: 'Record the exact release version before every production deployment.',
          })),
        });
      }
      return '{"verdict":"RETAINED"}';
    });
  }

  it('runs pruning, concise refresh, near-duplicate consolidation, and two-stage rule decay in Dream Phase 4', async () => {
    const oldDate = '2025-01-01T00:00:00.000Z';
    const freshDate = '2026-12-01T00:00:00.000Z';

    // 1. Prune candidates: expired, already-superseded, exact duplicate.
    await seedRule({
      slug: 'expired-rule',
      category: 'preferences',
      body: 'Use legacy endpoint during 2024 migration.',
      expires_at: '2024-12-31T00:00:00.000Z',
      created: freshDate,
      updated: freshDate,
    });
    await seedRule({
      slug: 'superseded-rule',
      category: 'invariants',
      body: 'Old superseded rule text.',
      superseded_by: 'immutable-core-rule',
      created: freshDate,
      updated: freshDate,
    });
    await seedRule({
      slug: 'exact-dup-keeper',
      category: 'anti-patterns',
      body: 'Never skip integration checks before release.',
      evidence_count: 5,
      created: freshDate,
      updated: freshDate,
    });
    await seedRule({
      slug: 'exact-dup-copy',
      category: 'anti-patterns',
      body: 'Never skip integration checks before release.',
      evidence_count: 1,
      created: freshDate,
      updated: freshDate,
    });

    // 2. Near-duplicate pair (fresh so they stay active and get consolidated into a merge proposal).
    await seedRule({
      slug: 'deploy-pin-one',
      category: 'invariants',
      title: 'Pin deployment version',
      body: 'Record the exact release version before deploying to production.',
      created: freshDate,
      updated: freshDate,
    });
    await seedRule({
      slug: 'deploy-pin-two',
      category: 'invariants',
      title: 'Pin production deployment version',
      body: 'Before deploying to production, always record the exact release version.',
      created: freshDate,
      updated: freshDate,
    });

    // 3. Rule decay candidates vs immutable rule.
    await seedRule({
      slug: 'immutable-core-rule',
      category: 'invariants',
      immutable: true,
      priority: 'absolute',
      importance: 5,
      body: 'Immutable safety rule that must never decay.',
      created: oldDate,
      updated: oldDate,
      last_accessed: oldDate,
    });
    await seedRule({
      slug: 'stale-non-immutable-inv',
      category: 'invariants',
      priority: 'absolute',
      importance: 5,
      body: 'Non-immutable invariant that should enter renewal and decay if unconfirmed.',
      created: oldDate,
      updated: oldDate,
      last_accessed: oldDate,
    });
    await seedRule({
      slug: 'lesson-rule-stale-1',
      category: 'anti-patterns',
      importance: 5,
      body: 'Auto-extracted lesson rule that should enter renewal and decay if unconfirmed.',
      created: oldDate,
      updated: oldDate,
      last_accessed: oldDate,
    });
    await seedRule({
      slug: 'reconfirmed-pref',
      category: 'preferences',
      body: 'Preference rule that the operator chooses to re-confirm.',
      created: oldDate,
      updated: oldDate,
      last_accessed: oldDate,
    });

    // Simulate 65 active days of the brain after oldDate (all before freshDate).
    const baseDays = Array.from({ length: 65 }, (_, i) => new Date(Date.UTC(2025, 2, 1 + i)).toISOString().slice(0, 10));
    writeActiveDays(baseDays);

    const reason = makeStubReason();
    const cycle1 = await runDreamCycle({
      vaultDir,
      skillsDir,
      derivedDir,
      conflictsDir,
      instructionsFile,
      scheduled: true,
      reason,
    });

    expect(cycle1.status).toBe('success');
    expect(compileSurface).toHaveBeenCalledTimes(2);
    // Rule pruning results
    expect(cycle1.rule_optimization.pruned.expired).toEqual(['expired-rule']);
    expect(cycle1.rule_optimization.pruned.superseded).toEqual(['superseded-rule']);
    expect(cycle1.rule_optimization.pruned.duplicates).toEqual(['exact-dup-copy']);

    // Concise refresh processed active rules
    expect(cycle1.rule_optimization.concise.processed).toBeGreaterThan(0);
    const refreshedNode = getNodes(vaultDir).find(n => n.slug === 'immutable-core-rule');
    expect(currentConciseReview(refreshedNode)?.verdict).toBe('verified');

    // Near-duplicate consolidation proposal persisted as draft
    expect(cycle1.rule_optimization.near_duplicates.proposals).toBeGreaterThanOrEqual(1);
    const mergeProposals = listProposals(vaultDir, { topic: 'rule-merge' });
    expect(mergeProposals.length).toBeGreaterThanOrEqual(1);
    expect(mergeProposals[0].status).toBe('draft');
    expect(mergeProposals[0].suggested_wording).toBe(
      'Record the exact release version before every production deployment.',
    );

    // Stage 1 rule decay: non-immutable rules flagged pending renewal, immutable rule untouched
    expect(cycle1.rule_optimization.rule_decay.flagged_for_renewal.sort()).toEqual([
      'lesson-rule-stale-1',
      'reconfirmed-pref',
      'stale-non-immutable-inv',
    ]);
    expect(cycle1.rule_decay.pending_renewal.map(r => r.slug).sort()).toEqual([
      'lesson-rule-stale-1',
      'reconfirmed-pref',
      'stale-non-immutable-inv',
    ]);
    expect(cycle1.rule_decay.decayed).toEqual([]);

    // Re-confirm one rule before grace window expires
    await reconfirmRule(vaultDir, 'reconfirmed-pref', { actor: 'operator', now: new Date('2026-12-01T00:00:00.000Z') });

    // Advance brain by 20 active days AFTER today so the pending-renewal grace window (14 active days) expires.
    const futureStart = Date.now() + 2 * 24 * 60 * 60 * 1000;
    const graceDays = Array.from({ length: 20 }, (_, i) => new Date(futureStart + i * 24 * 60 * 60 * 1000).toISOString().slice(0, 10));
    writeActiveDays([...baseDays, ...graceDays]);
    invalidate(vaultDir);

    const cycle2 = await runDreamCycle({
      vaultDir,
      skillsDir,
      derivedDir,
      conflictsDir,
      instructionsFile,
      scheduled: true,
      reason,
    });

    expect(cycle2.status).toBe('success');
    // Unconfirmed non-immutable rules decayed; immutable & re-confirmed rules stay active
    expect(cycle2.rule_decay.decayed.map(r => r.slug).sort()).toEqual([
      'lesson-rule-stale-1',
      'stale-non-immutable-inv',
    ]);
    expect(cycle2.rule_decay.pending_renewal).toEqual([]);

    const nodesAfter = getNodes(vaultDir);
    expect(nodesAfter.find(n => n.slug === 'immutable-core-rule')?.status).toBe('active');
    expect(nodesAfter.find(n => n.slug === 'reconfirmed-pref')?.status).toBe('active');
    expect(nodesAfter.find(n => n.slug === 'stale-non-immutable-inv')?.status).toBe('deprecated');
    expect(nodesAfter.find(n => n.slug === 'lesson-rule-stale-1')?.status).toBe('deprecated');

    // Near-duplicate merge proposals were deduplicated (no runaway duplicates across cycles)
    expect(listProposals(vaultDir, { topic: 'rule-merge' })).toHaveLength(mergeProposals.length);

    // Daily note cleanly surfaces decayed rules
    const today = new Date().toISOString().slice(0, 10);
    const dailyNote = fs.readFileSync(path.join(vaultDir, 'daily', `${today}.md`), 'utf8');
    expect(dailyNote).toContain('Rules decayed (2):');
    expect(dailyNote).toContain('stale-non-immutable-inv');
    expect(dailyNote).toContain('lesson-rule-stale-1');
  });

  it('resumes Phase 4 after included reasoning is available again', async () => {
    await seedRule({
      slug: 'fresh-rule-a',
      category: 'invariants',
      body: 'Always validate input parameters before executing mutations.',
      created: '2026-12-01T00:00:00.000Z',
      updated: '2026-12-01T00:00:00.000Z',
    });
    await seedRule({
      slug: 'fresh-rule-b',
      category: 'invariants',
      body: 'Validate all input parameters before running any mutations.',
      created: '2026-12-01T00:00:00.000Z',
      updated: '2026-12-01T00:00:00.000Z',
    });

    const deferredReason = vi.fn(async () => {
      throw Object.assign(new Error('Included plan held'), { code: 'REASONING_DEFERRED', retryAfterMs: 60_000 });
    });

    const options = {
      vaultDir,
      skillsDir,
      derivedDir,
      conflictsDir,
      instructionsFile,
      scheduled: true,
    };
    const result = await runDreamCycle({ ...options, reason: deferredReason });

    expect(result.status).toBe('success');
    expect(result.rule_optimization.concise.deferred).toBe(true);
    expect(result.rule_optimization.near_duplicates.deferred).toBe(true);
    expect(listProposals(vaultDir, { topic: 'rule-merge' })).toEqual([]);

    const resumed = await runDreamCycle({ ...options, reason: makeStubReason() });
    expect(resumed.status).toBe('success');
    expect(resumed.rule_optimization.concise.processed).toBe(2);
    expect(resumed.rule_optimization.near_duplicates.reviewed).toBe(1);
    expect(listProposals(vaultDir, { topic: 'rule-merge' })).toHaveLength(1);
  });
});
