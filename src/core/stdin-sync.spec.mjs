import { describe, it, expect } from 'vitest';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// Hook runners may hand the hook a pipe whose open file description is non-blocking,
// and may write the payload after the hook starts. A single readFileSync(0) then throws EAGAIN.
// These tests build that pipe for real: a holder process opens its stdin as a libuv pipe,
// which sets O_NONBLOCK on the shared description, then runs the reader with that stdin inherited.
const HERE = path.dirname(fileURLToPath(import.meta.url));
const BIN = path.join(HERE, '..', '..', 'bin', 'total-recall.mjs');
const STDIN_SYNC = path.join(HERE, 'stdin-sync.mjs');

// libuv makes a child's stdio blocking before exec, so the holder starts the reader first and only
// then opens its own stdin, which sets O_NONBLOCK on the description the reader shares.
const HOLDER = `
  const { spawn } = require('node:child_process');
  const child = spawn(process.execPath, JSON.parse(process.argv[1]), { stdio: ['inherit', 'pipe', 'pipe'], env: process.env });
  process.stdin; // opened as a libuv pipe without reading: the shared description is now non-blocking
  let out = '', err = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { err += d; });
  child.on('close', (code) => { process.stdout.write(JSON.stringify({ code, out, err })); process.exit(0); });
`;

/** Run argv under a non-blocking stdin and write the payload in pieces, after a delay. */
function runLate(argv, payload, { delayMs = 400, env = process.env } = {}) {
  return new Promise((resolve, reject) => {
    const holder = spawn(process.execPath, ['-e', HOLDER, JSON.stringify(argv)], { stdio: ['pipe', 'pipe', 'pipe'], env });
    let out = '';
    let err = '';
    holder.stdout.on('data', (d) => { out += d; });
    holder.stderr.on('data', (d) => { err += d; });
    holder.on('error', reject);
    holder.on('close', () => {
      try { resolve(JSON.parse(out)); } catch { reject(new Error(`holder failed: ${err || out}`)); }
    });
    const half = Math.floor(payload.length / 2);
    setTimeout(() => holder.stdin.write(payload.slice(0, half)), delayMs);
    setTimeout(() => { holder.stdin.write(payload.slice(half)); holder.stdin.end(); }, delayMs * 2);
  });
}

describe('readStdinSync on a non-blocking, late-written pipe', () => {
  it('returns the whole payload instead of throwing EAGAIN', async () => {
    const payload = JSON.stringify({ tool: 'shell', command: 'echo hi', pad: 'x'.repeat(200000) });
    const reader = `import(${JSON.stringify(STDIN_SYNC)}).then(({ readStdinSync }) => { const s = readStdinSync(); process.stdout.write(String(s.length)); })`;
    const r = await runLate(['-e', reader], payload);
    expect(r.err).toBe('');
    expect(r.code).toBe(0);
    expect(Number(r.out)).toBe(payload.length);
  }, 20000);

  it('names the stall window when no byte arrives in it', async () => {
    const reader = `import(${JSON.stringify(STDIN_SYNC)}).then(({ readStdinSync }) => { try { readStdinSync({ stallMs: 150 }); } catch (e) { process.stdout.write(e.message); process.exit(3); } })`;
    const r = await runLate(['-e', reader], '{}', { delayMs: 1500 });
    expect(r.code).toBe(3);
    expect(r.out).toContain('150');
  }, 20000);
});

describe('preflight gate (real process) on a non-blocking, late-written pipe', () => {
  it('reads the call instead of denying with EAGAIN', async () => {
    const call = JSON.stringify({ tool: 'shell', command: 'total-recall tr-preflight --check', cwd: HERE });
    const r = await runLate([BIN, 'preflight', 'gate'], call, { env: { ...process.env, TR_META_HARNESS_RUN: '' } });
    expect(r.out).not.toContain('could not read its input');
    expect(r.err).not.toContain('EAGAIN');
    const answer = JSON.parse(r.out.trim().split('\n').pop());
    expect(answer.decision).toBe('allow');
    expect(r.code).toBe(0);
  }, 30000);
});
