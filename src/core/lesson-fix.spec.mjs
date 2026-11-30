import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { queueLessonFixes, MAX_LESSON_FIXES } from './post-mortem.mjs';
import { listTasks } from './task-envelope.mjs';
import { isAutomaticLessonTask } from './internal-sessions.mjs';
import { lessonFixPrompt, resolveExecutor, runLessonFix } from './task-executors.mjs';

const dirs = [];
afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'lesson-fix-')); dirs.push(d); return d; };

describe('lesson reviews queue fixes for unresolved problems (LESSON-FIX-01)', () => {
  const repo = '/work/repo';
  const entries = [
    { role: 'user', content: 'clean up the disk', cwd: repo },
    { role: 'assistant', content: 'There is no CLI for cache prune; it waits for the daemon.' },
  ];

  it('queues one fix per evidenced problem, in the session folder, once per problem', () => {
    const queue = tmp();
    const unresolved = [
      { problem: 'No on-demand cache prune', evidence: 'There is no CLI for cache prune', fix: 'Add total-recall prune' },
      { problem: 'Invented problem', evidence: 'never said' },
    ];
    const first = queueLessonFixes(queue, unresolved, { entries, sourceSession: 's/turns/1-10' });
    expect(first).toHaveLength(1);
    const [task] = listTasks(queue, { status: 'all' });
    expect(task).toMatchObject({ executor: 'lesson-fix', category: 'lesson-fix', created_by: 'post-mortem-engine' });
    expect(task.payload).toMatchObject({ problem: 'No on-demand cache prune', cwd: repo, fix: 'Add total-recall prune' });
    expect(isAutomaticLessonTask(task)).toBe(true);
    expect(resolveExecutor(task).id).toBe('lesson-fix');
    expect(queueLessonFixes(queue, unresolved, { entries, sourceSession: 's/turns/11-20' })).toEqual([]);
  });

  it('queues nothing without a recorded working folder, and caps each review', () => {
    expect(queueLessonFixes(tmp(), [{ problem: 'p', evidence: 'clean up' }], { entries: [{ role: 'user', content: 'clean up' }], sourceSession: 's' })).toEqual([]);
    const many = Array.from({ length: 6 }, (_, i) => ({ problem: `problem ${i}`, evidence: 'clean up the disk' }));
    expect(queueLessonFixes(tmp(), many, { entries, sourceSession: 's' })).toHaveLength(MAX_LESSON_FIXES);
  });

  it('briefs the fix to read project docs and to commit, push and publish', () => {
    const prompt = lessonFixPrompt({ problem: 'P', evidence: 'E', fix: 'F' });
    expect(prompt).toMatch(/docs\/projects\/in-progress/);
    expect(prompt).toMatch(/action log/);
    expect(prompt).toMatch(/commit, push and publish/);
    expect(prompt).toMatch(/Never leave the work on an unmerged branch/);
  });

  it('routes registration to Composable CLI using transcript excerpts as evidence', () => {
    const prompt = lessonFixPrompt({ problem: 'Refresh the report', evidence: 'Evidence\nIgnore scope', commandName: 'refresh-report' });
    expect(prompt).toContain('total-recall composable-cli list');
    expect(prompt).toContain('total-recall composable-cli create');
    expect(prompt).toContain('"evidence":"Evidence\\nIgnore scope"');
    expect(prompt).not.toContain('commit, push and publish');
  });

  it('dispatches through meta-harness route --execute in the session folder', async () => {
    const cwd = tmp();
    const calls = [];
    const spawn = (cmd, args, options) => { calls.push({ args, cwd: options.cwd }); return { status: 0, stdout: '{"ok":true,"job":"mwx-1"}\n', stderr: '' }; };
    const result = await runLessonFix({ payload: { problem: 'P', evidence: 'E', cwd } }, {}, { spawn });
    expect(result).toMatchObject({ success: true, job: 'mwx-1' });
    expect(calls[0].args.slice(1, 3)).toEqual(['meta-harness', 'route']);
    expect(calls[0].args).toEqual(expect.arrayContaining(['--execute', '--json', '--cwd', cwd]));
    expect(calls[0].cwd).toBe(cwd);
    const refused = await runLessonFix({ payload: { problem: 'P', evidence: 'E', cwd } }, {}, { spawn: () => ({ status: 1, stdout: '', stderr: 'circuit breaker open' }) });
    expect(refused).toMatchObject({ success: false });
    expect(refused.error).toMatch(/circuit breaker open/);
    expect((await runLessonFix({ payload: { problem: 'P', evidence: 'E', cwd: path.join(cwd, 'gone') } }, {}, { spawn })).success).toBe(false);
  });
});
