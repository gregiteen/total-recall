/** Job commands and events. The inbox is append-only; ack events are its cursor. */
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { configDir } from './paths.mjs';
import { exactJob, resolveJob } from './jobs.mjs';

const execute = promisify(execFile);
export const MESSAGE_KINDS = ['update', 'finding', 'blocker', 'request'];
export const MAX_MESSAGE_BYTES = 8192;

export function jobPaths(job) {
  const id = typeof job === 'string' ? job : job?.id || job?.job;
  if (typeof id !== 'string' || !/^[a-z0-9-]+$/.test(id)) throw new Error('Invalid job ID.');
  const base = path.join(configDir(), 'jobs', id);
  return { id, inbox: `${base}.inbox.jsonl`, events: `${base}.events.jsonl`, messages: `${base}.messages.jsonl` };
}

function readLines(file) {
  let data;
  try { data = fs.readFileSync(file, 'utf8'); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  // An append from another process can still be incomplete.
  return data.split('\n').slice(0, -1).filter(Boolean).map(line => JSON.parse(line));
}

export function appendEvent(job, event) {
  const { events } = jobPaths(job);
  fs.mkdirSync(path.dirname(events), { recursive: true, mode: 0o700 });
  const entry = { ...event, t: new Date().toISOString() };
  fs.appendFileSync(events, JSON.stringify(entry) + '\n', { mode: 0o600 });
  return entry;
}

/** Record a non-blocking message from a worker to the dispatching agent. */
export function appendAgentMessage(job, { text, kind = 'update', urgency = 'normal', metadata } = {}) {
  if (typeof text !== 'string' || !text.trim()) throw new Error('Message text is required.');
  const trimmed = text.trim();
  if (Buffer.byteLength(trimmed) > MAX_MESSAGE_BYTES) throw new Error(`Message exceeds ${MAX_MESSAGE_BYTES} bytes.`);
  if (!MESSAGE_KINDS.includes(kind)) throw new Error(`Message kind must be one of: ${MESSAGE_KINDS.join(', ')}.`);
  if (!['normal', 'high'].includes(urgency)) throw new Error('Message urgency must be normal or high.');
  if (metadata !== undefined && (metadata === null || typeof metadata !== 'object' || Array.isArray(metadata))) {
    throw new Error('Message metadata must be a JSON object.');
  }
  const { messages } = jobPaths(job);
  const messageId = randomUUID();
  const payload = {
    kind: 'agent-message',
    messageId,
    category: kind,
    urgency,
    text: trimmed,
    sender: 'worker',
    ...(metadata ? { metadata } : {}),
  };
  const entry = appendEvent(job, payload);
  fs.mkdirSync(path.dirname(messages), { recursive: true, mode: 0o700 });
  fs.appendFileSync(messages, JSON.stringify(entry) + '\n', { mode: 0o600 });
  return entry;
}

/** Read messages sent by a worker to the dispatching agent. */
export function readAgentMessages(job, { limit = 50, since } = {}) {
  let messagesFile;
  let eventsFile;
  if (typeof job === 'string' && job.endsWith('.events.jsonl')) {
    eventsFile = job;
    messagesFile = job.replace(/\.events\.jsonl$/, '.messages.jsonl');
  } else if (typeof job === 'string' && job.endsWith('.messages.jsonl')) {
    messagesFile = job;
    eventsFile = job.replace(/\.messages\.jsonl$/, '.events.jsonl');
  } else {
    const paths = jobPaths(job);
    messagesFile = paths.messages;
    eventsFile = paths.events;
  }
  let rows = readLines(messagesFile);
  if (!rows.length) {
    rows = readLines(eventsFile).filter(row => row.kind === 'agent-message');
  }
  if (typeof since === 'string' && since.trim()) {
    const cutoff = Date.parse(since);
    if (!Number.isNaN(cutoff)) rows = rows.filter(row => Date.parse(row.t || '') > cutoff);
  }
  const capped = Math.max(1, Math.min(200, Number.isInteger(limit) ? limit : 50));
  return rows.slice(-capped);
}

/** Read all requests, including requests older than watch's --tail. */
export function waitingRequests(job) {
  const file = typeof job === 'string' && job.endsWith('.events.jsonl') ? job : jobPaths(job).events;
  const waiting = new Map();
  for (const event of readLines(file)) {
    if (['question', 'approval'].includes(event.kind) && event.requestId) waiting.set(event.requestId, event);
    if (event.kind === 'ack' && event.requestId && event.ok !== false) waiting.delete(event.requestId);
  }
  return [...waiting.values()];
}

function normalizeCommand(command) {
  if (!command || typeof command !== 'object' || Array.isArray(command)) throw new Error('A job command is required.');
  const type = command.type || command.command || command.kind;
  if (!['reply', 'approve', 'interrupt', 'goal', 'fork'].includes(type)) throw new Error('Unsupported job command.');
  if (['reply', 'goal'].includes(type) && (typeof command.text !== 'string' || !command.text.trim())) throw new Error(`${type} requires text.`);
  if (type === 'approve' && (typeof command.requestId !== 'string' || !command.requestId || !['allow', 'deny'].includes(command.value))) {
    throw new Error('approve requires a request ID and allow or deny.');
  }
  if (command.requestId !== undefined && (typeof command.requestId !== 'string' || !command.requestId)) throw new Error('Invalid request ID.');
  return { ...command, type, command: type, id: command.id || randomUUID(), t: new Date().toISOString() };
}

const quote = value => `'${String(value).replaceAll("'", "'\\''")}'`;

/** Resolve prefixes through the same owner as cancel. Remote delivery never writes a local inbox. */
export async function appendCommand(target, command, { local = false, exact = false, execFileFn = execute } = {}) {
  const id = typeof target === 'string' ? target : target?.id || target?.job;
  const job = exact ? exactJob(id) : resolveJob(id);
  if (!job) throw new Error('Job not found.');
  const entry = normalizeCommand(command);
  if (job.result) {
    // A held orchestration is still open in the queue: keep the follow-up for its resumed run.
    if (job.result.queued && ['reply', 'goal'].includes(entry.type)) {
      const { addQueuedFollowUp } = await import('./usage-queue.mjs');
      await addQueuedFollowUp(job.result.queueId || job.id, entry);
      return { ok: true, job: job.id, queued: true, command: entry };
    }
    throw new Error(`Job ${job.id} has finished.`);
  }
  const node = job.record?.node;
  if (!local && node && node !== 'local') {
    if (typeof node !== 'string' || node.startsWith('-') || /[\0\r\n]/.test(node)) throw new Error('Invalid job node.');
    const args = [entry.type, job.record.remoteJob || job.id];
    if (entry.type === 'approve') args.push(entry.requestId, entry.value);
    else if (!['interrupt', 'fork'].includes(entry.type)) args.push(entry.text);
    if (entry.type === 'fork' && entry.atTurn) args.push('--at', entry.atTurn);
    args.push('--local-delivery', '--json');
    const remote = `total-recall meta-harness ${args.map(quote).join(' ')}`;
    const result = await execFileFn(process.env.TOTAL_RECALL_BIN || 'total-recall', ['mesh', 'exec', node, remote],
      { encoding: 'utf8', timeout: 60_000, maxBuffer: 1024 * 1024 });
    if (result.exitCode && result.exitCode !== 0) throw new Error(result.stderr || 'Remote command failed.');
    // mesh exec may wrap the remote result. Transport failures must not look like delivery.
    let report;
    try { report = JSON.parse(result.stdout); } catch { /* mesh can return plain command output */ }
    if (report?.ok === false) throw new Error(report.error || 'Remote command failed.');
    return { ok: true, job: job.id, node, remote: true, command: entry, ...(report ? { delivery: report } : {}) };
  }
  const waiting = waitingRequests(job.id);
  const reserved = new Set(readLines(jobPaths(job.id).inbox).map(row => row.requestId).filter(Boolean));
  const request = entry.requestId ? waiting.find(row => row.requestId === entry.requestId)
    : entry.type === 'reply' ? waiting.find(row => row.kind === 'question' && !reserved.has(row.requestId)) : null;
  if (entry.requestId && !request) throw new Error(`No waiting request matches ${entry.requestId}.`);
  if (request && entry.type === 'approve' && request.kind !== 'approval') throw new Error('The request is not an approval.');
  if (request && entry.type === 'reply' && request.kind !== 'question') throw new Error('The request is not a question.');
  if (request) {
    if (reserved.has(request.requestId)) throw new Error('The request already has an answer in the inbox.');
    entry.requestId = request.requestId;
    if (request.source === 'mcp') entry.recipient = 'mcp';
    // A deferred question is answered by the session runner, which starts the next turn with it.
    else if (request.source === 'deferred') entry.recipient = 'deferred';
  }
  const { inbox } = jobPaths(job.id);
  fs.mkdirSync(path.dirname(inbox), { recursive: true, mode: 0o700 });
  fs.appendFileSync(inbox, JSON.stringify(entry) + '\n', { mode: 0o600 });
  return { ok: true, job: job.id, command: entry };
}

/**
 * One consumer handles commands in file order. A false return leaves a command for
 * another consumer. MCP answers have their own recipient so a worker cannot also
 * send them to the driver. Await close() before releasing the driver.
 */
/**
 * Parse only the complete lines appended since the last call. A file that shrank was replaced,
 * so it is read again from the start (`reset` is true). An incomplete last line waits for its end.
 */
export function lineCursor(file) {
  let offset = 0, partial = '';
  return () => {
    let size;
    try { size = fs.statSync(file).size; }
    catch (error) { if (error.code === 'ENOENT') { const reset = offset > 0; offset = 0; partial = ''; return { rows: [], reset }; } throw error; }
    let reset = false;
    if (size < offset) { offset = 0; partial = ''; reset = true; }
    if (size === offset) return { rows: [], reset };
    const fd = fs.openSync(file, 'r');
    let chunk;
    try {
      const buffer = Buffer.alloc(size - offset);
      const read = fs.readSync(fd, buffer, 0, buffer.length, offset);
      chunk = buffer.subarray(0, read);
      offset += read;
    } finally { fs.closeSync(fd); }
    const lines = (partial + chunk.toString('utf8')).split('\n');
    partial = lines.pop();
    const rows = [];
    for (const line of lines) {
      if (!line) continue;
      try { rows.push(JSON.parse(line)); } catch { /* a corrupt line never blocks later commands */ }
    }
    return { rows, reset };
  };
}

export function tailInbox(job, onCommand, { pollMs = 50, recipient = 'driver', onError = () => {} } = {}) {
  const { inbox, events } = jobPaths(job);
  fs.mkdirSync(path.dirname(inbox), { recursive: true, mode: 0o700 });
  fs.closeSync(fs.openSync(inbox, 'a', 0o600));
  let closed = false, running = null;
  const seen = new Set();
  // Each tick costs a stat of the inbox. The events file, which grows with every mirrored worker
  // event, is read only for its new bytes and only while a command for this recipient is pending.
  const nextCommands = lineCursor(inbox), nextEvents = lineCursor(events);
  let commands = [];
  const acknowledged = new Set();
  const poll = () => {
    if (closed || running) return running;
    running = (async () => {
      const inboxBatch = nextCommands();
      const mine = inboxBatch.rows.filter(command => command.id && (command.recipient || 'driver') === recipient);
      commands = (inboxBatch.reset ? mine : commands.concat(mine)).filter(command => !seen.has(command.id));
      const pending = commands;
      if (!pending.length) return;
      const eventBatch = nextEvents();
      if (eventBatch.reset) acknowledged.clear();
      for (const row of eventBatch.rows) if (row.kind === 'ack' && row.commandId) acknowledged.add(row.commandId);
      for (const command of pending) {
        if (closed) break;
        if (acknowledged.has(command.id)) seen.add(command.id);
        if (seen.has(command.id)) continue;
        let result;
        try { result = await onCommand(command); }
        catch (error) {
          // A failed command is reported once; do not repeat an agent side effect.
          seen.add(command.id);
          appendEvent(job, { kind: 'ack', command: command.type || command.command, commandId: command.id,
            requestId: command.requestId, ok: false, text: error.message });
          onError(error);
          continue;
        }
        if (result === false || result?.handled === false) continue;
        seen.add(command.id);
        appendEvent(job, { kind: 'ack', command: command.type || command.command, commandId: command.id,
          requestId: command.requestId, ok: true, text: `Handled ${command.type || command.command}`, ...(result?.via ? { via: result.via } : {}) });
      }
      commands = commands.filter(command => !seen.has(command.id));
    })().catch(onError).finally(() => { running = null; });
    return running;
  };
  const timer = setInterval(poll, pollMs);
  poll();
  const close = async () => { closed = true; clearInterval(timer); await running; };
  // A function is convenient for existing watcher callers; properties support explicit lifecycle use.
  close.close = close;
  close.poll = poll;
  return close;
}
