/** Auth-owned encrypted publication worker. Input is ciphertext only.
 * The native SSSS lock covers the revision check and atomic publication.
 * A separate process lets both sync and async callers share one lock without
 * blocking the event loop of a process which owns that lock.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { withStoreCommitLocks } from './secrets-commit-lock.mjs';

function revision(file) {
  try { return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex'); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

async function commit({ file, expected, bytes, onlyIfMissing }) {
  if (typeof file !== 'string' || !path.isAbsolute(file) || path.basename(file) !== 'secrets.enc' ||
      (expected !== null && !/^[a-f0-9]{64}$/.test(expected)) ||
      typeof bytes !== 'string' || !bytes.length) throw new Error('Invalid commit request');
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  return withStoreCommitLocks([file], ([target]) => {
    const stat = fs.lstatSync(target, { throwIfNoEntry: false });
    if (stat && !stat.isFile()) throw new Error('Unsafe encrypted store target');
    if (onlyIfMissing && stat) throw Object.assign(new Error('Store already exists'), { code: 'EEXIST' });
    if (revision(target) !== expected) throw Object.assign(new Error('Encrypted store changed; retry with a fresh snapshot'), { code: 'SECRET_STORE_CONFLICT' });
    const temporary = target + '.' + process.pid + '.' + crypto.randomUUID() + '.tmp';
    try {
      const fd = fs.openSync(temporary, 'wx', 0o600);
      try { fs.writeFileSync(fd, Buffer.from(bytes, 'base64')); fs.fsyncSync(fd); }
      finally { fs.closeSync(fd); }
      if (onlyIfMissing) fs.linkSync(temporary, target);
      else fs.renameSync(temporary, target);
    } finally { try { fs.unlinkSync(temporary); } catch (error) { if (error.code !== 'ENOENT') throw error; } }
    return { ok: true, revision: revision(target) };
  });
}

try {
  const request = JSON.parse(fs.readFileSync(0, 'utf8'));
  process.stdout.write(JSON.stringify(await commit(request)));
} catch (error) {
  // Never serialize the input, a path, or a nested exception.
  const code = ['SECRET_STORE_CONFLICT', 'EEXIST', 'SSSS_LOCK_TIMEOUT'].includes(error.code) ? error.code : 'SECRET_STORE_COMMIT_FAILED';
  process.stdout.write(JSON.stringify({ ok: false, code }));
  process.exitCode = 1;
}
