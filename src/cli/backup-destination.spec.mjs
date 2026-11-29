import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveBackupOutput, configuredBackupDir } from './backup.mjs';

const dirs = [];
afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'backup-dest-')); dirs.push(d); return d; };
const now = new Date('2026-11-29T20:00:00Z');

describe('backup destination', () => {
  it('defaults to the home folder when no backup folder is configured', () => {
    const home = tmp();
    expect(resolveBackupOutput({ encrypt: false, backupDir: null, home, now })).toBe(path.join(home, 'total-recall-backup-2026-11-29T20-00-00-000Z.tar.gz'));
  });

  it('defaults to the configured backup folder on another drive', () => {
    const home = tmp(), external = tmp();
    const deviceFn = p => (path.resolve(p).startsWith(external) ? 2 : 1);
    expect(resolveBackupOutput({ encrypt: true, backupDir: external, home, now, deviceFn }))
      .toBe(path.join(external, 'total-recall-backup-2026-11-29T20-00-00-000Z.tar.gz.gpg'));
  });

  it('refuses any destination on the home drive once a backup folder is configured', () => {
    const home = tmp(), external = tmp();
    const deviceFn = p => (path.resolve(p).startsWith(external) ? 2 : 1);
    expect(() => resolveBackupOutput({ output: path.join(home, 'x.tar.gz'), encrypt: false, backupDir: external, home, now, deviceFn }))
      .toThrow(/not the drive that holds/);
    // A backup folder that is itself on the home drive cannot be used either.
    expect(() => resolveBackupOutput({ encrypt: false, backupDir: home, home, now, deviceFn: () => 1 })).toThrow(/not the drive/);
  });

  it('refuses when the backup drive is not connected', () => {
    const home = tmp();
    expect(() => resolveBackupOutput({ encrypt: false, backupDir: path.join(home, 'unplugged', 'Backups'), home, now }))
      .toThrow(/not available/);
  });

  it('reads TR_BACKUP_DIR first', async () => {
    expect(await configuredBackupDir({ TR_BACKUP_DIR: '/Volumes/Drive/Backups' })).toBe('/Volumes/Drive/Backups');
  });
});
