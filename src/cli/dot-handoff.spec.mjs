// @vitest-environment node
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const cli = fileURLToPath(new URL('../../bin/total-recall.mjs', import.meta.url));

function fixture(run) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-dot-handoff-'));
  try {
    run(dir, (...args) => spawnSync(process.execPath, [cli, 'connect', ...args], {
      cwd: dir, encoding: 'utf8', timeout: 5000, env: { ...process.env, AGENT_DIR: path.join(dir, 'fixture-agent') },
    }));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe('connect dot manual handoff', () => {
  it('advertises the local mode through connect help without creating agent state', () => fixture((dir, run) => {
    const list = run('--help');
    expect(list.status).toBe(0);
    expect(list.stdout).toMatch(/dot .*manual/i);
    const help = run('dot', '--help');
    expect(help.status).toBe(0);
    expect(help.stdout).toContain('--from <file.md> --out <new-file.md>');
    expect(fs.readdirSync(dir)).toEqual([]);
  }));

  it('copies a reviewed request and reply byte-for-byte without sending content to stdout', () => fixture((dir, run) => {
    const request = '# Example guidance\n\nWork with fictional inputs.\n';
    const reply = '# Reviewed reply\n\n✓ Ready to review.\n';
    fs.writeFileSync(path.join(dir, 'AGENTS.md'), request);
    fs.writeFileSync(path.join(dir, 'reviewed-reply.md'), reply);

    for (const [source, output, body] of [['AGENTS.md', 'for-dot.md', request], ['reviewed-reply.md', 'from-dot.md', reply]]) {
      const result = run('dot', '--from', source, '--out', output, '--json');
      expect(result.status).toBe(0);
      expect(JSON.parse(result.stdout)).toEqual({ ok: true, client: 'dot', mode: 'manual', output });
      expect(result.stdout).not.toContain(body);
      expect(fs.readFileSync(path.join(dir, output), 'utf8')).toBe(body);
    }
    expect(fs.existsSync(path.join(dir, 'fixture-agent'))).toBe(false);
  }));

  it('refuses vault paths, traversal, symlinks, extra flags, and overwrite', () => fixture((dir, run) => {
    fs.writeFileSync(path.join(dir, 'AGENTS.md'), '# Example\n');
    fs.writeFileSync(path.join(dir, 'existing.md'), '# Preserve\n');
    fs.symlinkSync('AGENTS.md', path.join(dir, 'alias.md'));
    fs.mkdirSync(path.join(dir, 'memory-vault'));
    fs.writeFileSync(path.join(dir, 'memory-vault', 'example.md'), '# Runtime\n');
    for (const [source, output, extra] of [
      ['alias.md', 'out.md'], ['memory-vault/example.md', 'out.md'], ['../AGENTS.md', 'out.md'],
      ['AGENTS.md', 'existing.md'], ['AGENTS.md', '.agent/out.md'], ['AGENTS.md', 'out.md', '--force'],
    ]) {
      expect(run('dot', '--from', source, '--out', output, ...(extra ? [extra] : [])).status).toBe(1);
    }
    expect(fs.readFileSync(path.join(dir, 'existing.md'), 'utf8')).toBe('# Preserve\n');
    expect(fs.existsSync(path.join(dir, 'out.md'))).toBe(false);
  }));
});
