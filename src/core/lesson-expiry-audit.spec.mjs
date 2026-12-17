import { describe, it, expect, vi, beforeEach, afterEach, onTestFinished } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  DEFAULT_LESSON_QUEUE_MAX_AGE_HOURS,
  LESSON_STALE_EXPIRY_REASON,
  expireStaleLessonReviews,
  isExpiredLessonReview,
  lessonSnapshotGuard,
  resolveLessonQueueMaxAgeMs,
} from './lessons.mjs';
import {
  checkLessonAuditCapacity,
  expireStaleLessonQueues,
  listLessonAuditCandidates,
} from './lesson-scheduling.mjs';
import {
  auditLessonItemAgainstHead,
  inspectRepositoryHead,
  runCapacityGatedLessonAudit,
} from './lesson-placement.mjs';
import { addTask, getTask, resolveQueueDir } from './task-envelope.mjs';

let tmpRoot;

beforeEach(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-lesson-expiry-audit-'));
});

afterEach(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

function writeJson(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(data, null, 2) + '\n');
}

function makeGitRepo(dir, files = { 'src/example.mjs': 'export const ok = true;\n' }, message = 'fix: resolve lesson issue') {
  fs.mkdirSync(dir, { recursive: true });
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
  const git = args => execFileSync('git', ['-C', dir, ...args], {
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  }).trim();
  git(['init', '-b', 'main']);
  git(['add', '.']);
  git(['commit', '-m', message]);
  return git(['rev-parse', 'HEAD']);
}

function seedLessonTask(brainDir, slug, {
  executor = 'lesson-review',
  category = executor,
  status = 'pending',
  createdAt,
  payload = {},
  intent = `Task ${slug}`,
} = {}) {
  const queueDir = resolveQueueDir(brainDir);
  const task = addTask({
    slug,
    intent,
    kind: executor === 'lesson-review' ? 'memory' : 'maintenance',
    executor,
    category,
    priority: 40,
    status,
    payload,
  }, queueDir);
  if (createdAt) {
    const raw = fs.readFileSync(task._filepath, 'utf8')
      .replace(/created_at: .*/g, `created_at: '${createdAt}'`)
      .replace(/updated_at: .*/g, `updated_at: '${createdAt}'`);
    fs.writeFileSync(task._filepath, raw);
  }
  return getTask(queueDir, slug);
}

