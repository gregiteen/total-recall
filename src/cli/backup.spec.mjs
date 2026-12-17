import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import backup from './backup.mjs';
import * as cp from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

vi.mock('node:child_process', () => {
  const m = {
    spawnSync: vi.fn(() => ({ status: 0, stdout: Buffer.from(''), stderr: Buffer.from('') })),
  };
  return { ...m, default: m };
});

describe('CLI Backup — tarball mode', () => {
  it('calls tar command for unencrypted backup', async () => {
    const backupSpy = vi.spyOn(cp, 'spawnSync');
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => {});
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const fsExistsSpy = vi.spyOn(fs, 'existsSync').mockReturnValue(true);
    const fsStatSpy = vi.spyOn(fs, 'statSync').mockReturnValue({ size: 1024 });
    const fsMkdirSpy = vi.spyOn(fs, 'mkdirSync').mockImplementation(() => {});

    await backup(['--no-encrypt', '--output', '/tmp/test.tar.gz']);

    expect(backupSpy).toHaveBeenCalled();
    const shCall = backupSpy.mock.calls.find(c => c[0] === 'sh');
    expect(shCall[1][1]).toContain('tar -czf "/tmp/test.tar.gz"');

    exitSpy.mockRestore();
    consoleSpy.mockRestore();
    fsExistsSpy.mockRestore();
    fsStatSpy.mockRestore();
    fsMkdirSpy.mockRestore();
  });
});

