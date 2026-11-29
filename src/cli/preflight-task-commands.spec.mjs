import { describe, it, expect } from 'vitest';
import { taskCommands } from './preflight.mjs';

describe('preflight ack names the commands for the task', () => {
  it('returns the CLI index matches for the task text', async () => {
    const seen = [];
    const query = async (text, options) => {
      seen.push([text, options]);
      return [{ verb: 'total-recall system-monitor cleanup', description: 'Reclaim rebuildable disk space\nmore', usage: 'x', score: 0.9 }];
    };
    expect(await taskCommands('free disk space', { query })).toEqual([
      { verb: 'total-recall system-monitor cleanup', description: 'Reclaim rebuildable disk space\nmore', usage: 'x' },
    ]);
    expect(seen[0][0]).toBe('free disk space');
    expect(seen[0][1].minScore).toBeGreaterThan(0);
  });

  it('gives nothing for an empty task, a failing index or one slower than its limit', async () => {
    expect(await taskCommands('', { query: async () => [{ verb: 'x' }] })).toEqual([]);
    expect(await taskCommands('t', { query: async () => { throw new Error('no index'); } })).toEqual([]);
    const slow = () => new Promise(resolve => setTimeout(() => resolve([{ verb: 'late' }]), 200));
    expect(await taskCommands('t', { query: slow, timeoutMs: 20 })).toEqual([]);
  });
});
