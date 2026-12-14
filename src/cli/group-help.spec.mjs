// @vitest-environment node
import { it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

it.each([['--help'], ['create', '--help'], ['list', '-h'], []].map(args => [args]))('group help leaves a new home untouched (%j)', args => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-group-help-'));
  try {
    const result = spawnSync(process.execPath, ['--input-type=module', '-e',
      'const {default: run} = await import(process.argv[1]); await run(JSON.parse(process.argv[2]));',
      new URL('./group.mjs', import.meta.url).href, JSON.stringify(args)],
      {env: {HOME:home, TMPDIR:home, PATH:process.env.PATH}, encoding:'utf8'});
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('Usage: total-recall group');
    expect(fs.readdirSync(home)).toEqual([]);
  } finally { fs.rmSync(home, {recursive:true, force:true}); }
});
