/** Shared native SSSS lock for Auth ciphertext publication and rekey. */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

const ssssRoot = path.dirname(createRequire(import.meta.url).resolve('@gregiteen/ssss-cli/package.json'));
const { withFileLock } = await import(pathToFileURL(path.join(ssssRoot, 'src/file-lock.mjs')).href);

export function canonicalStorePath(file) {
  if (typeof file !== 'string' || !file.length) throw new Error('Invalid encrypted store path');
  const absolute = path.resolve(file);
  const target = path.join(fs.realpathSync(path.dirname(absolute)), path.basename(absolute));
  const stat = fs.lstatSync(target, { throwIfNoEntry: false });
  if (stat && !stat.isFile()) throw new Error('Unsafe encrypted store target');
  return target;
}

export function withStoreCommitLocks(files, callback) {
  const targets = [...new Set(files.map(canonicalStorePath))].sort();
  const acquire = index => index === targets.length ? callback(targets) :
    withFileLock(targets[index] + '.commit.lock', () => acquire(index + 1));
  return acquire(0);
}
