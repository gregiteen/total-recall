import { describe, it, expect, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import flag, { parseFlag } from './flag.mjs';
import { listTasks } from '../core/task-envelope.mjs';
import { queueLessonFixes } from '../core/post-mortem.mjs';
import { CLI_COMMANDS } from '../core/cli-commands.mjs';

const dirs = [];
afterEach(() => { vi.restoreAllMocks(); process.exitCode = undefined; for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'flag-')); dirs.push(d); return d; };

describe('total-recall flag (LESSON-FIX-04)', () => {
  it('is a built-in command and reads the problem and --fix', () => {
    expect(CLI_COMMANDS.flag).toBe('flag.mjs');
    expect(parseFlag(['no', 'on-demand', 'prune', '--fix', 'add one', '--json'])).toEqual({ problem: 'no on-demand prune', fix: 'add one', json: true });
  });

  it('queues a lesson fix for this repository, once, sharing the review key', async () => {
    const queueDir = tmp(), cwd = '/work/repo';
    vi.spyOn(console, 'log').mockImplementation(() => {});
    await flag(['No on-demand cache prune', '--fix', 'Add total-recall prune'], { queueDir, cwd });
    const [task] = listTasks(queueDir, { status: 'all' });
    expect(task).toMatchObject({ executor: 'lesson-fix', category: 'lesson-fix' });
    expect(task.payload).toMatchObject({ problem: 'No on-demand cache prune', fix: 'Add total-recall prune', cwd });
    await flag(['No on-demand cache prune'], { queueDir, cwd });
    const fromReview = queueLessonFixes(queueDir, [{ problem: 'No on-demand cache prune', evidence: 'no prune' }],
      { entries: [{ role: 'assistant', content: 'no prune', cwd }], sourceSession: 's' });
    expect(fromReview).toEqual([]);
    expect(listTasks(queueDir, { status: 'all' })).toHaveLength(1);
  });

  it('refuses an empty problem', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await flag([], { queueDir: tmp(), cwd: '/work/repo' });
    expect(process.exitCode).toBe(1);
  });
});
