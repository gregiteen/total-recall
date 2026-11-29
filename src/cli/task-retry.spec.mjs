import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import taskCli, { RETRY_BATCH } from './task.mjs';
import { addTask, getTask, resolveQueueDir, retryTask, transitionTaskStatus } from '../core/task-envelope.mjs';

let dir, env, queueDir;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-task-retry-'));
  env = { ...process.env };
  process.env.AGENT_DIR = dir;
  process.env._TR_TEST_AGENT_DIR = dir;
  queueDir = resolveQueueDir(path.join(dir, 'skills', 'total-recall'));
  fs.mkdirSync(queueDir, { recursive: true });
});
afterEach(() => { process.env = env; process.exitCode = undefined; vi.restoreAllMocks(); fs.rmSync(dir, { recursive: true, force: true }); });

async function failed(slug, executor = 'skill-manager') {
  const task = addTask({ slug, intent: slug, kind: 'maintenance', executor, payload: {} }, queueDir);
  const result = await transitionTaskStatus(queueDir, { ...getTask(queueDir, task.slug), retry_count: 3, last_error: 'gap unconfigured' }, 'failed');
  expect(result.success).toBe(true);
  return task.slug;
}

describe('task retry', () => {
  it('puts a failed task back in the queue with a fresh retry count and keeps its last error', async () => {
    const slug = await failed('skill-gap-one');
    expect((await retryTask(queueDir, slug)).success).toBe(true);
    expect(getTask(queueDir, slug)).toMatchObject({ status: 'pending', retry_count: 0, last_error: 'gap unconfigured' });
  });

  it('refuses a task that is not failed, and an unknown one', async () => {
    const pending = addTask({ slug: 'still-pending', intent: 'x', payload: {} }, queueDir).slug;
    expect(await retryTask(queueDir, pending)).toMatchObject({ success: false });
    expect(await retryTask(queueDir, 'missing')).toMatchObject({ success: false, error: expect.stringMatching(/not found/) });
  });

  it('retries failed tasks in batches, filtered by executor', async () => {
    const out = [];
    vi.spyOn(console, 'log').mockImplementation(line => out.push(String(line)));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    for (let i = 0; i < RETRY_BATCH + 2; i++) await failed(`skill-gap-${i}`);
    await failed('lesson-review-x', 'lesson-review');
    await taskCli(['retry', '--failed', '--executor', 'skill-manager', '--global']);
    const requeued = out.filter(line => line.includes('Requeued')).length;
    expect(requeued).toBe(RETRY_BATCH);
    expect(out.join('\n')).toMatch(/2 failed task\(s\) left/);
    expect(getTask(queueDir, 'lesson-review-x').status).toBe('failed');
    await taskCli(['retry', '--failed', '--limit', '0', '--global']);
    expect(process.exitCode).toBe(1);
  });

  it('needs a slug or --failed, not both', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await taskCli(['retry', '--global']);
    expect(process.exitCode).toBe(1);
  });
});
