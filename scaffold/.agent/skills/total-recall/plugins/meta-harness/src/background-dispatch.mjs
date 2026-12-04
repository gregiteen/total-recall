import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { configDir } from './paths.mjs';
import { exactJob, newJobId } from './jobs.mjs';
import { validateDispatchRequest } from './dispatch-request.mjs';
import { dispatchWithReceipt } from './dispatch.mjs';
import { briefPathRefusal } from './brief-paths.mjs';
import { isLocalExecutionNode } from './pool.mjs';

/** Reserve the familiar job log and wait only for the detached owner's PID receipt. */
export async function launchDetachedJob(args, { input = null, key } = {}) {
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
      detached: true, stdio: [input === null ? 'ignore' : 'pipe', output, output],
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
export function launchBackgroundDispatch(request, { controls = {}, model, selection } = {}) {
  const input = JSON.stringify({ request, controls, model, selection });
  const worker = fileURLToPath(new URL('./background-dispatch-worker.mjs', import.meta.url));
  return launchDetachedJob(id => [worker, id], { input, key: request?.backgroundKey });
}

export function dispatchRequest(body, controls, model, { background } = {}) {
  if (model !== undefined && body?.model !== undefined && body.model !== model) {
    throw new Error('--model and the request model differ; give the model once');
  }
  return validateDispatchRequest({ ...body, ...controls, ...(model === undefined ? {} : { model }) }, { background });
}

export function runDispatch(request, { jobId, selection, retryId } = {}) {
  const node = isLocalExecutionNode(request.node) ? 'local' : request.node;
  if (node === 'local') {
    // A read-only brief that names a missing file is refused before any agent starts.
    const refusal = briefPathRefusal(request);
    if (refusal) return Promise.resolve(refusal);
    const { allowMissingPaths: _checked, ...launch } = request;
    request = { ...launch, node };
  }
  const progressFile = node === 'local'
    ? path.join(configDir(), 'jobs', `${jobId || `dispatch-${Date.now().toString(36)}-${request.agent}`}.events.jsonl`)
    : undefined;
  const edits = request.permissions?.write === true ? 'reviewed and pushed to the default branch on success'
    : 'discarded; pass permissions {"read":true,"write":true}, or use route --execute, to preserve them';
  if (progressFile) console.error(JSON.stringify({ progress: progressFile, agent: request.agent, edits }));
  return dispatchWithReceipt({ ...request, ...(progressFile ? { jobId, progressFile } : {}),
    ...(selection ? { contextCwd: selection.cwd, contextLayer: selection.layer } : {}) },
  { node, role: 'Dispatch', manageWrites: true, includedUsageOnly: Boolean(selection), retryId });
}
