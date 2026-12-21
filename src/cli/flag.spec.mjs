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
    expect(parseFlag(['no', 'on-demand', 'prune', '--fix', 'add one', '--json'])).toEqual({ problem: 'no on-demand prune', fix: 'add one', cwd: '', json: true });
    expect(parseFlag(['broken', '--cwd', '/work/other', '--json'])).toEqual({ problem: 'broken', fix: '', cwd: '/work/other', json: true });
  });

  it('forwards to the configured cloud leader and skips the local queue', async () => {
    const queueDir = tmp(), cwd = '/work/repo';
    const logged = [];
    vi.spyOn(console, 'log').mockImplementation((line) => logged.push(line));
    await flag(['Cloud flag test', '--fix', 'Fix it', '--json'], {
      queueDir, cwd,
      getPlacement: async () => ({ mode: 'remote', ip: '100.64.0.1', port: 3900 }),
      forwardRemote: async ({ ip, problem, fix, cwd: target }) => ({ ok: true, queued: true, slug: 'lesson-fix-remote', cwd: target, ip, problem, fix }),
    });
    expect(listTasks(queueDir, { status: 'all' })).toHaveLength(0);
    expect(JSON.parse(logged[0])).toMatchObject({ ok: true, slug: 'lesson-fix-remote', forwarded: true, node: '100.64.0.1' });
  });

  it('falls back to the local queue when the cloud leader is unreachable', async () => {
    const queueDir = tmp(), cwd = '/work/repo';
    const logged = [];
    vi.spyOn(console, 'log').mockImplementation((line) => logged.push(line));
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await flag(['Offline flag test', '--json'], {
      queueDir, cwd,
      getPlacement: async () => ({ mode: 'remote', ip: '100.64.0.1', port: 3900 }),
      forwardRemote: async () => { throw new Error('unreachable'); },
    });
    expect(listTasks(queueDir, { status: 'all' })).toHaveLength(1);
    expect(JSON.parse(logged[0])).toMatchObject({ ok: true, queued: true, forwarded: false });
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
