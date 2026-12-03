import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import path from 'path';
import os from 'os';
import {
  buildTaskEnvelope,
  addTask,
  listTasks,
  getTask,
  cancelTask,
  supportsPendingTaskCancellation,
  transitionTaskStatus,
  normalizeTask,
  FORBIDDEN_CAPABILITIES,
} from './task-envelope.mjs';
import { resolveExecutor, dispatchTask, listExecutorIds } from './task-executors.mjs';

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'tr-task-'));
}

describe('task envelope', () => {
  let queueDir;
  beforeEach(() => {
    queueDir = tmpDir();
  });
  afterEach(() => {
    fs.rmSync(queueDir, { recursive: true, force: true });
  });

  it('builds envelope with defaults', () => {
    const env = buildTaskEnvelope({ intent: 'Do the thing' });
    expect(env.type).toBe('task');
    expect(env.status).toBe('pending');
    expect(env.kind).toBe('custom');
    expect(env.executor).toBe('custom');
    expect(env.intent).toBe('Do the thing');
    expect(env.capabilities).toContain('vault:read');
    expect(env.priority).toBe(50);
  });

  it('normalizes named priority', () => {
    expect(buildTaskEnvelope({ intent: 'x', priority: 'high' }).priority).toBe(80);
    expect(buildTaskEnvelope({ intent: 'x', priority: 'low' }).priority).toBe(20);
  });

  it('rejects forbidden capabilities', () => {
    expect(() =>
      buildTaskEnvelope({ intent: 'rm -rf', capabilities: ['shell'] }),
    ).toThrow(/not allowed/);
    expect(FORBIDDEN_CAPABILITIES).toContain('shell');
  });

  it('persists and lists pending tasks', () => {
    const task = addTask({ intent: 'Extract decisions', priority: 'high', kind: 'custom' }, queueDir);
    expect(fs.existsSync(path.join(queueDir, `${task.slug}.md`))).toBe(true);
    const listed = listTasks(queueDir, { status: 'pending' });
    expect(listed).toHaveLength(1);
    expect(listed[0].slug).toBe(task.slug);
    expect(getTask(queueDir, task.slug).intent).toContain('Extract');
  });

  it('cancels a pending task', async () => {
    const task = addTask({ intent: 'Cancel me' }, queueDir);
    const result = await cancelTask(queueDir, task.slug);
    expect(result.success).toBe(true);
    expect(listTasks(queueDir, { status: 'pending' })).toHaveLength(0);
    expect(listTasks(queueDir, { status: 'cancelled' })).toHaveLength(1);
  });

  it('lets either a pending cancellation or a claim win, never both', async () => {
    const task = addTask({ intent: 'Compete for this task' }, queueDir);
    const [claim, cancel] = await Promise.all([
      transitionTaskStatus(queueDir, task, 'in-progress', { expectedStatus: 'pending' }),
      cancelTask(queueDir, task.slug, { expectedStatus: 'pending' }),
    ]);
    expect(Number(claim.success) + Number(cancel.success)).toBe(1);
    expect(getTask(queueDir, task.slug).status).toBe(claim.success ? 'in-progress' : 'cancelled');
  });

  it('refuses pending-only cancellation after a claim and preserves legacy cancellation', async () => {
    const task = addTask({ intent: 'Claim first' }, queueDir);
    expect((await transitionTaskStatus(queueDir, task, 'in-progress', { expectedStatus: 'pending' })).success).toBe(true);
    expect(await cancelTask(queueDir, task.slug, { expectedStatus: 'pending' }))
      .toMatchObject({ success: false, error: expect.stringMatching(/in-progress/) });
    expect((await cancelTask(queueDir, task.slug)).success).toBe(true);
    expect((await transitionTaskStatus(queueDir, task, 'completed', { expectedStatus: 'in-progress' })).success).toBe(false);
    expect(getTask(queueDir, task.slug).status).toBe('cancelled');
  });

  it('requires a compatible scheduler receipt when a daemon identity is unresolved', async () => {
    const brain = path.join(queueDir, 'brain');
    const selected = path.join(brain, 'scheduler', 'queue');
    const task = addTask({ intent: 'Preserve pending work' }, selected);
    expect(supportsPendingTaskCancellation(selected)).toBe(true);
    fs.writeFileSync(path.join(brain, 'daemon.pid'), 'unknown\n');
    expect(supportsPendingTaskCancellation(selected)).toBe(false);
    expect((await cancelTask(selected, task.slug, { expectedStatus: 'pending' })).success).toBe(false);
    expect(getTask(selected, task.slug).status).toBe('pending');
  });
});

describe('executor registry', () => {
  it('lists built-in executors', () => {
    const ids = listExecutorIds();
    expect(ids).toContain('dream');
    expect(ids).toContain('custom');
    expect(ids).toContain('legacy');
  });

  it('resolves custom kind to custom executor', () => {
    const task = normalizeTask({
      slug: 't1',
      kind: 'custom',
      category: 'custom',
      intent: 'hi',
    });
    expect(resolveExecutor(task).id).toBe('custom');
  });

  it('resolves dream slug to dream executor', () => {
    expect(resolveExecutor({ slug: 'dream-system-abc', category: 'memory-maintenance' }).id).toBe(
      'dream',
    );
  });

  it('does not resolve stored Research Queue phases, even when they name a surviving executor', () => {
    expect(resolveExecutor({ slug: 'research-acquisition-1', category: 'proactive-research' })).toBeNull();
    expect(resolveExecutor({ slug: 'research-improvement-2', executor: 'legacy', category: 'memory-maintenance' })).toBeNull();
  });

  it('fails loudly on unknown category/executor', async () => {
    const result = await dispatchTask(
      {
        slug: 'totally-unknown-xyz',
        category: 'not-a-real-category',
        kind: 'nope',
        executor: null,
        intent: 'nothing',
      },
      {
        brainDir: tmpDir(),
        vaultDir: tmpDir(),
        skillsDir: tmpDir(),
        derivedDir: tmpDir(),
        sessionsDir: tmpDir(),
        queueDir: tmpDir(),
        conflictsDir: tmpDir(),
        instructionsFile: path.join(tmpDir(), 'INSTRUCTIONS.md'),
      },
    );
    expect(result.success).toBe(false);
    expect(result.error).toBe('unsupported');
  });

  it('custom executor with vault:write writes inbox draft', async () => {
    const brain = tmpDir();
    const inbox = path.join(brain, 'memory-inbox', 'pending');
    const result = await dispatchTask(
      {
        slug: 'custom-write-1',
        kind: 'custom',
        executor: 'custom',
        intent: 'Remember that agents can enqueue tasks',
        capabilities: ['vault:write'],
        result: { land: 'inbox' },
        origin: { agent: 'test' },
      },
      {
        brainDir: brain,
        vaultDir: path.join(brain, 'memory-vault'),
        skillsDir: path.join(brain, 'skills'),
        derivedDir: path.join(brain, 'derived'),
        sessionsDir: path.join(brain, 'sessions'),
        queueDir: path.join(brain, 'queue'),
        conflictsDir: path.join(brain, 'conflicts'),
        instructionsFile: path.join(brain, 'INSTRUCTIONS.md'),
      },
    );
    expect(result.success).toBe(true);
    expect(fs.existsSync(inbox)).toBe(true);
    const files = fs.readdirSync(inbox);
    expect(files.length).toBeGreaterThan(0);
    fs.rmSync(brain, { recursive: true, force: true });
  });
});
