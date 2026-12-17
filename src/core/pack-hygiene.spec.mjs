import { beforeAll, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { PUBLIC_SCAFFOLD_VAULT_SEEDS } from './scaffold-vault.mjs';
import { parseNpmPackInventory } from './npm-pack-inventory.mjs';

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..');

const PRIVATE_STATE_PATTERNS = [
  /browser-profile/,
  /secrets\.enc$/,
  /(^|\/)tr\.env$/,
  /(^|\/)sessions\//,
  /(^|\/)logs\//,
  /(^|\/)memory-derived\//,
  /(^|\/)\.snapshots\//,
  /(^|\/)\.events\//,
  /(^|\/)daemon\.pid$/,
  /(^|\/)\.tmp(-[^/]+)?(\/|$)/,
  /^\.agent\/skills\/total-recall\/memory-vault\//,
];

describe('distribution pack hygiene (LR-4)', () => {
  let inventory;
  beforeAll(() => {
    const raw = execFileSync('npm', ['pack', '--dry-run', '--json'], { cwd: REPO_ROOT, encoding: 'utf8', timeout: 45000 });
    inventory = parseNpmPackInventory(raw, 'total-recall-brain').files;
  }, 50000);
  it('keeps browser-profile out of the repository tree', () => {
    expect(fs.existsSync(path.join(REPO_ROOT, '.agent', 'skills', 'total-recall', 'browser-profile'))).toBe(false);
  });

  it('excludes all private-state paths from npm pack output', () => {
    const files = inventory;
    expect(files.length).toBeGreaterThan(0);
    const leaked = files
      .map(f => f.path)
      .filter(filePath => PRIVATE_STATE_PATTERNS.some(re => re.test(filePath)));
    expect(leaked).toEqual([]);
  });

  it('excludes deferred Semantic Mesh runtime from the base package', () => {
    const files = inventory.map(file => file.path);
    expect(files).toContain('src/server/index.mjs');
    expect(files.filter(file => /^src\/server\/semantic-mesh-.*\.mjs$/.test(file))).toEqual([]);
  });

  it('keeps local .tmp / .tmp-* scratch directories untracked in git', () => {
    const tracked = execFileSync('git', ['ls-files'], { cwd: REPO_ROOT, encoding: 'utf8' })
      .split('\n')
      .filter(Boolean);
    const leaked = tracked.filter(filePath => /(^|\/)\.tmp(-[^/]+)?(\/|$)/.test(filePath));
    expect(leaked).toEqual([]);
  });

  it('ships only the exact public scaffold memory-vault seeds', () => {
    const files = inventory.map(file => file.path);
    const prefix = 'scaffold/.agent/skills/total-recall/memory-vault/';
    const shipped = files.filter(file => file.startsWith(prefix)).sort();
    const allowed = PUBLIC_SCAFFOLD_VAULT_SEEDS.map(file => `${prefix}${file}`).sort();
    expect(shipped).toEqual(allowed);
    expect(shipped.some(file => /\/preferences\/|\/config\//.test(file))).toBe(false);
  });
});
