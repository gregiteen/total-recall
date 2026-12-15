import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { addTask, getTask, listTasks, resolveQueueDir } from './task-envelope.mjs';
import {
  LESSON_STALE_AFTER_MS, LESSON_STALE_MAX_GENERATIONS, isStaleLessonTask, isLessonReviewWork,
  staleLessonTasks, taskAgeMs, archivalEntry, auditBatchFor, auditBatchSlug,
  sweepStaleLessonReviews, formatSweepResult, currentCheckoutRevision,
} from './lesson-staleness.mjs';

const iso = ms => new Date(ms).toISOString();
const bound = () => ({ workspace: '/repo', revision: 'abc1234', reason: 'read' });

/** An in-memory review task, for the pure predicates. */
function reviewTask(slug, { createdAt, status = 'pending', payload = {} } = {}) {
  return {
    slug, status, executor: 'lesson-review', category: 'lesson-review', kind: 'memory', priority: 65,
    created_at: iso(createdAt), payload: { sessionPath: `/tmp/${slug}.jsonl`, fromTurn: 1, toTurn: 4, ...payload },
    intent: `Review ${slug}`, body: `Review ${slug}`,
  };
}

/**
 * A queued review task backdated to `createdAt`. addTask always stamps the real
 * clock, so the age has to be written into the envelope afterwards; the queue
 * file is the authority the sweep reads.
 */
function seedReviewTask(brain, slug, { createdAt, status = 'pending', payload = {}, executor = 'lesson-review', category, lastError, retryCount } = {}) {
  const queueDir = resolveQueueDir(brain);
  const task = addTask({
    slug, intent: `Review ${slug}`, body: `Review ${slug}`,
    kind: executor === 'lesson-review' ? 'memory' : 'maintenance',
    executor, category: category || executor, priority: 65, status,
    payload: { sessionPath: `/tmp/${slug}.jsonl`, fromTurn: 1, toTurn: 4, ...payload },
  }, queueDir);
  let raw = fs.readFileSync(task._filepath, 'utf8');
  if (createdAt) {
    raw = raw.replace(/created_at: .*/g, `created_at: '${iso(createdAt)}'`)
      .replace(/updated_at: .*/g, `updated_at: '${iso(createdAt)}'`);
  }
  // Why a task never ran is a top-level field written by whichever scheduler failed
  // it, so addTask does not stamp it and the seed has to.
  if (lastError) {
    raw = raw.replace(/^slug: .*$/m, match => `${match}\nlast_error: '${String(lastError).replace(/'/g, "''")}'\nretry_count: ${retryCount ?? 0}`);
  }
  fs.writeFileSync(task._filepath, raw);
  return getTask(queueDir, slug);
}

