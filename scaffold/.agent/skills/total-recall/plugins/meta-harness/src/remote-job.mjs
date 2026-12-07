import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { cancellationResult } from './worker.mjs';
import { recordRemoteJob } from './jobs.mjs';

export const REMOTE_EXCHANGE_MS = 30_000;
const READ_RETRY_DELAYS_MS = [1000, 2000, 4000];

export function remoteJobKey({ node, workspace, operation, identity, owner = process.env.TR_METAHARNESS_JOB }) {
  return createHash('sha256').update(JSON.stringify([owner || randomUUID(), node, workspace, operation, identity]))
    .digest('hex').slice(0, 32);
}

/** The destination owns execution. The caller owns only short start and read exchanges. */
export async function observeRemoteJob({ node, workspace, operation, key, launch, read, cancel, pause = delay }) {
  const job = `request-${key}`;
  const execution = { node, workspace, remote: true, remoteJob: job };
  const follow = `total-recall meta-harness watch ${job} --node ${node} --result --json`;
  const disconnected = error => ({ ok: false, job, execution, recoverable: true,
    failureKind: 'transport', error: `Remote ${operation} observation failed. ${error.message} Reconnect with ${follow}.`, follow });
  try {
    recordRemoteJob(execution, follow);
    console.error(JSON.stringify({ job, execution, follow }));
    const receipt = await launch();
    if (receipt.held && receipt.job === job) return { ...receipt, execution, follow };
    if (!receipt.ok && typeof receipt.error === 'string' && !receipt.job) return { ...receipt, job, execution, follow };
    if (receipt.background !== true || receipt.job !== job) throw new Error('The destination returned no matching background receipt.');
    let readFailures = 0;
    for (;;) {
      const cancelled = cancellationResult();
      if (cancelled) {
        if (cancel) {
          const receipt = await cancel(job);
          if (receipt?.state !== 'cancelled') throw new Error('The destination did not confirm cancellation.');
        }
        return { ...cancelled, job, execution, recoverable: !cancel, follow };
      }
      let status;
      try {
        status = await read(job);
      } catch (error) {
        // Retry observation of the known owner. A new launch could duplicate the job.
        if (readFailures >= READ_RETRY_DELAYS_MS.length || (error.status !== 503 && error.code !== 'NOT_READY')) throw error;
        await pause(READ_RETRY_DELAYS_MS[readFailures++]);
        continue;
      }
      if (status?.job?.id !== job) throw new Error('The destination returned no matching job record.');
      if (status.outcome) return { ...status.outcome, job, execution, follow };
      readFailures = 0;
      await pause(1000);
    }
  } catch (error) {
    return disconnected(error);
  }
}

export function remoteExchangeReply(transport) {
  let value;
  try { value = JSON.parse(transport.output || ''); } catch { /* unstructured transport failure */ }
  if (!value || typeof value.ok !== 'boolean' || (!transport.ok && value.ok)) {
    throw new Error(transport.error || 'The destination returned no valid structured result.');
  }
  return value;
}