describe('stale lesson-review expiry across global and project queues', () => {
  it('expires stale pending lesson reviews in both global and project brains using lessonQueueMaxAgeHours', async () => {
    const globalBrain = path.join(tmpRoot, 'global-brain');
    const projectBrain = path.join(tmpRoot, 'project-repo', '.agent', 'skills', 'total-recall');
    fs.mkdirSync(globalBrain, { recursive: true });
    fs.mkdirSync(projectBrain, { recursive: true });

    // Global config defaults to 1 hour; project inherits it when unset.
    expect(resolveLessonQueueMaxAgeMs(globalBrain)).toBe(DEFAULT_LESSON_QUEUE_MAX_AGE_HOURS * 3_600_000);
    writeJson(path.join(globalBrain, 'config', 'lessons.json'), { lessonQueueMaxAgeHours: 1 });
    writeJson(path.join(globalBrain, 'config', 'project-registry.json'), [
      { name: 'project-repo', brainDir: projectBrain },
    ]);
    writeJson(path.join(globalBrain, 'config', 'brain-toggles.json'), {});

    const now = Date.parse('2026-12-06T20:00:00.000Z');
    const twoHoursAgo = new Date(now - 2 * 3_600_000).toISOString();
    const tenMinutesAgo = new Date(now - 10 * 60_000).toISOString();

    seedLessonTask(globalBrain, 'lesson-review-aaaa11112222-1-2', { createdAt: twoHoursAgo });
    seedLessonTask(globalBrain, 'lesson-review-aaaa11112222-3-4', { createdAt: tenMinutesAgo });
    seedLessonTask(globalBrain, 'lesson-review-aaaa11112222-5-6', { createdAt: twoHoursAgo, status: 'in-progress' });
    seedLessonTask(projectBrain, 'lesson-review-bbbb11112222-1-2', { createdAt: twoHoursAgo });
    seedLessonTask(projectBrain, 'lesson-review-bbbb11112222-3-4', { createdAt: tenMinutesAgo });

    const summary = await expireStaleLessonQueues(globalBrain, { now });
    expect(summary.totalExpired).toBe(2);
    expect(summary.global.expired).toEqual(['lesson-review-aaaa11112222-1-2']);
    expect(summary.projects).toHaveLength(1);
    expect(summary.projects[0].expired).toEqual(['lesson-review-bbbb11112222-1-2']);

    const expiredGlobal = getTask(resolveQueueDir(globalBrain), 'lesson-review-aaaa11112222-1-2');
    const freshGlobal = getTask(resolveQueueDir(globalBrain), 'lesson-review-aaaa11112222-3-4');
    const runningGlobal = getTask(resolveQueueDir(globalBrain), 'lesson-review-aaaa11112222-5-6');
    const expiredProject = getTask(resolveQueueDir(projectBrain), 'lesson-review-bbbb11112222-1-2');
    const freshProject = getTask(resolveQueueDir(projectBrain), 'lesson-review-bbbb11112222-3-4');

    expect(isExpiredLessonReview(expiredGlobal)).toBe(true);
    expect(expiredGlobal.cancellation_reason).toContain(LESSON_STALE_EXPIRY_REASON);
    expect(expiredGlobal.expired_at).toBe('2026-12-06T20:00:00.000Z');
    expect(freshGlobal.status).toBe('pending');
    expect(runningGlobal.status).toBe('in-progress');
    expect(isExpiredLessonReview(expiredProject)).toBe(true);
    expect(freshProject.status).toBe('pending');

    // Snapshot guard retains snapshots for expired-but-unaudited reviews so HEAD audit can inspect them.
    const guard = lessonSnapshotGuard(globalBrain, { now: () => now });
    expect(guard({ abs: path.join(globalBrain, 'lesson-reviews', 'lesson-review-aaaa11112222-1-2.jsonl'), mtime: now })).toBe(false);
  });

  it('honors per-brain lessonQueueMaxAgeHours overrides and rejects invalid values', async () => {
    const brainDir = path.join(tmpRoot, 'override-brain');
    writeJson(path.join(brainDir, 'config', 'lessons.json'), { lessonQueueMaxAgeHours: 0.5 });
    const now = Date.parse('2026-12-06T20:00:00.000Z');
    seedLessonTask(brainDir, 'lesson-review-cccc11112222-1-2', { createdAt: new Date(now - 40 * 60_000).toISOString() });

    const res = await expireStaleLessonReviews(brainDir, { now });
    expect(res.maxAgeHours).toBe(0.5);
    expect(res.expired).toEqual(['lesson-review-cccc11112222-1-2']);

    expect(() => resolveLessonQueueMaxAgeMs(brainDir, { maxAgeHours: 0 })).toThrow(/positive number/);
  });
});

describe('capacity-gated audit deferral', () => {
  it('defers when Metaharness reports host saturation, hold verdict, or priority work', async () => {
    const discover = () => [{ id: 'meta-harness', valid: true }];

    const held = await checkLessonAuditCapacity({
      discover,
      run: async () => ({
        ok: true,
        stdout: JSON.stringify({
          ok: true,
          verdict: 'hold',
          saturated: true,
          loadPerCore: 1.42,
          runningManagedJobs: 4,
          reasons: ['load-per-core-limit', 'managed-job-limit'],
          limits: { maxLoadPerCore: 0.85, maxManagedJobs: 4 },
        }),
      }),
    });
    expect(held.admitted).toBe(false);
    expect(held.deferred).toBe(true);
    expect(held.reason).toContain('hold');

    const missionBusy = await checkLessonAuditCapacity({
      discover,
      run: async () => ({
        ok: true,
        stdout: JSON.stringify({
          ok: true,
          verdict: 'admit',
          saturated: false,
          activePriority: 'mission',
          loadPerCore: 0.2,
          runningManagedJobs: 1,
          limits: { maxLoadPerCore: 0.85, maxManagedJobs: 4 },
        }),
      }),
    });
    expect(missionBusy.admitted).toBe(false);
    expect(missionBusy.deferred).toBe(true);

    const admitted = await checkLessonAuditCapacity({
      discover,
      run: async () => ({
        ok: true,
        stdout: JSON.stringify({
          ok: true,
          verdict: 'admit',
          saturated: false,
          loadPerCore: 0.3,
          runningManagedJobs: 1,
          limits: { maxLoadPerCore: 0.85, maxManagedJobs: 4 },
        }),
      }),
    });
    expect(admitted.admitted).toBe(true);
    expect(admitted.deferred).toBe(false);
  });

  it('defers runCapacityGatedLessonAudit without calling runtime or modifying tasks when held', async () => {
    const globalBrain = path.join(tmpRoot, 'cap-brain');
    const repoDir = path.join(tmpRoot, 'cap-repo');
    makeGitRepo(repoDir);
    seedLessonTask(globalBrain, 'lesson-fix-111122223333', {
      executor: 'lesson-fix',
      payload: { problem: 'Broken check', evidence: 'failed in test', cwd: repoDir },
    });

    const resolveRuntime = vi.fn();
    const callRuntime = vi.fn();
    const audit = await runCapacityGatedLessonAudit({
      globalBrain,
      scopes: [],
      checkCapacity: async () => ({ admitted: false, deferred: true, reason: 'Host capacity verdict is hold', capacity: { verdict: 'hold' } }),
      resolveRuntime,
      callRuntime,
    });

    expect(audit.deferred).toBe(true);
    expect(audit.checked).toBe(0);
    expect(resolveRuntime).not.toHaveBeenCalled();
    expect(callRuntime).not.toHaveBeenCalled();
    expect(getTask(resolveQueueDir(globalBrain), 'lesson-fix-111122223333').status).toBe('pending');
  });
});

