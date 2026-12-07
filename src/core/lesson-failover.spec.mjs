import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {
  LESSON_FAILOVER_HARNESSES,
  selectLessonRuntime,
  runWithLessonFailover,
} from './lesson-models.mjs';
import {
  MAX_LESSON_HOLD_MS,
  clearLessonHold,
  hasReadyFailoverHarness,
  holdLessons,
  isLessonWorkBlocked,
  isLessonsPaused,
  lessonHoldState,
  readLessonControl,
  setLessonFixHolds,
  setLessonsPaused,
} from './internal-sessions.mjs';

describe('lesson multi-harness failover and bounded holds (LESSON-SLA-01)', () => {
  let brainDir;

  beforeEach(() => {
    brainDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lesson-failover-'));
  });

  afterEach(() => {
    fs.rmSync(brainDir, { recursive: true, force: true });
  });

  it('exports the canonical 6-harness failover pool', () => {
    expect(LESSON_FAILOVER_HARNESSES).toEqual(['codex', 'agy', 'dsh', 'hermes', 'pi', 'claude']);
  });

  it('orders approved harnesses from profile primary then fallbacks and excludes unapproved models', () => {
    const config = {
      agents: [
        { name: 'claude', enabled: true, model: 'claude-haiku-5-5' },
        { name: 'pi', enabled: true },
        { name: 'hermes', enabled: true },
        { name: 'dsh', enabled: true, model: 'deepseek-v4.1-flash' },
        { name: 'agy', enabled: true },
        { name: 'codex', enabled: true, model: 'codex-luna' },
        { name: 'rogue', enabled: true, model: 'unapproved-model' },
        { name: 'disabled-claude', enabled: false, model: 'claude-haiku-5-5' },
      ],
    };
    const profile = {
      primary: { harness: 'codex', provider: 'openai', model: 'codex-luna' },
      fallbacks: [
        { harness: 'agy', provider: 'google', model: 'gemini-4-flash' },
        { provider: 'deepseek', model: 'deepseek-v4.1-flash' },
        { harness: 'hermes', provider: 'openrouter', model: 'hermes-4' },
        { harness: 'pi', provider: 'openrouter', model: 'pi-4' },
        { harness: 'claude', provider: 'anthropic', model: 'claude-haiku-5-5' },
      ],
    };
    const selected = selectLessonRuntime(config, profile);
    expect(selected.agents.map(a => a.name)).toEqual(['codex', 'agy', 'dsh', 'hermes', 'pi', 'claude']);
    expect(selected.agents.find(a => a.name === 'agy').model).toBe('gemini-4-flash');
    expect(selected.agents.find(a => a.name === 'hermes').model).toBe('hermes-4');
    expect(selected.agents.find(a => a.name === 'pi').model).toBe('pi-4');
  });

  it('rejects unapproved model pins even when harness name matches', () => {
    const config = {
      agents: [
        { name: 'codex', enabled: true, model: 'forbidden-paid-model' },
        { name: 'claude', enabled: true, model: 'claude-haiku-5-5' },
      ],
    };
    const profile = {
      primary: { harness: 'codex', model: 'codex-luna' },
      fallbacks: [{ harness: 'claude', model: 'claude-haiku-5-5' }],
    };
    const selected = selectLessonRuntime(config, profile);
    expect(selected.agents.map(a => a.name)).toEqual(['claude']);
  });

  it('immediately fails over across all 6 harnesses until one succeeds in the same attempt', async () => {
    const runtimeConfig = {
      agents: [
        { name: 'codex', enabled: true, model: 'codex-luna' },
        { name: 'agy', enabled: true, model: 'gemini-4-flash' },
        { name: 'dsh', enabled: true, model: 'deepseek-v4.1-flash' },
        { name: 'hermes', enabled: true, model: 'hermes-4' },
        { name: 'pi', enabled: true, model: 'pi-4' },
        { name: 'claude', enabled: true, model: 'claude-haiku-5-5' },
      ],
    };
    const attempts = [];
    const invoke = vi.fn(async (_prompt, _system, cfg) => {
      const name = cfg.agents[0].name;
      if (name === 'codex') throw Object.assign(new Error('Included usage exhausted'), { code: 'REASONING_DEFERRED', retryAfterMs: 3 * 86_400_000 });
      if (name === 'agy') throw Object.assign(new Error('Usage hold until reset'), { failureKind: 'quota', retryAfterMs: 60 * 60_000 });
      if (name === 'dsh') throw Object.assign(new Error('Circuit breaker open'), { code: 'CIRCUIT_BREAKER_TRIPPED' });
      if (name === 'hermes') throw Object.assign(new Error('needs_auth'), { failureKind: 'auth' });
      if (name === 'pi') throw Object.assign(new Error('No configured CLI agent is ready'), { failureKind: 'not-ready' });
      return `ok-from-${name}`;
    });

    const result = await runWithLessonFailover('prompt', 'system', runtimeConfig, {
      invoke,
      onAttempt: attempt => attempts.push(attempt),
    });

    expect(result).toBe('ok-from-claude');
    expect(invoke).toHaveBeenCalledTimes(6);
    expect(attempts.map(a => `${a.harness}:${a.status}`)).toEqual([
      'codex:deferred',
      'agy:deferred',
      'dsh:deferred',
      'hermes:deferred',
      'pi:deferred',
      'claude:succeeded',
    ]);
  });

  it('skips unready harnesses reported by checkHealth and fails over immediately', async () => {
    const runtimeConfig = {
      agents: [
        { name: 'codex', enabled: true, model: 'codex-luna' },
        { name: 'claude', enabled: true, model: 'claude-haiku-5-5' },
      ],
    };
    const invoke = vi.fn(async (_p, _s, cfg) => `ran-${cfg.agents[0].name}`);
    const checkHealth = vi.fn(async agent => agent.name === 'codex'
      ? { ready: false, reason: 'usage threshold reached', retryAfterMs: 90_000 }
      : { ready: true });

    const result = await runWithLessonFailover('p', 's', runtimeConfig, { invoke, checkHealth });
    expect(result).toBe('ran-claude');
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(invoke.mock.calls[0][2].agents[0].name).toBe('claude');
  });

  it('defers with capped retryAfterMs and full heldHarnesses only when every harness defers', async () => {
    const runtimeConfig = {
      agents: LESSON_FAILOVER_HARNESSES.map(name => ({ name, enabled: true, model: `${name}-model` })),
    };
    const invoke = vi.fn(async (_p, _s, cfg) => {
      throw Object.assign(new Error(`${cfg.agents[0].name} quota exhausted`), {
        code: 'REASONING_DEFERRED',
        retryAfterMs: 72 * 60 * 60_000, // 3-day provider reset
      });
    });

    await expect(runWithLessonFailover('p', 's', runtimeConfig, { invoke })).rejects.toMatchObject({
      code: 'REASONING_DEFERRED',
      retryAfterMs: MAX_LESSON_HOLD_MS,
      heldHarnesses: LESSON_FAILOVER_HARNESSES,
    });
    expect(invoke).toHaveBeenCalledTimes(6);
  });

  it('rethrows non-failover errors immediately without masking them', async () => {
    const runtimeConfig = {
      agents: [
        { name: 'codex', enabled: true, model: 'codex-luna' },
        { name: 'claude', enabled: true, model: 'claude-haiku-5-5' },
      ],
    };
    const invoke = vi.fn(async () => { throw new Error('Schema validation failed: missing findings array'); });
    await expect(runWithLessonFailover('p', 's', runtimeConfig, { invoke })).rejects.toThrow('Schema validation failed');
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it('caps automatic holds at MAX_LESSON_HOLD_MS, persists metadata, and unblocks when another harness is ready', () => {
    const now = Date.parse('2026-12-07T05:00:00Z');
    const threeDaysLater = now + 3 * 86_400_000;
    setLessonFixHolds(brainDir, ['/tmp/protected-repo'], true);

    holdLessons(brainDir, threeDaysLater, {
      now,
      reason: 'codex weekly quota exhausted',
      harnesses: ['codex', 'agy'],
    });

    const state = lessonHoldState(brainDir, now + 1000);
    expect(state.held).toBe(true);
    expect(Date.parse(state.heldUntil)).toBe(now + MAX_LESSON_HOLD_MS);
    expect(state.heldReason).toBe('codex weekly quota exhausted');
    expect(state.heldHarnesses).toEqual(['agy', 'codex']);

    // Blocked when only held harnesses are available
    expect(isLessonWorkBlocked(brainDir, now + 1000, { readyHarnesses: ['codex', 'agy'] })).toBe(true);
    // Unblocked immediately when another ready failover harness exists
    expect(hasReadyFailoverHarness(state, ['codex', 'claude'])).toBe(true);
    expect(isLessonWorkBlocked(brainDir, now + 1000, { readyHarnesses: ['codex', 'claude'] })).toBe(false);

    // Clearing the hold preserves fixHoldPaths and explicit pause state
    setLessonsPaused(brainDir, true);
    expect(clearLessonHold(brainDir)).toBe(true);
    expect(lessonHoldState(brainDir, now + 1000).held).toBe(false);
    expect(isLessonsPaused(brainDir)).toBe(true);
    expect(readLessonControl(brainDir).fixHoldPaths).toEqual([path.resolve('/tmp/protected-repo')]);
  });
});
