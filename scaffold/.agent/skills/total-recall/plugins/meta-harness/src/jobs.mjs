/** Local job identity and cancellation. A terminal log result is the completion record. */
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { configDir } from './paths.mjs';
import { createProgress } from './worker.mjs';

const jobsDir = () => path.join(configDir(), 'jobs');
export const newJobId = () => `${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`;

export function startJob(operation, { id = newJobId() } = {}) {
  if (!/^[a-z0-9-]+$/.test(id)) throw new Error('Invalid job ID.');
  const directory = jobsDir();
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const log = path.join(directory, `${id}.log`);
  const pidFile = path.join(directory, `${id}.pid`);
  const record = { job: id, pid: process.pid, operation, startedAt: new Date().toISOString() };
  fs.appendFileSync(log, `${JSON.stringify(record)}\n`, { mode: 0o600 });
  fs.writeFileSync(pidFile, `${process.pid}\n`, { mode: 0o600, flag: 'wx' });
  // The worker mirrors its live events into this file and owns the watchdog.
  const progress = createProgress({ file: path.join(directory, `${id}.events.jsonl`), harness: operation, watchdog: false, startFields: { record: 'job' } });
  return { ...record, log, finish(result) {
    progress.close(result);
    fs.appendFileSync(log, `${JSON.stringify(result)}\n`, { mode: 0o600 });
    fs.rmSync(pidFile, { force: true });
  } };
}

function readJob(log) {
  const lines = fs.readFileSync(log, 'utf8').trim().split('\n');
  let record;
  try { record = JSON.parse(lines[0]); } catch { /* old log without PID */ }
  let result = null;
  for (const line of lines.slice(1).reverse()) {
    try {
      const value = JSON.parse(line);
      if (typeof value.ok === 'boolean') { result = value; break; }
    } catch { /* progress text */ }
  }
  return { record, result };
}

export function resolveJob(target) {
  if (!target) throw new Error('cancel requires a job ID or log path.');
  const directory = jobsDir();
  const prefix = path.basename(target).replace(/\.(?:log|pid|events\.jsonl|status\.json)$/, '');
  const files = fs.existsSync(directory) ? fs.readdirSync(directory) : [];
  let names = files.filter(name => name.endsWith('.log') && name.startsWith(prefix));
  if (!names.length) {
    // An attempt ID from watch resolves to its owning job, never directly to a PID.
    const events = files.filter(name => name.endsWith('.events.jsonl') && name.startsWith(prefix))
      .sort((a, b) => fs.statSync(path.join(directory, b)).mtimeMs - fs.statSync(path.join(directory, a)).mtimeMs);
    let pid;
    try { pid = JSON.parse(fs.readFileSync(path.join(directory, events[0].replace('.events.jsonl', '.status.json')), 'utf8')).pid; } catch { /* no matching status */ }
    if (pid) names = files.filter(name => name.endsWith('.log') && readJob(path.join(directory, name)).record?.pid === pid);
  }
  const exact = names.find(name => name === `${prefix}.log`);
  if (!names.length) throw new Error(`No job log matches ${target}.`);
  if (!exact && names.length > 1) throw new Error(`More than one job matches ${target}. Use a longer job ID.`);
  const log = path.join(directory, exact || names[0]);
  return { id: path.basename(log, '.log'), log, ...readJob(log) };
}

const JOB_FILE = /^(.+?)\.(log|pid|events\.jsonl|status\.json|session\.json|inbox\.jsonl)$/;
export const JOB_RETENTION_DAYS = 30;

function pidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; }
}

/** Inspect the exact background dispatch receipt, including orphaned reservations. */
export function inspectBackgroundDispatch(id, { now = Date.now(), isAlive = pidAlive } = {}) {
  if (!/^request-[a-f0-9]{32}$/.test(id)) throw new Error('Invalid background dispatch ID');
  const directory = jobsDir();
  const log = path.join(directory, `${id}.log`);
  if (!fs.existsSync(log)) return { state: 'missing' };
  const { record, result } = readJob(log);
  if (result) return { state: 'finished', result };
  if (record?.job === id && Number.isSafeInteger(record.pid) && record.pid > 1 && fs.existsSync(path.join(directory, `${id}.pid`))
      && isAlive(record.pid)) return { state: 'running' };
  return { state: now - fs.statSync(log).mtimeMs < 15_000 ? 'starting' : 'orphaned' };
}

