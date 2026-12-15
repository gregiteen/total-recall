/** Local job identity and cancellation. A terminal log result is the completion record. */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { configDir } from './paths.mjs';
import { createProgress } from './worker.mjs';
import { captureCallerContext } from './caller-context.mjs';

const jobsDir = () => path.join(configDir(), 'jobs');
export const newJobId = () => `${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`;
export const validJobId = id => typeof id === 'string' && /^[a-z0-9-]{1,120}$/.test(id);

const SECRET_PATTERNS = [
  /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi,
  /\b(?:sk|pk|rk|ghp|gho|ghu|ghs|xox[baprs]|AIza)[A-Za-z0-9_-]{12,}/g,
  /\b(?:token|secret|password|passwd|api[_-]?key)\s*[:=]\s*\S+/gi,
];

const REPO_DISPLAY_NAMES = {
  'meta-harness': 'Metaharness',
  openwiki: 'OpenWiki',
  dsh: 'DSH',
  'ai-models': 'AI Models',
  'vibebrain-remote': 'VibeBrain Remote',
  openclaw: 'OpenClaw',
  'x-api': 'X',
  ssss: 'SSSS',
  'total-recall': 'Total Recall',
};

// Detached placements and private scratch directories are not repository identities.
function displayRepo(repo) {
  if (typeof repo !== 'string' || !repo.trim()) return null;
  const name = repo.trim();
  if (/^request-[a-f0-9]{32}$/i.test(name) ||
      /^(?:application-inference-mh-|publisher-(?:codex|claude|agy)-mh-|meta-harness-(?:readonly|dispatch)-)[A-Za-z0-9]{6}$/.test(name)) return null;
  return name;
}

export function humanizeRepo(repo) {
  if (!displayRepo(repo)) return null;
  const clean = repo.trim().replace(/^tr-plugin-/, '');
  if (REPO_DISPLAY_NAMES[clean]) return REPO_DISPLAY_NAMES[clean];
  return clean
    .split(/[-_]+/)
    .filter(Boolean)
    .map(word => word.toLowerCase() === 'crm' ? 'CRM' : word[0].toUpperCase() + word.slice(1))
    .join(' ');
}

export function redactSecrets(text) {
  let out = text;
  for (const pattern of SECRET_PATTERNS) out = out.replace(pattern, '[redacted]');
  return out;
}

function shortenTitle(title, maxLength) {
  if (title.length <= maxLength) return title;
  const cut = title.slice(0, maxLength - 1);
  const lastSpace = cut.lastIndexOf(' ');
  return `${(lastSpace > 18 ? cut.slice(0, lastSpace) : cut).trimEnd()}…`;
}

