import fs from 'node:fs';

const minimumFreeBytes = 40 * 1024 ** 3;

/** Return the reason automatic package maintenance must defer on this volume. */
export function updateDiskPressure(directory) {
  let freeBytes = null;
  try {
    const { bavail, bsize } = fs.statfsSync(directory);
    const available = bavail * bsize;
    if (Number.isSafeInteger(available) && available >= 0 && bsize > 0) freeBytes = available;
  } catch { /* an unavailable reading cannot admit an automatic install */ }
  if (freeBytes !== null && freeBytes >= minimumFreeBytes) return null;
  return {
    reason: freeBytes === null ? 'disk-space-unavailable' : 'disk-pressure',
    directory, freeBytes, minimumFreeBytes,
  };
}
