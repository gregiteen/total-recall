// @vitest-environment node
import { describe, it, expect, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { daemonMode, resolveDaemonMode, setDaemonMode, memoryMaintenancePass, runMemoryMaintenanceLoop } from './daemon-memory-mode.mjs';

describe('explicit memory-only daemon', () => {
  it('accepts explicit modes and rejects unknown values before boot', () => {
    expect(daemonMode('full')).toBe('full');
    expect(daemonMode('memory-only')).toBe('memory-only');
    expect(() => daemonMode('typo')).toThrow(/refusing/);
  });
  it('persists the restriction across fresh reads and cannot be weakened by a full environment setting', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-daemon-mode-'));
    try {
      expect(resolveDaemonMode(dir, 'full')).toBe('full');
      setDaemonMode(dir, 'memory-only');
      expect(resolveDaemonMode(dir, 'full')).toBe('memory-only');
      expect(resolveDaemonMode(dir, 'memory-only')).toBe('memory-only');
      setDaemonMode(dir, 'full');
      expect(resolveDaemonMode(dir, 'full')).toBe('full');
      expect(resolveDaemonMode(dir, 'memory-only')).toBe('memory-only');
      expect(() => setDaemonMode(dir, 'typo')).toThrow();
      fs.writeFileSync(path.join(dir, 'config', 'daemon-mode'), '');
      expect(() => resolveDaemonMode(dir, 'full')).toThrow(/refusing/);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
  it('preserves the restriction across executable restarts and replacement of the package tree', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-daemon-upgrade-'));
    try {
      const brain = path.join(root, 'brain');
      const first = path.join(root, 'old-package');
      const next = path.join(root, 'new-package');
      const modulePath = fileURLToPath(new URL('./daemon-memory-mode.mjs', import.meta.url));
      for (const dir of [first, next]) {
        fs.mkdirSync(dir);
        fs.copyFileSync(modulePath, path.join(dir, 'daemon-memory-mode.mjs'));
      }
      const probe = (dir, requested) => {
        const env = { ...process.env };
        delete env.TR_DAEMON_MODE;
        if (requested !== undefined) env.TR_DAEMON_MODE = requested;
        const result = spawnSync(process.execPath, ['--input-type=module', '-e',
          "import { resolveDaemonMode } from './daemon-memory-mode.mjs'; console.log(resolveDaemonMode(process.argv[1]));", brain],
        { cwd: dir, env, encoding: 'utf8' });
        expect(result.status, result.stderr).toBe(0);
        return result.stdout.trim();
      };
      setDaemonMode(brain, 'memory-only');
      expect(probe(first)).toBe('memory-only');
      expect(probe(next, 'full')).toBe('memory-only');
      expect(probe(first, 'full')).toBe('memory-only');
      setDaemonMode(brain, 'full');
      expect(probe(next)).toBe('full');
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
  it('fails closed if the persisted mode is unreadable or invalid', () => {
    expect(() => resolveDaemonMode('/fixture', 'full', () => { throw Object.assign(new Error('denied'), { code: 'EACCES' }); })).toThrow('denied');
    expect(() => resolveDaemonMode('/fixture', 'full', () => 'typo')).toThrow(/refusing/);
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
