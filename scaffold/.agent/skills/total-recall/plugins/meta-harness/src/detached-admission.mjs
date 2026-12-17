/** Private parent-to-child admission on inherited descriptor 3. No capability enters argv, logs, or agent env. */
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { runInOrchestratorContext, SUBMISSION } from './submission-guard.mjs';
import { assertSubmissionOpen } from './configuration.mjs';

const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const operations = new Set(['dispatch', 'command', 'lesson', 'placement']);
const sources = new Set(Object.values(SUBMISSION));

export function detachedEnvelope({ id, pid, purpose, request, provenance = SUBMISSION.ORCHESTRATOR, producer }) {
  if (!operations.has(purpose) || !sources.has(provenance) || !/^[a-z0-9-]+$/.test(id) || !Number.isSafeInteger(pid) || pid < 2) throw new Error('Invalid detached admission');
  return { v: 1, id, pid, parent: process.pid, purpose, digest: hash(request), provenance,
    ...(producer ? { producer } : {}) };
}

/** An inherited pipe is a transport from the actual live parent, not a caller-supplied boolean flag. */
function readParentPipe() {
  // Without an inherited parent pipe, Node may reuse fd 3 for its event loop.
  // Never read or close a runtime-owned descriptor.
  const stat = fs.fstatSync(3);
  if (!stat.isFIFO() && !stat.isSocket()) throw new Error('Missing detached parent pipe');
  return fs.createReadStream(null, { fd: 3, autoClose: true });
}

export async function readDetachedAdmission({ id, purpose, request, read = readParentPipe }) {
  let packet;
  try {
    let data = '';
    for await (const chunk of read()) {
      data += chunk;
      if (Buffer.byteLength(data) > 4096) throw new Error('oversized admission');
    }
    packet = JSON.parse(data);
  } catch { throw new Error('Verified detached parent admission is required'); }
  if (packet?.v !== 1 || packet.id !== id || packet.pid !== process.pid || packet.parent !== process.ppid ||
      packet.parent < 2 || packet.purpose !== purpose || packet.digest !== hash(request) || !sources.has(packet.provenance) ||
      process.env.TR_META_HARNESS_RUN) throw new Error('Detached parent admission does not match this request');
  await assertSubmissionOpen();
  return packet;
}

export async function runDetachedCommand(argv, id, placementAdmission, run) {
  const purpose = placementAdmission ? 'placement' : 'command';
  const packet = await readDetachedAdmission({ id, purpose, request: [argv, placementAdmission ?? null] });
  const provenance = packet.provenance === SUBMISSION.ORCHESTRATOR ? SUBMISSION.ORCHESTRATOR_ISSUED : packet.provenance;
  return runInOrchestratorContext(() => run(argv, { backgroundJobId: id, placementAdmission }), provenance);
}
