import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import backfill from './backfill.mjs';
import * as vaultBackfill from '../core/vault-backfill.mjs';

describe('cli: backfill', () => {
  let vaultDir;
  beforeEach(() => {
    vi.restoreAllMocks();
    vaultDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-backfill-spec-'));
  });

  afterEach(() => {
    fs.rmSync(vaultDir, { recursive: true, force: true });
  });

  it('prints usage when --help or -h is passed', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    await backfill(['--help']);
    expect(logSpy).toHaveBeenCalled();
    const output = logSpy.mock.calls.map((c) => c.join(' ')).join('\n');
    expect(output).toContain('total-recall backfill [options]');
  });

  it('performs a dry-run analysis by default', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const analyzeSpy = vi.spyOn(vaultBackfill, 'analyzeVault').mockResolvedValue({
      vaultDir,
      total: 10,
      valid: 8,
      invalid: 2,
      repairable: 2,
      unfixable: [],
      unreadable: [],
      fieldCounts: { ssss_version: 2 },
      shapeRepairs: {},
      errorCounts: {},
      nodes: [],
    });

    await backfill(['--vault', vaultDir]);
    expect(analyzeSpy).toHaveBeenCalledWith(vaultDir);
    expect(logSpy).toHaveBeenCalled();
    const output = logSpy.mock.calls.map((c) => c.join(' ')).join('\n');
    expect(output).toContain('Dry run');
  });

  it('invokes backfillVault when --apply is passed', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const backfillSpy = vi.spyOn(vaultBackfill, 'backfillVault').mockResolvedValue({
      vaultDir,
      total: 10,
      valid: 8,
      invalid: 2,
      repairable: 2,
      unfixable: [],
      unreadable: [],
      fieldCounts: {},
      shapeRepairs: {},
      errorCounts: {},
      nodes: [],
      snapshotId: 'snap-123',
      repaired: 2,
      failed: [],
    });

    await backfill(['--apply', '--vault', vaultDir]);
    expect(backfillSpy).toHaveBeenCalledWith(vaultDir, { snapshot: true, limit: Infinity });
    const output = logSpy.mock.calls.map((c) => c.join(' ')).join('\n');
    expect(output).toContain('Backfilling');
    expect(output).toContain('snap-123');
  });
});
