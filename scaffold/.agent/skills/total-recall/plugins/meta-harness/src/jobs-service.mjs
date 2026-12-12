import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { launchBackgroundDispatch, launchDetachedJob } from './background-dispatch.mjs';
import { appendCommand, jobPaths, waitingRequests } from './control.mjs';
import { allowsIncludedDispatch } from './dispatch.mjs';
import { validateDispatchRequest } from './dispatch-request.mjs';
import { hostModule } from './executor.mjs';
import { readIncludedPolicy } from './included-usage.mjs';
import { cancelJob, exactJob, jobDisplay, jobPage } from './jobs.mjs';
import { readProgressStatus } from './worker.mjs';
import { cancelIncludedJob, hostAdmissionJob, hostAdmissionResult, includedJobDisplay, orchestrationJob, orchestrationResult } from './usage-queue.mjs';
import { headCommit, isDirty, isGitRepo } from './worktree.mjs';
import { heldForCapacity } from './capacity.mjs';
import { meshCheckoutPath, validPlacementRepository } from './mesh-checkout.mjs';
import { manualOrchestrationRefusal } from './configuration.mjs';

export function jobError(status, message) {
  return Object.assign(new Error(message), { status });
}

export function jobBody(body, fields) {
  if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some(key => !fields.includes(key))) {
    throw jobError(400, 'Invalid job request fields.');
  }
  return body;
}

export function jobText(value, field, max = 65536) {
  if (typeof value !== 'string' || !value.trim() || value.includes('\0') || Buffer.byteLength(value) > max) {
    throw jobError(400, `Invalid ${field}.`);
  }
  return value;
}

