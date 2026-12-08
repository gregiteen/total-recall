import fs from 'fs';
import path from 'path';
import matter from './frontmatter.mjs';
import crypto from 'crypto';
import { atomicWrite, safeStringify } from './vault.mjs';
import config from './config.mjs';
import { getNodes } from './vault-cache.mjs';
import { logger } from './logger.mjs';
import { isRetiredResearchTask, transitionTaskStatus, getTask } from './task-envelope.mjs';
import { isAutomaticLessonTask, isLessonWorkBlocked, lessonFixHeld, readLessonControl } from './internal-sessions.mjs';

/**
 * Total Recall Task Scheduler
 *
 * A priority queue that dispatches tasks to cognitive layer engines.
 * An empty queue stays empty. Automations schedules maintenance explicitly.
 *
 * Task categories map to cognitive layers:
 *   conscious-enforcement  → Conscious Layer  (weight 1.0)
 *   system2-deliberation   → System 2 Layer   (weight 0.8)
 *   memory-maintenance     → Maintenance       (weight 0.6)
 */

// ─── Category Weights ───────────────────────────────────────────────────────────

export const LAYER_WEIGHTS = Object.freeze({
  'conscious-enforcement': 1.0,
  'system2-deliberation': 0.8,
  'cutoff-audit': 0.9,           // High weight — correctness beats most maintenance
  // A cancelled stale review's audit is correctness work the operator's standing
  // rule requires. Without an entry here the 0.5 default silently demoted it
  // below ordinary backlog, and the queued audits never ran.
  'lesson-audit': 0.9,
  'memory-maintenance': 0.6,
  'skill-engineering': 0.5,
  'self-evaluation': 0.3,
});
const RULE_REVIEW_EXECUTORS = new Set(['rule-concise', 'rule-merge-review', 'rule-applicability-review']);

// ─── Priority Queue ─────────────────────────────────────────────────────────────

export class TaskQueue {
  constructor() {
    this._items = [];
  }

  get length() {
    return this._items.length;
  }

  /**
   * Enqueue a task. Effective priority = task.priority * layer weight.
   */
  enqueue(task) {
    const layerWeight = LAYER_WEIGHTS[task.category] || 0.5;
    const effectivePriority = (task.priority || 50) * layerWeight;
    this._items.push({ task, effectivePriority });
    this._items.sort((a, b) => b.effectivePriority - a.effectivePriority);
  }

  /**
   * Dequeue the highest-priority task.
   * Returns null if the queue is empty.
   */
  dequeue() {
    const item = this._items.shift();
    return item ? item.task : null;
  }

  /**
   * Peek at the top task without removing it.
   */
  peek() {
    return this._items.length > 0 ? this._items[0].task : null;
  }

  /**
   * Get all tasks (for inspection / status).
   */
  all() {
    return this._items.map((i) => i.task);
  }

  /**
   * Check if the queue has any tasks of a specific category.
   */
  hasCategory(category) {
    return this._items.some((i) => i.task.category === category);
  }
}

// ─── Task Loading from Disk ─────────────────────────────────────────────────────

/**
 * Load pending tasks from the scheduler queue directory.
 *
 * @param {string} queueDir  Path to .agent/skills/total-recall/scheduler/queue/
 * @returns {object[]} Array of task objects
 */
export function loadPendingTasks(queueDir, includeFile = () => true) {
  if (!fs.existsSync(queueDir)) return [];

  const files = fs.readdirSync(queueDir).filter(f => f.endsWith('.md') && includeFile(f));
  const tasks = [];

  for (const file of files) {
    try {
      const raw = fs.readFileSync(path.join(queueDir, file), 'utf8');
      const { data, content } = matter(raw);
      if (data.status === 'pending' || data.status === 'in-progress') {
        tasks.push({
          ...data,
          slug: data.slug || path.basename(file, '.md'),
          body: content,
          _filepath: path.join(queueDir, file),
        });
      }
    } catch {
      // skip malformed
    }
  }

  return tasks;
}

/**
 * Update a task's status on disk.
 */
export async function updateTaskStatus(task, newStatus, queueDir, lastError = null, options = {}) {
  const result = await transitionTaskStatus(queueDir, task, newStatus, { ...options, lastError });
  if (result.success) Object.assign(task, result.task);
  return result;
}

/**
 * Persist a task (especially generated idle tasks) to disk as a pending markdown file.
 *
 * @param {object} task Task object
 * @param {string} queueDir Path to queue directory
 */
