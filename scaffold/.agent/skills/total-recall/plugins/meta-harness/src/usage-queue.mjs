/** SSSS-backed queue for work deferred by included usage limits. */
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { configDir } from './paths.mjs';
import { destinationDispatchRequest } from './dispatch-request.mjs';
import { readIncludedPolicy } from './included-usage.mjs';

async function queueStore(file = 'usage-queue.json') {
  const { PluginStateStore } = await import('./ssss-store.mjs');
  return new PluginStateStore(path.join(configDir(), file), 'meta-harness');
}

function readRows(store) {
  const jobs = store.read([]);
  if (!Array.isArray(jobs) || jobs.some(job => !job?.id || typeof job.task !== 'string' || !path.isAbsolute(job.workspace || '') ||
      !['waiting', 'running', 'completed', 'cancelled', 'failed'].includes(job.status))) {
    throw new Error('Invalid included usage queue.');
  }
  return jobs;
}

async function mutateQueue(change, file) {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const store = await queueStore(file);
    const jobs = readRows(store);
    const result = change(jobs);
    try { store.write(jobs); return result; }
    catch (error) { if (!error.message.includes('version conflict') || attempt === 7) throw error; }
  }
}

function publicJob({ replay, task, ...job }) {
  return { ...job, task: task.slice(0, 160), canRetry: Boolean(replay) && !job.needsReview };
}

export async function queueIncludedJob(request, result, { role, replay, launchPrevented = false, includedUsageOnly = false } = {}) {
  const workspace = request.contextCwd || request.cwd;
  const direct = !replay && role === 'Dispatch' && (includedUsageOnly || workspace === request.cwd);
  if (direct) replay = { kind: 'dispatch', request: destinationDispatchRequest(request),
    ...(includedUsageOnly ? { includedUsageOnly, contextCwd: workspace, contextLayer: request.contextLayer } : {}) };
  const job = {
    id: randomUUID(), status: 'waiting', agent: request.agent, workspace, role: role || 'Dispatch',
    task: String(request.contextTask || request.prompt).slice(0, direct ? 160 : 65536),
    reason: result.failureKind === 'circuit-breaker' ? 'shared-capacity' : 'included-usage-exhausted',
    resetsAt: Number.isFinite(Date.parse(result.resetsAt)) ? result.resetsAt : null,
    queuedAt: new Date().toISOString(), attempts: 0,
    needsReview: !replay || (!launchPrevented && request.permissions?.write === true),
    replay: replay || null,
  };
  return mutateQueue(jobs => {
    if (jobs.filter(item => ['waiting', 'running'].includes(item.status)).length >= 200) throw new Error('Included usage queue is full.');
    const history = jobs.filter(item => !['waiting', 'running'].includes(item.status)).slice(0, -50);
    for (const item of history) jobs.splice(jobs.indexOf(item), 1);
    jobs.push(job);
    if (Buffer.byteLength(JSON.stringify(jobs)) > 4 * 1024 * 1024) throw new Error('Included usage queue exceeds its storage bound.');
    return publicJob(job);
  });
}

export async function listIncludedJobs() {
  const jobs = readRows(await queueStore());
  return jobs.map(publicJob);
}

/** The scheduler starts at most one eligible pipeline retry on each node. */
export async function nextPipelineRetry(now = Date.now()) {
  const jobs = readRows(await queueStore());
  if (jobs.some(job => job.status === 'running' && job.replay?.kind === 'coordinate')) return null;
  return jobs.find(job => job.status === 'waiting' && job.replay?.kind === 'coordinate' && !job.needsReview &&
    !(Date.parse(job.resetsAt) > now) && !(Date.parse(job.finishedAt) > now - 5 * 60_000))?.id || null;
}

/** Preserve legacy, non-replayable attempts before removing them from the waiting count. */
export async function archiveUnreplayableReasoning({ apply = false, now = Date.now() } = {}) {
  const eligible = job => job.status === 'waiting' && job.role === 'Reasoning' && job.reason === 'included-usage-exhausted'
    && job.needsReview && !job.replay && job.attempts === 0 && Date.parse(job.resetsAt) <= now;
  const candidates = readRows(await queueStore()).filter(eligible);
  if (!apply || !candidates.length) return { ok: true, eligible: candidates.length, archived: 0 };

  const ids = new Set(candidates.map(job => job.id));
  const archivedAt = new Date(now).toISOString();
  await mutateQueue(rows => {
    const archived = new Set(rows.map(job => job.id));
    rows.push(...candidates.filter(job => !archived.has(job.id)).map(job => ({ ...job, archivedAt })));
  }, 'unreplayable-reasoning.json');

  const archived = await mutateQueue(rows => {
    let count = 0;
    for (const job of rows) {
      if (!ids.has(job.id) || !eligible(job)) continue;
      Object.assign(job, { status: 'failed', needsReview: false, finishedAt: archivedAt,
        lastError: 'Legacy internal reasoning has no replay request. The original record is archived.' });
      count += 1;
    }
    return count;
  });
  return { ok: true, eligible: candidates.length, archived };
}

