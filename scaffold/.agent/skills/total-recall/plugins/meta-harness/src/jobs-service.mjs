import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { launchBackgroundDispatch } from './background-dispatch.mjs';
import { appendCommand, jobPaths, waitingRequests } from './control.mjs';
import { allowsIncludedDispatch } from './dispatch.mjs';
import { validateDispatchRequest } from './dispatch-request.mjs';
import { hostModule } from './executor.mjs';
import { readIncludedPolicy } from './included-usage.mjs';
import { cancelJob, exactJob, jobPage } from './jobs.mjs';
import { readProgressStatus } from './worker.mjs';
import { cancelIncludedJob, orchestrationJob, orchestrationResult } from './usage-queue.mjs';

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

async function resolveSelection(brain, cwd) {
  if (brain === undefined) return { cwd: workspace(cwd ?? process.cwd()) };
  const registry = await hostModule('brain-registry');
  const globalDir = registry.globalBrainDirFor();
  if (brain === 'global') {
    if (!registry.isBrainEnabled(globalDir)) throw jobError(409, 'The selected brain is switched off.');
    return { cwd: workspace(cwd ?? os.homedir()), layer: 'global' };
  }
  const projectId = brain.replace(/^project:/, '');
  const matches = registry.readRegisteredProjects().filter(row => row.name === projectId || row.project_id === projectId);
  const project = matches.length === 1 ? matches[0] : null;
  if (!project?.path || !project.brainDir || !fs.existsSync(path.join(project.brainDir, 'memory-vault'))) {
    throw jobError(404, 'The selected brain has no registered dispatch workspace.');
  }
  if (!registry.isBrainEnabled(project.brainDir)) throw jobError(409, 'The selected brain is switched off.');
  return { cwd: workspace(project.path) };
}

export async function createDispatchJob(body, { launch = launchBackgroundDispatch, resolve = resolveSelection, usagePolicy = readIncludedPolicy } = {}) {
  const { prompt, brain, agent = 'codex', model, cwd } = jobBody(body, ['prompt', 'brain', 'agent', 'model', 'cwd']);
  jobText(prompt, 'prompt');
  if (!/^[a-z][a-z0-9-]{0,63}$/.test(jobText(agent, 'agent', 64))) throw jobError(400, 'Invalid agent.');
  if (model !== undefined) jobText(model, 'model', 256);
  if (brain !== undefined) jobText(brain, 'brain', 256);
  if (cwd !== undefined) jobText(cwd, 'cwd', 4096);
  if (!allowsIncludedDispatch(agent, await usagePolicy())) {
    throw jobError(403, 'This job requires included usage on its execution node.');
  }
  const selection = await resolve(brain, cwd);
  const request = validateDispatchRequest({
    prompt, agent, ...(model === undefined ? {} : { model }), cwd: cwd === undefined ? selection.cwd : workspace(cwd),
    approvalPolicy: 'operator',
  }, { background: true });
  const { job } = await launch(request, { selection });
  return { job_id: job };
}

async function loadJob(id, job = exactJob(id)) {
  if (!job) throw jobError(404, 'Job not found.');
  const status = readProgressStatus(jobPaths(id).events);
  const orchestration = job.record.operation === 'orchestrate' ? await orchestrationJob(id) : null;
  if (orchestration) {
    const state = { waiting: 'queued', completed: 'finished' }[orchestration.status] || orchestration.status;
    const result = ['finished', 'cancelled'].includes(state) ? orchestrationResult(orchestration) : null;
    return { job, status, state, result, orchestration };
  }
  const result = job.result || (status?.result?.failureKind === 'lost' ? status.result : null);
  const state = result ? (result.cancelled ? 'cancelled' : result.ok ? 'finished' : 'failed')
    : status?.state === 'stalled' ? 'stalled' : 'running';
  return { job, status, result, state };
}

function summary({ job, status, state }) {
  return {
    job_id: job.id, state, operation: job.record.operation, started_at: job.record.startedAt,
    last_event_at: status?.last_event_at ?? null,
    agent: status?.harness === job.record.operation ? null : status?.harness ?? null,
  };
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

function eventBatch({ job, status, result, state }, cursor) {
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
      case 'question':
      case 'approval': return frame(entry.kind, seq, { ...entry, request_id: entry.requestId }, entry.t);
      default: return frame('event', seq, entry, entry.t);
    }
  });
  if (end && result) {
    if (cursor < size + 1) frames.push(frame('status', size + 1, { state }));
    if (cursor < size + 2) frames.push(frame('result', size + 2, { result }));
  }
  return { frames, more: !end, done: end && Boolean(result) };
}

/** This exact owner operation runs locally and on a selected Mesh peer. */
export async function runJobAction(action, args) {
  if (action === 'create') return createDispatchJob(args);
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
      return { ...summary(snapshot), result: snapshot.result, waiting: snapshot.result ? [] : waitingRequests(args.id),
        ...(snapshot.state === 'queued' ? { recovery: orchestrationResult(snapshot.orchestration) } : {}) };
    case 'events': {
      // A short destination-side wait avoids opening an SSH session on every idle tick.
      const deadline = Date.now() + (args.waitMs === 8000 ? args.waitMs : 0);
      let batch = eventBatch(snapshot, args.cursor);
      while (!batch.frames.length && !batch.done && !batch.more && Date.now() < deadline) {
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
          else await cancelJob(args.id, { exact: true });
          return { ok: true, state: 'cancelled' };
        }
        const { command } = await appendCommand(args.id, { ...args.command, type: action }, { local: true, exact: true });
        return { ok: true, command_id: command.id };
      } catch (error) {
        if (error.code) throw error;
        throw jobError(409, error.message);
      }
    default:
      throw jobError(400, 'Unsupported job operation.');
  }
}
