import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { dependencyStorageStatus } from './dependency-storage.mjs';

const GiB = 1024 ** 3;
const bulkMinimum = 40 * GiB;
// The reserve protects a dependency staging exchange, which is bounded by the disk it runs on.
// A flat 40 GiB requirement can never be met on a volume that is nearly full, so automatic
// restoration stays refused even when the machine is healthy and the install is small. Scale the
// default reserve with the volume: 40 GiB when the volume can afford it, otherwise 10% of the
// volume, never below 4 GiB. Synthetic /repo fixtures fall back to 40 GiB.
const bulkReserve = directory => {
  try {
    const { blocks, bsize } = fs.statfsSync(directory);
    const total = blocks * bsize;
    if (!Number.isSafeInteger(total) || total <= 0 || !(bsize > 0)) return bulkMinimum;
    return Math.max(4 * GiB, Math.min(bulkMinimum, Math.floor(total / 10)));
  } catch { return bulkMinimum; }
};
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

/** Bulk fleet maintenance retains its 40 GiB reserve. Staged installs may
 * use measured budgets only with a verified external cache. Native pnpm
 * workspaces require a complete graph and count every importer tree. */
export function updateDiskPressure(directory, {
  operation = 'bulk', storage = dependencyStorageStatus, free = readFree, measure = stageBytes,
  workspaceRoots, completeGraph = false, candidateBytes,
} = {}) {
  if (!['npm-stage','source-stage','pnpm-stage','pnpm-external-stage','pnpm-copy-stage','pnpm-hot-start','pnpm-hot-running'].includes(operation)) return pressure(directory, bulkReserve(directory), free, operation);
  let configured;
  try { configured = storage(); }
  catch { return {reason:'dependency-storage-unavailable',directory,freeBytes:free(directory),minimumFreeBytes:bulkMinimum,operation}; }
  if (operation==='pnpm-hot-start' || operation==='pnpm-hot-running') {
    if (!configured.configured || configured.fastPnpmMode!=='hydrate' || !path.isAbsolute(configured.fastPnpm || '')) {
      return {reason:'dependency-storage-unavailable',directory,freeBytes:free(directory),minimumFreeBytes:bulkMinimum,operation};
    }
    const policy=configured.diskBudget || {};
    const reserve=(policy.reserveGiB??10)*GiB;
    const headroom=(operation==='pnpm-hot-start'?(policy.cacheReserveGiB??8):2)*GiB;
    return pressure(configured.fastPnpm,reserve+headroom,free,operation);
  }
  if (operation==='pnpm-external-stage' || operation==='pnpm-copy-stage') {
    // The external path is allowed only by verified host storage policy.
    // An unknown graph is never installed into the checkout on a reduced budget.
    if (!configured.configured || !path.isAbsolute(configured.root || '') || !path.isAbsolute(configured.pnpm || '')) {
      return {reason:'dependency-storage-unavailable',directory,freeBytes:free(directory),minimumFreeBytes:bulkMinimum,operation};
    }
    const policy=configured.diskBudget || {};
    const reserve=(policy.reserveGiB ?? 10)*GiB;
    const cacheReserve=(policy.cacheReserveGiB ?? 8)*GiB;
    if (operation==='pnpm-external-stage') {
      return pressure(configured.root,Math.max(bulkReserve(configured.root),cacheReserve+(policy.minimumStageGiB ?? 4)*GiB),free,operation) ||
        pressure(directory,reserve,free,operation);
    }
    if (!completeGraph || !Number.isSafeInteger(candidateBytes) || candidateBytes<=0) {
      return {reason:'candidate-size-unverified',directory,freeBytes:free(directory),minimumFreeBytes:bulkMinimum,operation};
    }
    const required=reserve+Math.max((policy.minimumStageGiB ?? 4)*GiB,candidateBytes*2);
    if (!Number.isSafeInteger(required)) return {reason:'candidate-size-unverified',directory,freeBytes:free(directory),minimumFreeBytes:bulkMinimum,operation};
    return pressure(configured.pnpm,cacheReserve,free,operation) || pressure(directory,required,free,operation);
  }
  if (!configured.configured) return pressure(directory, bulkReserve(directory), free, operation);
  const pnpm = operation === 'pnpm-stage';
  const cache = pnpm ? configured.pnpm : configured.npm;
  if (typeof cache !== 'string' || !path.isAbsolute(cache)) return {reason:'dependency-storage-unavailable',directory,freeBytes:free(directory),minimumFreeBytes:bulkMinimum,operation};
  const fallback = () => pressure(cache, (configured.diskBudget?.cacheReserveGiB ?? 8)*GiB, free, operation) || pressure(directory, bulkReserve(directory), free, operation);
  let size;
  if (pnpm) {
    // A partial or missing graph cannot estimate the replacement footprint.
    if (!completeGraph || !Array.isArray(workspaceRoots) || !workspaceRoots.includes(directory) || new Set(workspaceRoots).size !== workspaceRoots.length || workspaceRoots.some(root=>typeof root!=='string'||(root!==directory&&!root.startsWith(directory+path.sep))||path.resolve(root)!==root)) return fallback();
    size=0;
    for (const root of workspaceRoots) {
      const bytes=measure(root);
      if (!Number.isSafeInteger(bytes)||bytes<0||!Number.isSafeInteger(size+bytes)) return fallback();
      size+=bytes;
    }
  } else size = measure(directory);
  if (!Number.isSafeInteger(size) || size < 0) return fallback();
  // Keep at least 10 GiB untouched, allow at least 4 GiB for the new tree,
  // and budget twice the old allocated tree for growth and extraction.
  // Source staging additionally materializes a candidate checkout.
  const policy = configured.diskBudget || {};
  const reserve = (policy.reserveGiB ?? 10) * GiB;
  const stage = Math.max((policy.minimumStageGiB ?? 4) * GiB, size * 2);
  const extra = operation === 'source-stage' ? 2 * GiB : 0;
  const cacheMinimum = (policy.cacheReserveGiB ?? 8) * GiB;
  if (!Number.isSafeInteger(reserve + stage + extra)) return pressure(directory, bulkReserve(directory), free, operation);
  return pressure(cache, cacheMinimum, free, operation) ||
    pressure(directory, reserve + stage + extra, free, operation);
}
