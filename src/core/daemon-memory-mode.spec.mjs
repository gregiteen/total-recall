import { describe, it, expect, vi } from 'vitest';
import { daemonMode, memoryMaintenancePass, runMemoryMaintenanceLoop } from './daemon-memory-mode.mjs';

describe('explicit memory-only daemon', () => {
  it('accepts explicit modes and rejects unknown values before boot', () => {
    expect(daemonMode('full')).toBe('full');
    expect(daemonMode('memory-only')).toBe('memory-only');
    expect(() => daemonMode('typo')).toThrow(/refusing/);
  });
  it('only runs ingestion, repo sync and non-semantic compilation', async () => {
    const calls = [];
    const paths = { sessionsDir: 'sessions', vaultDir: 'vault', skillsDir: 'skills', derivedDir: 'derived', instructionsFile: 'instructions' };
    await memoryMaintenancePass({
      paths,
      ingest: async p => { calls.push(['ingest', p]); return {}; },
      sync: async () => { calls.push(['sync']); return {}; },
      compile: async p => { calls.push(['compile', p]); return {}; },
    });
    expect(calls).toEqual([['ingest','sessions'],['sync'],['compile',{vaultDir:'vault',skillsDir:'skills',derivedDir:'derived',instructionsFile:'instructions',semantic:false}]]);
  });
  it('stops between phases on shutdown', async () => {
    let running = true;
    const sync = vi.fn(), compile = vi.fn();
    await memoryMaintenancePass({ paths: {}, running: () => running, ingest: () => { running = false; }, sync, compile });
    expect(sync).not.toHaveBeenCalled();
    expect(compile).not.toHaveBeenCalled();
  });
  it('reports failed passes and exits when ownership is lost', async () => {
    let count = 0;
    const pass = vi.fn(async () => { throw new Error('fixture'); });
    const report = vi.fn();
    const sleep = vi.fn();
    expect(await runMemoryMaintenanceLoop({ pass, report, sleep, running: () => true, assertOwner: () => count++ ? 'duplicate' : 'owner' })).toBe('duplicate');
    expect(pass).toHaveBeenCalledTimes(1);
    expect(report).toHaveBeenCalledWith({ok:false,error:'fixture'});
    expect(sleep).toHaveBeenCalledWith(60000);
  });
});
