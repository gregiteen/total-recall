import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';

const scratch = () => process.platform === 'win32' ? os.tmpdir() : '/tmp';
const ownerKey = owner => createHash('sha256').update(owner).digest('hex');
export const brainUpdateLockPath = owner => path.join(scratch(),
  `total-recall-update-${ownerKey(owner)}.lock`);

const pause = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const alive = pid => { try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; } };

function privatePath(file, directory) {
  const stat = fs.lstatSync(file);
  if (!(directory ? stat.isDirectory() : stat.isFile()) || stat.isSymbolicLink() ||
      (process.platform !== 'win32' && (stat.uid !== process.getuid() || (stat.mode & 0o077)))) {
    throw new Error('Unsafe update-lock admission path');
  }
}

/** Short admission transaction, not the update itself. All new contenders
 * serialize create/reclaim; the existing PID file remains visible to old
 * callers. SQLite's OS lock disappears if the admission process crashes.
 * Older runtimes may take a new exclusive file, but never reclaim stale ones.
 */
function withAdmission(work) {
  const DatabaseSync = process.getBuiltinModule?.('node:sqlite')?.DatabaseSync;
  if (!DatabaseSync) return work(false);
  const dir = path.join(scratch(), `tr-update-admission-${process.getuid?.() ?? ownerKey(os.homedir())}`);
  const file = path.join(dir, 'admission.sqlite');
  let db;
  try {
    try { fs.mkdirSync(dir, { mode: 0o700 }); } catch (error) { if (error.code !== 'EEXIST') throw error; }
    privatePath(dir, true);
    try { fs.closeSync(fs.openSync(file, 'wx', 0o600)); } catch (error) { if (error.code !== 'EEXIST') throw error; }
    privatePath(file, false);
    db = new DatabaseSync(file);
    db.exec('PRAGMA busy_timeout=1000; CREATE TABLE IF NOT EXISTS admission (id INTEGER PRIMARY KEY); BEGIN IMMEDIATE');
    const result = work(true);
    db.exec('COMMIT');
    return result;
  } finally { db?.close(); }
}

function inspect(lock, isAlive) {
  try {
    const stat = fs.lstatSync(lock);
    if (!stat.isFile() || stat.isSymbolicLink()) return { holder: null, stale: false };
    const raw = fs.readFileSync(lock, 'utf8').trim();
    const holder = /^[1-9][0-9]*$/.test(raw) && Number.isSafeInteger(Number(raw)) ? Number(raw) : null;
    return { holder, stale: holder ? !isAlive(holder) : stat.size === 0 && Date.now() - stat.mtimeMs > 5000, stat };
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

function create(lock) {
  const fd = fs.openSync(lock, 'wx', 0o600);
  try { fs.writeFileSync(fd, String(process.pid)); return fd; }
  catch (error) { fs.closeSync(fd); try { fs.unlinkSync(lock); } catch {} throw error; }
}

/** Per-owner update lock. New releases share a POSIX scratch namespace even
 * under differing TMPDIRs. Honor the previous location when it is known;
 * existing releases running in unrelated private namespaces require quiescence
 * before upgrading. Never guess that an unknown holder is abandoned.
 */
export function acquireBrainUpdateLock(lock, { waitMs = 600000, pollMs = 1000, isAlive = alive, sleep = pause } = {}) {
  const deadline = Date.now() + waitMs;
  const legacy = path.dirname(lock) === scratch() && /^total-recall-update-[a-f0-9]{64}\.lock$/.test(path.basename(lock))
    ? path.join(os.tmpdir(), path.basename(lock)) : lock;
  for (;;) {
    const attempt = withAdmission(canReclaim => {
      if (legacy !== lock) {
        const old = inspect(legacy, isAlive);
        if (old && !old.stale) return old;
      }
      try { return { fd: create(lock) }; }
      catch (error) { if (error.code !== 'EEXIST') throw error; }
      const record = inspect(lock, isAlive);
      if (!record) return { retry: true };
      if (record.stale && canReclaim) {
        try {
          const current = fs.lstatSync(lock);
          if (current.dev === record.stat.dev && current.ino === record.stat.ino) fs.unlinkSync(lock);
        } catch (error) { if (error.code !== 'ENOENT') throw error; }
        return { retry: true };
      }
      return record;
    });
    if (attempt.fd !== undefined) return attempt.fd;
    if (attempt.retry) continue;
    if (Date.now() >= deadline) throw new Error(`Another update (${attempt.holder ? `pid ${attempt.holder}` : 'unknown owner'}) still holds ${lock}`);
    sleep(pollMs);
  }
}