function workspace(cwd) {
  if (!path.isAbsolute(cwd)) throw jobError(400, 'An absolute workspace is required.');
  try {
    const real = fs.realpathSync(cwd);
    if (fs.statSync(real).isDirectory()) return real;
  } catch (error) {
    if (!['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes(error.code)) throw error;
  }
  throw jobError(404, 'The selected workspace is unavailable.');
}

async function resolveSelection(brain, cwd, { exactProject = false } = {}) {
  if (brain === undefined) return { cwd: workspace(cwd ?? process.cwd()) };
  const registry = await hostModule('brain-registry');
  const globalDir = registry.globalBrainDirFor();
  if (brain === 'global') {
    if (!registry.isBrainEnabled(globalDir)) throw jobError(409, 'The selected brain is switched off.');
    return { cwd: workspace(cwd ?? os.homedir()), layer: 'global' };
  }
  const projectId = brain.replace(/^project:/, '');
  const matches = registry.readRegisteredProjects().filter(row => row.project_id === projectId || !exactProject && row.name === projectId);
  if (exactProject && matches.length > 1) throw jobError(409, 'The selected project registration is ambiguous.');
  const project = matches.length === 1 ? matches[0] : null;
  if (project?.brainDir && !registry.isBrainEnabled(project.brainDir)) throw jobError(409, 'The selected brain is switched off.');
  if (!project?.path || !project.brainDir || !fs.existsSync(path.join(project.brainDir, 'memory-vault'))) {
    throw jobError(404, 'The selected brain has no registered dispatch workspace.');
  }
  return { cwd: workspace(project.path) };
}

export async function verifyPlacementWorkspace({ projectId, revision }) {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(jobText(projectId, 'project ID', 36)) ||
      !/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(jobText(revision, 'source revision', 64))) {
    throw jobError(400, 'An exact project ID and source revision are required.');
  }
  const { cwd } = await resolveSelection(`project:${projectId}`, undefined, { exactProject: true });
  if (!isGitRepo(cwd) || headCommit(cwd) !== revision || isDirty(cwd)) {
    throw Object.assign(jobError(409, 'The registered peer checkout is dirty or differs from the source revision.'),
      { canProvision: true });
  }
  return { cwd, revision };
}

async function planPlacementWorkspace({ projectId, revision, repository, key }) {
  if (repository !== undefined && (!validPlacementRepository(repository) || !/^[a-f0-9]{32}$/.test(key || ''))) {
    throw jobError(400, 'A supported credential-free Git origin and job key are required.');
  }
  try { return await verifyPlacementWorkspace({ projectId, revision }); }
  catch (error) {
    if (repository === undefined || error.status !== 404 && !error.canProvision) throw error;
    return { cwd: meshCheckoutPath(`request-${key}`), revision, provision: true };
  }
}

async function createPlacedOrchestration(body) {
  const refusal = await manualOrchestrationRefusal();
  if (refusal) throw jobError(403, refusal.error);
  if (process.env.TR_META_HARNESS_RUN) throw jobError(403, 'A managed worker cannot submit Metaharness jobs.');
  const { args, key, projectId, revision, repository, workspace: expected } =
    jobBody(body, ['args', 'key', 'projectId', 'revision', 'repository', 'workspace']);
  if (!/^[a-f0-9]{32}$/.test(jobText(key, 'job key', 32)) || !Array.isArray(args) ||
      args.some(arg => typeof arg !== 'string' || arg.includes('\0')) || Buffer.byteLength(JSON.stringify(args)) > 65536) {
    throw jobError(400, 'Invalid orchestration request.');
  }
  const { portableOrchestration, replayArguments } = await import('../cli.mjs');
  if (!portableOrchestration(args)) throw jobError(403, 'This orchestration requires its origin node.');
  const { cwd, provision } = await planPlacementWorkspace({ projectId, revision, repository, key });
  if (expected !== undefined && expected !== cwd) throw jobError(409, 'The destination checkout changed after placement.');
  const identity = { projectId, revision, ...(provision ? { repository } : {}) };
  const argv = ['node', 'total-recall', 'meta-harness', ...replayArguments(args, cwd), '--node', 'local'];
  const entry = new URL('../cli.mjs', import.meta.url).href;
  return launchDetachedJob(id => ['--input-type=module', '-e',
    `import(${JSON.stringify(entry)}).then(m=>m.run(${JSON.stringify(argv)},${JSON.stringify({ backgroundJobId: id, placementAdmission: identity })}))`],
  { key });
}

function recoveryReason(recovery) {
  if (recovery?.failureKind !== 'host-capacity') return null;
  const reasons = recovery.capacity?.reasons ?? [];
  const descriptions = [];
  if (reasons.includes('load-per-core-limit')) descriptions.push('The selected node is under heavy load.');
  if (reasons.includes('managed-job-limit')) descriptions.push('The selected node is already running its maximum number of jobs.');
  if (reasons.some(reason => reason.endsWith('-unavailable'))) descriptions.push('The selected node’s capacity could not be measured.');
  return descriptions.length ? descriptions.join(' ') : 'The selected node has reached its capacity limit.';
}

export async function createDispatchJob(body, { launch = launchBackgroundDispatch, resolve = resolveSelection, usagePolicy = readIncludedPolicy } = {}) {
  const refusal = await manualOrchestrationRefusal();
  if (refusal) throw jobError(403, refusal.error);
  if (process.env.TR_META_HARNESS_RUN) throw jobError(403, 'A managed worker cannot submit Metaharness jobs.');
  // A held dispatch offloaded from a saturated origin keeps its structured result contract and model role.
  const { prompt, brain, agent = 'codex', model, cwd, role, offloaded, ...controls } =
    jobBody(body, ['prompt', 'brain', 'agent', 'model', 'cwd', 'role', 'offloaded', 'resultSchema', 'goal',
      'internalReasoning', 'maxTurns', 'maxTokens', 'maxBudgetUsd', 'timeoutMs', 'approvalPolicy', 'questionTimeoutMs']);
  const { resultSchema } = controls;
  if (resultSchema !== undefined && typeof resultSchema !== 'boolean' &&
      (!resultSchema || typeof resultSchema !== 'object' || Array.isArray(resultSchema))) {
    throw jobError(400, 'Invalid result schema.');
  }
  jobText(prompt, 'prompt');
  if (!/^[a-z][a-z0-9-]{0,63}$/.test(jobText(agent, 'agent', 64))) throw jobError(400, 'Invalid agent.');
  if (model !== undefined) jobText(model, 'model', 256);
  if (brain !== undefined) jobText(brain, 'brain', 256);
  if (cwd !== undefined) jobText(cwd, 'cwd', 4096);
  if (!allowsIncludedDispatch(agent, await usagePolicy())) {
    throw jobError(403, 'This job requires included usage on its execution node.');
  }
  const selection = await resolve(brain, cwd);
  let request;
  try {
    request = validateDispatchRequest({
      prompt, agent, ...(model === undefined ? {} : { model }), cwd: cwd === undefined ? selection.cwd : workspace(cwd),
      ...controls, ...(role === undefined ? {} : { role }),
      ...(offloaded === undefined ? {} : { offloaded }),
    }, { background: true });
  } catch (error) {
    // An invalid request is a refusal the caller can act on, never a server failure.
    throw error.status ? error : jobError(400, error.message);
  }
  const launchResult = await launch(request, { selection });
  if (!launchResult.held) return { job_id: launchResult.job };
  const recovery = heldForCapacity(launchResult.job, launchResult.capacity);
  return { job_id: launchResult.job, state: 'queued', recovery, hold_reason: recoveryReason(recovery) };
}

/** In-process owner operation for durable, scoped Lesson Review follow-ups. */
export async function submitLessonOrchestration(body, {
  launch = launchDetachedJob, lookup = orchestrationJob,
} = {}) {
  const refusal = await manualOrchestrationRefusal();
  if (refusal) throw jobError(403, refusal.error);
  if (process.env.TR_META_HARNESS_RUN) throw jobError(403, 'A managed worker cannot submit Metaharness jobs.');
  const { key, cwd, goal, commandName, includedPlanOnly, autoLand, permissions } =
    jobBody(body, ['key', 'cwd', 'goal', 'commandName', 'includedPlanOnly', 'autoLand', 'permissions', 'approvalPolicy']);
  if (!/^[a-f0-9]{32}$/.test(jobText(key, 'job key', 32))) throw jobError(400, 'Invalid job key.');
  jobText(goal, 'goal');
  if (commandName !== undefined && !/^[a-z][a-z0-9-]{0,63}$/.test(jobText(commandName, 'command name', 64))) {
    throw jobError(400, 'Invalid command name.');
  }
  jobBody(permissions, ['read', 'write']);
  if (includedPlanOnly !== true || autoLand !== false || permissions.read !== true || permissions.write !== true) {
    throw jobError(403, 'Lesson jobs require included usage and an isolated write workspace without publication.');
  }
  const workdir = workspace(jobText(cwd, 'workspace', 4096));
  if (!isGitRepo(workdir)) throw jobError(400, 'The lesson workspace is not a Git repository.');
  const job = `request-${key}`;
  const fingerprint = createHash('sha256').update(JSON.stringify([workdir, goal, commandName])).digest('hex');
  const prior = await lookup(job);
  if (prior) {
    if (prior.lesson?.fingerprint !== fingerprint || prior.workspace !== workdir) throw jobError(409, 'The job key belongs to another request.');
    return { ok: true, job, reused: true };
  }
  const worker = fileURLToPath(new URL('./lesson-orchestration-worker.mjs', import.meta.url));
  return launch(id => [worker, id], { key, input: JSON.stringify({ cwd: workdir, goal, lesson: { commandName, fingerprint } }) });
}

async function loadJob(id, job = exactJob(id)) {
  const possibleLesson = /^request-[a-f0-9]{32}$/.test(id);
  const orchestration = job?.record.operation === 'orchestrate' || (!job && possibleLesson)
    ? await orchestrationJob(id) : null;
  if (!job && orchestration?.lesson) {
    job = { id, record: { operation: 'orchestrate', startedAt: orchestration.queuedAt,
      title: orchestration.title, repo: orchestration.repo, explicitTitle: true } };
  }
  if (!job) throw jobError(404, 'Job not found.');
  const status = readProgressStatus(jobPaths(id).events);
  const hostJob = job.result?.held || orchestration?.hostCapacity ? await hostAdmissionJob(id) : null;
  if (hostJob) {
    const recovery = hostAdmissionResult(hostJob);
    const state = { waiting: 'queued', completed: 'finished' }[hostJob.status] || hostJob.status;
    const attempt = hostJob.attemptJobId && readProgressStatus(jobPaths(hostJob.attemptJobId).events);
    const attemptResult = hostJob.attemptJobId && exactJob(hostJob.attemptJobId)?.result;
    const result = ['finished', 'cancelled', 'failed'].includes(state)
      ? { ...(attemptResult || {}), ...recovery } : null;
    return { job, status: attempt || status, state: state === 'running' && attempt?.state === 'stalled' ? 'stalled' : state,
      result, recovery, orchestration, attemptId: hostJob.attemptJobId };
  }
  if (orchestration) {
    const state = orchestration.lesson && orchestration.needsReview ? 'failed'
      : { waiting: 'queued', completed: 'finished' }[orchestration.status] || orchestration.status;
    const result = ['finished', 'cancelled', 'failed'].includes(state) ? orchestrationResult(orchestration) : null;
    return { job, status, state, result, orchestration };
  }
  const result = job.result || (status?.result?.failureKind === 'lost' ? status.result : null);
  const state = result ? (result.cancelled ? 'cancelled' : result.ok ? 'finished' : 'failed')
    : status?.state === 'stalled' ? 'stalled' : 'running';
  const queued = job.record.operation === 'usage-retry'
    ? await includedJobDisplay(job.record.parentJob) : null;
  return { job, status, result, state, queued };
}

function summary({ job, status, state, queued, orchestration }) {
  return {
    job_id: job.id, state, operation: job.record.operation, started_at: job.record.startedAt,
    title: jobDisplay(job.record, { queued: queued || orchestration, threadTitle: job.result?.threadId && job.result.title }).title,
    last_event_at: status?.last_event_at ?? null,
    agent: status?.harness === job.record.operation ? null : status?.harness ?? null,
  };
}

function jobSnapshot(snapshot) {
  const { job, state, recovery } = snapshot;
  return { job_id: job.id, state, hold_reason: state === 'queued' ? recoveryReason(recovery) : null };
}

const EVENT_BATCH_BYTES = 256 * 1024;
const MAX_EVENT_BYTES = 4 * 1024 * 1024;

/** Journal cursors are byte offsets following a complete JSONL record. */
function readJournal(file, cursor) {
  let fd;
  try { fd = fs.openSync(file, 'r'); }
  catch (error) { if (error.code === 'ENOENT') return { events: [], end: true }; throw error; }
  try {
    const size = fs.fstatSync(fd).size;
    if (cursor && cursor <= size) {
      const previous = Buffer.alloc(1);
      fs.readSync(fd, previous, 0, 1, cursor - 1);
      if (previous[0] !== 10) throw jobError(400, 'Invalid job event cursor.');
    }
    const remaining = Math.max(0, size - cursor);
    let length = Math.min(EVENT_BATCH_BYTES, remaining);
    let data, bytes, end;
    for (;;) {
      data = Buffer.alloc(length);
      bytes = fs.readSync(fd, data, 0, length, cursor);
      end = bytes ? data.lastIndexOf(10, bytes - 1) : -1;
      if (end >= 0 || length >= remaining) break;
      if (length >= MAX_EVENT_BYTES) throw jobError(503, 'The job event exceeds the streaming limit.');
      length = Math.min(length * 2, remaining);
    }
    const events = [];
    for (let from = 0; from <= end;) {
      const to = data.indexOf(10, from);
      if (to > from) events.push({ seq: cursor + to + 1, entry: JSON.parse(data.toString('utf8', from, to)) });
      from = to + 1;
    }
    return { events, end: cursor + bytes >= size, size };
  } finally { fs.closeSync(fd); }
}

function eventBatch(snapshot, cursor) {
  const { job, status, result, state } = snapshot;
  const { events, end, size = 0 } = readJournal(jobPaths(job.id).events, cursor);
  if (cursor > size + (result ? 2 : 0)) throw jobError(400, 'Invalid job event cursor.');
  const timestamp = status?.last_event_at || job.record.startedAt;
  const frame = (type, seq, data, at = timestamp) => ({
    type, data: { ...data, job_id: job.id, seq, timestamp: at },
  });
  const frames = events.map(({ seq, entry }) => {
    switch (entry.kind) {
      case 'start':
      case 'resume': return frame('status', seq, { ...entry, state: 'running' }, entry.t);
      case 'stall': return frame('status', seq, { ...entry, state: 'stalled' }, entry.t);
      case 'hold':
      case 'queued': return frame('status', seq, { ...entry, state: 'queued' }, entry.t);
      case 'question':
      case 'approval': return frame(entry.kind, seq, { ...entry, request_id: entry.requestId }, entry.t);
      default: return frame('event', seq, entry, entry.t);
    }
  });
  if (end && result) {
    if (cursor < size + 1) frames.push(frame('status', size + 1, { state }));
    if (cursor < size + 2) frames.push(frame('result', size + 2, { result }));
  }
  return { frames, more: !end, done: end && Boolean(result), snapshot: jobSnapshot(snapshot) };
}

/** This exact owner operation runs locally and on a selected Mesh peer. */
export async function runJobAction(action, args) {
  if (action === 'create') return createDispatchJob(args);
  if (action === 'orchestrate-placement') return createPlacedOrchestration(args);
  if (action === 'workspace') {
    // Read-only work from a workspace with no registered project runs in the destination's global brain workspace.
    if (args?.brain === 'global' && Object.keys(args).length === 1) return resolveSelection('global');
    const { projectId, revision, repository, key } = jobBody(args, ['projectId', 'revision', 'repository', 'key']);
    if (revision !== undefined) return planPlacementWorkspace({ projectId, revision, repository, key });
    if (repository !== undefined || key !== undefined) throw jobError(400, 'Git placement requires an exact commit.');
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(jobText(projectId, 'project ID', 36))) {
      throw jobError(400, 'An exact registered project ID is required.');
    }
    return resolveSelection(`project:${projectId}`, undefined, { exactProject: true });
  }
  if (action === 'list') {
    const ids = jobPage({ limit: args.limit + 1, offset: args.offset });
    const jobs = (await Promise.all(ids.slice(0, args.limit).map(async id => {
      // Reservations have no receipt until their worker starts.
      const job = exactJob(id);
      return job ? summary(await loadJob(id, job)) : null;
    }))).filter(Boolean);
    return { jobs, next_offset: ids.length > args.limit ? args.offset + args.limit : null };
  }
  const snapshot = await loadJob(args.id);
  switch (action) {
    case 'get':
      return { ...summary(snapshot), ...jobSnapshot(snapshot), result: snapshot.result, waiting: snapshot.result ? [] : waitingRequests(snapshot.attemptId || args.id),
        ...(snapshot.state === 'queued' ? { recovery: snapshot.recovery || orchestrationResult(snapshot.orchestration) } : {}) };
    case 'events': {
      // A short destination-side wait avoids opening an SSH session on every idle tick.
      const deadline = Date.now() + (args.waitMs === 8000 ? args.waitMs : 0);
      let batch = eventBatch(snapshot, args.cursor);
      while (!batch.frames.length && !batch.done && !batch.more &&
          batch.snapshot.state === args.knownState && batch.snapshot.hold_reason === args.knownHoldReason &&
          Date.now() < deadline) {
        await delay(250);
        batch = eventBatch(await loadJob(args.id), args.cursor);
      }
      return batch;
    }
    case 'reply':
    case 'approve':
    case 'cancel':
      if (snapshot.result) throw jobError(409, 'The job has finished.');
      try {
        if (action === 'cancel') {
          if (snapshot.state === 'queued') await cancelIncludedJob(args.id);
          else await cancelJob(snapshot.attemptId || args.id, { exact: true });
          return { ok: true, state: 'cancelled' };
        }
        const { command } = await appendCommand(snapshot.attemptId || args.id,
          { ...args.command, type: action }, { local: true, exact: true });
        return { ok: true, command_id: command.id };
      } catch (error) {
        if (error.code) throw error;
        throw jobError(409, error.message);
      }
    default:
      throw jobError(400, 'Unsupported job operation.');
  }
}
