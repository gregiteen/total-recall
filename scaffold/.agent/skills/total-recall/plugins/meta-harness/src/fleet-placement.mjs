import path from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { hostModule } from './executor.mjs';
import { createJobTransport } from './jobs-mesh.mjs';
import { forwardRemoteOperation } from './remote-operation.mjs';
import { cancellationResult, createProgress } from './worker.mjs';
import { jobPaths } from './control.mjs';

const unsupported = ['autoReview', 'gate', 'orchestrator', 'agent', 'model', 'allowUnknownAuth',
  'resultSchema', 'goal', 'maxTurns', 'maxTokens', 'maxBudgetUsd', 'approvalPolicy', 'questionTimeoutMs', 'timeoutMs'];
const terminal = new Set(['finished', 'failed', 'cancelled']);
const retryableAdmission = new Set(['quota', 'auth', 'model', 'not-ready', 'billing-policy']);

export function placementOptions({ value, has, controls }) {
  const node = value('--node');
  const workspaces = value('--peer-workspaces');
  const sandbox = value('--sandbox-workspace');
  if ((!node || node === 'local') && !workspaces && !sandbox && !has('--read-only')) return null;
  if (!has('--read-only') || !has('--execute')) throw new Error('Offloaded jobs require --execute --read-only.');
  if (unsupported.some(key => controls[key] || controls[key] === 0)) {
    throw new Error('Offloaded jobs support read-only analysis. Run jobs with custom controls, reviews or gates on the build host.');
  }
  if (node === 'cloudroom') {
    if (workspaces || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(sandbox ?? '') || ['root', 'legacy'].includes(sandbox)) {
      throw new Error('Cloudroom requires a dedicated --sandbox-workspace ID.');
    }
    return { node, sandbox };
  }
  if (sandbox || !workspaces) throw new Error('Set --peer-workspaces to a JSON object mapping Mesh node IDs to absolute workspace paths.');
  let mapping;
  try { mapping = JSON.parse(workspaces); } catch { throw new Error('Invalid --peer-workspaces JSON.'); }
  const entries = mapping && typeof mapping === 'object' && !Array.isArray(mapping) ? Object.entries(mapping) : [];
  if (!entries.length || entries.some(([peer, cwd]) => !/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,252}$/.test(peer)
    || typeof cwd !== 'string' || !path.isAbsolute(cwd) || /[\0\r\n]/.test(cwd))) {
    throw new Error('Each workspace mapping needs a recorded Mesh node and an absolute peer path.');
  }
  return { node: node || 'auto', entries };
}

export const offloadBrief = task => [
  'Work on this read-only task. Use the requested response format.',
  'Keep the checkout unchanged. Do not run builds, tests, quality gates, installers, or deployments.',
  '', task,
].join('\n');

export async function placeFleetJob(task, { node, entries }, { jobId, transport = createJobTransport(),
  loadMesh = () => hostModule('mesh'), chooseRoute = forwardRemoteOperation, cancelled = cancellationResult,
  pause = wait, progress = jobId ? createProgress({ file: jobPaths(jobId).events, harness: 'orchestrate', startFields: { mirror: true } }) : null,
} = {}) {
  const reports = [];
  const mesh = await loadMesh();
  const requested = node === 'auto' ? null : mesh.findMeshNode(node)?.hostname;
  const available = await Promise.all(entries.map(async ([peer, cwd]) => {
    const target = mesh.findMeshNode(peer);
    if (node !== 'auto' && (!requested || target?.hostname !== requested)) return null;
    if (!target?.online || target.self || !target.ip || !target.access?.ssh_user) {
      reports.push({ node: peer, reason: 'Mesh peer is offline or has no recorded access.' });
      return null;
    }
    try {
      const report = await transport('list', { limit: 30, offset: 0 }, target.hostname);
      const busy = report.jobs.filter(job => !terminal.has(job.state)).length;
      return { node: target.hostname, cwd, busy };
    } catch (error) {
      reports.push({ node: target.hostname, reason: error.message });
      return null;
    }
  }));
  let lastAdmissionFailure;
  const candidates = available.filter(Boolean).sort((a, b) => a.busy - b.busy);
  for (const candidate of candidates) {
    if (cancelled()) return cancelled();
    const { node: peer, cwd } = candidate;
    const prompt = offloadBrief(task);
    let route;
    try {
      route = await chooseRoute('route', prompt, { node: peer, cwd });
    } catch (error) {
      reports.push({ node: peer, reason: error.message });
      continue;
    }
    if (!route?.ok || !route.selected || !route.model || route.requiresIncludedUsage !== true) {
      reports.push({ node: peer, reason: route?.error || 'No exact model with verified included usage.' });
      continue;
    }
    const key = `${route.selected}/${route.model}`;
    candidate.attempted ??= new Set();
    if (candidate.attempted.has(key)) continue;
    candidate.attempted.add(key);
    // Creation may have reached the peer even when its reply is lost. Do not duplicate it elsewhere.
    const peerJob = await transport('create', { prompt, cwd, agent: route.selected, model: route.model }, peer);
    const execution = { remote: true, node: peer, workspace: cwd, remoteJob: peerJob.job_id };
    progress?.event({ kind: 'placement', text: 'Peer accepted job', ...execution });
    let cursor = 0;
    try {
      follow:
      for (;;) {
        const stop = cancelled();
        if (stop) {
          await transport('cancel', { id: peerJob.job_id });
          return { ...stop, execution };
        }
        const batch = await transport('events', { id: peerJob.job_id, cursor, follow: true });
        for (const frame of batch.frames) {
          cursor = frame.data.seq;
          if (frame.type === 'result') {
            const result = { ...frame.data.result, route, execution };
            if (result.ok || result.queued || !retryableAdmission.has(result.failureKind)) return result;
            reports.push({ node: peer, reason: result.error, remoteJob: peerJob.job_id });
            lastAdmissionFailure = result;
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
    ? { ...lastAdmissionFailure, reports }
    : { ok: false, failureKind: 'not-ready', error: 'No mapped Mesh peer has an admitted route.', reports };
}