describe('lesson staleness', () => {
  let brain;
  let now;
  beforeEach(() => {
    brain = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-lesson-stale-'));
    fs.mkdirSync(resolveQueueDir(brain), { recursive: true });
    now = Date.parse('2026-12-08T01:00:00.000Z');
  });
  afterEach(() => { fs.rmSync(brain, { recursive: true, force: true }); });

  it('measures age from the moment the work entered the queue', () => {
    expect(taskAgeMs(reviewTask('a', { createdAt: now - 10 * 60_000 }), now)).toBe(10 * 60_000);
    expect(taskAgeMs({ slug: 'b' }, now)).toBeNull();
  });

  it('leaves work inside the window untouched', () => {
    const fresh = reviewTask('lesson-review-aaaaaaaaaaaa-1-4', { createdAt: now - LESSON_STALE_AFTER_MS + 1000 });
    expect(isStaleLessonTask(fresh, { now })).toBe(false);
    expect(staleLessonTasks([fresh], { now })).toEqual([]);
  });

  it('treats work past the window as stale and orders the oldest first', () => {
    const older = reviewTask('lesson-review-bbbbbbbbbbbb-1-4', { createdAt: now - 3 * 60 * 60_000 });
    const newer = reviewTask('lesson-review-cccccccccccc-1-4', { createdAt: now - 31 * 60_000 });
    const fresh = reviewTask('lesson-review-dddddddddddd-1-4', { createdAt: now - 60_000 });
    expect(staleLessonTasks([fresh, newer, older], { now }).map(task => task.slug)).toEqual([older.slug, newer.slug]);
  });

  it('never kills work that is genuinely running, and never selects work that is not a review', () => {
    const running = { ...reviewTask('lesson-review-eeeeeeeeeeee-1-4', { createdAt: now - 10 * 60 * 60_000 }), status: 'in-progress', execution_job: 'request-1' };
    const curator = { ...reviewTask('cli-curator-thing', { createdAt: now - 10 * 60 * 60_000 }), executor: 'cli-curator', slug: 'cli-curator-thing' };
    expect(isStaleLessonTask(running, { now })).toBe(false);
    expect(isStaleLessonTask(curator, { now })).toBe(false);
  });

  it('never archives an audit as stale review work', () => {
    // The archive owes audits. Treating an audit as review work archived the audits
    // themselves and then queued audits of those audits.
    const audit = {
      slug: 'lesson-audit-batch-abc123abc123', executor: 'lesson-audit', category: 'lesson-audit',
      status: 'pending', created_at: iso(now - 10 * 60 * 60_000), payload: { audit: true },
    };
    expect(isLessonReviewWork(audit)).toBe(false);
    expect(isStaleLessonTask(audit, { now })).toBe(false);
  });

  it('archives stale work with its reason and returns expired summary without auto-queuing lesson-audit-batch files', async () => {
    const slug = 'lesson-review-ffffffffffff-1-4';
    seedReviewTask(brain, slug, { createdAt: now - 45 * 60_000 });

    const result = await sweepStaleLessonReviews(brain, { now, apply: true, revisionFor: bound });

    expect(result.considered).toBe(1);
    expect(result.archived).toEqual([{ slug, ageMs: 45 * 60_000, generation: 0 }]);
    expect(result.expired).toHaveLength(1);
    expect(result.expired[0].slug).toBe(slug);
    expect(result.expired[0].sessionPath).toBe(`/tmp/${slug}.jsonl`);
    expect(result.failures).toEqual([]);

    const queueDir = resolveQueueDir(brain);
    const archived = getTask(queueDir, slug);
    expect(archived.status).toBe('cancelled');
    expect(archived.cancellation_reason).toContain('30-minute limit');

    // No unexpiring lesson-audit-batch-* queue file is ever written to scheduler/queue/.
    expect(result.audits).toEqual([]);
    expect(getTask(queueDir, auditBatchSlug([slug]))).toBeNull();
    expect(listTasks(queueDir, { status: 'pending' })).toEqual([]);
    expect(fs.readdirSync(queueDir).filter(file => file.startsWith('lesson-audit-batch-'))).toEqual([]);

    // The repository-bound audit batch summary is returned in-memory for immediate live-agent audit.
    expect(result.auditBatches.map(item => item.slug)).toEqual([auditBatchSlug([slug])]);
    expect(result.auditBatches[0].items).toEqual([slug]);
    expect(result.auditBatches[0].entries[0].sessionPath).toBe(`/tmp/${slug}.jsonl`);
    expect(result.auditBatches[0].revision).toBe('abc1234');
    expect(result.auditBatches[0].workspace).toBe('/repo');
  });

  it('partitions archived work by its actual repository and preserves unresolved owner evidence without queuing audit files', async () => {
    const a = 'lesson-fix-owner-a', b = 'lesson-fix-owner-b', c = 'lesson-fix-owner-unknown';
    for (const [slug,cwd] of [[a,'/repo/a'],[b,'/repo/b'],[c,'/repo/missing']]) seedReviewTask(brain, slug, { createdAt: now - 45 * 60_000, executor:'lesson-fix', payload:{cwd,problem:slug} });
    const revisionFor = ([task]) => task.payload.cwd.endsWith('missing') ? {workspace:null,revision:null,reason:'missing'} : {workspace:task.payload.cwd,revision:'abc1234',reason:'read'};
    const result = await sweepStaleLessonReviews(brain,{now,apply:true,revisionFor});
    expect(result.audits).toEqual([]);
    expect(result.auditBatches.map(item => item.workspace).sort()).toEqual(['/repo/a','/repo/b']);
    expect(result.auditBatches.every(item => item.items.length === 1)).toBe(true);
    expect(result.unbound).toEqual([{slug:c,reason:'missing'}]);
    const queueDir = resolveQueueDir(brain);
    expect(getTask(queueDir,c).status).toBe('cancelled');
    expect(listTasks(queueDir, { status: 'pending' })).toEqual([]);
    expect(fs.readdirSync(queueDir).filter(file => file.startsWith('lesson-audit-batch-'))).toEqual([]);
  });

  it('recovers queue-hygiene archives for live audit and cancels legacy synthetic and pre-existing audit batches', async () => {
    const slug = 'lesson-review-hygiene-1';
    seedReviewTask(brain, slug, { createdAt: now - 60 * 60_000, payload: {cwd:'/repo'} });
    const queueDir = resolveQueueDir(brain);
    const {cancelTask} = await import('./task-envelope.mjs');
    expect((await cancelTask(queueDir,slug,{expectedStatus:'pending',reason:'Queue hygiene: expired'})).success).toBe(true);
    addTask({slug:'lesson-review-batch-legacy',intent:'Legacy batch',kind:'maintenance',executor:'lesson-review',category:'lesson-review-batch',payload:{batched:true,archivedSlugs:[slug]}},queueDir);
    addTask({slug:'lesson-audit-batch-stale123456',intent:'Old auto-queued batch',kind:'maintenance',executor:'lesson-audit',category:'lesson-audit',payload:{audit:true}},queueDir);
    const result = await sweepStaleLessonReviews(brain,{now,apply:true,revisionFor:bound});
    expect(result.audits).toEqual([]);
    expect(result.auditBatches).toHaveLength(1);
    expect(result.auditBatches[0].items).toEqual([slug]);
    expect(result.superseded).toContain('lesson-review-batch-legacy');
    expect(result.superseded).toContain('lesson-audit-batch-stale123456');
    expect(getTask(queueDir,'lesson-review-batch-legacy').status).toBe('cancelled');
    expect(getTask(queueDir,'lesson-audit-batch-stale123456').status).toBe('cancelled');
    expect(listTasks(queueDir, { status: 'pending' })).toEqual([]);
  });

  it('previews without changing anything', async () => {
    const slug = 'lesson-review-111111111111-1-4';
    seedReviewTask(brain, slug, { createdAt: now - 45 * 60_000 });
    const preview = await sweepStaleLessonReviews(brain, { now });
    expect(preview.considered).toBe(1);
    expect(preview.archived).toEqual([]);
    expect(preview.expired).toEqual([]);
    expect(preview.audits).toEqual([]);
    expect(preview.auditBatches).toEqual([]);
    expect(getTask(resolveQueueDir(brain), slug).status).toBe('pending');
  });

  it('is idempotent: a second sweep archives nothing new and queues no audit files', async () => {
    const slug = 'lesson-review-222222222222-1-4';
    seedReviewTask(brain, slug, { createdAt: now - 45 * 60_000 });
    const first = await sweepStaleLessonReviews(brain, { now, apply: true, revisionFor: bound });
    const second = await sweepStaleLessonReviews(brain, { now: now + 60_000, apply: true, revisionFor: bound });
    expect(first.archived).toHaveLength(1);
    expect(first.audits).toEqual([]);
    // Nothing new is stale, and no audit batch file is ever queued.
    expect(second.archived).toEqual([]);
    expect(second.expired).toEqual([]);
    expect(second.audits).toEqual([]);
    expect(second.superseded).toEqual([]);
    // The archive still owes its live audit, which is why it is still considered.
    expect(second.considered).toBe(1);
    expect(second.auditBatches.map(item => item.slug)).toEqual([auditBatchSlug([slug])]);
    expect(listTasks(resolveQueueDir(brain), { status: 'pending' })).toEqual([]);
  });

  it('stops at the generation limit and reports the chain as exhausted', async () => {
    const slug = 'lesson-review-333333333333-1-4';
    seedReviewTask(brain, slug, { createdAt: now - 90 * 60_000, payload: { audit_generation: LESSON_STALE_MAX_GENERATIONS } });

    const result = await sweepStaleLessonReviews(brain, { now, apply: true, revisionFor: bound });

    // A chain that reaches the audit limit stays archived and is reported as exhausted.
    expect(result.exhausted.map(item => item.slug)).toEqual([slug]);
    expect(result.superseded).toEqual([]);
    const queueDir = resolveQueueDir(brain);
    const archived = getTask(queueDir, slug);
    expect(archived.status).toBe('cancelled');
    expect(archived.cancellation_reason).toContain('audit limit is reached');
    // An exhausted chain owes no further audit, so nothing new is queued for it.
    expect(result.audits).toEqual([]);
    expect(listTasks(queueDir, { status: 'pending' })).toEqual([]);
  });

  it('carries the audit generation forward so a chain can be counted', () => {
    const task = reviewTask('lesson-review-444444444444-1-4', { createdAt: now - 60 * 60_000, payload: { audit_generation: 1 } });
    const batch = auditBatchFor([task], { ...bound(), now, generation: 2 });
    expect(batch.slug).toBe(auditBatchSlug([task.slug]));
    expect(batch.payload.audit_generation).toBe(2);
    expect(batch.payload.bound_revision).toBe('abc1234');
    expect(batch.payload.audit_batch.map(item => item.slug)).toEqual([task.slug]);
  });

  it('carries why the item never ran into the audit evidence', () => {
    const failed = {
      ...reviewTask('lesson-review-aaaaaaaaaaab-1-4', { createdAt: now - 60 * 60_000 }),
      status: 'failed', last_error: 'Lessons needs an explicit Metaharness model', retry_count: 2,
    };
    const entry = archivalEntry(failed, now);
    expect(entry.archived_status).toBe('failed');
    expect(entry.last_error).toBe('Lessons needs an explicit Metaharness model');
    expect(entry.retry_count).toBe(2);
  });

  it('respects a caller-set window and a sweep limit', async () => {
    const a = 'lesson-review-888888888888-1-4';
    const b = 'lesson-review-999999999999-1-4';
    seedReviewTask(brain, a, { createdAt: now - 20 * 60_000 });
    seedReviewTask(brain, b, { createdAt: now - 20 * 60_000 });
    const wide = await sweepStaleLessonReviews(brain, { now, apply: true, maxAgeMs: 10 * 60_000, limit: 1, revisionFor: bound });
    expect(wide.archived).toHaveLength(1);
    // A 60-minute window leaves the 20-minute-old item alone; only the archive's debt remains.
    const narrow = await sweepStaleLessonReviews(brain, { now, apply: true, maxAgeMs: 60 * 60_000 });
    expect(narrow.archived).toEqual([]);
    expect(narrow.considered).toBe(1);
  });

  it('reads a real revision from a checkout and refuses to invent one elsewhere', () => {
    const checkout = currentCheckoutRevision(process.cwd());
    expect(checkout.revision).toMatch(/^[a-f0-9]{7,64}$/);
    expect(checkout.reason).toBe('read');
    const missing = currentCheckoutRevision(path.join(os.tmpdir(), 'tr-not-a-checkout-ever'));
    expect(missing).toEqual({ revision: null, reason: 'not-a-checkout' });
    expect(currentCheckoutRevision('relative/path')).toEqual({ revision: null, reason: 'no-workspace' });
  });

  it('archives a failed item and returns its failure evidence without auto-queuing an audit file', async () => {
    const slug = 'lesson-review-777777777777-1-4';
    seedReviewTask(brain, slug, {
      createdAt: now - 5 * 60 * 60_000, status: 'failed',
      retryCount: 3, lastError: 'Lessons needs an explicit Metaharness model approved',
    });

    const result = await sweepStaleLessonReviews(brain, { now, apply: true, revisionFor: bound });

    expect(result.archived.map(item => item.slug)).toEqual([slug]);
    expect(result.audits).toEqual([]);
    const queueDir = resolveQueueDir(brain);
    expect(getTask(queueDir, slug).status).toBe('cancelled');
    expect(getTask(queueDir, slug).cancellation_reason).toContain('was failed');
    // No unexpiring audit file is written; the failure evidence is returned in the expired summary and audit batch.
    expect(getTask(queueDir, auditBatchSlug([slug]))).toBeNull();
    expect(result.expired[0].last_error).toContain('explicit Metaharness model');
    expect(result.auditBatches[0].entries[0].last_error).toContain('explicit Metaharness model');
  });

  it('describes the sweep in one line for the daemon log', () => {
    expect(formatSweepResult({ considered: 0, windowMs: LESSON_STALE_AFTER_MS })).toBe('Lesson staleness sweep: no stale review work');
    expect(formatSweepResult({ considered: 3, windowMs: LESSON_STALE_AFTER_MS, archived: [1, 2], auditBatches: [1, 2], audits: [], superseded: [], exhausted: [], failures: [] }))
      .toBe('Lesson staleness sweep: 3 stale item(s) in the 30-minute window, 2 archived, 2 audit batch(es) ready for live audit');
  });
});
