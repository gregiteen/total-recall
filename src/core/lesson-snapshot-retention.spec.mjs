import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { pruneCaches, DEFAULT_POLICIES } from './cache-prune.mjs';
import { addTask, resolveQueueDir, cancelTask } from './task-envelope.mjs';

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

  it('removes a window with no task only after a week', () => {
    window('lesson-review-ddd-1-10', 2);
    window('lesson-review-eee-1-10', 8);
    const result = prune();
    expect(result.removed).toBe(1);
    expect(fs.existsSync(path.join(root, 'lesson-review-ddd-1-10.jsonl'))).toBe(true);
    expect(fs.existsSync(path.join(root, 'lesson-review-eee-1-10.jsonl'))).toBe(false);
  });
});