export function persistTaskToDisk(task, queueDir) {
  if (!fs.existsSync(queueDir)) {
    fs.mkdirSync(queueDir, { recursive: true });
  }
  const filepath = path.join(queueDir, `${task.slug}.md`);
  const { body, ...frontmatter } = task;

  // Ensure default fields
  if (frontmatter.progress === undefined) {
    frontmatter.progress = 0;
  }
  if (frontmatter.estimated_calls === undefined) {
    frontmatter.estimated_calls = 5;
  }
  if (frontmatter.deadline === undefined) {
    frontmatter.deadline = new Date(Date.now() + 86400000).toISOString().split('T')[0];
  }

  // Strip undefined values — js-yaml (used by gray-matter) crashes on explicit undefined
  for (const key of Object.keys(frontmatter)) {
    if (frontmatter[key] === undefined) delete frontmatter[key];
  }

  const raw = safeStringify(body || '', frontmatter);
  // ssss-raw-write: scheduler/queue task envelope, not a vault node.
  atomicWrite(filepath, raw);
  task._filepath = filepath;
  return filepath;
}

// ─── Idle Task Generation ───────────────────────────────────────────────────────

let _idleCycleCounter = 0;

/**
 * Generate a maintenance candidate for an explicit scheduled run.
 * Purely local maintenance: inference, clarity review and compaction.
 */
export function generateIdleTask({ vaultDir, sessionsDir }) {
  // Only allow purely local task generation strategies.
  // Absolutely no automated/proactive web searches or staleness checks that make internet queries.
  const cleanStrategies = [
    () => generateInferenceTask(vaultDir),
    () => generateClarityReviewTask(vaultDir),
    () => generateMemoryCompactionTask(vaultDir),
  ];

  const strategy = cleanStrategies[_idleCycleCounter % cleanStrategies.length];
  _idleCycleCounter++;

  try {
    return strategy();
  } catch {
    // Local fallback only — never query the internet or make automated web searches
    return makeFallbackTask('memory-maintenance', 'Wait for active conversation task');
  }
}

/** Called by an automations manifest task, never by queue exhaustion. */
export async function enqueueScheduledIdleTasks({ vaultDir, queueDir, now = new Date(),
  leader = async () => (await import('./leader-election.mjs')).isLeader() } = {}) {
  if (!await leader()) return { enqueued: [], skipped: 'not-leader' };
  const tasks = [generateInferenceTask(vaultDir), generateClarityReviewTask(vaultDir), generateMemoryCompactionTask(vaultDir)];
  const enqueued = [];
  for (const task of tasks) {
    if (task.slug.startsWith('idle-')) continue;
    const kind = task.slug.startsWith('inference-') ? 'inference' : task.slug.startsWith('clarity-') ? 'clarity-review' : 'memory-compaction';
    const identity = crypto.createHash('sha256').update(String(task.target)).digest('hex').slice(0, 12);
    task.slug = `${kind}-${now.toISOString().slice(0, 10)}-${identity}`;
    if (getTask(queueDir, task.slug) || fs.existsSync(path.join(queueDir, 'archive', `${task.slug}.md`))) continue;
    task.created_by = 'automations';
    task.payload = { scheduledIdle: true };
    persistTaskToDisk(task, queueDir);
    enqueued.push(task.slug);
  }
  return { enqueued };
}

/**
 * Pick a random active memory node and create a clarity review task.
 */
function generateClarityReviewTask(vaultDir) {
  const nodes = getNodes(vaultDir).filter((n) => n.status === 'active');
  if (nodes.length === 0) {
    return makeFallbackTask('memory-maintenance', 'No active nodes to review');
  }
  const target = nodes[Math.floor(Math.random() * nodes.length)];
  return {
    type: 'task',
    slug: `clarity-review-${crypto.createHash('md5').update(target.slug).digest('hex').slice(0, 8)}`,
    priority: 30,
    category: 'memory-maintenance',
    target: target.slug,
    status: 'pending',
    created_by: 'scheduler-idle',
    reason: `Idle task: selected active node ${target.slug} for clarity review.`,
    body: `Analyze node ${target.slug} for clarity, deduplication, formatting, and structural integrity. Rewrite via SSSS strict compliance if needed.`,
  };
}

/**
 * Generate a memory compaction task to fuse highly overlapping fragmented nodes.
 */
