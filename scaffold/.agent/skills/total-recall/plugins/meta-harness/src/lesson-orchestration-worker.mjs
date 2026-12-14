import fs from 'node:fs';
import { recordHeldJob, startJob } from './jobs.mjs';
import { orchestrateGoal } from './orchestrator.mjs';
import { finishCancellation, stopOnTermination } from './termination.mjs';
import { reserveCapacity } from './capacity.mjs';
import { holdHostJob } from './usage-queue.mjs';
import { readDetachedAdmission } from './detached-admission.mjs';

const id = process.argv[2];
if (!/^request-[a-f0-9]{32}$/.test(id || '')) throw new Error('A lesson job key is required.');
const request = JSON.parse(fs.readFileSync(0, 'utf8'));
await readDetachedAdmission({ id, purpose: 'lesson', request });
stopOnTermination();
const { cwd, goal, lesson } = request;
if (!/^[a-f0-9]{64}$/.test(lesson?.fingerprint || '')) throw new Error('A lesson request fingerprint is required.');
const details = { id, task: goal, cwd };
const controls = { cwd, lesson, includedPlanOnly: true, autoLand: false };
let job, result, reservation;
try {
  reservation = await reserveCapacity(id, { cwd });
  if (!reservation.release) {
    const replay = { kind: 'orchestrate', controls, checkpoint: { phase: 'planning' } };
    result = { ...await holdHostJob({ id, task: goal, workspace: cwd, replay, lesson }, reservation.capacity), job: id };
    recordHeldJob('orchestrate', details, result);
  } else {
    job = startJob('orchestrate', details);
    process.env.TR_METAHARNESS_JOB = job.job;
    result = await orchestrateGoal(goal, { ...controls, execute: true, orchestrationId: id });
  }
} catch (error) {
  result = { ok: false, failureKind: 'execution', error: error.message };
  job ??= startJob('orchestrate', details);
}
try {
  if (job) job.finish(finishCancellation({ ...result, job: id }));
} finally {
  await reservation?.release?.();
}
if (!result.ok) process.exitCode ||= result.held ? 75 : 1;
