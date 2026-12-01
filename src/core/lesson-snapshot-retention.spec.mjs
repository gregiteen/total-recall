import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { pruneCaches, DEFAULT_POLICIES } from './cache-prune.mjs';
import { addTask, resolveQueueDir, cancelTask, getTask } from './task-envelope.mjs';
import { LESSON_PAUSE_CANCELLATION, replayCancelledReviews } from './lessons.mjs';

const DAY = 86_400_000;
let brain, root;
beforeEach(() => {
  brain = fs.mkdtempSync(path.join(os.tmpdir(), 'lesson-windows-'));
  root = path.join(brain, 'lesson-reviews');
  fs.mkdirSync(root, { recursive: true });
});
afterEach(() => fs.rmSync(brain, { recursive: true, force: true }));

const window = (slug, ageDays) => {
  const file = path.join(root, `${slug}.jsonl`);
  fs.writeFileSync(file, '{"role":"user","content":"x"}\n');
  const t = new Date(Date.now() - ageDays * DAY);
  fs.utimesSync(file, t, t);
  return file;
};
const queue = slug => addTask({ slug, intent: 'review', kind: 'memory', executor: 'lesson-review', category: 'lesson-review',
  payload: { sessionPath: path.join(root, `${slug}.jsonl`) } }, resolveQueueDir(brain));
const policy = DEFAULT_POLICIES.filter(p => p.id === 'lesson-review-windows');
const prune = () => pruneCaches({ brainDir: brain, policies: policy, agentDir: null }).results[0];

describe('lesson review windows', () => {
  it('removes a window whose review finished and keeps its .done marker and cursor', () => {
    window('lesson-review-aaa-1-10', 0.001);
    fs.writeFileSync(path.join(root, 'lesson-review-aaa-1-10.done'), 'x');
    fs.writeFileSync(path.join(root, 'aaa.json'), '{}');
    expect(prune().removed).toBe(1);
    expect(fs.existsSync(path.join(root, 'lesson-review-aaa-1-10.jsonl'))).toBe(false);
    expect(fs.existsSync(path.join(root, 'lesson-review-aaa-1-10.done'))).toBe(true);
    expect(fs.existsSync(path.join(root, 'aaa.json'))).toBe(true);
  });

  it('keeps a window whose task is still pending, at any age', () => {
    window('lesson-review-bbb-1-10', 30);
    queue('lesson-review-bbb-1-10');
    const result = prune();
    expect(result.removed).toBe(0);
    expect(result.retained).toBe(1);
  });

  it('removes a window whose task was cancelled', async () => {
    window('lesson-review-ccc-1-10', 0.001);
    queue('lesson-review-ccc-1-10');
    expect((await cancelTask(resolveQueueDir(brain), 'lesson-review-ccc-1-10')).success).toBe(true);
    expect(prune().removed).toBe(1);
  });

  it('replays cancelled reviews from retained evidence without resubmitting internal or completed work', async () => {
    const queueDir = resolveQueueDir(brain);
    const sessions = path.join(brain, 'sessions');
    fs.mkdirSync(sessions);
    const transcript = [{ role: 'user', content: 'First prompt' }, { role: 'assistant', content: 'First answer' },
      { role: 'user', content: 'Second prompt' }, { role: 'assistant', content: 'Second answer' }];
    const save = (name, entries) => fs.writeFileSync(path.join(sessions, `${name}.jsonl`), entries.map(row => JSON.stringify(row)).join('\n'));
    const add = async (key, fromTurn, toTurn, reason = LESSON_PAUSE_CANCELLATION) => {
      const slug = `lesson-review-${key}-${fromTurn}-${toTurn}`;
      addTask({ slug, intent: 'review', executor: 'lesson-review', payload: {
        sessionPath: path.join(root, `${slug}.jsonl`), fromTurn, toTurn,
      } }, queueDir);
      await cancelTask(queueDir, slug, { reason });
      return slug;
    };
    const retained = await add('aaaaaaaaaaaa', 1, 1);
    window(retained, 15);
    const rebuilt = await add('bbbbbbbbbbbb', 2, 2);
    save('bbbbbbbbbbbb', transcript);
    const completed = await add('bbbbbbbbbbbb', 1, 1);
    fs.writeFileSync(path.join(root, `${completed}.done`), 'done');
    await add('cccccccccccc', 2, 2);
    save('cccccccccccc', [{ internal: true }, ...transcript]);
    await add('dddddddddddd', 1, 1);
    await add('eeeeeeeeeeee', 1, 1, 'Operator stopped this review');

    expect(prune().retained).toBe(1);
    expect(await replayCancelledReviews(brain)).toMatchObject({
      counts: { total: 6, snapshot: 1, session: 1, completed: 1, internal: 1, missing: 1, manual: 1 }, replayed: [],
    });
    expect(getTask(queueDir, rebuilt).status).toBe('cancelled');
    expect(await replayCancelledReviews(brain, { apply: true, limit: 1 })).toMatchObject({ replayed: [retained], failed: [] });
    expect(await replayCancelledReviews(brain, { apply: true })).toMatchObject({ replayed: [rebuilt], failed: [] });
    expect(getTask(queueDir, rebuilt)).toMatchObject({ status: 'pending', cancellation_reason: LESSON_PAUSE_CANCELLATION,
      replay_source: 'session', retry_count: 0 });
    const recovered = fs.readFileSync(path.join(root, `${rebuilt}.jsonl`), 'utf8');
    expect(recovered).toContain('Second answer');
    expect(recovered).not.toContain('First prompt');
    expect(await replayCancelledReviews(brain, { apply: true })).toMatchObject({ replayed: [], failed: [] });
  });

  it('removes a window with no task only after a week', () => {
    window('lesson-review-ddd-1-10', 2);
    window('lesson-review-eee-1-10', 8);
    const result = prune();
    expect(result.removed).toBe(1);
    expect(fs.existsSync(path.join(root, 'lesson-review-ddd-1-10.jsonl'))).toBe(true);
    expect(fs.existsSync(path.join(root, 'lesson-review-eee-1-10.jsonl'))).toBe(false);
  });
});