describe('HEAD-code verification via resolveLessonRuntime', () => {
  it('archives already-fixed and superseded items with commit evidence and keeps still-valid items live', async () => {
    const globalBrain = path.join(tmpRoot, 'audit-brain');
    // HEAD verification intentionally excludes temporary worktrees. Use a private
    // fixture under the checkout, not the OS temporary directory.
    const repoDir = fs.mkdtempSync(path.join(process.cwd(), '.tr-lesson-audit-test-'));
    onTestFinished(() => fs.rmSync(repoDir, { recursive: true, force: true }));
    const headCommit = makeGitRepo(repoDir, {
      'src/core/feature.mjs': 'export function fixed() { return "patched"; }\n',
    }, 'fix: patch feature regression');

    const head = inspectRepositoryHead(repoDir);
    expect(head.commit).toBe(headCommit);

    // 1) Already-fixed lesson-fix task
    seedLessonTask(globalBrain, 'lesson-fix-fixed001', {
      executor: 'lesson-fix',
      payload: { problem: 'src/core/feature.mjs returned wrong value', evidence: 'observed old bug', cwd: repoDir },
    });
    // 2) Still-valid lesson-fix task
    seedLessonTask(globalBrain, 'lesson-fix-live0002', {
      executor: 'lesson-fix',
      payload: { problem: 'Missing validation in src/core/feature.mjs', evidence: 'null input crashes', cwd: repoDir },
    });
    // 3) Expired lesson-review that is superseded at HEAD
    const reviewsDir = path.join(globalBrain, 'lesson-reviews');
    fs.mkdirSync(reviewsDir, { recursive: true });
    const supersededSnap = path.join(reviewsDir, 'lesson-review-dddd11112222-1-2.jsonl');
    fs.writeFileSync(supersededSnap, JSON.stringify({ role: 'user', content: 'Fix src/core/feature.mjs', cwd: repoDir }) + '\n');
    const oldTime = '2026-12-06T10:00:00.000Z';
    seedLessonTask(globalBrain, 'lesson-review-dddd11112222-1-2', {
      executor: 'lesson-review',
      createdAt: oldTime,
      payload: { sessionPath: supersededSnap, fromTurn: 1, toTurn: 2, cwd: repoDir },
    });
    // 4) Expired lesson-review that is still valid at HEAD -> should be reopened
    const liveSnap = path.join(reviewsDir, 'lesson-review-eeee11112222-1-2.jsonl');
    fs.writeFileSync(liveSnap, JSON.stringify({ role: 'user', content: 'Still open bug in src/core/feature.mjs', cwd: repoDir }) + '\n');
    seedLessonTask(globalBrain, 'lesson-review-eeee11112222-1-2', {
      executor: 'lesson-review',
      createdAt: oldTime,
      payload: { sessionPath: liveSnap, fromTurn: 1, toTurn: 2, cwd: repoDir },
    });

    await expireStaleLessonReviews(globalBrain, { now: Date.parse('2026-12-06T20:00:00.000Z') });
    expect(listLessonAuditCandidates(globalBrain, { scopes: [], limit: 10 })).toHaveLength(4);

    const resolveRuntime = vi.fn(async cfg => ({ ...cfg, agents: [{ name: 'codex', model: 'approved-model' }] }));
    const callRuntime = vi.fn(async (prompt) => {
      const payload = JSON.parse(prompt);
      if (payload.slug === 'lesson-fix-fixed001') {
        return JSON.stringify({
          verdict: 'already-fixed',
          commit: headCommit,
          reason: 'Commit patched feature regression in src/core/feature.mjs',
          evidence: 'fixed() now returns "patched"',
        });
      }
      if (payload.slug === 'lesson-review-dddd11112222-1-2') {
        return JSON.stringify({
          verdict: 'superseded',
          commit: headCommit,
          reason: 'Feature behavior was replaced at HEAD',
          evidence: 'src/core/feature.mjs',
        });
      }
      return JSON.stringify({
        verdict: 'still-valid',
        reason: 'Validation is still missing in src/core/feature.mjs at HEAD',
        evidence: 'src/core/feature.mjs has no null check',
      });
    });

    const result = await runCapacityGatedLessonAudit({
      globalBrain,
      scopes: [],
      runtimeConfig: { agents: [{ name: 'codex', model: 'approved-model' }] },
      checkCapacity: async () => ({ admitted: true, deferred: false, reason: null, capacity: { verdict: 'admit' } }),
      resolveRuntime,
      callRuntime,
      limit: 10,
      now: () => Date.parse('2026-12-06T20:05:00.000Z'),
    });

    expect(result.deferred).toBe(false);
    expect(result.archived).toBe(1);
    expect(result.superseded).toBe(1);
    expect(result.valid).toBe(1);
    expect(result.reopened).toBe(1);
    expect(result.failed).toEqual([]);
    // Runtime resolution happens strictly via resolveLessonRuntime + callIncludedPlanRuntime.
    expect(resolveRuntime).toHaveBeenCalledTimes(1);
    expect(callRuntime).toHaveBeenCalledTimes(4);
    expect(callRuntime.mock.calls[0][2]).toMatchObject({ lessonReview: true, agents: [{ name: 'codex', model: 'approved-model' }] });

    const queueDir = resolveQueueDir(globalBrain);
    const fixedTask = getTask(queueDir, 'lesson-fix-fixed001');
    expect(fixedTask.status).toBe('cancelled');
    expect(fixedTask.audit_status).toBe('archived');
    expect(fixedTask.audit_verdict).toBe('already-fixed');
    expect(fixedTask.audit_commit).toBe(headCommit);
    expect(fixedTask.audit_head_commit).toBe(headCommit);

    const liveTask = getTask(queueDir, 'lesson-fix-live0002');
    expect(liveTask.status).toBe('pending');
    expect(liveTask.audit_status).toBe('valid');
    expect(liveTask.audit_head_commit).toBe(headCommit);

    const supersededTask = getTask(queueDir, 'lesson-review-dddd11112222-1-2');
    expect(supersededTask.status).toBe('cancelled');
    expect(supersededTask.audit_status).toBe('superseded');
    expect(supersededTask.audit_commit).toBe(headCommit);
    expect(fs.existsSync(path.join(reviewsDir, 'lesson-review-dddd11112222-1-2.done'))).toBe(true);
    expect(fs.existsSync(supersededSnap)).toBe(false);

    const reopenedTask = getTask(queueDir, 'lesson-review-eeee11112222-1-2');
    expect(reopenedTask.status).toBe('pending');
    expect(reopenedTask.audit_status).toBe('valid');
    expect(reopenedTask.audit_reopened_at).toBeTruthy();

    // Re-running expiry immediately after reopening must NOT re-expire the freshly reopened task.
    const expiryAfterReopen = await expireStaleLessonReviews(globalBrain, { now: Date.now() + 60_000 });
    expect(expiryAfterReopen.expired).not.toContain('lesson-review-eeee11112222-1-2');

    // Re-auditing the same live task at the same HEAD skips redundant reasoning.
    const repeat = await auditLessonItemAgainstHead(liveTask, {
      brainDir: globalBrain,
      queueDir,
      reason: vi.fn(),
      inspectHead: () => head,
    });
    expect(repeat.status).toBe('skipped');
    expect(repeat.reason).toBe('already-audited-at-head');
  });
});