function jobRunning(directory, id, files, isAlive) {
  const pids = [];
  if (files.includes(`${id}.pid`)) {
    try { pids.push(Number(fs.readFileSync(path.join(directory, `${id}.pid`), 'utf8').trim())); } catch { /* removed meanwhile */ }
  }
  if (files.includes(`${id}.status.json`)) {
    try { pids.push(JSON.parse(fs.readFileSync(path.join(directory, `${id}.status.json`), 'utf8')).pid); } catch { /* unreadable status */ }
  }
  return pids.some(pid => Number.isSafeInteger(pid) && pid > 1 && isAlive(pid));
}

/**
 * Remove each job whose files are all older than the retention period. Job records were never
 * deleted, so the folder grew without limit (13,299 files on 2026-11-29). A job whose recorded
 * process is alive is kept at any age, and files that are not job records are never touched.
 */
export function pruneJobs({ retentionDays = JOB_RETENTION_DAYS, now = Date.now(), directory = jobsDir(), isAlive = pidAlive } = {}) {
  if (!(retentionDays > 0)) throw new Error('Job retention must be a positive number of days.');
  if (!fs.existsSync(directory)) return { ok: true, removed: 0, kept: 0, freedBytes: 0 };
  const cutoff = now - retentionDays * 86_400_000;
  const groups = new Map();
  for (const name of fs.readdirSync(directory)) {
    const match = name.match(JOB_FILE);
    if (!match) continue;
    let stat;
    try { stat = fs.statSync(path.join(directory, name)); } catch { continue; }
    if (!stat.isFile()) continue;
    const group = groups.get(match[1]) || { files: [], newest: 0, bytes: 0 };
    group.files.push(name);
    group.newest = Math.max(group.newest, stat.mtimeMs);
    group.bytes += stat.size;
    groups.set(match[1], group);
  }
  let removed = 0, kept = 0, freedBytes = 0;
  for (const [id, group] of groups) {
    if (group.newest >= cutoff || jobRunning(directory, id, group.files, isAlive)) { kept += 1; continue; }
    for (const name of group.files) fs.rmSync(path.join(directory, name), { force: true });
    removed += 1;
    freedBytes += group.bytes;
  }
  return { ok: true, removed, kept, freedBytes };
}

export async function cancelJob(target, { timeoutMs = 60_000, pollMs = 100 } = {}) {
  const job = resolveJob(target);
  if (job.result) throw new Error(`Job ${job.id} has finished${job.result.cancelled ? ' (cancelled)' : ''}.`);
  const pidFile = path.join(jobsDir(), `${job.id}.pid`);
  let pid;
  try { pid = Number(fs.readFileSync(pidFile, 'utf8').trim()); } catch { /* stale or old job */ }
  if (!Number.isSafeInteger(pid) || pid <= 1 || job.record?.pid !== pid || job.record?.job !== job.id) {
    throw new Error(`Job ${job.id} has no active PID record.`);
  }
  try { process.kill(pid, 'SIGTERM'); }
  catch (error) { throw new Error(`Cannot cancel job ${job.id}: ${error.code === 'ESRCH' ? 'the process has stopped' : error.message}.`); }
  const deadline = Date.now() + Math.min(timeoutMs, 60_000);
  do {
    const { result } = readJob(job.log);
    if (result) {
      if (!result.cancelled) throw new Error(`Job ${job.id} finished before it could be cancelled.`);
      return { ...result, job: job.id, log: job.log };
    }
    await new Promise(resolve => setTimeout(resolve, pollMs));
  } while (Date.now() < deadline);
  throw new Error(`Job ${job.id} did not report cancellation within ${Math.min(timeoutMs, 60_000) / 1000} seconds. Log: ${job.log}`);
}
