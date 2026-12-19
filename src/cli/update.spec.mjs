import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { parseArgs } from './update.mjs';

describe('update CLI', () => {
  it('isolates native repair from other update modes', () => {
    expect(parseArgs(['--repair-native']).repairNative).toBe(true);
    expect(parseArgs(['--repair-native', '--apply', '--json']).apply).toBe(true);
    for (const flag of ['--global-packages', '--automatic', '--dry-run', '--force', '--unknown']) {
      expect(() => parseArgs(['--repair-native', '--apply', flag])).toThrow(/repair-native/);
    }
  });
  it('parseArgs defaults', () => {
    expect(parseArgs([])).toEqual({
      apply: false,
      force: false,
      dryRun: false,
      help: false,
      repos: [],
      installAutopull: false,
      port: null,
      noBuild: false,
      allBrains: false,
      json: false,
      automatic: false,
      status: false,
      localOnly: false,
      defaults: false,
    });
  });

  it('parseArgs --defaults asks for the bundled default refresh', () => {
    const o = parseArgs(['--defaults', '--json', '--repo', '/a']);
    expect(o.defaults).toBe(true);
    expect(o.json).toBe(true);
    expect(o.repos).toEqual(['/a']);
  });

  it('parseArgs --install-autopull with port and no-build', () => {
    const o = parseArgs(['--install-autopull', '--port', '3900', '--no-build', '--dry-run']);
    expect(o.installAutopull).toBe(true);
    expect(o.port).toBe(3900);
    expect(o.noBuild).toBe(true);
    expect(o.dryRun).toBe(true);
  });

  it('parseArgs apply/force/repo/help', () => {
    const o = parseArgs(['--apply', '--force', '--repo', '/tmp/app', '--help']);
    expect(o.apply).toBe(true);
    expect(o.force).toBe(true);
    expect(o.repos).toEqual(['/tmp/app']);
    expect(o.help).toBe(true);
  });

  it('parseArgs --install alias and dry-run', () => {
    const o = parseArgs(['--install', '--dry-run', '--repo', '/a', '--repo', '/b']);
    expect(o.apply).toBe(true);
    expect(o.dryRun).toBe(true);
    expect(o.repos).toEqual(['/a', '/b']);
  });

  it('default export is a function', async () => {
    const mod = await import('./update.mjs');
    expect(typeof mod.default).toBe('function');
  });
});