function generateMemoryCompactionTask(vaultDir) {
  return {
    type: 'task',
    slug: `memory-compaction-${new Date().toISOString().slice(0, 10)}`,
    priority: 35,
    category: 'memory-maintenance',
    target: 'global',
    status: 'pending',
    created_by: 'scheduler-idle',
    reason: `Idle task: scan vault for fragmented nodes to merge into comprehensive master documents.`,
    body: `File memory-cleanup proposals for overlapping memory nodes. Keep canonical nodes unchanged until proposal review.`,
  };
}

/**
 * Pick a cluster of related nodes and create an inference task.
 */
function generateInferenceTask(vaultDir) {
  const nodes = getNodes(vaultDir).filter((n) => n.status === 'active');
  if (nodes.length < 3) {
    return makeFallbackTask('system2-deliberation', 'Not enough nodes for inference');
  }

  // Find nodes that share tags
  const tagMap = new Map();
  for (const node of nodes) {
    for (const tag of (node.tags || [])) {
      if (!tagMap.has(tag)) tagMap.set(tag, []);
      tagMap.get(tag).push(node);
    }
  }

  // Find the largest cluster
  let bestTag = null;
  let bestCluster = [];
  for (const [tag, cluster] of tagMap.entries()) {
    if (cluster.length > bestCluster.length && cluster.length >= 2) {
      bestTag = tag;
      bestCluster = cluster;
    }
  }

  if (bestCluster.length < 2) {
    return makeFallbackTask('system2-deliberation', 'No tag clusters found for inference');
  }

  const selected = bestCluster.slice(0, 5); // max 5 nodes per inference task
  return {
    type: 'task',
    slug: `inference-${bestTag}-${Date.now().toString(36)}`,
    priority: 35,
    category: 'system2-deliberation',
    target: selected.map((n) => n.slug).join(','),
    status: 'pending',
    created_by: 'scheduler-idle',
    reason: `Idle task: draw conclusions from ${selected.length} nodes tagged "${bestTag}".`,
    body: `## Objective\nAnalyze these related memory nodes and determine:\n1. What higher-level conclusions can be drawn?\n2. Are there implicit patterns that should be explicit rules?\n3. Do any subtly contradict each other?\n\n## Nodes\n${selected.map((n) => `- ${n.slug}: "${n.title}"`).join('\n')}`,
  };
}

/**
 * Pick the most recent unprocessed session for post-mortem analysis.
 */
function generatePostMortemTask(sessionsDir) {
  if (!fs.existsSync(sessionsDir)) {
    return makeFallbackTask('conscious-enforcement', 'No sessions directory');
  }

  const files = fs.readdirSync(sessionsDir)
    .filter((f) => f.endsWith('.jsonl'))
    .map((f) => ({
      name: f,
      mtime: fs.statSync(path.join(sessionsDir, f)).mtimeMs,
    }))
    .sort((a, b) => b.mtime - a.mtime); // newest first

  if (files.length === 0) {
    return makeFallbackTask('conscious-enforcement', 'No sessions to analyze');
  }

  // Pick the newest session
  const target = files[0];
  return {
    type: 'task',
    slug: `post-mortem-${path.basename(target.name, '.jsonl')}-${Date.now().toString(36)}`,
    priority: 40,
    category: 'conscious-enforcement',
    target: target.name,
    status: 'pending',
    created_by: 'scheduler-idle',
    reason: `Idle task: post-mortem analysis of session ${target.name}.`,
    body: `## Objective\nRead the session transcript and extract:\n1. New patterns observed (user preferences, coding style)\n2. New facts mentioned (APIs, tools, versions)\n3. Skill gaps (agent struggled with topic X)\n4. Rule violations (did the agent follow all invariants?)\n\nFor each extraction, produce a draft memory node with appropriate x_memory_layer.`,
  };
}

function makeFallbackTask(category, reason) {
  return {
    type: 'task',
    slug: `idle-${category}-${Date.now().toString(36)}`,
    priority: 10,
    category,
    status: 'pending',
    created_by: 'scheduler-idle',
    reason: `Fallback idle task: ${reason}`,
    body: 'No actionable work found. Waiting for new tasks.',
  };
}

// ─── Scheduler State ────────────────────────────────────────────────────────────

/**
 * Create a populated scheduler from disk.
 *
 * @param {object} opts
 * @param {string} opts.queueDir     Path to .agent/skills/total-recall/scheduler/queue/
 * @param {string} opts.vaultDir     Path to .agent/skills/total-recall/memory-vault/
 * @param {string} opts.sessionsDir  Path to .agent/skills/total-recall/sessions/
 * @returns {{ queue: TaskQueue, stats: object }}
 */
