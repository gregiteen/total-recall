import { afterAll, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { brainDir } from './config.mjs';
import { createSnapshot, rollbackVault } from './snapshot.mjs';

vi.mock('./config.mjs', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  return { brainDir: fs.mkdtempSync(path.join(os.tmpdir(), 'tr-restore-fixture-')) };
});
vi.mock('./logger.mjs', () => ({logger: {info: vi.fn(), error: vi.fn()}}));
afterAll(() => fs.rmSync(brainDir, {recursive: true, force: true}));

function fixture(name) {
  const vault = path.join(brainDir, name);
  fs.mkdirSync(vault);
  const file = path.join(vault, 'memory.md');
  fs.writeFileSync(file, 'before');
  const snapshot = createSnapshot('fixture', vault);
  expect(snapshot.success).toBe(true);
  fs.writeFileSync(file, 'current');
  return {vault, file, snapshot};
}

describe('staged snapshot recovery with real archives', () => {
  it('preserves the current vault if extraction fails', () => {
    const {file, snapshot} = fixture('corrupt');
    fs.writeFileSync(snapshot.path, 'not an archive');
    const result = rollbackVault(snapshot.snapshot_id);
    expect(result.success).toBe(false);
    expect(result.error).toContain('tar extraction failed');
    expect(fs.readFileSync(file, 'utf8')).toBe('current');
  });
  it('restores the original vault if candidate promotion fails', () => {
    const {vault, file, snapshot} = fixture('promotion-failure');
    const originalRename = fs.renameSync;
    const spy = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (path.basename(from) === 'candidate' && to === vault) throw new Error('fixture promotion failure');
      return originalRename(from, to);
    });
    try {
      const result = rollbackVault(snapshot.snapshot_id);
      expect(result.success).toBe(false);
      expect(result.error).toContain('fixture promotion failure');
      expect(fs.readFileSync(file, 'utf8')).toBe('current');
    } finally { spy.mockRestore(); }
  });
  it('retains the original directory if both promotion and reversal fail', () => {
    const {vault, snapshot} = fixture('reversal-failure');
    const originalRename = fs.renameSync;
    let retained;
    const spy = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (to === vault) throw new Error('fixture rename failure');
      if (from === vault) retained = to;
      return originalRename(from, to);
    });
    try {
      const result = rollbackVault(snapshot.snapshot_id);
      expect(result.success).toBe(false);
      expect(result.error).toContain('original vault retained');
      expect(result.error).toContain(retained);
      expect(fs.readFileSync(path.join(retained, 'memory.md'), 'utf8')).toBe('current');
    } finally { spy.mockRestore(); }
  });
  it('restores a valid archive and retains the prior vault', () => {
    const {file, snapshot} = fixture('valid');
    const result = rollbackVault(snapshot.snapshot_id);
    expect(result.success).toBe(true);
    expect(fs.readFileSync(file, 'utf8')).toBe('before');
    expect(fs.readFileSync(path.join(result.previous_vault_dir, 'memory.md'), 'utf8')).toBe('current');
  });
});
