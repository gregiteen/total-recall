import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { localDaemonDisabled, assertLocalDaemonAllowed } from './local-daemon-policy.mjs';
describe('host-local daemon opt-out', () => {
  it('defaults to allowed, and refuses when the persistent marker exists', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-daemon-policy-'));
    try {
      expect(localDaemonDisabled({ home })).toBe(false);
      expect(() => assertLocalDaemonAllowed({ home })).not.toThrow();
      fs.mkdirSync(path.join(home, '.agent/config'), { recursive: true });
      fs.writeFileSync(path.join(home, '.agent/config/local-daemon-disabled'), '');
      expect(localDaemonDisabled({ home })).toBe(true);
      expect(() => assertLocalDaemonAllowed({ home })).toThrow('Local daemon disabled');
    } finally { fs.rmSync(home, { recursive: true, force: true }); }
  });
});
