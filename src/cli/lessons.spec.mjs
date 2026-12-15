import { it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { addTask, listTasks, transitionTaskStatus } from '../core/task-envelope.mjs';
let agent;
beforeEach(() => { agent = fs.mkdtempSync(path.join(os.tmpdir(), 'lesson-cli-')); });
afterEach(() => fs.rmSync(agent, { recursive: true, force: true }));
const run = (args, input = '') => spawnSync(process.execPath, ['bin/total-recall.mjs', 'lessons', ...args], {
  // Pin both agent overrides: without _TR_TEST_AGENT_DIR the CLI resolves the real global brain.
  cwd: process.cwd(), encoding: 'utf8', input, env: { ...process.env, AGENT_DIR: agent, _TR_TEST_AGENT_DIR: agent, TR_META_HARNESS_RUN: '' }, timeout: 15000,
});
it('runs actual hook ticks and session-end history through the CLI in a fixture brain', () => {
  const input = JSON.stringify({ session_id: 's', entries: [{ role: 'user', content: 'Use tabs.' }, { role: 'assistant', content: 'Done.' }] });
  const tick = run(['tick', '--harness', 'hermes', '--interval', '10'], input);
  expect(tick.status, tick.stderr).toBe(0); expect(tick.stdout.trim()).toBe('{}');
  const end = run(['session-end', '--harness', 'hermes'], JSON.stringify({ session_id: 's' }));
  expect(end.status, end.stderr).toBe(0);
  const queue = path.join(agent, 'skills/total-recall/scheduler/queue');
  expect(listTasks(queue)).toHaveLength(1);
  expect(listTasks(queue)[0].payload).toMatchObject({ fromTurn: 1, toTurn: 1 });
});
it('a Metaharness child hook copies and queues nothing', () => {
  const input = JSON.stringify({ session_id: 's', entries: [{ role: 'user', content: 'Use tabs.' }, { role: 'assistant', content: 'Done.' }] });
  const child = spawnSync(process.execPath, ['bin/total-recall.mjs', 'lessons', 'session-end', '--harness', 'claude'], {
    cwd: process.cwd(), encoding: 'utf8', input, env: { ...process.env, AGENT_DIR: agent, TR_META_HARNESS_RUN: '1' }, timeout: 15000 });
  expect(child.status, child.stderr).toBe(0); expect(child.stdout.trim()).toBe('{}');
  expect(fs.existsSync(path.join(agent, 'skills/total-recall/sessions'))).toBe(false);
  expect(listTasks(path.join(agent, 'skills/total-recall/scheduler/queue'))).toHaveLength(0);
});
it('status counts failed lesson reviews in the queue as well as pending and in-progress ones', async () => {
  const queue = path.join(agent, 'skills/total-recall/scheduler/queue');
  const lesson = (slug, status, extra = {}) => addTask({ slug, intent: `Review ${slug}`, kind: 'memory', executor: 'lesson-review',
    category: 'lesson-review', priority: 40, payload: { sessionPath: 's.jsonl', fromTurn: 1, toTurn: 10 }, status, ...extra }, queue);
  lesson('lesson-review-a', 'failed');
  lesson('lesson-review-b', 'pending');
  lesson('lesson-review-c', 'in-progress');
  lesson('lesson-review-d', 'completed');
  // A failed task records its error and retry count through the real status transition.
  const failing = lesson('lesson-review-e', 'pending');
  failing.retry_count = 3;
  failing.last_error = 'Lesson remember failed: exited 1';
  await transitionTaskStatus(queue, failing, 'failed', { expectedStatus: 'pending' });
  addTask({ slug: 'skill-gap-f', intent: 'Close a gap', kind: 'maintenance', executor: 'skill-manager',
    category: 'skill-engineering', status: 'failed', payload: { topic: 'tabs' },
    created_by: 'post-mortem-engine', origin: { agent: 'post-mortem-engine' } }, queue);
  const status = run(['status']);
  expect(status.status, status.stderr).toBe(0);
  const report = JSON.parse(status.stdout);
  expect(report.queue.pending).toBe(1);
  expect(report.queue.inProgress).toBe(1);
  expect(report.queue.failedCount).toBe(3);
  expect(report.queue.failedTasks.map(task => task.slug).sort()).toEqual(['lesson-review-a', 'lesson-review-e', 'skill-gap-f']);
  expect(report.queue.failedTasks.find(task => task.slug === 'lesson-review-e')).toMatchObject({ last_error: 'Lesson remember failed: exited 1', retry_count: 3 });
});
it('prints help offline and fails invalid commands and intervals', () => {
  expect(run(['--help']).status).toBe(0);
  expect(run(['curate', '--help']).status).toBe(0);
  expect(run(['unknown']).status).toBe(1);
  expect(run(['tick', '--session', 's', '--interval', '0']).status).toBe(1);
  expect(run(['curate', '--bad-flag']).status).toBe(1);
});
it('previews and enqueues per-plugin and per-repo CLI curator runs through lessons curate', () => {
  const brainDir = path.join(agent, 'skills/total-recall');
  const pluginRepo = path.join(agent, 'tr-plugin-sample');
  const appRepo = path.join(agent, 'sample-app');
  fs.mkdirSync(path.join(brainDir, 'config'), { recursive: true });
  fs.mkdirSync(path.join(pluginRepo, '.agent/skills/total-recall'), { recursive: true });
  fs.mkdirSync(path.join(appRepo, '.agent/skills/total-recall'), { recursive: true });
  fs.writeFileSync(path.join(pluginRepo, 'plugin.json'), JSON.stringify({ id: 'sample', name: 'Sample Plugin' }));
  fs.writeFileSync(path.join(brainDir, 'config/project-registry.json'), JSON.stringify([
    { name: 'tr-plugin-sample', path: pluginRepo, brainDir: path.join(pluginRepo, '.agent/skills/total-recall') },
    { name: 'sample-app', path: appRepo, brainDir: path.join(appRepo, '.agent/skills/total-recall') },
  ]));

  const preview = run(['curate']);
  expect(preview.status, preview.stderr).toBe(0);
  const previewJson = JSON.parse(preview.stdout);
  expect(previewJson).toMatchObject({ owner: 'composable-cli', enabled: false });
  expect(previewJson.counts).toMatchObject({ totalTargets: 2, enabled: 0, plugins: 1, repos: 1, due: 0, pending: 0 });

  const idle = run(['curate', '--apply', '--kind', 'plugin']);
  expect(idle.status, idle.stderr).toBe(0);
  expect(JSON.parse(idle.stdout)).toMatchObject({ owner: 'composable-cli', enabled: false, disabled: true, queued: [] });
  const toggledOn = run(['curate', '--on']);
  expect(toggledOn.status, toggledOn.stderr).toBe(0);
  expect(JSON.parse(toggledOn.stdout)).toMatchObject({ owner: 'composable-cli', enabled: true });
  const toggledOff = run(['curate', '--off', '--all-repos']);
  expect(toggledOff.status, toggledOff.stderr).toBe(0);
  expect(JSON.parse(toggledOff.stdout)).toMatchObject({ owner: 'composable-cli', enabled: false });
  const applied = run(['curate', '--apply', '--force', '--kind', 'plugin']);
  expect(applied.status, applied.stderr).toBe(0);
  const appliedJson = JSON.parse(applied.stdout);
  expect(appliedJson.queued).toHaveLength(1);
  expect(appliedJson.queued[0]).toMatchObject({ id: 'plugin:sample', kind: 'plugin' });

  const status = run(['status']);
  expect(status.status, status.stderr).toBe(0);
  const statusJson = JSON.parse(status.stdout);
  expect(statusJson.cliCurator).toMatchObject({ totalTargets: 2, plugins: 1, repos: 1, pending: 1 });
  expect(run(['expire', '--max-age-hours', '0']).status).toBe(1);
  expect(run(['audit', '--limit', '0']).status).toBe(1);
});

it('expires stale pending lesson reviews through the CLI and reports expired count in status', () => {
  const queue = path.join(agent, 'skills/total-recall/scheduler/queue');
  const stale = addTask({
    slug: 'lesson-review-111122223333-1-2',
    intent: 'Stale review',
    kind: 'memory',
    executor: 'lesson-review',
    category: 'lesson-review',
    priority: 40,
    payload: { sessionPath: 's.jsonl', fromTurn: 1, toTurn: 2 },
  }, queue);
  const oldIso = new Date(Date.now() - 2 * 3_600_000).toISOString();
  fs.writeFileSync(stale._filepath, fs.readFileSync(stale._filepath, 'utf8')
    .replace(/created_at: .*/g, `created_at: '${oldIso}'`)
    .replace(/updated_at: .*/g, `updated_at: '${oldIso}'`));

  const expired = run(['expire']);
  expect(expired.status, expired.stderr).toBe(0);
  const expiredReport = JSON.parse(expired.stdout);
  expect(expiredReport.expired).toEqual(['lesson-review-111122223333-1-2']);

  const status = run(['status']);
  expect(status.status, status.stderr).toBe(0);
  const statusReport = JSON.parse(status.stdout);
  // The default window is the operator's 30-minute archive window, not an hour.
  expect(statusReport.queueMaxAgeHours).toBe(0.5);
  expect(statusReport.queue.expired).toBe(1);
  expect(statusReport.queue.pending).toBe(0);
});
