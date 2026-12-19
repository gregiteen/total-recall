import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { setTimeout as wait } from 'node:timers/promises';
import { hostModule, readPeerMetaHarness } from './executor.mjs';
import { createJobTransport } from './jobs-mesh.mjs';
import { forwardRemoteOperation } from './remote-operation.mjs';
import { cancellationResult, createProgress } from './worker.mjs';
import { jobPaths } from './control.mjs';
import { validCloudroomWorkspace } from './configuration.mjs';
import { diskHoldReasons } from './capacity.mjs';

const unsupported = ['autoReview', 'gate', 'orchestrator', 'agent', 'model', 'allowUnknownAuth',
  'resultSchema', 'goal', 'maxTurns', 'maxTokens', 'maxBudgetUsd', 'questionTimeoutMs', 'timeoutMs'];
const retryableAdmission = new Set(['quota', 'auth', 'model', 'not-ready', 'billing-policy']);

export function placementOptions({ value, has, controls }) {
  const node = value('--node');
  const workspaces = value('--peer-workspaces');
  const sandbox = value('--sandbox-workspace');
  if (node === 'local' && !workspaces && !sandbox) return null;
  if ((!node || node === 'local') && !workspaces && !sandbox && !has('--read-only')) return null;
  if (!has('--read-only') || !has('--execute')) throw new Error('Offloaded jobs require --execute --read-only.');
  if (unsupported.some(key => controls[key] || controls[key] === 0)) {
    throw new Error('Offloaded jobs support read-only analysis. Run jobs with custom controls, reviews or gates on the build host.');
  }
  if (node === 'cloudroom') {
    if (workspaces || !validCloudroomWorkspace(sandbox)) {
      throw new Error('Cloudroom requires a dedicated --sandbox-workspace ID.');
    }
    return { node, sandbox };
  }
  if (sandbox && (node && node !== 'auto' || !validCloudroomWorkspace(sandbox))) {
    throw new Error('Use --node auto and a dedicated --sandbox-workspace ID for Cloudroom fallback.');
  }
  if (!workspaces) {
    if (!node || node === 'auto') return { node: 'auto', discover: true, ...(sandbox ? { sandbox } : {}) };
    throw new Error('Set --peer-workspaces to a JSON object mapping Mesh node IDs to absolute workspace paths.');
  }
  let mapping;
  try { mapping = JSON.parse(workspaces); } catch { throw new Error('Invalid --peer-workspaces JSON.'); }
  const entries = mapping && typeof mapping === 'object' && !Array.isArray(mapping) ? Object.entries(mapping) : [];
  if (!entries.length || entries.some(([peer, cwd]) => !/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,252}$/.test(peer)
    || typeof cwd !== 'string' || !path.isAbsolute(cwd) || /[\0\r\n]/.test(cwd))) {
    throw new Error('Each workspace mapping needs a recorded Mesh node and an absolute peer path.');
  }
  return { node: node || 'auto', entries, ...(sandbox ? { sandbox } : {}) };
}

export const offloadBrief = task => [
  'Work on this read-only task. Use the requested response format.',
  'Keep the checkout unchanged. Do not run builds, tests, quality gates, installers, or deployments.',
  '', task,
].join('\n');

export async function workspaceProjectId(cwd) {
  const { readRegisteredProjects, isBrainEnabled } = await hostModule('brain-registry');
  const real = fs.realpathSync(cwd);
  const match = readRegisteredProjects().filter(row => row.path === real || row.path === cwd);
  return match.length === 1 && match[0].brainDir && isBrainEnabled(match[0].brainDir) ? match[0].project_id : null;
}

export function currentCapacity(capacity, now = Date.now()) {
  const age = now - Date.parse(capacity?.loadObservedAt);
  return capacity?.ok === true && Number.isFinite(age) && age >= -30_000 && age <= 120_000 &&
    Number.isFinite(capacity.loadPerCore) && capacity.loadPerCore >= 0 &&
    Number.isSafeInteger(capacity.runningManagedJobs) && capacity.runningManagedJobs >= 0;
}

export const admitsCapacity = capacity => currentCapacity(capacity) && !diskHoldReasons(capacity).length && capacity.verdict === 'admit' && capacity.saturated === false;
export const compareCapacity = (a, b) => a.loadPerCore - b.loadPerCore || a.runningManagedJobs - b.runningManagedJobs;

async function destinationCapacity(target, mesh) {
  return target.self ? (await import('./capacity.mjs')).readCapacityStatus()
    : readPeerMetaHarness(target, ['capacity-status'], { mesh });
}

