import { describe, it, expect, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import prune, { targets } from './prune.mjs';
import { CLI_COMMANDS } from '../core/cli-commands.mjs';

const dirs = [];
afterEach(() => { vi.restoreAllMocks(); for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); process.exitCode = undefined; });

function brain() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prune-cli-'));
  dirs.push(dir);
  const reviews = path.join(dir, 'lesson-reviews');
  fs.mkdirSync(reviews, { recursive: true });
  const window = path.join(reviews, 'lesson-review-abc-1-10.jsonl');
  fs.writeFileSync(window, 'x\n');
  const old = new Date(Date.now() - 60_000);
  fs.utimesSync(window, old, old);
  fs.writeFileSync(path.join(reviews, 'lesson-review-abc-1-10.done'), 'x');
  return { dir, window };
}

describe('total-recall prune', () => {
  it('is a built-in command', () => {
    expect(CLI_COMMANDS.prune).toBe('prune.mjs');
  });

  it('picks the current brain, the global brain or every existing registered brain', () => {
    const deps = {
      list: () => [{ brainDir: '/g', exists: true }, { brainDir: '/p', exists: true }, { brainDir: '/gone', exists: false }],
      globalDir: () => '/g', current: () => '/here',
    };
    expect(targets([], deps)).toEqual(['/here']);
    expect(targets(['--global'], deps)).toEqual(['/g']);
    expect(targets(['--all-brains'], deps)).toEqual(['/g', '/p']);
  });

  it('reports without removing on --dry-run and removes otherwise', async () => {
    const { dir, window } = brain();
    vi.stubEnv('TR_BRAIN_DIR', dir);
    const out = [];
    vi.spyOn(console, 'log').mockImplementation(line => out.push(line));
    const { pruneCaches } = await import('../core/cache-prune.mjs');
    expect(pruneCaches({ brainDir: dir, dryRun: true, agentDir: null }).removed).toBe(1);
    expect(fs.existsSync(window)).toBe(true);
    expect(pruneCaches({ brainDir: dir, agentDir: null }).removed).toBe(1);
    expect(fs.existsSync(window)).toBe(false);
  });

  it('prints its usage for --help', async () => {
    const out = [];
    vi.spyOn(console, 'log').mockImplementation(line => out.push(line));
    await prune(['--help']);
    expect(out.join('\n')).toMatch(/--all-brains/);
  });
});
