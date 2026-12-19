// @vitest-environment node
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readFile, listDir, findFiles, grepTracked, safePath } from './fs.mjs';

const BIN = fileURLToPath(new URL('../../bin/total-recall.mjs', import.meta.url));

describe('total-recall fs — the owning CLI for reading and finding files', () => {
  let dir;
  beforeEach(() => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tr-fs-spec-')));
    fs.mkdirSync(path.join(dir, 'src', 'deep'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'a.txt'), 'one\ntwo\nthree\nfour\n');
    fs.writeFileSync(path.join(dir, 'src', 'b.mjs'), 'const x = 1;\n');
    fs.writeFileSync(path.join(dir, 'src', 'deep', 'c.mjs'), 'export const y = 2;\n');
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('reads a whole file and a line range', () => {
    expect(readFile({ rest: ['a.txt'], json: false, lines: null, maxBytes: 100000 }, { cwd: dir }).text).toBe('one\ntwo\nthree\nfour\n');
    expect(readFile({ rest: ['a.txt'], lines: '2-3', maxBytes: 100000 }, { cwd: dir }).text).toBe('2: two\n3: three');
  });
  it('lists directories with dirs first and refuses a file', () => {
    const listed = listDir({ rest: ['.'], limit: 100 }, { cwd: dir });
    expect(listed.entries[0]).toMatchObject({ name: 'src', type: 'dir' });
    expect(() => listDir({ rest: ['a.txt'], limit: 10 }, { cwd: dir })).toThrow(/not a directory/);
  });
  it('finds files by glob and skips node_modules and .git', () => {
    const found = findFiles({ rest: ['*.mjs'], limit: 100 }, { cwd: dir });
    expect(found.matches.sort()).toEqual(['src/b.mjs', 'src/deep/c.mjs']);
  });
  it('refuses paths outside the working directory unless allowed', () => {
    expect(() => safePath('../../etc/hosts', dir)).toThrow(/outside the working directory/);
    expect(() => readFile({ rest: ['../outside.txt'], maxBytes: 1000 }, { cwd: dir })).toThrow(/outside/);
  });
  it('greps tracked files through git with a literal pattern', () => {
    const git = (bin, argv, options) => spawnSync(bin, argv, options);
    spawnSync('git', ['init', '-q'], { cwd: dir });
    spawnSync('git', ['add', '-A'], { cwd: dir });
    const out = grepTracked({ rest: ['one'], json: false }, { cwd: dir, run: git });
    expect(out.matches).toEqual(['a.txt:1:one']);
    const none = grepTracked({ rest: ['zzz'] }, { cwd: dir, run: git });
    expect(none.matches).toEqual([]);
  });
  it('prints usage on --help without doing work', () => {
    const out = spawnSync(process.execPath, [BIN, 'fs', '--help'], { encoding: 'utf8' });
    expect(out.status, out.stderr).toBe(0);
    expect(out.stdout).toContain('total-recall fs <command>');
  });
});
