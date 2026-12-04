// @vitest-environment node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { deferLessons, resolveLessonRuntime, runLessonBranches, selectLessonRuntime } from './lesson-models.mjs';

const profile = { key: 'total-recall/lessons', primary: { provider: 'anthropic', model: 'preferred' },
  fallbacks: [{ provider: 'agy', model: 'second' }, { provider: 'openai', model: 'third' }] };
const config = { agents: [{ name: 'codex' }, { name: 'agy' }, { name: 'claude', model: 'preferred' },
  { name: 'pi', model: 'preferred' }] };
let brainDir;
beforeEach(() => { brainDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lesson-branches-')); });
afterEach(() => fs.rmSync(brainDir, { recursive: true, force: true }));

it('uses the exact owner request and profile order, including approved targets without a local pin', async () => {
  const owner = { id: 'ai-models', valid: true };
  const run = vi.fn(async () => ({ ok: true, stdout: JSON.stringify({ ok: true, profile }) }));
  const resolved = await resolveLessonRuntime(config, { cwd: brainDir, discover: () => [owner], run });
  expect(run).toHaveBeenCalledWith(owner, { cwd: brainDir, subcommand: 'profile', args: ['get', '--app', 'total-recall', '--use', 'lessons', '--json'] });
  expect(resolved.agents.map(agent => [agent.name, agent.model])).toEqual([['claude', 'preferred'], ['agy', 'second'], ['codex', 'third']]);
  expect(resolved.unprofiled).toMatchObject([{ name: 'pi' }]);
});

it('keeps a failed profile lookup recoverable and never admits a different provider by model name', async () => {
  const run = async () => ({ ok: false, stdout: '{"ok":false,"code":"not_found"}' });
  await expect(resolveLessonRuntime(config, { cwd: brainDir, discover: () => [{ id: 'ai-models', valid: true }], run }))
    .rejects.toMatchObject({ code: 'REASONING_DEFERRED', message: expect.stringContaining('not_found') });
  const runtime = selectLessonRuntime(config, { primary: { provider: 'openrouter', model: 'preferred' },
    fallbacks: [{ provider: 'openai', model: 'third', credential: 'METERED' }] });
  expect(runtime.agents).toEqual([]);
  expect(runtime.branches.every(branch => branch.excluded)).toBe(true);
});

it('tries branches in order, records separate reasons and returns to the preferred branch after recovery', async () => {
  const runtime = selectLessonRuntime(config, profile);
  let clock = Date.parse('2026-12-04T10:00:00Z');
  const attempts = [];
  const call = vi.fn(async (_prompt, _system, { agents: [agent] }) => {
    if (agent.name === 'claude' && clock < Date.parse('2026-12-04T10:02:00Z')) throw deferLessons('throttled', 120_000);
    if (agent.name === 'agy') throw Object.assign(new Error('did not report a version'), { failureKind: 'not-ready' });
    return agent.name;
  });
  const reason = () => runLessonBranches('review', 'guard', runtime, { attempts, brainDir, call, now: () => clock });
  expect(await reason()).toBe('codex');
  expect(attempts.map(({ harness, status }) => [harness, status])).toEqual([
    ['claude', 'unavailable'], ['agy', 'unavailable'], ['codex', 'succeeded'],
  ]);
  clock += 10_000;
  expect(await reason()).toBe('codex');
  expect(call).toHaveBeenCalledTimes(4);
  expect(attempts.slice(-3).map(row => row.status)).toEqual(['cooldown', 'cooldown', 'succeeded']);
  clock += 110_000;
  expect(await reason()).toBe('claude');
  expect(attempts.at(-1)).toMatchObject({ harness: 'claude', status: 'recovered', previousRetryAt: '2026-12-04T10:02:00.000Z' });
  expect(call).toHaveBeenCalledTimes(5);
});

it('records the earliest recovery when all branches are unavailable and suppresses repeated probes', async () => {
  const runtime = selectLessonRuntime(config, profile);
  const now = () => Date.parse('2026-12-04T10:00:00Z');
  const attempts = [];
  const call = vi.fn(async (_prompt, _system, { agents: [agent] }) => {
    throw deferLessons(agent.name, agent.name === 'agy' ? 20_000 : 80_000);
  });
  const reason = () => runLessonBranches('review', 'guard', runtime, { attempts, brainDir, call, now });
  await expect(reason()).rejects.toMatchObject({ code: 'REASONING_DEFERRED', retryAfterMs: 20_000 });
  await expect(reason()).rejects.toMatchObject({ code: 'REASONING_DEFERRED', retryAfterMs: 20_000 });
  expect(call).toHaveBeenCalledTimes(3);
  expect(attempts.slice(-3).map(row => row.status)).toEqual(['cooldown', 'cooldown', 'cooldown']);
});
