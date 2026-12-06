import { describe, it, expect } from 'vitest';
import { taskCommands } from './preflight.mjs';

describe('preflight ack names the commands for the task', () => {
  it('returns executable CLI matches for the selected project and preserves capability metadata', async () => {
    const seen = [];
    const query = async (text, options) => {
      seen.push([text, options]);
      return [{ verb: 'total-recall system-monitor cleanup', description: 'Reclaim rebuildable disk space\nmore', usage: 'x', score: 0.9,
        kind: 'cli', state: 'callable', callable: true, provenance: { scope: 'global' } }];
    };
    expect(await taskCommands('free disk space', { query, projectRoot: '/selected/project' })).toEqual([
      { verb: 'total-recall system-monitor cleanup', description: 'Reclaim rebuildable disk space\nmore', usage: 'x',
        kind: 'cli', state: 'callable', callable: true, scope: 'global' },
    ]);
    expect(seen[0][0]).toBe('free disk space');
    expect(seen[0][1].minScore).toBeGreaterThan(0);
    expect(seen[0][1]).toMatchObject({ projectRoot: '/selected/project', actionableOnly: true });
  });

  it('routes "validate an SSSS document" to an executable command, not reference-only exports', async () => {
    const seen = [];
    const query = async (text, options) => {
      seen.push([text, options]);
      return [
        { verb: 'plugin:ssss:export:validateDocument', description: 'Validate SSSS documents', usage: 'plugin:ssss:export:validateDocument',
          kind: 'export', state: 'unsupported', callable: false, provenance: { scope: 'global' } },
        { verb: 'plugin:ssss:export:runConformance', description: 'Run the SSSS reference conformance suite', usage: 'plugin:ssss:export:runConformance',
          kind: 'export', state: 'unsupported', callable: false, provenance: { scope: 'global' } },
        { verb: 'total-recall ssss validate', description: 'Validate an SSSS document', usage: 'total-recall ssss validate --file <document>',
          kind: 'cli', state: 'callable', callable: true, provenance: { scope: 'global' } },
      ];
    };

    expect(await taskCommands('validate an SSSS document', { query, projectRoot: '/selected/project' })).toEqual([
      { verb: 'total-recall ssss validate', description: 'Validate an SSSS document', usage: 'total-recall ssss validate --file <document>',
        kind: 'cli', state: 'callable', callable: true, scope: 'global' },
    ]);
    expect(seen[0]).toEqual(['validate an SSSS document', expect.objectContaining({ projectRoot: '/selected/project', actionableOnly: true })]);
  });

  it('gives nothing for an empty task, a failing index or one slower than its limit', async () => {
    expect(await taskCommands('', { query: async () => [{ verb: 'x' }] })).toEqual([]);
    expect(await taskCommands('t', { query: async () => { throw new Error('no index'); } })).toEqual([]);
    const slow = () => new Promise(resolve => setTimeout(() => resolve([{ verb: 'late' }]), 200));
    expect(await taskCommands('t', { query: slow, timeoutMs: 20 })).toEqual([]);
  });
});
