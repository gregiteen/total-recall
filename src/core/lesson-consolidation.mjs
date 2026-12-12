import fs from 'node:fs';
import path from 'node:path';
import { atomicWrite } from './vault.mjs';
import { listTasks, getTask, addTask, cancelTask, resolveQueueDir, supportsPendingTaskCancellation } from './task-envelope.mjs';
import { readLessonEntries, countLessonTurns } from './lesson-sessions.mjs';
import { isInternalTranscript } from './internal-sessions.mjs';
import { observeDaemon } from './startup-health.mjs';

/** Plan only intact, contiguous, unclaimed review windows. Never invent transcript evidence. */
export function planLessonConsolidation(brainDir, { maxTurns = 20, maxBytes = 8 * 1024 * 1024 } = {}) {
  if (!Number.isSafeInteger(maxTurns) || maxTurns < 2 || !Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new Error('Invalid consolidation bounds');
  const queueDir = resolveQueueDir(brainDir);
  const root = path.join(brainDir, 'lesson-reviews');
  const groups = new Map();
  const all = listTasks(queueDir, { status: 'all' });
  const known = new Set(all.map(task => task.slug));
  const skipped = [];
  for (const task of all) {
    if (task.status !== 'pending' || task.executor !== 'lesson-review') continue;
    const p = task.payload || {};
    const match = /^lesson-review-([a-f0-9]{12})-(\d+)-(\d+)$/.exec(task.slug);
    const expected = path.join(root, `${task.slug}.jsonl`);
    if (!match || Number(match[2]) !== p.fromTurn || Number(match[3]) !== p.toTurn || !p.sessionId || p.sessionPath !== expected || task.execution_job || task.retry_at || p.sourceSlugs || fs.existsSync(path.join(root, `${task.slug}.done`))) {
      skipped.push({ slug: task.slug, reason: 'not-an-unclaimed-original-window' }); continue;
    }
    try {
      const stat = fs.lstatSync(expected);
      if (!stat.isFile()) throw new Error('Not a regular snapshot');
      const entries = readLessonEntries(expected);
      if (countLessonTurns(entries) !== p.toTurn - p.fromTurn + 1 || isInternalTranscript(entries)) throw new Error('Invalid or internal snapshot');
      const key = JSON.stringify([match[1], p.sessionId, p.hold === true]);
      const items = groups.get(key) || [];
      items.push({ task, bytes: stat.size, key: match[1] }); groups.set(key, items);
    } catch (error) { skipped.push({ slug: task.slug, reason: error.message }); }
  }
  const batches = [];
  function flush(items) {
    if (items.length < 2) return;
    const first = items[0].task, last = items.at(-1).task;
    const slug = `lesson-review-${items[0].key}-${first.payload.fromTurn}-${last.payload.toTurn}`;
    const snapshot = path.join(root, `${slug}.jsonl`);
    if (known.has(slug) || fs.existsSync(snapshot) || fs.existsSync(path.join(root, `${slug}.done`))) {
      skipped.push({ slug, reason: 'replacement-already-exists' }); return;
    }
    batches.push({ slug, snapshot, sourceSlugs: items.map(item => item.task.slug), sessionId: first.payload.sessionId,
      fromTurn: first.payload.fromTurn, toTurn: last.payload.toTurn, hold: first.payload.hold === true,
      priority: Math.max(...items.map(item => item.task.priority || 0)), bytes: items.reduce((sum, item) => sum + item.bytes, 0) });
  }
  for (const items of groups.values()) {
    items.sort((a,b) => a.task.payload.fromTurn - b.task.payload.fromTurn);
    // Overlaps cannot be safely merged: keep every original for manual disposition.
    if (items.some((item,i) => i && item.task.payload.fromTurn <= items[i-1].task.payload.toTurn)) {
      skipped.push({ slug: items[0].task.slug, reason: 'overlapping-ranges' }); continue;
    }
    let part = [], bytes = 0;
    for (const item of items) {
      if (part.length && (item.task.payload.fromTurn !== part.at(-1).task.payload.toTurn + 1 ||
          item.task.payload.toTurn - part[0].task.payload.fromTurn + 1 > maxTurns || bytes + item.bytes > maxBytes)) {
        flush(part); part = []; bytes = 0;
      }
      part.push(item); bytes += item.bytes;
    }
    flush(part);
  }
  return { batches, skipped, originals: batches.reduce((n,b) => n + b.sourceSlugs.length, 0), replacements: batches.length };
}

/** Explicit maintenance only. Persist and verify replacement evidence before cancelling originals. */
export async function consolidateLessonReviews(brainDir, { apply = false, globalBrain = brainDir, ...bounds } = {}) {
  const plan = planLessonConsolidation(brainDir, bounds);
  if (!apply) return { ...plan, applied: false };
  const queueDir = resolveQueueDir(brainDir);
  if (![globalBrain, brainDir].every(dir => ['not-started', 'stopped'].includes(observeDaemon(dir).status))) throw new Error('Stop the global and project lesson schedulers before consolidation');
  if (!supportsPendingTaskCancellation(queueDir)) throw new Error('Pending-only cancellation unavailable');
  const results = [];
  for (const batch of plan.batches) {
    const originals = batch.sourceSlugs.map(slug => getTask(queueDir, slug));
    if (originals.some(task => !task || task.status !== 'pending' || task.execution_job || task.retry_at)) {
      results.push({ slug: batch.slug, cancelled: [], error: 'Original task changed' }); continue;
    }
    if (fs.existsSync(batch.snapshot) || getTask(queueDir, batch.slug)) {
      results.push({ slug: batch.slug, cancelled: [], error: 'Replacement exists' }); continue;
    }
    // Preserve exact raw JSONL evidence rather than reserializing normalized records.
    const contents = originals.map(task => fs.readFileSync(task.payload.sessionPath, 'utf8').trimEnd()).join('\n') + '\n';
    atomicWrite(batch.snapshot, contents);
    if (countLessonTurns(readLessonEntries(batch.snapshot)) !== batch.toTurn - batch.fromTurn + 1) {
      results.push({ slug: batch.slug, cancelled: [], error: 'Replacement evidence count mismatch' }); continue;
    }
    addTask({ slug: batch.slug, intent: `Review session ${batch.sessionId}, turns ${batch.fromTurn}–${batch.toTurn}`,
      kind: 'memory', executor: 'lesson-review', category: 'lesson-review', priority: batch.priority,
      origin: { agent: 'lesson-consolidation', session_id: batch.sessionId },
      payload: { sessionPath: batch.snapshot, fromTurn: batch.fromTurn, toTurn: batch.toTurn, hold: batch.hold,
        sessionId: batch.sessionId, sourceSlugs: batch.sourceSlugs } }, queueDir);
    const saved = getTask(queueDir, batch.slug);
    if (!saved || saved.status !== 'pending' || saved.payload.sessionPath !== batch.snapshot) throw new Error('Replacement not verified');
    const cancelled = [], failures = [];
    for (const task of originals) {
      const result = await cancelTask(queueDir, task.slug, { expectedStatus: 'pending', reason: `Superseded by consolidated lesson review ${batch.slug}` });
      if (result.success) cancelled.push(task.slug); else failures.push({ slug: task.slug, error: result.error });
    }
    results.push({ slug: batch.slug, cancelled, failures });
  }
  return { ...plan, applied: true, results };
}
