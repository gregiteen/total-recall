import fs from 'node:fs';
import { recordHeldJob, startJob } from './jobs.mjs';
import { dispatchRequest, offloadHeldDispatch, runDispatch } from './background-dispatch.mjs';
import { readOnlyDispatch } from './dispatch-request.mjs';
import { stopOnTermination, finishCancellation } from './termination.mjs';
import { reserveCapacity } from './capacity.mjs';
import { isLocalExecutionNode } from './pool.mjs';
import { holdHostJob } from './usage-queue.mjs';
import { runInOrchestratorContext, submissionProvenance, submissionRecord } from './submission-guard.mjs';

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
  // A detached child cannot hold the in-process marker, so its admission is recorded, never silent.
  ...submissionRecord(submissionProvenance({ args: [], env: process.env })),
};
let job, result, reservation;
try {
  if (parseError) throw parseError;
  const { request, controls, model, selection } = payload;
  const dispatch = dispatchRequest(request, controls, model, { background: true });
  const readOnly = readOnlyDispatch(dispatch);
  if (isLocalExecutionNode(dispatch.node)) reservation = await reserveCapacity(details.id, { readOnly: readOnly && dispatch.offloaded });
  if (reservation && !reservation.release) {
    if (readOnly) {
      job = startJob('dispatch', { ...details, observerOnly: true });
      process.env.TR_METAHARNESS_JOB = job.job;
      const placed = await offloadHeldDispatch(dispatch, job.job);
      if (placed.fallbackSafe) reservation = await reserveCapacity(job.job, { readOnly: true });
      else result = placed;
    } else {
      const replay = { kind: 'host-dispatch', request: dispatch, ...(selection ? { selection } : {}) };
      result = { ...await holdHostJob({ ...details, workspace: dispatch.cwd, replay, priority: dispatch.priority },
        reservation.capacity), job: details.id };
      recordHeldJob('dispatch', details, result);
    }
  }
  if (!result) {
    job ??= startJob('dispatch', details);
    process.env.TR_METAHARNESS_JOB = job.job;
    // This worker runs the job the operator already submitted through the orchestrator's dispatch launch.
    // The orchestrator context authorizes the one internal launch; the worker itself cannot submit a new job.
    result = await runInOrchestratorContext(() => runDispatch(dispatch, { jobId: job.job, selection }));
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
