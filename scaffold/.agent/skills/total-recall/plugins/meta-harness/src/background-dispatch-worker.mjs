import fs from 'node:fs';
import { recordHeldJob, startJob } from './jobs.mjs';
import { dispatchRequest, runDispatch } from './background-dispatch.mjs';
import { stopOnTermination, finishCancellation } from './termination.mjs';
import { reserveCapacity } from './capacity.mjs';
import { isLocalExecutionNode } from './pool.mjs';
import { holdHostJob } from './usage-queue.mjs';
import { offloadHeldDispatch } from './background-dispatch.mjs';

stopOnTermination();
let payload = null;
let parseError = null;
try {
  payload = JSON.parse(fs.readFileSync(0, 'utf8'));
} catch (error) {
  parseError = error;
}
const details = {
  id: process.argv[2],
  title: payload?.request?.title,
  task: payload?.request?.prompt,
  cwd: payload?.request?.cwd,
};
let job, result, reservation;
try {
  if (parseError) throw parseError;
  const { request, controls, model, selection } = payload;
  const dispatch = dispatchRequest(request, controls, model, { background: true });
  if (isLocalExecutionNode(dispatch.node)) reservation = await reserveCapacity(details.id);
  if (reservation && !reservation.release) {
    // A saturated origin hands read-only work to the least-loaded admitting mesh node (AH-08).
    // Only a refusal that proves nothing started anywhere leaves the job held here.
    if (dispatch.offloaded) {
      // This node took an offloaded job but is now full: refuse it so the origin tries the next node or
      // holds it itself. Never queue or forward it again, so one job has one owner and no hop chain.
      job = startJob('dispatch', details);
      result = { ok: false, failureKind: 'not-ready', launchPrevented: true,
        error: 'The destination has no capacity for an offloaded job.', capacity: reservation.capacity };
    } else if (dispatch.permissions?.write !== true) {
      // The origin only observes the destination; the job does not count toward this node's managed jobs.
      job = startJob('dispatch', { ...details, observerOnly: true });
      process.env.TR_METAHARNESS_JOB = job.job;
      const placed = await offloadHeldDispatch(dispatch, job.job);
      if (!placed.fallbackSafe) result = placed;
    }
    if (!result) {
      const replay = { kind: 'host-dispatch', request: dispatch, ...(selection ? { selection } : {}) };
      result = { ...await holdHostJob({ id: details.id, task: dispatch.prompt, workspace: dispatch.cwd, replay, priority: dispatch.priority },
        reservation.capacity), job: details.id };
      if (!job) recordHeldJob('dispatch', details, result);
    }
  } else {
    job = startJob('dispatch', details);
    process.env.TR_METAHARNESS_JOB = job.job;
    result = await runDispatch(dispatch, { jobId: job.job, selection });
    if (result.execution?.remote && result.job) result.execution = { ...result.execution, remoteJob: result.job };
  }
} catch (error) {
  result = { ok: false, error: error.message };
  job ??= startJob('dispatch', details);
}
try {
  if (job) job.finish(finishCancellation({ ...result, job: job.job }));
} finally {
  await reservation?.release?.();
}
if (!result.ok) process.exitCode ||= result.held ? 75 : 1;
