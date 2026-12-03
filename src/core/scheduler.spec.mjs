import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

vi.mock('./logger.mjs', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
import fs from 'fs';
import path from 'path';
import os from 'os';
import matter from 'gray-matter';
import {
  TaskQueue,
  LAYER_WEIGHTS,
  loadPendingTasks,
  updateTaskStatus,
  generateIdleTask,
  createScheduler,
} from './scheduler.mjs';

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'tr-sched-'));
}

function writeTask(dir, slug, overrides = {}) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const data = {
    type: 'task',
    slug,
    priority: 50,
    category: 'memory-maintenance',
    status: 'pending',
    created_by: 'test',
    ...overrides,
  };
  const raw = matter.stringify('Test task body', data);
  fs.writeFileSync(path.join(dir, `${slug}.md`), raw);
}

// ─── TaskQueue ──────────────────────────────────────────────────────────────────

describe('TaskQueue', () => {
  it('enqueues and dequeues by effective priority', () => {
    const q = new TaskQueue();
    q.enqueue({ slug: 'low', priority: 10, category: 'self-evaluation' });
    q.enqueue({ slug: 'high', priority: 90, category: 'conscious-enforcement' });
    q.enqueue({ slug: 'mid', priority: 50, category: 'memory-maintenance' });

    const first = q.dequeue();
    expect(first.slug).toBe('high'); // 90 * 1.0 = 90
    const second = q.dequeue();
    expect(second.slug).toBe('mid'); // 50 * 0.6 = 30
    const third = q.dequeue();
    expect(third.slug).toBe('low'); // 10 * 0.3 = 3
  });

  it('returns null when empty', () => {
    const q = new TaskQueue();
    expect(q.dequeue()).toBeNull();
  });

  it('reports length correctly', () => {
    const q = new TaskQueue();
    expect(q.length).toBe(0);
    q.enqueue({ slug: 'a', priority: 50, category: 'memory-maintenance' });
    expect(q.length).toBe(1);
    q.dequeue();
    expect(q.length).toBe(0);
  });

  it('peek returns top item without removing', () => {
    const q = new TaskQueue();
    q.enqueue({ slug: 'a', priority: 50, category: 'memory-maintenance' });
    expect(q.peek().slug).toBe('a');
    expect(q.length).toBe(1); // not removed
  });

  it('hasCategory checks for presence', () => {
    const q = new TaskQueue();
    q.enqueue({ slug: 'a', priority: 50, category: 'conscious-enforcement' });
    expect(q.hasCategory('conscious-enforcement')).toBe(true);
    expect(q.hasCategory('research-acquisition')).toBe(false);
  });

  it('layer weights affect ordering', () => {
    const q = new TaskQueue();
    // Same raw priority but different categories
    q.enqueue({ slug: 'maintenance', priority: 50, category: 'memory-maintenance' });
    q.enqueue({ slug: 'enforce', priority: 50, category: 'conscious-enforcement' });

    const first = q.dequeue();
    expect(first.slug).toBe('enforce'); // 50 * 1.0 = 50 > 50 * 0.6 = 30
  });
});

// ─── Disk Loading ───────────────────────────────────────────────────────────────

describe('loadPendingTasks', () => {
  let dir;
  beforeEach(() => { dir = tmpDir(); });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  it('loads pending tasks from .md files', () => {
    writeTask(dir, 'task-a', { priority: 80, category: 'conscious-enforcement' });
    writeTask(dir, 'task-b', { priority: 30, category: 'research-acquisition' });

    const tasks = loadPendingTasks(dir);
    expect(tasks).toHaveLength(2);
    expect(tasks.find((t) => t.slug === 'task-a').priority).toBe(80);
  });

  it('skips completed tasks', () => {
    writeTask(dir, 'done', { status: 'completed' });
    writeTask(dir, 'open', { status: 'pending' });

    const tasks = loadPendingTasks(dir);
    expect(tasks).toHaveLength(1);
    expect(tasks[0].slug).toBe('open');
  });

  it('returns empty array for nonexistent directory', () => {
    expect(loadPendingTasks('/nonexistent/path')).toEqual([]);
  });
});