export function createScheduler({ queueDir, vaultDir, sessionsDir, localOnly = false, now = Date.now() }) {
  const queue = new TaskQueue();

  // Load explicit tasks from disk
  // Paused or held lesson reviews are never selected, so the loop cannot spin returning them to pending.
  const queueBrain = path.dirname(path.dirname(queueDir));
  const lessonsPaused = isLessonWorkBlocked(queueBrain, now);
  const fixHolds = readLessonControl(queueBrain).fixHoldPaths || [];
  const pending = loadPendingTasks(queueDir);
  const activeFix = pending.find(task => task.executor === 'lesson-fix' && task.execution_job);
  const diskTasks = pending.filter(task => {
    if (isRetiredResearchTask(task) || Date.parse(task.retry_at) > now) return false;
    if (activeFix && task.executor === 'lesson-fix') return task === activeFix;
    return !(lessonsPaused && isAutomaticLessonTask(task)) && !lessonFixHeld(task, fixHolds);
  });
  for (const task of diskTasks) {
    queue.enqueue(task);
  }

  // Optional remote vault sync job (env-configured only)
  try {
    const { remoteVaultSync } = config;
    if (!localOnly && remoteVaultSync.enabled) {
      const statusFile = path.join(path.dirname(remoteVaultSync.vaultDir), 'sync-status.json');
      let lastRunMs = 0;
      if (fs.existsSync(statusFile)) {
        try {
          const status = JSON.parse(fs.readFileSync(statusFile, 'utf8'));
          lastRunMs = new Date(status.lastRunAt || 0).getTime();
        } catch {}
      }

      const SYNC_COOLDOWN_MS = remoteVaultSync.intervalMinutes * 60000;
      if (Date.now() - lastRunMs >= SYNC_COOLDOWN_MS) {
        queue.enqueue({
          type: 'task',
          slug: `remote-vault-sync-${Date.now().toString(36)}`,
          priority: 90,
          category: 'memory-maintenance',
          status: 'pending',
          created_by: 'scheduler',
          reason: 'Scheduled remote vault sync.',
          body: 'Run remote vault content synchronization.',
          _is_remote_vault_sync: true,
        });
      }
    }
  } catch (err) {
    logger.error({
      subsystem: 'scheduler',
      message: `Failed to load remote vault sync: ${err.message}`,
    });
  }

  logger.info({
    subsystem: 'scheduler',
    message: `Initialized with ${diskTasks.length} explicit tasks from queue.`,
  });

  return {
    queue,
    stats: {
      explicitTasks: diskTasks.length,
      categories: Object.fromEntries(
        [...new Set(diskTasks.map((t) => t.category))].map((cat) => [
          cat,
          diskTasks.filter((t) => t.category === cat).length,
        ]),
      ),
    },

    /**
     * Get the next task.
     *
     * Default: only explicit tasks — never invent work.
     * Automations is the only recurring maintenance trigger.
     *
     * @param {{ localOnly?: boolean, preferConcise?: boolean }} [opts]
     * @returns {{ task: object|null, source: 'explicit'|'idle'|'empty' }}
     */
    next(opts = {}) {
      if (opts.preferConcise) {
        // A brain that just had a slice goes behind the others waiting for their turn.
        const oldest = queue._items
          .filter(({ task }) => RULE_REVIEW_EXECUTORS.has(task.executor))
          .sort((a, b) => String(a.task.updated_at || '').localeCompare(String(b.task.updated_at || '')))[0];
        if (oldest) return { task: queue._items.splice(queue._items.indexOf(oldest), 1)[0].task, source: 'explicit' };
      }
      if (opts.localOnly) {
        // A follower node serves review-class work only. An audit of an archived
        // review is review-class work: leaving it out of this list meant a queued
        // audit could never be selected on any node that is not the leader, which
        // is how five audit batches sat pending while the daemon reported an empty
        // queue with 88 tasks loaded.
        const local = queue._items.findIndex(({ task }) => RULE_REVIEW_EXECUTORS.has(task.executor)
          || ['lesson-review', 'lesson-fix', 'lesson-audit', 'skill-manager'].includes(task.executor)
          || ['lesson-review', 'lesson-fix', 'lesson-audit', 'self-evaluation', 'skill-engineering'].includes(task.category));
        return local < 0 ? { task: null, source: 'empty' } : { task: queue._items.splice(local, 1)[0].task, source: 'explicit' };
      }
      const explicit = queue.dequeue();
      if (explicit) return { task: explicit, source: 'explicit' };

      return { task: null, source: 'empty' };
    },
  };
}
