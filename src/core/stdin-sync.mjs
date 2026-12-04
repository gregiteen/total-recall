import fs from 'node:fs';

/** How long a reader waits with no new byte before it gives up. Each byte that arrives restarts the wait. */
export const STDIN_STALL_MS = 30000;

const PAUSE_MS = 5;
const RETRY_CODES = new Set(['EAGAIN', 'EWOULDBLOCK']);

/**
 * Read a file descriptor to end of file, synchronously.
 * A hook runner may hand over a non-blocking pipe and write the payload later, so a single
 * readFileSync(0) can throw EAGAIN before any byte arrives. This reader waits and retries instead.
 * It throws only when no byte arrives for `stallMs`, and the error names that window.
 */
export function readStdinSync({ fd = 0, stallMs = STDIN_STALL_MS } = {}) {
  const chunks = [];
  const buf = Buffer.alloc(65536);
  const pause = new Int32Array(new SharedArrayBuffer(4));
  let lastByteAt = Date.now();
  for (;;) {
    let n;
    try {
      n = fs.readSync(fd, buf, 0, buf.length, null);
    } catch (err) {
      if (err.code === 'EOF') break; // Windows reports end of a pipe this way
      if (!RETRY_CODES.has(err.code)) throw err;
      if (Date.now() - lastByteAt >= stallMs) {
        throw new Error(`stdin sent no data for ${stallMs} ms (last error ${err.code})`);
      }
      Atomics.wait(pause, 0, 0, PAUSE_MS);
      continue;
    }
    if (n === 0) break;
    chunks.push(Buffer.from(buf.subarray(0, n)));
    lastByteAt = Date.now();
  }
  return Buffer.concat(chunks).toString('utf8');
}
