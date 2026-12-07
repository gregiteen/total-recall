import { it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { addTask, listTasks } from './task-envelope.mjs';
import { parseArgs, run } from '../../scaffold/.agent/skills/total-recall/plugins/automations/cli.mjs';
import { pruneQueues, queueStatus } from '../../scaffold/.agent/skills/total-recall/plugins/automations/adapters.mjs';

let brain, queueDir;
const config = () => ({ getActiveBrains: () => ({ global: { layer: 'global', brainDir: brain } }) });
const root = path.resolve(import.meta.dirname, '../..');
beforeEach(() => { brain = fs.mkdtempSync(path.join(os.tmpdir(), 'automations-queue-')); queueDir = path.join(brain, 'scheduler/queue'); });
afterEach(() => fs.rmSync(brain, { recursive: true, force: true }));

it('parses queue prune and refuses unknown or conflicting options', () => {
  expect(parseArgs(['queue', 'prune'])).toMatchObject({ command: 'queue', apply: false });
  expect(parseArgs(['queue', 'prune', '--apply', '--json'])).toMatchObject({ apply: true });
  expect(() => parseArgs(['queue', 'prune', '--apply', '--dry-run'])).toThrow(/not both/);
  expect(() => parseArgs(['queue', 'prune', '--force'])).toThrow(/Unknown option/);
  expect(() => parseArgs(['queue', 'drop'])).toThrow(/only: prune/);
});

it('prunes through the core owner and status reports pendingCount and queueDepthWarning', async () => {
  for (let i = 0; i < 150; i++) addTask({ slug: `skill-gap-${i}`, intent: `t${i}`, executor: 'skill-manager', kind: 'maintenance', payload: { topic: `t${i}` } }, queueDir);
  expect(await queueStatus(root, { config: config() })).toMatchObject({ pendingCount: 150, queueDepthWarning: true });
  const dry = await pruneQueues(root, { config: config() });
  expect(dry.brains[0]).toMatchObject({ applied: false, cancelled: 0 });
  expect(listTasks(queueDir)).toHaveLength(150);
  const done = await pruneQueues(root, { apply: true, config: config() });
  expect(done.ok).toBe(true);
  const status = await queueStatus(root, { config: config() });
  expect(status.pendingCount).toBeLessThan(100);
  expect(status.queueDepthWarning).toBe(false);
});

it('runs queue prune from the CLI with an exit code on failure', async () => {
  const out = [];
  let code = 0;
  await run(['queue', 'prune', '--apply'], { packageRoot: root, write: text => out.push(text), setExitCode: c => { code = c; },
    pruneQueues: async () => ({ ok: false, applied: true, brains: [] }) });
  expect(JSON.parse(out[0])).toMatchObject({ applied: true });
  expect(code).toBe(1);
});
