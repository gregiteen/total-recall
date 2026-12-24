import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  REVIEW_EVIDENCE_CLASSES,
  classifyReviewFinding,
  readCliCuratorEvidence,
  recordCliCuratorEvidence,
  enqueueCliCuratorRuns,
  setCliCuratorEnabled,
} from './cli-curator.mjs';
import { filterExistingCommandGaps } from './post-mortem.mjs';
import { setLessonsPaused } from './internal-sessions.mjs';
import { listTasks, resolveQueueDir } from './task-envelope.mjs';

describe('D4 Core review integration (AC6/AC7)', () => {
  let tmpRoot;
  let brainDir;
  let ownerRepo;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-d4-review-'));
    brainDir = path.join(tmpRoot, 'brain');
    ownerRepo = path.join(tmpRoot, 'owner-repo');
    fs.mkdirSync(path.join(brainDir, 'memory-derived'), { recursive: true });
    fs.mkdirSync(ownerRepo, { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('distinguishes all five AC6/AC7 review classes and deduplicates across double replay and restart', () => {
    const verbs = ['total-recall git status', 'total-recall fs grep', 'total-recall composable-cli list'];
    const unavailableOwners = new Set(['offline-plugin']);

    const fixtures = [
      // 1. Missed discovery (existing command matched -> metadata/ranking fix, never propose new command)
      classifyReviewFinding({
        name: 'grep',
        target: ownerRepo,
        owner: 'total-recall',
        description: 'Agent ran raw grep instead of total-recall fs grep',
        evidence: '[redacted] raw grep invocation',
        sourceSession: 'sess-d4-01',
      }, { verbs }),
      // 2. Missing capability (genuine repeatable gap -> only class allowed to propose a new command)
      classifyReviewFinding({
        name: 'bundle-diff-check',
        target: ownerRepo,
        owner: 'composable-cli',
        description: 'Repeated multi-step bundle diff verification has no CLI verb',
        evidence: '[redacted] repeated 4-step bundle diff sequence',
        sourceSession: 'sess-d4-02',
      }, { verbs }),
      // 3. Unavailable owner (disabled/uninstalled plugin -> record owner unavailable, no new command)
      classifyReviewFinding({
        name: 'sync-offline',
        target: ownerRepo,
        owner: 'offline-plugin',
        description: 'Owner plugin offline-plugin is disabled in this repository',
        evidence: '[redacted] plugin unavailable error',
        sourceSession: 'sess-d4-03',
      }, { verbs, unavailableOwners }),
      // 4. Policy denial (legitimate gate denial -> record denial, no command or rule mutation)
      classifyReviewFinding({
        kind: 'policy_denial',
        target: ownerRepo,
        owner: 'preflight',
        rule: 'preflight-gate',
        description: 'Denied raw push without explicit operator authorization',
        evidence: '[redacted] preflight denial receipt',
        sourceSession: 'sess-d4-04',
      }, { verbs }),
      // 5. Confirmed noncompliance (ignored available instruction -> record noncompliance evidence)
      classifyReviewFinding({
        violation: 'Agent bypassed project-manager log after completing repo edit',
        target: ownerRepo,
        owner: 'project-manager',
        rule: 'mandatory-project-manager-and-doc-updates',
        description: 'Confirmed noncompliance when owner was available and permitted',
        evidence: '[redacted] missing project-manager log call',
        sourceSession: 'sess-d4-05',
      }, { verbs }),
    ];

    expect(fixtures.map(f => f.classification)).toEqual([
      'missed_discovery',
      'missing_capability',
      'unavailable_owner',
      'policy_denial',
      'confirmed_noncompliance',
    ]);
    expect(fixtures.map(f => f.action)).toEqual([
      'metadata_or_ranking_fix',
      'propose_command',
      'record_owner_unavailable',
      'record_policy_denial',
      'record_noncompliance',
    ]);
    expect(fixtures.filter(f => f.proposeCommand).map(f => f.classification)).toEqual(['missing_capability']);
    expect(Object.keys(REVIEW_EVIDENCE_CLASSES)).toHaveLength(5);

    // First pass records all 5 once
    const first = recordCliCuratorEvidence(brainDir, fixtures, { now: 1735000000000 });
    expect(first.added).toHaveLength(5);
    expect(first.duplicate).toHaveLength(0);
    expect(first.total).toBe(5);

    // Second pass (replay) records 0 new entries and marks all 5 as duplicates
    const replay = recordCliCuratorEvidence(brainDir, fixtures, { now: 1735000005000 });
    expect(replay.added).toHaveLength(0);
    expect(replay.duplicate).toHaveLength(5);
    expect(replay.total).toBe(5);

    // Simulated restart: fresh disk read returns exact 5 deduplicated entries for the owner
    const reloaded = readCliCuratorEvidence(brainDir);
    expect(Object.keys(reloaded.byEventId)).toHaveLength(5);
    expect(reloaded.byTarget[path.resolve(ownerRepo)]).toHaveLength(5);
  });

  it('preserves missed discoveries via onMissedDiscovery when filterExistingCommandGaps drops existing commands', async () => {
    const missed = [];
    const kept = await filterExistingCommandGaps(
      [
        { name: 'status', description: 'Check status', evidence: '[redacted] ran status' },
        { name: 'truly-novel-d4-verb-xyz', description: 'Novel workflow', evidence: '[redacted] novel steps' },
      ],
      {
        projectRoot: process.cwd(),
        onMissedDiscovery: item => missed.push(item),
      },
    );

    expect(missed.some(m => m.gap.name === 'status')).toBe(true);
    expect(kept.some(g => g.name === 'status')).toBe(false);
    expect(kept.some(g => g.name === 'truly-novel-d4-verb-xyz')).toBe(true);
  });

  it('enforces pause constraints (zero jobs or mutations) and delivers persisted evidence automatically when unpaused', () => {
    const finding = classifyReviewFinding({
      classification: 'missed_discovery',
      name: 'grep',
      matchedVerb: 'total-recall fs grep',
      target: ownerRepo,
      owner: 'total-recall',
      description: 'Missed existing fs grep command',
      evidence: '[redacted] raw grep call',
      sourceSession: 'sess-d4-pause',
    });
    recordCliCuratorEvidence(brainDir, [finding]);
    setCliCuratorEnabled(brainDir, true, { targetCwd: ownerRepo });
    setLessonsPaused(brainDir, true, 'D4 pause constraint test');

    const targets = [{ id: 'repo:owner-repo', name: 'owner-repo', kind: 'repo', cwd: ownerRepo, pluginId: null }];

    // Under pause: zero jobs queued, zero external calls
    const pausedRun = enqueueCliCuratorRuns({
      brainDir,
      discoverTargets: () => targets,
      revisionForTarget: () => 'rev-1',
    });
    expect(pausedRun.paused).toBe(true);
    expect(pausedRun.queued).toHaveLength(0);
    expect(listTasks(resolveQueueDir(brainDir))).toHaveLength(0);

    // Unpause: daemon-loop signature (evidenceByTarget omitted) loads persisted evidence automatically
    setLessonsPaused(brainDir, false, 'resume for controlled replay');
    const activeRun = enqueueCliCuratorRuns({
      brainDir,
      discoverTargets: () => targets,
      revisionForTarget: () => 'rev-1',
    });
    expect(activeRun.paused).toBe(false);
    expect(activeRun.queued).toHaveLength(1);

    const tasks = listTasks(resolveQueueDir(brainDir));
    expect(tasks).toHaveLength(1);
    expect(tasks[0].payload.evidence).toHaveLength(1);
    expect(tasks[0].payload.evidence[0].eventId).toBe(finding.eventId);
    expect(tasks[0].payload.evidence[0].classification).toBe('missed_discovery');

    // Replay after queue exists: deduplicated as already-active (still 1 task)
    const replayRun = enqueueCliCuratorRuns({
      brainDir,
      discoverTargets: () => targets,
      revisionForTarget: () => 'rev-1',
    });
    expect(replayRun.queued).toHaveLength(0);
    expect(replayRun.skipped[0].reason).toBe('already-active');
    expect(listTasks(resolveQueueDir(brainDir))).toHaveLength(1);
  });
});