describe('updateTaskStatus', () => {
  let dir;
  beforeEach(() => { dir = tmpDir(); });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  it('updates status on disk', async () => {
    writeTask(dir, 'my-task');
    const tasks = loadPendingTasks(dir);
    expect((await updateTaskStatus(tasks[0], 'completed', dir)).success).toBe(true);

    const raw = fs.readFileSync(path.join(dir, 'my-task.md'), 'utf8');
    const { data } = matter(raw);
    expect(data.status).toBe('completed');
    expect(data.completed_at).toBeTruthy();
  });
});

// ─── Idle Task Generation ───────────────────────────────────────────────────────

describe('generateIdleTask', () => {
  let vaultDir, sessionsDir;

  beforeEach(() => {
    vaultDir = tmpDir();
    sessionsDir = tmpDir();

    // Create a minimal vault with a few nodes
    const patternsDir = path.join(vaultDir, 'patterns');
    fs.mkdirSync(patternsDir, { recursive: true });

    const node = {
      type: 'memory',
      slug: 'test-node',
      category: 'patterns',
      title: 'Test Node',
      status: 'active',
      confidence: 0.9,
      importance: 4,
      tags: ['test', 'example'],
      modality: 'must',
      subject: 'agent',
      predicate: 'test',
      object: 'code',
      schema_version: 2,
      decay: { half_life_days: 180, access_count: 1 },
      source: { type: 'test', session_id: 's1', evidence_count: 1 },
      sentiment_polarity: 'directive_must',
    };
    fs.writeFileSync(
      path.join(patternsDir, 'test-node.md'),
      matter.stringify('Test body.', node),
    );
  });

  afterEach(() => {
    fs.rmSync(vaultDir, { recursive: true, force: true });
    fs.rmSync(sessionsDir, { recursive: true, force: true });
  });

  it('always generates a task (never null)', () => {
    for (let i = 0; i < 8; i++) {
      const task = generateIdleTask({ vaultDir, sessionsDir });
      expect(task).toBeTruthy();
      expect(task.type).toBe('task');
      expect(task.status).toBe('pending');
      expect(task.category).toBeTruthy();
      expect(task.slug).toBeTruthy();
    }
  });

  it('round-robins through different categories', () => {
    const categories = new Set();
    for (let i = 0; i < 4; i++) {
      const task = generateIdleTask({ vaultDir, sessionsDir });
      categories.add(task.category);
    }
    // Should have hit at least 2 different categories
    expect(categories.size).toBeGreaterThanOrEqual(2);
  });

  it('leaves session review to the lesson hooks and ingest path', () => {
    // Write a fake session
    fs.writeFileSync(
      path.join(sessionsDir, 'test-session.jsonl'),
      '{"id":"1","type":"task","content":"test"}\n',
    );

    // Run until we hit a post-mortem task
    let found = false;
    for (let i = 0; i < 8; i++) {
      const task = generateIdleTask({ vaultDir, sessionsDir });
      if (task.category === 'conscious-enforcement' && task.slug.includes('post-mortem')) {
        found = true;
        expect(task.target).toBe('test-session.jsonl');
        break;
      }
    }
    expect(found).toBe(false);
  });
});

// ─── createScheduler ────────────────────────────────────────────────────────────