/** Build a crisp, human-readable, secret-redacted title for active-sessions and remote UIs. */
export function summarizeTaskTitle(raw, { repo = null, operation = 'task', explicit = false } = {}) {
  const project = humanizeRepo(repo);
  let text = typeof raw === 'string' ? raw : '';
  text = redactSecrets(text.replace(/```[\s\S]*?```/g, ' ').replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim());
  text = text.replace(/^["'`#\-\s*]+/, '').trim();
  if (!text) return project ? `${project}: ${operation}` : operation;
  if (explicit) {
    return text.length <= 72 ? text : `${text.slice(0, 71).trimEnd()}…`;
  }

  // Strip persona / prompt-boilerplate prefixes.
  text = text
    .replace(/^you are (?:an?|the) [^.!?\n]{4,120}[.!?]\s*/i, '')
    .replace(/\([^)]{1,140}\)/g, ' ')
    .replace(/^(?:your (?:job|task|goal) is to|please|(?:task|goal|objective)\s*:)\s+/i, '')
    .replace(/\b(?:in this repository|in this repo|in this codebase|of this plugin)\b/gi, '')
    .replace(/\b(?:this plugin's|the plugin's)\b/gi, '')
    .replace(/\s+/g, ' ')
    .trim();

  // Take the main action clause before a colon, semicolon, or sentence boundary when substantial.
  let clause = text.split(/(?<=[.!?])\s+/)[0] || text;
  const colonIdx = clause.indexOf(':');
  if (colonIdx >= 14 && colonIdx <= 54) clause = clause.slice(0, colonIdx);
  clause = clause.replace(/[.,;:\s…]+$/, '').trim();
  if (!clause) clause = text;

  const body = clause.charAt(0).toUpperCase() + clause.slice(1);
  const preview = shortenTitle(body, 62);
  const visible = preview.toLowerCase();
  if (!project || visible.includes(project.toLowerCase()) || visible.includes(repo.toLowerCase())) return preview;
  const prefix = `${project}: `;
  return `${prefix}${shortenTitle(body, Math.max(24, 62 - prefix.length))}`;
}

export function repoLabel(cwd) {
  if (typeof cwd !== 'string' || !cwd.trim()) return null;
  const base = path.basename(path.resolve(cwd));
  if (!base || base === '/' || base === process.env.USER) return null;
  return displayRepo(base);
}

// Project Manager uses this exact receipt title to recover an interrupted submission.
export function isProjectManagerTrackingTitle(title) {
  return typeof title === 'string' && /^Project Manager [0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(title);
}

function projectManagerTitle(task, repo) {
  const project = /^Project Manager assignment for (.+?) in \//.exec(task ?? '')?.[1];
  if (project) return `Advance ${humanizeRepo(project === project.toUpperCase() ? project.toLowerCase() : project)}`;
  const name = humanizeRepo(repo);
  if (name && task?.startsWith('Project Manager consolidation assignment for ')) return `Consolidate ${name} project plans`;
  return name ? `${name} project work` : 'Project Manager assignment';
}

export function jobDisplay(record, { queued, task, threadTitle } = {}) {
  const repo = displayRepo(record?.repo) ?? displayRepo(queued?.repo);
  const operation = record?.operation || 'task';
  const title = record?.title || task;
  if (isProjectManagerTrackingTitle(title)) {
    const display = queued?.title || threadTitle || record?.displayTitle || projectManagerTitle(task, repo);
    return { title: summarizeTaskTitle(display, { repo, operation, explicit: true }), repo };
  }
  if (operation === 'usage-retry' && queued) return { title: queued.title, repo: displayRepo(queued.repo) };
  if (operation === 'usage-retry' && !record.explicitTitle) {
    // Older retry receipts stored the parent ID as task text, sometimes with a project prefix.
    const parent = record.parentJob?.toLowerCase();
    const suffix = typeof title === 'string' ? title.split(': ').at(-1).toLowerCase() : null;
    if (!title || (parent && suffix === parent)) {
      return { title: 'Retry queued job', repo: null };
    }
  }
  const project = humanizeRepo(repo);
  const formatted = project && typeof record?.title === 'string' && record.title.startsWith(`${project}: `);
  return { title: summarizeTaskTitle(title, { repo, operation, explicit: record?.explicitTitle || formatted }), repo };
}

function jobRecord(operation, { id = newJobId(), title, task, cwd, repo = repoLabel(cwd), parentJob, observerOnly, submission, migrationPending, alertIntakeDigest } = {}) {
  if (!/^[a-z0-9-]+$/.test(id)) throw new Error('Invalid job ID.');
  const explicitTitle = typeof title === 'string' && title.trim().length > 0;
  const resolvedTitle = summarizeTaskTitle(explicitTitle ? title : task, { repo, operation, explicit: explicitTitle });
  const displayTitle = isProjectManagerTrackingTitle(resolvedTitle) && jobDisplay({ title: resolvedTitle, repo }, { task }).title;
  return {
    job: id,
    pid: process.pid,
    operation,
    startedAt: new Date().toISOString(),
    title: resolvedTitle,
    ...(displayTitle ? { displayTitle } : {}),
    ...(explicitTitle ? { explicitTitle: true } : {}),
    ...(repo ? { repo } : {}),
    ...(validJobId(parentJob) ? { parentJob } : {}),
    ...(observerOnly ? { observerOnly: true } : {}),
    ...(/^[a-f0-9]{64}$/.test(alertIntakeDigest || '') ? { alertIntakeDigest } : {}),
    // How a cross-process or migration-pending submission was authorized. The in-process
    // orchestrator adds nothing; a migration-pending row also names the producer that must still migrate.
    ...(['orchestrator-issued', 'migration-pending'].includes(submission) ? { submission } : {}),
    ...(submission === 'migration-pending' && typeof migrationPending === 'string' && migrationPending ? { migrationPending } : {}),
  };
}

export function recordHeldJob(operation, details, outcome) {
  const record = jobRecord(operation, details);
  const directory = jobsDir();
  const file = path.join(directory, `${record.job}.events.jsonl`);
  const progress = createProgress({ file, harness: operation, watchdog: false, startFields: { record: 'hold' } });
  progress.close(outcome);
  fs.appendFileSync(path.join(directory, `${record.job}.log`),
    `${JSON.stringify(record)}\n${JSON.stringify(outcome)}\n`, { mode: 0o600 });
}

export function startJob(operation, details) {
  const record = jobRecord(operation, details);
  const id = record.job;
  const directory = jobsDir();
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const log = path.join(directory, `${id}.log`);
  const pidFile = path.join(directory, `${id}.pid`);
  fs.writeFileSync(pidFile, `${process.pid}\n`, { mode: 0o600, flag: 'wx' });
  // The worker mirrors its live events into this file and owns the watchdog.
  const progress = createProgress({ file: path.join(directory, `${id}.events.jsonl`), harness: operation, watchdog: false, startFields: { record: 'job' } });
  try { captureCallerContext(id, { cwd: details?.cwd, parentJob: details?.parentJob }); } catch { /* caller context is best-effort */ }
  fs.appendFileSync(log, `${JSON.stringify(record)}\n`, { mode: 0o600 });
  return { ...record, log, finish(result) {
    progress.close(result);
    fs.appendFileSync(log, `${JSON.stringify(result)}\n`, { mode: 0o600 });
    fs.rmSync(pidFile, { force: true });
  } };
}

/** Keep the destination reference in the originating job log before contacting the peer. */
export function recordRemoteJob(execution, follow) {
  const owner = exactJob(process.env.TR_METAHARNESS_JOB);
  if (owner?.record.pid !== process.pid) return;
  fs.appendFileSync(owner.log, `${JSON.stringify({ remoteExecution: execution, follow })}\n`);
}

function readJob(log) {
  const lines = fs.readFileSync(log, 'utf8').trim().split('\n');
  let record;
  try { record = JSON.parse(lines[0]); } catch { /* old log without PID */ }
  let result = null;
  let remote = null;
  for (const line of lines.slice(1).reverse()) {
    try {
      const value = JSON.parse(line);
      if (!result && typeof value.ok === 'boolean') result = value;
      if (!remote && value.remoteExecution?.remoteJob) remote = value;
      if (result && remote) break;
    } catch { /* progress text */ }
  }
  return { record, result, ...(remote ? { remote } : {}) };
}

/** HTTP uses exact IDs. CLI prefixes, paths and attempt aliases remain CLI-only. */
export function exactJob(id) {
  if (!validJobId(id)) return null;
  const log = path.join(jobsDir(), `${id}.log`);
  let job;
  try { job = readJob(log); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  return job.record?.job === id ? { id, log, ...job } : null;
}

/** Find newer local receipts linked by an explicit parent or the retained native session. */
export function jobSuccessors(id, startedAt, sessionId) {
  const directory = jobsDir();
  const since = Date.parse(startedAt);
  const successors = [];
  for (const name of fs.readdirSync(directory)) {
    if (!name.endsWith('.log')) continue;
    const candidate = name.slice(0, -4);
    if (candidate === id || !validJobId(candidate)) continue;
    try {
      const log = path.join(directory, name);
      if (fs.statSync(log).mtimeMs < since) continue;
      const { record, result } = readJob(log);
      if (!record || !(Date.parse(record.startedAt) > since)) continue;
      let continuedSession;
      if (sessionId && !['resume', 'fork', 'usage-retry'].includes(record.operation) && !record.parentJob && !result?.parentJob) continue;
      if (sessionId) {
        try { continuedSession = JSON.parse(fs.readFileSync(path.join(directory, `${candidate}.status.json`), 'utf8')).session_id; }
        catch (error) { if (error.code !== 'ENOENT') throw error; }
      }
      if (record.parentJob !== id && result?.parentJob !== id && (!sessionId || continuedSession !== sessionId)) continue;
      successors.push({ id: candidate, operation: record.operation, startedAt: record.startedAt,
        finished: Boolean(result), ...(result ? { ok: result.ok, failureKind: result.failureKind } : {}) });
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  return successors.sort((left, right) => right.startedAt.localeCompare(left.startedAt));
}

export function jobPage({ limit, offset }) {
  const directory = jobsDir();
  let names;
  try { names = fs.readdirSync(directory); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  return names.filter(name => name.endsWith('.log') && validJobId(name.slice(0, -4)))
    .flatMap(name => {
      try { return [{ id: name.slice(0, -4), at: fs.statSync(path.join(directory, name)).mtimeMs }]; }
      catch (error) { if (error.code === 'ENOENT') return []; throw error; }
    })
    .sort((a, b) => b.at - a.at || b.id.localeCompare(a.id))
    .slice(offset, offset + limit).map(({ id }) => id);
}

/**
 * A job branch carries its own UUID, never the job ID, so a leftover `meta-harness/dispatch-<uuid>`
 * branch is traced through the branch saved with the job session. Accepts the branch or the UUID in it.
 */
export function jobForBranch(target, { directory = jobsDir() } = {}) {
  if (typeof target !== 'string') return null;
  const wanted = target.trim().replace(/^refs\/heads\//, '').replace(/^(?:origin\/)?meta-harness\//, '').replace(/^(?:dispatch|fork)-/, '');
  if (wanted.length < 8 || !/^[A-Za-z0-9-]+$/.test(wanted)) return null;
  let files;
  try { files = fs.readdirSync(directory); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  const hits = [];
  for (const name of files) {
    if (!name.endsWith('.session.json')) continue;
    let branch;
    try { branch = JSON.parse(fs.readFileSync(path.join(directory, name), 'utf8')).branch; } catch { continue; }
    if (typeof branch !== 'string' || !branch.startsWith('meta-harness/')) continue;
    const id = branch.slice('meta-harness/'.length).replace(/^(?:dispatch|fork)-/, '');
    if (id === wanted || id.startsWith(wanted)) hits.push({ id: name.slice(0, -'.session.json'.length), branch });
  }
  if (new Set(hits.map(hit => hit.branch)).size > 1) throw new Error(`More than one job branch matches ${target}. Use a longer branch ID.`);
  // A resumed job shares its branch: the job with a log, then the newest, owns the answer.
  return hits.find(hit => files.includes(`${hit.id}.log`)) || hits.at(-1) || null;
}

/** What a job record says about itself: its task title, branch and whether it finished. */
export function jobSummary(id, { directory = jobsDir(), queued } = {}) {
  let record = null, result = null, branch = null, remote;
  try { ({ record = null, result, remote } = readJob(path.join(directory, `${id}.log`))); } catch { /* attempt or session without its own log */ }
  try { branch = JSON.parse(fs.readFileSync(path.join(directory, `${id}.session.json`), 'utf8')).branch || null; } catch { /* no saved session */ }
  return { id, ...(record ? jobDisplay(record, { queued, threadTitle: result?.threadId && result.title }) : { title: null, repo: null }),
    operation: record?.operation ?? null, startedAt: record?.startedAt ?? null,
    branch: result?.branch || branch, finished: Boolean(result), ...(result ? { ok: result.ok } : {}), ...(remote || {}) };
}

export function resolveJob(target) {
  if (!target) throw new Error('cancel requires a job ID or log path.');
  const directory = jobsDir();
  const prefix = path.basename(target).replace(/\.(?:log|pid|events\.jsonl|status\.json)$/, '');
  const files = fs.existsSync(directory) ? fs.readdirSync(directory) : [];
  let names = files.filter(name => name.endsWith('.log') && name.startsWith(prefix));
  if (!names.length && prefix.startsWith('route-')) {
    // Historical timestamp-only aliases may belong to multiple repositories.
    // Terminal job receipts survive even when the shared attempt file is gone.
    const matching = files.filter(name => {
      if (!name.endsWith('.log')) return false;
      try {
        const { record, result } = readJob(path.join(directory, name));
        return record?.operation === 'route' && Array.isArray(result?.attempts) && result.attempts.some(attempt =>
          typeof attempt.progressFile === 'string' && path.basename(attempt.progressFile).startsWith(prefix));
      } catch (error) {
        if (error.code === 'ENOENT') return false;
        throw error;
      }
    });
    if (matching.length > 1) throw new Error(`More than one job matches ${target}. Use a job ID: ${matching.map(name => path.basename(name, '.log')).join(', ')}.`);
    names = matching;
  }
  if (!names.length) {
    const owner = jobForBranch(target, { directory });
    if (owner && files.includes(`${owner.id}.log`)) names = [`${owner.id}.log`];
  }
  if (!names.length) {
    // An attempt ID from watch resolves to its owning job, never directly to a PID.
    const events = files.filter(name => name.endsWith('.events.jsonl') && name.startsWith(prefix))
      .sort((a, b) => fs.statSync(path.join(directory, b)).mtimeMs - fs.statSync(path.join(directory, a)).mtimeMs);
    if (events.length) {
      const ids = new Set(events);
      const logs = files.filter(name => name.endsWith('.log'));
      names = logs.filter(name => {
        const { result } = readJob(path.join(directory, name));
        return Array.isArray(result?.attempts) && result.attempts.some(
          attempt => typeof attempt.progressFile === 'string' && ids.has(path.basename(attempt.progressFile)));
      });
      if (!names.length) {
        let progress;
        try { progress = JSON.parse(fs.readFileSync(path.join(directory, events[0].replace('.events.jsonl', '.status.json')), 'utf8')); }
        catch (error) { if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error; }
        if (progress?.pid) names = logs.filter(name => {
          const { record, result } = readJob(path.join(directory, name));
          return !result && record?.pid === progress.pid && processOwnsReceipt(progress.pid, record.startedAt, { exact: true });
        });
      }
    }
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

export function processOwnsReceipt(pid, recordedAt, { exact = false } = {}) {
  const recorded = typeof recordedAt === 'number' ? recordedAt : Date.parse(recordedAt);
  if (!Number.isSafeInteger(pid) || pid <= 1 || !pidAlive(pid)) return false;
  if (!Number.isFinite(recorded)) return !exact;
  const report = spawnSync('ps', ['-p', String(pid), '-o', 'lstart='], {
    encoding: 'utf8', timeout: 1_000, env: { ...process.env, LC_ALL: 'C' },
  });
  const started = report.status === 0 ? Date.parse(report.stdout.trim()) : NaN;
  if (!Number.isFinite(started)) return !exact && pidAlive(pid);
  return started <= recorded;
}

/** Redacted recent finished/failed/cancelled local jobs so completed work never vanishes silently. */
export function recentJobs({ directory = jobsDir(), limit = 8, activeIds = new Set(), queuedJobs } = {}) {
  let files;
  try { files = fs.readdirSync(directory); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  const candidates = [];
  for (const name of files) {
    if (!name.endsWith('.log')) continue;
    const job = name.slice(0, -4);
    if (!validJobId(job) || activeIds.has(job)) continue;
    try {
      const mtimeMs = fs.statSync(path.join(directory, name)).mtimeMs;
      candidates.push({ job, name, mtimeMs });
    } catch { /* removed meanwhile */ }
  }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const recent = [];
  for (const { job, name, mtimeMs } of candidates) {
    if (recent.length >= limit) break;
    try {
      const { record, result } = readJob(path.join(directory, name));
      if (!result) continue;
      const operation = typeof record?.operation === 'string' ? record.operation : null;
      const display = jobDisplay(record, {
        queued: queuedJobs?.get(record?.parentJob || job), task: result?.route?.task, threadTitle: result?.threadId && result.title,
      });
      const lastAttempt = Array.isArray(result.attempts) && result.attempts.length
        ? result.attempts[result.attempts.length - 1]
        : null;
      const harness = result.agent || lastAttempt?.harness || result.route?.selected || null;
      const branch = result.branch || lastAttempt?.branch || null;
      const commit = result.commit || lastAttempt?.commit || null;
      const sessionId = result.sessionId || lastAttempt?.sessionId || null;
      const status = result.cancelled ? 'cancelled' : result.ok ? 'completed' : result.queued ? 'queued' : 'failed';
      const errorText = !result.ok && typeof result.error === 'string'
        ? redactSecrets(result.error).replace(/\s+/g, ' ').trim().slice(0, 140)
        : null;
      const hasSessionFile = fs.existsSync(path.join(directory, `${job}.session.json`));
      recent.push({
        job,
        ...display,
        operation,
        harness,
        status,
        branch,
        commit,
        error: errorText,
        canResume: status !== 'completed' && result.ephemeral !== true && lastAttempt?.ephemeral !== true && Boolean(sessionId || hasSessionFile),
        startedAt: record?.startedAt || null,
        finishedAt: new Date(mtimeMs).toISOString(),
      });
    } catch { /* skip unreadable log */ }
  }
  return recent;
}

function* liveManagedJobs(directory, isAlive) {
  let files;
  try { files = fs.readdirSync(directory); }
  catch (error) { if (error.code === 'ENOENT') return; throw error; }
  for (const file of files) {
    if (!/^[a-z0-9-]+\.pid$/.test(file)) continue;
    const job = file.slice(0, -4);
    try {
      const pid = Number(fs.readFileSync(path.join(directory, file), 'utf8').trim());
      if (!Number.isSafeInteger(pid) || pid <= 1 || !isAlive(pid)) continue;
      const info = JSON.parse(fs.readFileSync(path.join(directory, job + '.status.json'), 'utf8'));
      if (info.pid !== pid || !['running', 'stalled'].includes(info.state)) continue;
      if (isAlive === pidAlive && !processOwnsReceipt(pid, info.started_at)) continue;
      yield { job, info };
    } catch (error) {
      if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
    }
  }
}

export function activeManagedJobIds({ directory = jobsDir(), isAlive = pidAlive } = {}) {
  return [...liveManagedJobs(directory, isAlive)].filter(({ job }) => {
    try {
      const header = fs.readFileSync(path.join(directory, `${job}.log`), 'utf8').split('\n', 1)[0];
      return JSON.parse(header)?.observerOnly !== true;
    } catch (error) {
      if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
      return true;
    }
  }).map(({ job }) => job);
}

/** Redacted current local jobs plus recent finished runs. Native interactive and remote jobs have separate owners. */
export function activeSessions({ directory = jobsDir(), isAlive = pidAlive, recentLimit = 8, queuedJobs } = {}) {
  const observedAt = new Date().toISOString();
  const sessions = [];
  for (const { job, info } of liveManagedJobs(directory, isAlive)) {
    let header = null;
    try {
      const firstLine = fs.readFileSync(path.join(directory, `${job}.log`), 'utf8').split('\n', 1)[0];
      if (firstLine) header = JSON.parse(firstLine);
    } catch { /* log header optional */ }
    const operation = typeof header?.operation === 'string' ? header.operation : null;
    sessions.push({
      job,
      ...jobDisplay(header, { queued: queuedJobs?.get(header?.parentJob || job) }),
      operation,
      harness: info.session_id ? info.harness : null,
      status: info.session_id ? info.state : 'starting',
      startedAt: info.started_at,
      observedAt: info.last_event_at || info.started_at,
    });
  }
  sessions.sort((a, b) => String(b.startedAt).localeCompare(String(a.startedAt)));
  const activeIds = new Set(sessions.map(s => s.job));
  const recent = recentLimit > 0 ? recentJobs({ directory, limit: recentLimit, activeIds, queuedJobs }) : [];
  return { ok: true, observedAt, sessions, recent };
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

/** A settled queue row and its exact worker receipt are separate durable records.
 * Never accept a result from an unrelated attempt or report success during the receipt-write gap.
 */
export function observeRecoveryAttempt(owner, { exact = exactJob, live = job => {
  try {
    const pid = Number(fs.readFileSync(path.join(jobsDir(), job.id + '.pid'), 'utf8').trim());
    return pid === job.record.pid && processOwnsReceipt(pid, job.record.startedAt, { exact: true });
  } catch { return false; }
} } = {}) {
  const settled = ['completed', 'failed'].includes(owner.status);
  if (owner.status === 'cancelled' || owner.attemptJobId == null) return { attemptId: null, result: null };
  if (!validJobId(owner.attemptJobId)) return { attemptId: null, result: null, ...(settled ? { missing: true } : {}) };
  const owns = job => job?.id === owner.attemptJobId && job.record?.parentJob === owner.id &&
    job.record?.operation === 'usage-retry';
  const matches = job => owns(job) && job.result && !job.result.cancelled && !job.result.queued && !job.result.held &&
    job.result.ok === (owner.status === 'completed');
  const job = exact(owner.attemptJobId);
  const attemptId = owns(job) ? job.id : null;
  if (!settled) return { attemptId, result: null };
  if (matches(job)) return { attemptId, result: job.result };
  if (attemptId && !job.result && live(job)) return { attemptId, result: null, finalizing: true };
  // The worker appends the result before removing its PID file. A reader can
  // see the old log, then the removed PID; re-read before declaring it lost.
  const final = exact(owner.attemptJobId);
  if (matches(final)) return { attemptId: final.id, result: final.result };
  return { attemptId: null, result: null, missing: true };
}

export function missingRecoveryReceipt(id, queueId) {
  return { ok: false, job: id, queueId, failureKind: 'missing-result',
    error: 'The settled recovery has no matching terminal worker receipt. Inspect the retained original work; do not retry blindly.',
    needsReview: true };
}

/** Native callers follow the exact linked queue owner, not its initial hold log. */
export async function inspectOwnedBackgroundDispatch(id, { inspect = inspectBackgroundDispatch,
  lookup, outcome, exact = exactJob } = {}) {
  const observed = inspect(id);
  if (observed.state !== 'finished' || (!observed.result?.held && observed.result?.queued !== true)) return observed;
  const queue = await import('./usage-queue.mjs');
  const linked = observed.result.queued === true && validJobId(observed.result.queueId) ? observed.result.queueId : null;
  const owned = await (lookup ? lookup(linked || id) : observed.result.held
    ? queue.hostAdmissionJob(id) : linked ? queue.includedJob(linked) : null);
  if (!owned) return { state: 'orphaned' };
  if (['waiting', 'running'].includes(owned.status)) return { state: 'running' };
  const attempt = observeRecoveryAttempt(owned, { exact });
  if (attempt.finalizing) return { state: 'running' };
  if (attempt.missing) return { state: 'finished', result: missingRecoveryReceipt(id, owned.id) };
  const result = { ...(attempt.result || {}), ...(outcome || queue.hostAdmissionResult)(owned), job: id,
    ...(owned.id !== id ? { queueId: owned.id } : {}) };
  return { state: 'finished', result };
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
 * Identify inactive job records past the retention period for verified archival.
 * Age and a dead PID alone do not establish recovery resolution. Until the archive owner
 * can verify preservation of the complete job and its recovery references, retain the records.
 */
export function pruneJobs({ retentionDays = JOB_RETENTION_DAYS, now = Date.now(), directory = jobsDir(), isAlive = pidAlive } = {}) {
  if (!(retentionDays > 0)) throw new Error('Job retention must be a positive number of days.');
  if (!fs.existsSync(directory)) return { ok: true, removed: 0, kept: 0, freedBytes: 0, archiveRequired: 0, archiveBytes: 0 };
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
  let archiveRequired = 0, archiveBytes = 0;
  for (const [id, group] of groups) {
    if (group.newest >= cutoff || jobRunning(directory, id, group.files, isAlive)) continue;
    archiveRequired += 1;
    archiveBytes += group.bytes;
  }
  return { ok: true, removed: 0, kept: groups.size, freedBytes: 0, archiveRequired, archiveBytes };
}

export async function cancelJob(target, { timeoutMs = 60_000, pollMs = 100, killGraceMs = 10_000, exact = false } = {}) {
  const job = exact ? exactJob(target) : resolveJob(target);
  if (!job) throw new Error('Job not found.');
  if (job.result) throw new Error(`Job ${job.id} has finished${job.result.cancelled ? ' (cancelled)' : ''}.`);
  const pidFile = path.join(jobsDir(), `${job.id}.pid`);
  let pid;
  try { pid = Number(fs.readFileSync(pidFile, 'utf8').trim()); } catch { /* stale or old job */ }
  if (!Number.isSafeInteger(pid) || pid <= 1 || pid === process.pid || job.record?.pid !== pid || job.record?.job !== job.id) {
    throw new Error(`Job ${job.id} has no active PID record.`);
  }
  if (!processOwnsReceipt(pid, job.record.startedAt, { exact: true })) {
    throw new Error(`Job ${job.id} no longer owns the recorded PID.`);
  }
  try { process.kill(pid, 'SIGTERM'); }
  catch (error) { throw new Error(`Cannot cancel job ${job.id}: ${error.code === 'ESRCH' ? 'the process has stopped' : error.message}.`); }
  const maxWait = Math.min(timeoutMs, 60_000);
  const startedAt = Date.now();
  const deadline = startedAt + maxWait;
  const forceAt = startedAt + Math.min(killGraceMs, Math.max(500, Math.floor(maxWait / 2)));
  let escalated = false;
  do {
    const { result } = readJob(job.log);
    if (result) {
      if (!result.cancelled) throw new Error(`Job ${job.id} finished before it could be cancelled.`);
      return { ...result, job: job.id, log: job.log };
    }
    if (!escalated && Date.now() >= forceAt && pidAlive(pid)) {
      escalated = true;
      try { process.kill(-pid, 'SIGKILL'); }
      catch { try { process.kill(pid, 'SIGKILL'); } catch { /* already exited */ } }
    }
    if (escalated && !pidAlive(pid)) {
      try { fs.unlinkSync(pidFile); } catch { /* already removed */ }
      return { ok: false, cancelled: true, forced: true, signal: 'SIGKILL', exitCode: 137, job: job.id, log: job.log };
    }
    await new Promise(resolve => setTimeout(resolve, pollMs));
  } while (Date.now() < deadline);
  throw new Error(`Job ${job.id} did not report cancellation within ${maxWait / 1000} seconds. Log: ${job.log}`);
}
