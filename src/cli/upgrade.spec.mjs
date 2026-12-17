import { describe, it, expect, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import upgrade from './upgrade.mjs';

vi.mock('../core/plugin-runtime.mjs', async importOriginal => {
  const actual = await importOriginal();
  return {
    ...actual,
    loadPluginModule: async (...args) => args[0] === 'auth' && args[1] === 'crypto'
      ? { verifySignature: () => true }
      : actual.loadPluginModule(...args),
  };
});

describe('upgrade.mjs', () => {
  it('exports default', () => {
    expect(upgrade).toBeDefined();
  });

  it('fails closed rather than claiming an unapplied signed migration succeeded', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-upgrade-spec-'));
    const release = path.join(dir, 'release.json');
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const exit = vi.spyOn(process, 'exit').mockImplementation(code => {
      throw new Error('exit:' + code);
    });
    try {
      fs.writeFileSync(release, JSON.stringify({ version: '3', schema_version: 3, signature: 'fixture' }));
      await expect(upgrade(['--protocol', release])).rejects.toThrow('exit:1');
      expect(error.mock.calls.flat().join(' ')).toContain('No protocol migration executor');
      expect(error.mock.calls.flat().join(' ')).not.toContain('Vault protocol upgraded successfully');
    } finally {
      exit.mockRestore();
      error.mockRestore();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
