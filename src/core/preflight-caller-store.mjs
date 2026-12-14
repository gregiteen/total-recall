/** Ephemeral caller bookkeeping, not brain or application data.
 * A SQLite transaction is released by the OS even when its owner is killed.
 * All POSIX shells on the same host use the same scratch namespace, regardless
 * of TMPDIR. A sandbox with a private /tmp may safely fail to claim a caller.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function callerStorePath(home = os.homedir()) {
  let canonical;
  try { canonical = fs.realpathSync(home); } catch { canonical = path.resolve(home); }
  const owner = crypto.createHash('sha256').update(JSON.stringify([process.getuid?.(), canonical])).digest('hex');
  const scratch = process.platform === 'win32' ? os.tmpdir() : '/tmp';
  return path.join(scratch, 'tr-caller-' + owner, 'callers.sqlite');
}

function privatePath(target, directory) {
  const stat = fs.lstatSync(target);
  if (!(directory ? stat.isDirectory() : stat.isFile()) || stat.isSymbolicLink()) throw new Error('Unsafe caller-store path');
  if (process.platform !== 'win32' && (stat.uid !== process.getuid() || (stat.mode & 0o077))) {
    throw new Error('Caller-store path must be private to its owner');
  }
}

export function withCallerStore(home, work) {
  let db;
  try {
    // No npm dependency or subprocess. Unsupported runtimes do not grant a
    // session identity through an unsafe alternative.
    const DatabaseSync = process.getBuiltinModule?.('node:sqlite')?.DatabaseSync;
    if (!DatabaseSync) return null;
    const file = callerStorePath(home), dir = path.dirname(file);
    try { fs.mkdirSync(dir, { mode: 0o700 }); } catch (error) { if (error.code !== 'EEXIST') throw error; }
    privatePath(dir, true);
    try { fs.closeSync(fs.openSync(file, 'wx', 0o600)); } catch (error) { if (error.code !== 'EEXIST') throw error; }
    privatePath(file, false);
    db = new DatabaseSync(file);
    db.exec('PRAGMA busy_timeout=500; CREATE TABLE IF NOT EXISTS callers (key TEXT PRIMARY KEY, at INTEGER NOT NULL, record TEXT NOT NULL); BEGIN IMMEDIATE');
    const result = work(db);
    db.exec('COMMIT');
    return result;
  } catch { return null; }
  finally { try { db?.close(); } catch {} }
}

export function readCaller(db, key) {
  const row = db.prepare('SELECT record FROM callers WHERE key = ?').get(key);
  return row ? JSON.parse(row.record) : null;
}

export function writeCaller(db, key, record) {
  db.prepare('INSERT INTO callers(key, at, record) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET at=excluded.at, record=excluded.record')
    .run(key, record.at, JSON.stringify(record));
}

export function pruneCallers(db, now) {
  db.prepare('DELETE FROM callers WHERE at < ?').run(now - 7 * 24 * 60 * 60 * 1000);
}
