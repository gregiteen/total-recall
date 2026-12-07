import path from 'node:path';
import { readFleetCapacity } from './capacity.mjs';
import { admitsCapacity, compareCapacity, workspaceProjectId } from './fleet-placement.mjs';
import { createJobTransport, meshJobId } from './jobs-mesh.mjs';
import { observeRemoteJob, remoteJobKey } from './remote-job.mjs';
import { jobPaths } from './control.mjs';
import { cancellationResult, createProgress } from './worker.mjs';
import { headCommit, isDirtySource } from './worktree.mjs';
import { placementRepository } from './mesh-checkout.mjs';

const refused = new Set([400, 403, 404, 409]);

function cleanSourceRevision(cwd) {
  const revision = headCommit(cwd);
  if (isDirtySource(cwd)) throw new Error('The origin checkout has uncommitted changes.');
  return revision;
}

/** Offer a prelaunch orchestration to a verified checkout. A live or uncertain peer owns the attempt. */
export async function placeMeshOrchestration(args, cwd, {
  transport = createJobTransport(), fleet = readFleetCapacity,
  projectIdFor = workspaceProjectId, revisionFor = cleanSourceRevision, observe = observeRemoteJob,
  repositoryFor = placementRepository,
  jobId = process.env.TR_METAHARNESS_JOB,
} = {}) {
  const reports = [];
  let projectId, revision;
  try {
    projectId = await projectIdFor(cwd);
    if (projectId) revision = revisionFor(cwd);
  } catch (error) {
    return { fallbackSafe: true, reports: [{ node: 'local', reason: error.message }] };
  }
  if (!projectId || !revision) {
    return { fallbackSafe: true, reports: [...reports, { node: 'local', reason: 'No exact registered source checkout.' }] };
  }
  const identity = { projectId, revision };
  let repository;
  try { repository = repositoryFor(cwd); } catch { /* A registered peer checkout can still run the job. */ }
  const { nodes, error } = await fleet();
  if (error) reports.push({ node: 'local', reason: error });
  const peers = nodes.filter(peer => !peer.self);
  const candidates = (await Promise.all(peers.map(async ({ node, capacity, status, error }) => {
    if (!admitsCapacity(capacity)) {
      reports.push({ node, reason: error || status || capacity?.reasons?.join(', ') || 'No fresh admitting capacity.' });
      return null;
    }
    try {
      const key = remoteJobKey({ node, workspace: cwd, operation: 'orchestrate', identity: [args, revision, repository], owner: jobId });
      const source = repository ? { repository, key } : {};
      const { cwd: workspace, revision: matched } = await transport('workspace', { ...identity, ...source }, node);
      if (matched !== revision || typeof workspace !== 'string' || !path.isAbsolute(workspace)) {
        throw new Error('The peer did not verify a matching source checkout.');
      }
      return { node, workspace, capacity, key };
    } catch (error) {
      reports.push({ node, reason: error.message });
      return null;
    }
  }))).filter(Boolean).sort((a, b) => compareCapacity(a.capacity, b.capacity) || a.node.localeCompare(b.node));

  let progress;
  for (const { node, workspace, capacity, key } of candidates) {
    const cancelled = cancellationResult();
    if (cancelled) return cancelled;
    try {
      if (revisionFor(cwd) !== revision) throw new Error('The origin source revision changed during peer discovery.');
    } catch (error) {
      return { fallbackSafe: true, reports: [...reports, { node: 'local', reason: error.message }] };
    }
    if (jobId && !progress) progress = createProgress({
      file: jobPaths(jobId).events, harness: 'orchestrate', watchdog: false, startFields: { mirror: true },
    });
    const operation = 'orchestrate';
    let cursor = 0, knownState, knownHoldReason;
    const result = await observe({
      node, workspace, operation, key,
      launch: async () => {
        try {
          const receipt = await transport('orchestrate-placement', {
            ...identity, args, key, workspace, ...(repository ? { repository } : {}),
          }, node);
          if (receipt.ok) progress?.event({ kind: 'placement', text: 'Destination recorded the job',
            node, workspace, remoteJob: receipt.job, capacity });
          return receipt;
        } catch (error) {
          if (!refused.has(error.status)) throw error;
          return { ok: false, launchPrevented: true, failureKind: 'peer-admission', error: error.message };
        }
      },
      read: async id => {
        const qualified = meshJobId(node, id);
        const batch = await transport('events', { id: qualified, cursor, knownState, knownHoldReason, follow: true });
        if (batch.snapshot?.job_id !== qualified) throw new Error('The peer returned a mismatched job receipt.');
        knownState = batch.snapshot.state;
        knownHoldReason = batch.snapshot.hold_reason;
        for (const frame of batch.frames) {
          cursor = frame.data.seq;
          if (frame.type === 'result') return { job: { id }, outcome: frame.data.result };
          progress?.event({ ...frame.data, kind: frame.data.kind || frame.type, peer: true, node });
        }
        return { job: { id } };
      },
      cancel: id => transport('cancel', { id: meshJobId(node, id) }),
    });
    const declined = result.launchPrevented && !result.queued &&
      ['host-capacity', 'peer-admission'].includes(result.failureKind);
    if (!declined) return { ...result, reports };
    reports.push({ node, reason: result.error });
  }
  return { fallbackSafe: true, reports };
}
