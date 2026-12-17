import fs from 'node:fs';
import path from 'node:path';
import { recordHeldJob, startJob } from './jobs.mjs';
import { dispatchRequest, offloadHeldDispatch, runDispatch } from './background-dispatch.mjs';
import { readOnlyDispatch } from './dispatch-request.mjs';
import { stopOnTermination, finishCancellation } from './termination.mjs';
import { reserveCapacity } from './capacity.mjs';
import { isLocalExecutionNode } from './pool.mjs';
import { holdHostJob } from './usage-queue.mjs';
import { runInOrchestratorContext, submissionRecord, SUBMISSION } from './submission-guard.mjs';
import { readDetachedAdmission } from './detached-admission.mjs';
import { publisherWorkspace, releasePublisherInputs } from './publisher-inputs.mjs';
import { applicationInputs, releaseApplicationInputs } from './application-inputs.mjs';
import { consumeDetachedAlertIntake } from './alert-response-owner.mjs';

// Refuse an unowned entry before starting a job, reserving capacity, or installing a worker scope.
let payload, packet;
try {
  payload = JSON.parse(fs.readFileSync(0, 'utf8'));
  packet = await readDetachedAdmission({ id: process.argv[2], purpose: 'dispatch', request: payload });
} catch (error) {
  console.error(JSON.stringify({ ok: false, failureKind: 'submission-bypass', launchPrevented: true, error: error.message }));
  process.exit(1);
}
let alertIntake;
if (payload?.selection?.alertResponse !== undefined) {
  alertIntake = await consumeDetachedAlertIntake(payload, process.argv[2]);
  if (!alertIntake.ok) {
    console.error(JSON.stringify(alertIntake));
    process.exit(1);
  }
}
stopOnTermination();
const provenance = packet.provenance === SUBMISSION.ORCHESTRATOR ? SUBMISSION.ORCHESTRATOR_ISSUED : packet.provenance;
const details = {
  id: process.argv[2], title: alertIntake ? 'Operator alert response' : payload?.request?.title, task: alertIntake ? undefined : payload?.request?.prompt, cwd: payload?.request?.cwd,
  ...(alertIntake ? { alertIntakeDigest: payload.selection.alertResponse.digest } : {}),
  ...submissionRecord(provenance, { producer: packet.producer }),
};
let job, result, reservation, publisherSnapshot, applicationSnapshot;
try {
  const { request, controls, model, selection } = payload;
  const dispatch = alertIntake?.dispatch ?? dispatchRequest(request, controls, model, { background: true });
  const readOnly = readOnlyDispatch(dispatch);
  if (selection?.publisherOwnedScratch) {
    const cwd = publisherWorkspace(dispatch.cwd, dispatch.agent);
    if (selection.publisherScratch !== true || selection.cwd !== cwd || selection.exactModel !== dispatch.model ||
        !readOnly || !isLocalExecutionNode(dispatch.node) || dispatch.includedPlanOnly !== true ||
        dispatch.queueIfExhausted !== false || !path.basename(cwd).startsWith('publisher-' + dispatch.agent + '-mh-')) {
      throw new Error('Invalid transferred Publisher snapshot.');
    }
    publisherSnapshot = { cwd, agent: dispatch.agent };
  }
  if (selection?.applicationOwnedScratch) {
    const cwd=applicationInputs(dispatch.cwd);
    if(selection.applicationScratch!==true || selection.cwd!==cwd || selection.exactModel!==dispatch.model || !readOnly || !isLocalExecutionNode(dispatch.node) || dispatch.includedPlanOnly!==true || dispatch.queueIfExhausted!==false) throw new Error('Invalid transferred application inference input.');
    applicationSnapshot=cwd;
  }
  if (isLocalExecutionNode(dispatch.node)) reservation = await reserveCapacity(details.id, { readOnly: readOnly && dispatch.offloaded, cwd: dispatch.cwd });
  if (reservation && !reservation.release) {
    if (alertIntake) {
      job = startJob('dispatch', { ...details, observerOnly: true });
      result = { ok: false, failureKind: 'host-capacity', launchPrevented: true, error: 'Local alert response capacity is unavailable.' };
    } else if (applicationSnapshot || publisherSnapshot) {
      // Private synchronous evidence must never be offloaded or queued for replay.
      job=startJob('dispatch',{...details,observerOnly:true});
      result={ok:false,failureKind:'capacity',launchPrevented:true,error:'Local application inference capacity is unavailable.'};
    } else if (dispatch.offloaded === true) {
      // The originating scheduler owns failover; a destination must not queue or forward again.
      job = startJob('dispatch', { ...details, observerOnly: true });
      result = { ok: false, failureKind: 'host-capacity', launchPrevented: true,
        capacity: reservation.capacity, error: 'Destination capacity changed before launch.' };
    } else if (readOnly) {
      job = startJob('dispatch', { ...details, observerOnly: true });
      process.env.TR_METAHARNESS_JOB = job.job;
      const placed = await runInOrchestratorContext(() => offloadHeldDispatch(dispatch, job.job), provenance);
      if (placed.fallbackSafe) {
        reservation = await reserveCapacity(job.job, { readOnly: true, cwd: dispatch.cwd });
        if (!reservation.release) {
          const replay = { kind: 'host-dispatch', request: dispatch, ...(selection ? { selection } : {}) };
          result = { ...await holdHostJob({ ...details, workspace: dispatch.cwd, replay, priority: dispatch.priority },
            reservation.capacity), job: details.id, placementReports: placed.reports };
        }
      } else result = placed;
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
    result = await runInOrchestratorContext(() => runDispatch(dispatch, { jobId: job.job, selection, alertIntake: alertIntake?.receipt }), provenance);
    if (result.execution?.remote && result.job) result.execution = { ...result.execution, remoteJob: result.job };
  }
} catch (error) {
  result = { ok: false, error: error.message };
  job ??= startJob('dispatch', details);
}
try {
  if (job) job.finish(finishCancellation({ ...result, job: job.job }));
} finally {
  try { await reservation?.release?.(); }
  finally {
    if (applicationSnapshot) {
      try {releaseApplicationInputs(applicationSnapshot);} catch {console.error(JSON.stringify({applicationSnapshotCleanup:'review-required'}));}
    }
    if (publisherSnapshot) {
      try { releasePublisherInputs(publisherSnapshot.cwd, publisherSnapshot.agent); }
      catch (error) { console.error(JSON.stringify({ publisherSnapshotCleanup: 'review-required', error: error.message })); }
    }
  }
}
if (!result.ok) process.exitCode ||= result.held ? 75 : 1;