async function destinationRoute(operation, task, { node, cwd, role, excludeHarnesses }) {
  const options = { node, cwd, role, excludeHarnesses };
  if (node !== 'local') return forwardRemoteOperation(operation, task, options);
  const { routeTask } = await import('./router.mjs');
  return routeTask(task, { ...options, permissions: { read: true, write: false } });
}

// The destination refused the request itself (invalid, forbidden, missing workspace, switched-off brain): nothing started.
const refusedCreate = new Set([400, 403, 404, 409]);

/**
 * `request` carries what the destination job keeps from the original dispatch: the model role
 * (repair jobs), the structured result contract, and `offloaded`, which keeps a destination from
 * forwarding the job again. Work from the origin's own global workspace (its home
 * directory) runs from the peer's global workspace; any other unregistered workspace stays on the origin.
 */
export async function placeFleetJob(task, { node, entries, discover }, { jobId, cwd: localCwd = process.cwd(), transport = createJobTransport(),
  request = {}, homeDir = os.homedir(),
  loadMesh = () => hostModule('mesh'), chooseRoute = destinationRoute,
  readCapacity = destinationCapacity, projectIdFor = workspaceProjectId,
  cancelled = cancellationResult,
  pause = wait, progress = jobId ? createProgress({ file: jobPaths(jobId).events, harness: 'orchestrate', startFields: { mirror: true } }) : null,
} = {}) {
  const reports = [];
  let mesh;
  try { mesh = await loadMesh(); }
  catch (error) {
    return { ok: false, failureKind: 'not-ready', launchPrevented: true, fallbackSafe: true, error: error.message };
  }
  const requested = node === 'auto' ? null : mesh.findMeshNode(node)?.hostname;
  let projectId;
  if (discover) {
    try { projectId = await projectIdFor(localCwd); }
    catch (error) { reports.push({ node: 'local', reason: error.message }); }
  }
  let globalOrigin = false;
  if (discover && !projectId) {
    try { globalOrigin = fs.realpathSync(localCwd) === fs.realpathSync(homeDir); } catch { globalOrigin = false; }
  }
  const mapped = discover
    ? mesh.listEnrichedMeshNodes().map(target => ({ peer: target.hostname, target, cwd: target.self ? localCwd : null }))
    : entries.map(([peer, cwd]) => ({ peer, cwd, target: mesh.findMeshNode(peer) }));
  if (discover && !mapped.some(({ target }) => target.self)) {
    mapped.unshift({ peer: 'local', cwd: localCwd, target: { hostname: 'local', self: true, online: true } });
  }
  const available = await Promise.all(mapped.map(async ({ peer, cwd, target }) => {
    if (node !== 'auto' && (!requested || target?.hostname !== requested)) return null;
    if (!target?.online || (target.self ? !discover : !target.ip || !target.access?.ssh_user)) {
      reports.push({ node: peer, reason: 'Mesh peer is offline or has no recorded access.' });
      return null;
    }
    if (!cwd && !projectId && !globalOrigin) {
      reports.push({ node: peer, reason: 'The origin workspace has no matching registered project ID.' });
      return null;
    }
    const id = target.self ? 'local' : target.hostname;
    try {
      const capacity = await readCapacity(target, mesh);
      const diskReasons = diskHoldReasons(capacity);
      if (diskReasons.length) {
        reports.push({ node: target.hostname, reason: 'Destination disk capacity is unavailable or held.', diskReasons });
        return null;
      }
      const measured = currentCapacity(capacity);
      const admitted = admitsCapacity(capacity);
      if (!admitted) {
        reports.push({ node: target.hostname, ...(measured
          ? { reason: 'Destination capacity is held.', capacity }
          : { reason: 'No current load and job count reading.' }) });
        return null;
      }
      const registryLookup = !cwd;
      const brain = projectId ? `project:${projectId}` : 'global';
      const workspace = cwd || (await transport('workspace', projectId ? { projectId } : { brain }, id)).cwd;
      if (typeof workspace !== 'string' || !path.isAbsolute(workspace)) throw new Error('The destination has no verified workspace.');
      return { node: id, target, cwd: workspace, admitted, capacity: measured ? capacity : null,
        excludedHarnesses: new Set(), ...(registryLookup ? { brain } : {}) };
    } catch (error) {
      reports.push({ node: target.hostname, reason: error.message });
      return null;
    }
  }));
  let lastAdmissionFailure;
  const candidates = available.filter(Boolean).sort((a, b) =>
    Number(b.admitted) - Number(a.admitted) ||
    (a.capacity?.loadPerCore ?? Infinity) - (b.capacity?.loadPerCore ?? Infinity) ||
    (a.capacity?.runningManagedJobs ?? Infinity) - (b.capacity?.runningManagedJobs ?? Infinity) ||
    a.node.localeCompare(b.node));
  for (const candidate of candidates) {
    if (cancelled()) return cancelled();
    const { node: peer, cwd } = candidate;
    const prompt = offloadBrief(task);
    let route;
    try {
      route = await chooseRoute('route', prompt, { node: peer, cwd, ...(request.role ? { role: request.role } : {}),
        ...(candidate.excludedHarnesses.size ? { excludeHarnesses: [...candidate.excludedHarnesses] } : {}) });
    } catch (error) {
      reports.push({ node: peer, reason: error.message });
      continue;
    }
    if (!route?.ok || !route.selected || !route.model || route.requiresIncludedUsage !== true) {
      reports.push({ node: peer, reason: route?.error || 'No exact model with verified included usage.' });
      continue;
    }
    // Routing and workspace discovery take time; recheck just before submission.
    try {
      const current = await readCapacity(candidate.target, mesh);
      if (!admitsCapacity(current)) {
        reports.push({ node: peer, reason: 'Destination capacity changed before submission.', capacity: current });
        continue;
      }
      candidate.capacity = current;
    } catch (error) {
      reports.push({ node: peer, reason: error.message });
      continue;
    }
    const key = `${route.selected}/${route.model}`;
    candidate.attempted ??= new Set();
    if (candidate.attempted.has(key)) continue;
    candidate.attempted.add(key);
    // Creation may have reached the peer even when its reply is lost. Do not duplicate it elsewhere.
    let peerJob;
    try {
      peerJob = await transport('create', { prompt, ...(candidate.brain ? { brain: candidate.brain } : { cwd }),
        agent: route.selected, model: route.model,
        ...(request.resultSchema ? { resultSchema: request.resultSchema } : {}), ...(request.role ? { role: request.role } : {}),
        ...request.controls,
        ...(request.offloaded ? { offloaded: true } : {}) }, peer);
    } catch (error) {
      // An explicit refusal proves nothing started there, so the next destination may take the job.
      if (refusedCreate.has(error.status)) { reports.push({ node: peer, reason: error.message }); continue; }
      return { ok: false, failureKind: 'transport', error: error.message, execution: { remote: peer !== 'local', node: peer, workspace: cwd } };
    }
    const execution = { remote: peer !== 'local', node: peer, workspace: cwd, remoteJob: peerJob.job_id };
    progress?.event({ kind: 'placement', text: 'Destination accepted job', ...execution, capacity: candidate.capacity });
    let cursor = 0;
    try {
      follow:
      for (;;) {
        const stop = cancelled();
        if (stop) {
          await transport('cancel', { id: peerJob.job_id });
          return { ...stop, execution };
        }
        const batch = await transport('events', { id: peerJob.job_id, cursor, follow: true,
          knownState: peerJob.state, knownHoldReason: peerJob.hold_reason });
        Object.assign(peerJob, batch.snapshot);
        for (const frame of batch.frames) {
          cursor = frame.data.seq;
          if (frame.type === 'result') {
            let result = { ...frame.data.result, route, execution, capacity: candidate.capacity };
            if (result.ok && result.model && result.model !== route.model && ['codex', 'claude'].includes(route.selected)) {
              result = { ...result, ok: false, failureKind: 'model',
                error: `The destination reported ${result.model} for selected model ${route.model}.` };
            }
            if (result.failureKind === 'host-capacity' && result.launchPrevented && !result.queued) {
              reports.push({ node: peer, reason: result.error, remoteJob: peerJob.job_id });
              lastAdmissionFailure = result;
              break follow;
            }
            if (result.ok || result.queued || !retryableAdmission.has(result.failureKind)) {
              return reports.length ? { ...result, reports } : result;
            }
            reports.push({ node: peer, reason: result.error, remoteJob: peerJob.job_id });
            lastAdmissionFailure = result;
            candidate.excludedHarnesses.add(route.selected);
            candidates.push(candidate);
            break follow;
          }
          progress?.event({ ...frame.data, kind: frame.data.kind || frame.type, peer: true });
        }
        if (!batch.frames.length) await pause(1000);
      }
    } catch (error) {
      let cleanup;
      try {
        const report = await transport('get', { id: peerJob.job_id });
        if (report.result) return { ...report.result, route, execution };
        cleanup = (await transport('cancel', { id: peerJob.job_id })).state;
      } catch (cleanupError) {
        cleanup = cleanupError.message;
      }
      return { ok: false, failureKind: 'transport', error: error.message, execution, cleanup };
    }
  }
  return lastAdmissionFailure
    ? { ...lastAdmissionFailure, reports, fallbackSafe: true }
    : { ok: false, failureKind: 'not-ready', error: 'No mapped Mesh peer has an admitted route.',
      launchPrevented: true, fallbackSafe: true, reports };
}
