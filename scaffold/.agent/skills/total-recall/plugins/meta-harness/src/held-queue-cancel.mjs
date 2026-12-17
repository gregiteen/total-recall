/** Explicit owner maintenance for an older native host. No dispatch or activation. */
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import { openLegacyHeldQueue } from './held-queue-inspect.mjs';

export async function cancelLegacyHeldJob(id, fingerprint, evidence) {
  if (typeof id !== 'string' || !/^[a-z0-9-]{1,120}$/.test(id) || !/^[a-f0-9]{64}$/.test(fingerprint || '') || typeof evidence !== 'string' || !evidence.trim() || evidence.length > 4096) throw new Error('Exact job ID, observed fingerprint and completion evidence required.');
  const {store, rows, assertHeld} = await openLegacyHeldQueue([id]);
  const matches = rows.filter(row => row.id === id);
  if (matches.length !== 1) throw new Error('Exact unique queue record required.');
  const row = matches[0];
  if (row.status !== 'waiting' || row.ownerPid != null || row.replay?.checkpoint?.inFlight?.length) throw new Error('Only an unowned waiting job without an in-flight checkpoint can be reconciled.');
  if (rows.some(item => item.status === 'running')) throw new Error('Active queue owner; maintenance refused.');
  if (createHash('sha256').update(JSON.stringify(row)).digest('hex') !== fingerprint) throw new Error('Queue record changed; inspect again.');
  const next = {...row, status:'cancelled', ownerPid:null, needsReview:false, hostCapacityPending:false, resetsAt:null, nextRetryAt:null,
    reason:'manually-completed', finishedAt:new Date().toISOString(),
    manualCompletion:{evidence:evidence.trim(), priorFingerprint:fingerprint, priorReason:row.reason ?? null}};
  assertHeld();
  // Native compare-and-swap rejects any concurrent queue mutation. Never retry.
  store.write(rows.map(item => item === row ? next : item));
  const after = store.read(null);
  if (JSON.stringify(after?.find(item => item.id === id)) !== JSON.stringify(next)) throw new Error('Cancellation readback mismatch.');
  return {ok:true,id,status:'cancelled',canRetry:false,replayPreserved:true,waiting:after.filter(item=>item.status==='waiting').length,running:after.filter(item=>item.status==='running').length};
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    const args = process.argv.slice(2);
    if (args.includes('--help') || args.includes('-h')) console.log('Usage: node held-queue-cancel.mjs <exact-job-id> <fingerprint> <completion-evidence>');
    else if (args.length === 3) console.log(JSON.stringify(await cancelLegacyHeldJob(...args),null,2));
    else throw new Error('Invalid maintenance arguments.');
  } catch (error) { console.error(JSON.stringify({ok:false,error:error.message})); process.exitCode=1; }
}