describe('CLI Backup — --push-git mode', () => {
  let tmpHome;

  beforeEach(() => {
    vi.clearAllMocks();
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'backup-test-'));
    const testAgentDir = path.join(tmpHome, '.agent');
    fs.mkdirSync(path.join(testAgentDir, 'skills', 'total-recall'), { recursive: true });
    vi.spyOn(os, 'homedir').mockReturnValue(tmpHome);
    process.env._TR_TEST_AGENT_DIR = testAgentDir;
  });

  afterEach(() => {
    delete process.env._TR_TEST_AGENT_DIR;
    fs.rmSync(tmpHome, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it('initialises a git repo and pushes when .git is absent', async () => {
    const spawnMock = vi.spyOn(cp, 'spawnSync').mockImplementation((cmd, args) => {
      // Simulate: which git → ok; all git subcommands succeed
      if (cmd === 'which') return { status: 0, stdout: Buffer.from('/usr/bin/git'), stderr: Buffer.from('') };
      if (cmd === 'git') {
        // status --porcelain should return non-empty so commit is attempted
        if (args.includes('--porcelain')) return { status: 0, stdout: Buffer.from('M file.md'), stderr: Buffer.from('') };
        if (args.includes('rev-parse') && args.includes('HEAD')) return { status: 0, stdout: Buffer.from('a'.repeat(40)), stderr: Buffer.from('') };
        if (args.includes('ls-remote')) return { status: 0, stdout: Buffer.from(spawnMock.mock.calls.filter(c => c[0] === 'git' && c[1].includes('push')).length ? 'a'.repeat(40)+'\trefs/heads/main' : ''), stderr: Buffer.from('') };
        // remote get-url → fail (no remote yet)
        if (args.includes('get-url')) return { status: 1, stdout: Buffer.from(''), stderr: Buffer.from('') };
        return { status: 0, stdout: Buffer.from(''), stderr: Buffer.from('') };
      }
      return { status: 0, stdout: Buffer.from(''), stderr: Buffer.from('') };
    });
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    await backup(['--push-git', 'git@github.com:test/brain.git']);

    const gitCalls = spawnMock.mock.calls.filter(c => c[0] === 'git');
    const subcommands = gitCalls.map(c => c[1].find(a => !a.startsWith('-') && a !== 'git'));
    expect(subcommands).toContain('init');
    expect(subcommands).toContain('add');
    expect(subcommands).toContain('push');

    consoleSpy.mockRestore();
    spawnMock.mockRestore();
  });

  it('pushes a clean vault when the remote is behind (frozen-backup regression)', async () => {
    // Two scheduled jobs sharing the "backup" remote name but pointing at
    // different URLs: whichever ran second re-pointed the remote, saw a clean
    // tree, and returned "nothing to push" — so that destination silently
    // stopped receiving backups for months while every run reported success.
    // A clean tree only means "nothing new to COMMIT", never "remote is current".
    const LOCAL = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    const REMOTE_BEHIND = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
    const spawnMock = vi.spyOn(cp, 'spawnSync').mockImplementation((cmd, args) => {
      if (cmd === 'which') return { status: 0, stdout: Buffer.from('/usr/bin/git'), stderr: Buffer.from('') };
      if (cmd === 'git') {
        if (args.includes('--porcelain')) return { status: 0, stdout: Buffer.from(''), stderr: Buffer.from('') };
        if (args.includes('get-url')) return { status: 0, stdout: Buffer.from('git@github.com:test/brain.git'), stderr: Buffer.from('') };
        if (args.includes('rev-parse')) return { status: 0, stdout: Buffer.from(LOCAL), stderr: Buffer.from('') };
        if (args.includes('ls-remote')) return { status: 0, stdout: Buffer.from(`${spawnMock.mock.calls.some(c => c[0] === 'git' && c[1].includes('push')) ? LOCAL : REMOTE_BEHIND}\trefs/heads/main`), stderr: Buffer.from('') };
        return { status: 0, stdout: Buffer.from(''), stderr: Buffer.from('') };
      }
      return { status: 0, stdout: Buffer.from(''), stderr: Buffer.from('') };
    });
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    await backup(['--push-git', 'git@github.com:test/brain.git']);

    const subcommands = spawnMock.mock.calls.filter(c => c[0] === 'git').map(c => c[1][0]);
    expect(subcommands).toContain('push');

    const output = consoleSpy.mock.calls.flat().join(' ');
    expect(output).toContain('behind');
    expect(output).not.toContain('unchanged');

    consoleSpy.mockRestore();
    spawnMock.mockRestore();
  });

  it('rejects a failed push without forcing history', async () => {
    const mock = vi.spyOn(cp, 'spawnSync').mockImplementation((cmd,args) => {
      const out = (status=0,stdout='') => ({status,stdout:Buffer.from(stdout),stderr:Buffer.from('')});
      if (cmd==='which') return out(0,'/usr/bin/git');
      if (args.includes('get-url')) return out(0,'git@github.com:test/brain.git');
      if (args.includes('rev-parse')&&args.includes('HEAD')) return out(0,'a'.repeat(40));
      if (args.includes('ls-remote')) return out(0,'b'.repeat(40)+'\trefs/heads/main');
      if (args.includes('push')) return out(1);
      return out();
    });
    await expect(backup(['--push-git','backup'])).rejects.toThrow('remote history preserved');
    const pushes=mock.mock.calls.filter(c=>c[0]==='git'&&c[1].includes('push'));
    expect(pushes).toHaveLength(1);
    expect(pushes[0][1]).not.toContain('--force');
    expect(pushes[0][1]).not.toContain('--force-with-lease');
  });

  it('skips commit and push when vault is unchanged', async () => {
    const spawnMock = vi.spyOn(cp, 'spawnSync').mockImplementation((cmd, args) => {
      if (cmd === 'which') return { status: 0, stdout: Buffer.from('/usr/bin/git'), stderr: Buffer.from('') };
      if (cmd === 'git') {
        if (args.includes('--porcelain')) return { status: 0, stdout: Buffer.from(''), stderr: Buffer.from('') };
        if (args.includes('get-url')) return { status: 0, stdout: Buffer.from('git@github.com:test/brain.git'), stderr: Buffer.from('') };
        if (args.includes('rev-parse') && args.includes('HEAD')) return { status: 0, stdout: Buffer.from('a'.repeat(40)), stderr: Buffer.from('') };
        if (args.includes('ls-remote')) return { status: 0, stdout: Buffer.from('a'.repeat(40)+'\trefs/heads/main'), stderr: Buffer.from('') };
        return { status: 0, stdout: Buffer.from(''), stderr: Buffer.from('') };
      }
      return { status: 0, stdout: Buffer.from(''), stderr: Buffer.from('') };
    });
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    await backup(['--push-git', 'git@github.com:test/brain.git']);

    const gitCalls = spawnMock.mock.calls.filter(c => c[0] === 'git');
    const subcommands = gitCalls.map(c => c[1][0]);
    expect(subcommands).not.toContain('push');

    const output = consoleSpy.mock.calls.flat().join(' ');
    expect(output).toContain('unchanged');

    consoleSpy.mockRestore();
    spawnMock.mockRestore();
  });
});