function updateJob(jobs, id, change) {
  const index = jobs.findIndex(job => job.id === id);
  if (index < 0) throw new Error('Included usage job was not found.');
  return jobs[index] = change(jobs[index]);
}

export async function cancelIncludedJob(id) {
  return mutateQueue(jobs => publicJob(updateJob(jobs, id, job => {
    if (job.status !== 'waiting') throw new Error('Only a waiting job can be cancelled.');
    return { ...job, status: 'cancelled', replay: null };
  })));
}

/** Claim atomically before retry, so two callers cannot start the same job. */
export async function retryIncludedJob(id, { dispatch, route, coordinate, now = Date.now() } = {}) {
  if (!(await readIncludedPolicy()).enabled) throw new Error('Included usage policy must be enabled to retry.');
  const claimed = await mutateQueue(jobs => updateJob(jobs, id, job => {
    if (job.status !== 'waiting') throw new Error('Only a waiting job can be retried.');
    if (job.needsReview || !job.replay) throw new Error('Review the prior attempt and resubmit this task from its original workspace.');
    if (job.replay.kind === 'coordinate' && jobs.some(row => row.status === 'running' && row.replay?.kind === 'coordinate')) {
      throw new Error('Another pipeline retry is already running on this node.');
    }
    if (Date.parse(job.resetsAt) > now) throw new Error('The provider-reported reset time has not arrived.');
    return { ...job, status: 'running', attempts: job.attempts + 1, startedAt: new Date(now).toISOString() };
  }));
  let result;
  try {
    if (claimed.replay.kind === 'dispatch') {
      dispatch ??= (await import('./dispatch.mjs')).dispatchWithReceipt;
      const { request, includedUsageOnly, contextCwd, contextLayer } = claimed.replay;
      result = await dispatch(includedUsageOnly ? { ...request, contextCwd, contextLayer } : request,
        { role: 'Dispatch', retryId: id, ...(includedUsageOnly ? { includedUsageOnly } : {}) });
    } else if (claimed.replay.kind === 'route') {
      route ??= (await import('./cascade.mjs')).executeRoutedTask;
      result = await route(claimed.task, { ...claimed.replay.controls, cwd: claimed.workspace, gate: claimed.replay.gate, gateOptions: claimed.replay.gateOptions,
        route: { selected: claimed.agent }, pool: [claimed.agent], retryId: id });
    } else if (claimed.replay.kind === 'coordinate') {
      coordinate ??= (await import('./coordinator.mjs')).coordinateTask;
      result = await coordinate(claimed.task, { ...claimed.replay.controls, cwd: claimed.workspace, retryId: id });
    } else throw new Error('Unknown included usage job operation.');
  } catch (error) {
    result = { ok: false, failureKind: 'execution', error: error.message };
  }
  const held = claimed.replay.kind === 'coordinate' ? result.queued === true : ['quota', 'billing-policy', 'auth'].includes(result.failureKind);
  const updated = await mutateQueue(jobs => updateJob(jobs, id, job => {
    if (job.status !== 'running') throw new Error('Included usage job lost its claim.');
    return { ...job, status: result.ok ? 'completed' : held ? 'waiting' : 'failed',
      resetsAt: held && Number.isFinite(Date.parse(result.resetsAt)) ? result.resetsAt : null,
      needsReview: job.needsReview || result.needsReview === true ||
        (held && !result.launchPrevented && (job.replay.kind === 'route' || job.replay.request?.permissions?.write === true)),
      lastError: result.ok ? null : result.error,
      replay: held ? job.replay : null, finishedAt: new Date().toISOString() };
  }));
  return { ...result, job: publicJob(updated), ...(claimed.replay.kind === 'coordinate' ? { usageJob: publicJob(updated) } : {}) };
}
