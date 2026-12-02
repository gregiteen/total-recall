import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { describe, it, expect } from 'vitest';
import { listPlugins } from './list.mjs';
import { DEFAULT_PLUGIN_IDS } from '../../core/default-plugins.mjs';

const cli = path.resolve('bin/total-recall.mjs');

describe('list.mjs', () => {
  it('exports listPlugins function', () => {
    expect(listPlugins).toBeDefined();
    expect(typeof listPlugins).toBe('function');
  });

  it('reports a missing shared Git default and restores it from the bundle', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-default-plugins-'));
    const agent = path.join(home, '.agent');
    const run = (...args) => spawnSync(process.execPath, [cli, ...args], {
      cwd: home, encoding: 'utf8', timeout: 20_000,
      env: { ...process.env, HOME: home, AGENT_DIR: agent, _TR_TEST_AGENT_DIR: agent,
        TR_RUNTIME_PLUGINS_DIR: '', TR_SECRETS_BRAIN: '', TR_SYNC_REPOS: '' },
    });
    try {
      const before = run('plugin', 'list', '--json');
      expect(before.status, before.stderr).toBe(0);
      expect(JSON.parse(before.stdout).find(plugin => plugin.id === 'git')).toMatchObject({
        core: true, default_installation: { status: 'missing', repair: 'total-recall update --defaults' },
      });
      expect(run('plugin', 'list').stdout).toContain('Default plugin git is missing');
      const doctor = run('doctor');
      expect(doctor.status).toBe(1);
      expect(doctor.stdout).toContain('Default plugin git is missing');
      const statusBefore = run('update', '--status', '--json');
      expect(statusBefore.status, statusBefore.stderr).toBe(0);
      expect(JSON.parse(statusBefore.stdout).default_plugin_gaps).toContainEqual(expect.objectContaining({
        id: 'git', status: 'missing',
      }));

      const refresh = run('update', '--defaults', '--json');
      expect(refresh.status, refresh.stderr || refresh.stdout).toBe(0);
      expect(JSON.parse(refresh.stdout)).toMatchObject({ failed: 0, records: expect.arrayContaining(['git']) });
      const after = run('plugin', 'list', '--json');
      expect(after.status, after.stderr).toBe(0);
      const installed = JSON.parse(after.stdout);
      for (const id of DEFAULT_PLUGIN_IDS) {
        const plugin = installed.find(entry => entry.id === id);
        expect(plugin).toMatchObject({ core: true, scope: 'global', valid: true, source: { kind: 'bundled' } });
        expect(plugin.default_installation).toBeUndefined();
      }
      const statusAfter = run('update', '--status', '--json');
      expect(statusAfter.status, statusAfter.stderr).toBe(0);
      expect(JSON.parse(statusAfter.stdout).default_plugin_gaps).toEqual([]);
      expect(run('doctor').stdout).not.toContain('Default plugin git is missing');
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  }, 60_000);
});
