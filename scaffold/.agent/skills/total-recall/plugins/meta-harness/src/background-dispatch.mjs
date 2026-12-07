import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { configDir } from './paths.mjs';
import { exactJob, newJobId } from './jobs.mjs';
import { readOnlyDispatch, validateDispatchRequest } from './dispatch-request.mjs';
import { dispatchWithReceipt } from './dispatch.mjs';
import { runInOrchestratorContext, orchestratorMarker } from './submission-guard.mjs';
import { briefPathRefusal } from './brief-paths.mjs';
import { isLocalExecutionNode } from './pool.mjs';
import { submissionEnvironment } from './submission-guard.mjs';

/** Reserve the familiar job log and wait only for the detached owner's PID receipt. */
export async function launchDetachedJob(args, { input = null, key, env = process.env } = {}) {
  if (process.env.TR_META_HARNESS_RUN) {
    throw Object.assign(new Error('A managed worker cannot submit Metaharness jobs.'), { status: 403 });
  }
  if (key !== undefined && (typeof key !== 'string' || !/^[a-f0-9]{32}$/.test(key))) {
    throw new Error('Invalid background job key');
  }
  const directory = path.join(configDir(), 'jobs');
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const id = key ? `request-${key}` : newJobId();
  const log = path.join(directory, `${id}.log`);
  let output;
  try { output = fs.openSync(log, 'ax', 0o600); }
  catch (error) {
    if (key && error.code === 'EEXIST') return { ok: true, background: true, job: id, log, reused: true };
    throw error;
  }
  try {
    const child = spawn(process.execPath, args(id), {
      detached: true, stdio: [input === null ? 'ignore' : 'pipe', output, output], env,
    });
    if (input !== null) {
      child.stdin.on('error', () => {});
      child.stdin.end(input);
    }
    await new Promise((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); });
    for (;;) {
      const owned = exactJob(id);
      if (owned?.record.pid === child.pid) {
        child.unref();
        if (owned.result?.held) return { ...owned.result, log };
        break;
      }
      if (child.exitCode !== null || child.signalCode !== null) {
        throw new Error(`The background job did not record its PID. Log: ${log}`);
      }
      await delay(20);
    }
    return { ok: true, background: true, job: id, pid: child.pid, log,
      follow: `The final JSON result is written to ${log}; a pipeline also records a thread.` };
  } finally { fs.closeSync(output); }
}

/** CLI and HTTP both hand the job to this native entry, using stdin for the request. */
export function launchBackgroundDispatch(request, { controls = {}, model, selection, submission } = {}) {
  const input = JSON.stringify({ request, controls, model, selection });
  const worker = fileURLToPath(new URL('./background-dispatch-worker.mjs', import.meta.url));
  // The detached worker cannot hold the in-process marker: the admission travels as the named context value
  // and the worker records that provenance in its job receipt.
  return launchDetachedJob(id => [worker, id], { input, key: request?.backgroundKey,
    env: submission ? submissionEnvironment(submission) : undefined });
}

export function dispatchRequest(body, controls, model, { background } = {}) {
  if (model !== undefined && body?.model !== undefined && body.model !== model) {
    throw new Error('--model and the request model differ; give the model once');
  }
  return validateDispatchRequest({ ...body, ...controls, ...(model === undefined ? {} : { model }) }, { background });
}

/**
 * Offer a held read-only dispatch to the least-loaded mesh node whose live capacity admits it.
 * The destination job keeps the request's role and result contract, and its events and terminal
 * result are mirrored under `jobId`. A `fallbackSafe` result lets the caller run locally.
 */
export async function offloadHeldDispatch(request, jobId, { place } = {}) {
  if (!readOnlyDispatch(request)) return { ok: false, fallbackSafe: true, error: 'Dispatches with side effects run only on their owning checkout.' };
  if (request.includedPlanOnly) return { ok: false, fallbackSafe: true, error: 'This dispatch requires a verified local plan.' };
  const placeFleetJob = place || (await import('./fleet-placement.mjs')).placeFleetJob;
  try {
    return await placeFleetJob(request.prompt, { node: 'auto', discover: true }, {
      jobId, cwd: request.cwd, request: { role: request.role, offloaded: true, controls: dispatchControlsForPeer(request) },
    });
  } catch (error) {
    return { ok: false, failureKind: 'transport', error: error.message };
  }
}

function dispatchControlsForPeer(request) {
  return Object.fromEntries(['goal', 'internalReasoning', 'maxTurns', 'maxTokens', 'maxBudgetUsd', 'timeoutMs',
    'questionTimeoutMs', 'resultSchema'].filter(name => request[name] !== undefined).map(name => [name, request[name]]));
}

export function runDispatch(request, { jobId, selection, retryId } = {}) {
  const exactModel = selection && request.offloaded === true ? request.model : undefined;
  const node = isLocalExecutionNode(request.node) ? 'local' : request.node;
  if (node === 'local') {
    // A read-only brief that names a missing file is refused before any agent starts.
    const refusal = briefPathRefusal(request);
    if (refusal) return Promise.resolve(refusal);
    // Priority orders the capacity queue only; the agent never sees it.
    const { allowMissingPaths: _checked, priority: _queued, offloaded: _placed, ...launch } = request;
    request = { ...launch, node };
  }
  const progressFile = node === 'local'
    ? path.join(configDir(), 'jobs', `${jobId || `dispatch-${Date.now().toString(36)}-${request.agent}`}.events.jsonl`)
    : undefined;
  const edits = request.permissions?.write === true ? 'reviewed and pushed to the default branch on success'
    : 'discarded; pass permissions {"read":true,"write":true}, or use route --execute, to preserve them';
  if (progressFile) console.error(JSON.stringify({ progress: progressFile, agent: request.agent, edits }));
  // A request's role (repair for System Monitor alerts) sets its model policy; the agent never sees it.
  const { role, ...launch } = request;
  return dispatchWithReceipt({ ...launch, ...(progressFile ? { jobId, progressFile } : {}),
    ...(selection ? { contextCwd: selection.cwd, contextLayer: selection.layer } : {}) },
  { node, role: role || 'Dispatch', manageWrites: true, includedUsageOnly: Boolean(selection), exactModel, retryId,
    orchestratorMarker: orchestratorMarker() });
}
