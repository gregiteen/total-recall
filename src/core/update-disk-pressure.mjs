import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { dependencyStorageStatus } from './dependency-storage.mjs';

const GiB = 1024 ** 3;
const bulkMinimum = 40 * GiB;
const readFree = directory => {
  try {
    const { bavail, bsize } = fs.statfsSync(directory);
    const available = bavail * bsize;
    return Number.isSafeInteger(available) && available >= 0 && bsize > 0 ? available : null;
  } catch { return null; }
};
function stageBytes(directory) {
  const tree = path.join(directory, 'node_modules');
  try {
    const stat = fs.lstatSync(tree, {throwIfNoEntry:false});
    if (!stat) return 0;
    if (!stat.isDirectory() || stat.isSymbolicLink()) return null;
    const result = spawnSync('du', ['-sk', tree], {encoding:'utf8',timeout:30000,maxBuffer:65536});
    const size = Number(result.stdout?.trim().split(/\s+/)[0]) * 1024;
    return result.status === 0 && Number.isSafeInteger(size) && size >= 0 ? size : null;
  } catch { return null; }
}
function pressure(directory, minimumFreeBytes, read, operation) {
  const freeBytes = read(directory);
  if (freeBytes !== null && freeBytes >= minimumFreeBytes) return null;
  return {reason:freeBytes === null ? 'disk-space-unavailable' : 'disk-pressure',
    directory, freeBytes, minimumFreeBytes, operation};
}

/** Bulk fleet maintenance retains its 40 GiB reserve. A single staged npm
 * tree may use a measured budget only with a verified external cache, so
 * the reserve protects the checkout volume independently of the cache. */
export function updateDiskPressure(directory, {
  operation = 'bulk', storage = dependencyStorageStatus, free = readFree, measure = stageBytes,
} = {}) {
  if (!['npm-stage','source-stage'].includes(operation)) return pressure(directory, bulkMinimum, free, operation);
  let configured;
  try { configured = storage(); }
  catch { return {reason:'dependency-storage-unavailable',directory,freeBytes:free(directory),minimumFreeBytes:bulkMinimum,operation}; }
  if (!configured.configured) return pressure(directory, bulkMinimum, free, operation);
  const size = measure(directory);
  if (!Number.isSafeInteger(size) || size < 0) return pressure(directory, bulkMinimum, free, operation);
  // Keep at least 10 GiB untouched, allow at least 4 GiB for the new tree,
  // and budget twice the old allocated tree for growth and extraction.
  // Source staging additionally materializes a candidate checkout.
  const policy = configured.diskBudget || {};
  const reserve = (policy.reserveGiB ?? 10) * GiB;
  const stage = Math.max((policy.minimumStageGiB ?? 4) * GiB, size * 2);
  const extra = operation === 'source-stage' ? 2 * GiB : 0;
  const cacheMinimum = (policy.cacheReserveGiB ?? 8) * GiB;
  if (!Number.isSafeInteger(reserve + stage + extra)) return pressure(directory, bulkMinimum, free, operation);
  return pressure(configured.npm, cacheMinimum, free, operation) ||
    pressure(directory, reserve + stage + extra, free, operation);
}