describe('createScheduler', () => {
  let queueDir, vaultDir, sessionsDir, tempAgentDir;
  let originalAgentDir;

  beforeEach(() => {
    queueDir = tmpDir();
    vaultDir = tmpDir();
    sessionsDir = tmpDir();
    tempAgentDir = tmpDir();
    originalAgentDir = process.env.AGENT_DIR;
    process.env.AGENT_DIR = tempAgentDir;
    process.env._TR_TEST_AGENT_DIR = path.join(tempAgentDir, 'skills', 'total-recall');

    // Create vault with nodes
    const dir = path.join(vaultDir, 'patterns');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'example.md'),
      matter.stringify('Body.', {
        type: 'memory', slug: 'example', category: 'patterns',
        title: 'Example', status: 'active', confidence: 0.9,
        importance: 4, tags: ['test'], modality: 'must',
        subject: 'agent', predicate: 'test', object: 'code',
        schema_version: 2, decay: { half_life_days: 180, access_count: 1 },
        source: { type: 'test', session_id: 's', evidence_count: 1 },
        sentiment_polarity: 'directive_must',
      }),
    );
  });

  afterEach(() => {
    process.env.AGENT_DIR = originalAgentDir;
    delete process.env._TR_TEST_AGENT_DIR;
    fs.rmSync(queueDir, { recursive: true, force: true });
    fs.rmSync(vaultDir, { recursive: true, force: true });
    fs.rmSync(sessionsDir, { recursive: true, force: true });
    fs.rmSync(tempAgentDir, { recursive: true, force: true });
  });

  it('loads explicit tasks and serves them first', () => {
    writeTask(queueDir, 'urgent', { priority: 90, category: 'conscious-enforcement' });

    const sched = createScheduler({ queueDir, vaultDir, sessionsDir });
    expect(sched.stats.explicitTasks).toBe(1);

    const { task, source } = sched.next();
    expect(source).toBe('explicit');
    expect(task.slug).toBe('urgent');
  });

  it('returns empty when queue is empty (idle fill off by default)', () => {
    const prev = process.env.TR_IDLE_TASKS;
    delete process.env.TR_IDLE_TASKS;
    const sched = createScheduler({ queueDir, vaultDir, sessionsDir });
    expect(sched.stats.explicitTasks).toBe(0);

    const { task, source } = sched.next();
    expect(source).toBe('empty');
    expect(task).toBeNull();
    if (prev !== undefined) process.env.TR_IDLE_TASKS = prev;
  });

  it('keeps an empty queue empty even with the obsolete idle opt-in', () => {
    const prev = process.env.TR_IDLE_TASKS;
    process.env.TR_IDLE_TASKS = '1';
    const sched = createScheduler({ queueDir, vaultDir, sessionsDir });
    const { task, source } = sched.next();
    expect(source).toBe('empty');
    expect(task).toBeNull();
    if (prev === undefined) delete process.env.TR_IDLE_TASKS;
    else process.env.TR_IDLE_TASKS = prev;
  });

  it('leaves legacy queue data intact and schedules only surviving work', () => {
    const brainDir = process.env._TR_TEST_AGENT_DIR;
    fs.mkdirSync(brainDir, { recursive: true });
    const oldQueue = path.join(brainDir, 'research-queue.jsonl');
    const old = new Date(Date.now() - 2 * 3600000).toISOString();
    const stored = [
      { id: 'queued', topic: 'Previously queued topic', status: 'pending', created_at: old },
      { id: 'failed', topic: 'Previously failed topic', status: 'failed', updated_at: old },
    ].map(item => JSON.stringify(item)).join('\n') + '\n';
    fs.writeFileSync(oldQueue, stored);
    writeTask(queueDir, 'research-deliberation-existing', { category: 'system2-deliberation' });
    writeTask(queueDir, 'research-notes-cleanup', { category: 'memory-maintenance' });

    const scheduler = createScheduler({ queueDir, vaultDir, sessionsDir });
    expect(scheduler.next().task.slug).toBe('research-notes-cleanup');
    expect(scheduler.next().task).toBeNull();
    expect(fs.readFileSync(oldQueue, 'utf8')).toBe(stored);
    expect(fs.existsSync(path.join(queueDir, 'research-deliberation-existing.md'))).toBe(true);
  });

  it('returns null from next() when empty without idle', () => {
    delete process.env.TR_IDLE_TASKS;
    const sched = createScheduler({ queueDir, vaultDir, sessionsDir });
    for (let i = 0; i < 5; i++) {
      const { task, source } = sched.next();
      expect(task).toBeNull();
      expect(source).toBe('empty');
    }
  });
});
