import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
const hostPolicy = vi.hoisted(() => ({ disabled: false }));
vi.mock('../core/local-daemon-policy.mjs', () => ({
  localDaemonDisabled: () => hostPolicy.disabled,
  assertLocalDaemonAllowed: () => { if (hostPolicy.disabled) throw new Error('Local daemon disabled'); }
}));
vi.mock('node:os', () => ({ default: { platform: () => 'darwin', homedir: () => '/fixture' } }));
vi.mock('node:fs', () => ({ default: { existsSync: () => true, accessSync: () => {}, constants: { X_OK: 1 }, statSync: () => ({ isFile: () => true }) } }));
vi.mock('node:child_process', () => {
  const methods = { execSync: vi.fn(), execFileSync: vi.fn(), spawnSync: vi.fn(), spawn: vi.fn() };
  return { ...methods, default: methods };
});
vi.mock('./agent-dir.mjs', () => ({ resolveBrainDir: () => '/fixture/brain' }));
vi.mock('../core/daemon-control.mjs', () => ({ startDaemon: vi.fn(), stopDaemon: vi.fn(), readPid: vi.fn(), getDaemonObservation: vi.fn() }));
import { execSync, execFileSync, spawnSync } from 'node:child_process';
import { getDaemonObservation, startDaemon, stopDaemon } from '../core/daemon-control.mjs';
import daemon, { requireDaemonUnit } from './daemon.mjs';

describe('daemon manager ownership', () => {
  beforeEach(() => { hostPolicy.disabled = false; vi.clearAllMocks(); });
  afterEach(() => { vi.restoreAllMocks(); });
  it.each(['start', 'ensure'])('refuses %s when host policy disables local daemon', async command => {
    hostPolicy.disabled = true;
    await expect(daemon([command])).rejects.toThrow('Local daemon disabled');
    expect(spawnSync).not.toHaveBeenCalled();
    expect(execFileSync).not.toHaveBeenCalled();
  });
  for (const status of ['conflict', 'unknown']) {
    it.each(['start', 'ensure', 'stop'])(`refuses managed %s on ${status} without manager mutation`, async command => {
      getDaemonObservation.mockReturnValue({ status, reason: 'foreign-pid', expected_entry: '/own/daemon', entry: '/other/daemon' });
      await expect(daemon([command])).rejects.toThrow('refused');
      expect(execSync).not.toHaveBeenCalled();
      expect(execFileSync).not.toHaveBeenCalled();
      expect(spawnSync).not.toHaveBeenCalled();
      expect(startDaemon).not.toHaveBeenCalled();
      expect(stopDaemon).not.toHaveBeenCalled();
    });
  }
  it('reports shared observation separately from manager registration', async () => {
    const observation = { status: 'unknown', reason: 'process-identity-unavailable' };
    getDaemonObservation.mockReturnValue(observation);
    spawnSync.mockReturnValue({ status: 1, stdout: '' });
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await daemon(['status']);
    expect(JSON.parse(log.mock.calls[0][0])).toEqual({ daemon: observation });
  });
  const launchctlCalls = () => spawnSync.mock.calls.filter(([cmd]) => cmd === 'launchctl').map(([, args]) => args);
  it('stop disables and unloads the launchd job so KeepAlive cannot restart it', async () => {
    getDaemonObservation.mockReturnValue({ status: 'running' });
    let loaded = true;
    spawnSync.mockImplementation((cmd, args) => {
      if (args[0] === 'bootout') loaded = false;
      return { status: args[0] === 'print' ? (loaded ? 0 : 113) : 0, stdout: '', stderr: '' };
    });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await daemon(['stop']);
    const target = `gui/${process.getuid()}/com.totalrecall.daemon`;
    expect(launchctlCalls()).toEqual([['disable', target], ['print', target], ['bootout', target], ['print', target]]);
  });
  it('stop fails loudly when launchctl fails', async () => {
    getDaemonObservation.mockReturnValue({ status: 'running' });
    spawnSync.mockImplementation((cmd, args) => ({ status: args[0] === 'bootout' ? 5 : 0, stdout: '', stderr: 'Boot-out failed: 5' }));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(daemon(['stop'])).rejects.toThrow('launchctl bootout failed: Boot-out failed: 5');
  });
  it('start re-enables, bootstraps when unloaded and kickstarts', async () => {
    getDaemonObservation.mockReturnValue({ status: 'stopped' });
    // plutil reads a healthy job whose executable is a stable, non-Cellar path, so nothing is repaired.
    spawnSync.mockImplementation((cmd, args) => (cmd === 'plutil'
      ? { status: 0, stdout: JSON.stringify({ ProgramArguments: ['/opt/homebrew/bin/node', 'daemon-loop.mjs'] }), stderr: '' }
      : { status: args[0] === 'print' ? 113 : 0, stdout: '', stderr: '' }));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await daemon(['start']);
    // The first print reads the loaded program before enable; it is read-only and never reloads a matching job.
    expect(launchctlCalls().map(args => args[0])).toEqual(['print', 'enable', 'print', 'bootstrap', 'kickstart']);
    expect(launchctlCalls()[3]).toEqual(['bootstrap', `gui/${process.getuid()}`, '/fixture/Library/LaunchAgents/com.totalrecall.daemon.plist']);
  });
});

describe('systemd ensure without a daemon unit', () => {
  const show = (result) => vi.fn(() => ({ status: 0, stdout: '', stderr: '', ...result }));
  it('passes when the unit is loaded', () => {
    const run = show({ stdout: 'loaded\n' });
    expect(() => requireDaemonUnit(run)).not.toThrow();
    expect(run).toHaveBeenCalledWith('systemctl', ['show', 'total-recall-daemon', '--property=LoadState', '--value'], { encoding: 'utf8' });
  });
  it('refuses before stopping anything when the brain server owns the daemon', () => {
    expect(() => requireDaemonUnit(show({ stdout: 'not-found\n' }))).toThrow(/no total-recall-daemon unit \(LoadState not-found\).*Nothing was stopped/);
  });
  it('fails when systemd cannot be asked', () => {
    expect(() => requireDaemonUnit(show({ status: 1 }))).toThrow('Cannot inspect managed daemon');
  });
});
