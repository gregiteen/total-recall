/**
 * Capture and read bounded context from the dispatching chat.
 * Supports Antigravity (agy), Claude Code, Codex, and explicit TR_CALLER_* env vars.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { configDir } from './paths.mjs';
import { validJobId, exactJob } from './jobs.mjs';

const MAX_SNAPSHOT_MESSAGES = 24;
const MAX_READ_LIMIT = 50;
const DEFAULT_READ_LIMIT = 15;
const MAX_MESSAGE_CHARS = 2000;
const MAX_SNAPSHOT_BYTES = 24_576;
const MAX_TRANSCRIPT_READ_BYTES = 512 * 1024;

export function callerContextPath(jobId) {
  if (!validJobId(jobId)) throw new Error('Invalid job ID.');
  return path.join(configDir(), 'jobs', `${jobId}.caller.json`);
}

function firstReadableFile(candidates) {
  for (const candidate of candidates) {
    if (typeof candidate !== 'string' || !candidate.trim()) continue;
    const resolved = path.resolve(candidate.trim());
    try {
      if (fs.statSync(resolved).isFile()) return resolved;
    } catch { /* try next */ }
  }
  return null;
}

function findClaudeTranscript(sessionId, homeDir) {
  if (!sessionId || !/^[a-zA-Z0-9._-]{1,128}$/.test(sessionId)) return null;
  const projectsDir = path.join(homeDir, '.claude', 'projects');
  let entries;
  try { entries = fs.readdirSync(projectsDir, { withFileTypes: true }); } catch { return null; }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const candidate = path.join(projectsDir, entry.name, `${sessionId}.jsonl`);
    try { if (fs.statSync(candidate).isFile()) return candidate; } catch { /* continue */ }
  }
  return null;
}

function findCodexTranscript(threadId, homeDir) {
  if (!threadId || !/^[a-zA-Z0-9._-]{1,128}$/.test(threadId)) return null;
  const sessionsDir = path.join(homeDir, '.codex', 'sessions');
  const stack = [sessionsDir];
  let visited = 0;
  while (stack.length && visited < 200) {
    const dir = stack.pop();
    visited += 1;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else if (entry.isFile() && entry.name.endsWith('.jsonl') && entry.name.includes(threadId)) return full;
    }
  }
  return null;
}

/** Detect dispatching chat metadata from the calling shell environment. */
export function detectCallerChat({ env = process.env, cwd = process.cwd(), homeDir = os.homedir() } = {}) {
  const explicitTranscript = env.TR_CALLER_TRANSCRIPT || env.ANTIGRAVITY_TRANSCRIPT_PATH || null;

  if (env.ANTIGRAVITY_CONVERSATION_ID) {
    const conversationId = String(env.ANTIGRAVITY_CONVERSATION_ID).trim();
    const brainRoot = env.ANTIGRAVITY_BRAIN_DIR || path.join(homeDir, '.gemini', 'antigravity', 'brain');
    const transcriptPath = firstReadableFile([
      explicitTranscript,
      path.join(brainRoot, conversationId, '.system_generated', 'logs', 'transcript.jsonl'),
    ]);
    return {
      harness: 'agy',
      conversationId,
      projectId: env.ANTIGRAVITY_PROJECT_ID ? String(env.ANTIGRAVITY_PROJECT_ID).trim() : null,
      cwd: cwd || null,
      transcriptPath,
    };
  }

  const claudeSession = env.CLAUDE_SESSION_ID || env.CLAUDE_CODE_SESSION_ID;
  if (claudeSession) {
    const conversationId = String(claudeSession).trim();
    return {
      harness: 'claude',
      conversationId,
      projectId: null,
      cwd: cwd || null,
      transcriptPath: firstReadableFile([explicitTranscript, findClaudeTranscript(conversationId, homeDir)]),
    };
  }

  if (env.CODEX_THREAD_ID) {
    const conversationId = String(env.CODEX_THREAD_ID).trim();
    return {
      harness: 'codex',
      conversationId,
      projectId: null,
      cwd: cwd || null,
      transcriptPath: firstReadableFile([explicitTranscript, findCodexTranscript(conversationId, homeDir)]),
    };
  }

  if (env.TR_CALLER_HARNESS || env.TR_CALLER_CONVERSATION_ID || explicitTranscript) {
    return {
      harness: String(env.TR_CALLER_HARNESS || 'unknown').trim(),
      conversationId: env.TR_CALLER_CONVERSATION_ID ? String(env.TR_CALLER_CONVERSATION_ID).trim() : null,
      projectId: env.TR_CALLER_PROJECT_ID ? String(env.TR_CALLER_PROJECT_ID).trim() : null,
      cwd: cwd || null,
      transcriptPath: firstReadableFile([explicitTranscript]),
    };
  }

  return null;
}

function extractText(value) {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    return value
      .map(part => {
        if (typeof part === 'string') return part;
        if (part && typeof part === 'object') {
          if (typeof part.text === 'string') return part.text;
          if (typeof part.content === 'string') return part.content;
        }
        return '';
      })
      .filter(Boolean)
      .join('\n');
  }
  if (value && typeof value === 'object') {
    if (typeof value.text === 'string') return value.text;
    if (typeof value.content === 'string') return value.content;
    if (Array.isArray(value.content)) return extractText(value.content);
    if (Array.isArray(value.parts)) return extractText(value.parts);
  }
  return '';
}

function normalizeRole(raw) {
  const value = String(raw || '').toLowerCase();
  if (['user', 'human', 'operator'].includes(value)) return 'user';
  if (['assistant', 'model', 'agent', 'planner', 'ai'].includes(value)) return 'assistant';
  return null;
}

function parseTranscriptRow(row) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return null;

  // Generic / OpenAI / Codex / Antigravity message shapes
  const directRole = normalizeRole(row.role || row.author || row.sender || row.type);
  if (directRole) {
    const text = extractText(row.text ?? row.content ?? row.message ?? row.parts).trim();
    if (!text) return null;
    return {
      role: directRole,
      text,
      ...(typeof (row.timestamp || row.t || row.createdAt) === 'string' ? { timestamp: row.timestamp || row.t || row.createdAt } : {}),
    };
  }

  // Claude Code JSONL shape: { type: 'user'|'assistant', message: { role, content }, timestamp }
  if (row.message && typeof row.message === 'object') {
    const nestedRole = normalizeRole(row.message.role || row.type);
    if (nestedRole) {
      const text = extractText(row.message.content ?? row.message.text).trim();
      if (!text) return null;
      return {
        role: nestedRole,
        text,
        ...(typeof (row.timestamp || row.t) === 'string' ? { timestamp: row.timestamp || row.t } : {}),
      };
    }
  }

  // Codex / event-wrapped payload shape: { payload: { role, content } }
  if (row.payload && typeof row.payload === 'object') {
    const payloadRole = normalizeRole(row.payload.role || row.payload.type);
    if (payloadRole) {
      const text = extractText(row.payload.content ?? row.payload.text ?? row.payload.message).trim();
      if (!text) return null;
      return {
        role: payloadRole,
        text,
        ...(typeof (row.timestamp || row.payload.timestamp) === 'string' ? { timestamp: row.timestamp || row.payload.timestamp } : {}),
      };
    }
  }

  // Antigravity compact transcript shape: { userInput: ... } or { plannerResponse: ... }
  if (row.userInput) {
    const text = extractText(row.userInput.items ?? row.userInput.text ?? row.userInput).trim();
    if (text) return { role: 'user', text, ...(typeof row.timestamp === 'string' ? { timestamp: row.timestamp } : {}) };
  }
  if (row.plannerResponse) {
    const text = extractText(row.plannerResponse.response ?? row.plannerResponse.modifiedResponse ?? row.plannerResponse.text).trim();
    if (text) return { role: 'assistant', text, ...(typeof row.timestamp === 'string' ? { timestamp: row.timestamp } : {}) };
  }

  return null;
}

function sanitizeMessage(msg) {
  const clean = String(msg.text || '').trim();
  const truncated = clean.length > MAX_MESSAGE_CHARS ? `${clean.slice(0, MAX_MESSAGE_CHARS - 1)}…` : clean;
  return {
    role: msg.role,
    text: truncated,
    ...(msg.timestamp ? { timestamp: msg.timestamp } : {}),
  };
}

/** Read tail of a JSONL transcript safely without loading unbounded files into memory. */
export function readTranscriptMessages(transcriptPath, { limit = DEFAULT_READ_LIMIT, query } = {}) {
  if (typeof transcriptPath !== 'string' || !transcriptPath.trim()) return [];
  let stat;
  try { stat = fs.statSync(transcriptPath); } catch { return []; }
  if (!stat.isFile() || stat.size === 0) return [];

  const readSize = Math.min(stat.size, MAX_TRANSCRIPT_READ_BYTES);
  const offset = stat.size - readSize;
  const fd = fs.openSync(transcriptPath, 'r');
  let raw;
  try {
    const buf = Buffer.alloc(readSize);
    const bytesRead = fs.readSync(fd, buf, 0, readSize, offset);
    raw = buf.subarray(0, bytesRead).toString('utf8');
  } finally {
    fs.closeSync(fd);
  }

  const lines = raw.split('\n');
  if (offset > 0) lines.shift(); // Drop potentially partial first line when reading tail

  const messages = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let parsed;
    try { parsed = JSON.parse(trimmed); } catch { continue; }
    const msg = parseTranscriptRow(parsed);
    if (msg) messages.push(sanitizeMessage(msg));
  }

  const needle = typeof query === 'string' && query.trim() ? query.trim().toLowerCase() : null;
  const filtered = needle ? messages.filter(m => m.text.toLowerCase().includes(needle)) : messages;
  const cappedLimit = Math.max(1, Math.min(MAX_READ_LIMIT, Number.isInteger(limit) ? limit : DEFAULT_READ_LIMIT));
  return filtered.slice(-cappedLimit);
}

function boundSnapshot(messages) {
  const result = [];
  let bytes = 0;
  for (let i = messages.length - 1; i >= 0 && result.length < MAX_SNAPSHOT_MESSAGES; i -= 1) {
    const msg = messages[i];
    const size = Buffer.byteLength(JSON.stringify(msg));
    if (bytes + size > MAX_SNAPSHOT_BYTES) break;
    result.unshift(msg);
    bytes += size;
  }
  return result;
}

/**
 * Capture dispatching chat context for a job at launch time.
 * If this process is itself a worker with TR_METAHARNESS_CALLER_JOB, inherit that parent's caller context.
 */
export function captureCallerContext(jobId, { env = process.env, cwd = process.cwd(), homeDir = os.homedir(), parentJob } = {}) {
  if (!validJobId(jobId)) return null;
  const targetPath = callerContextPath(jobId);
  if (fs.existsSync(targetPath)) {
    try { return JSON.parse(fs.readFileSync(targetPath, 'utf8')); } catch { /* re-capture */ }
  }

  // Inherit from parent or caller job when spawning sub-workers
  const inheritFrom = [parentJob, env.TR_METAHARNESS_CALLER_JOB].find(id => validJobId(id) && id !== jobId);
  if (inheritFrom) {
    const parentPath = callerContextPath(inheritFrom);
    if (fs.existsSync(parentPath)) {
      try {
        const inherited = JSON.parse(fs.readFileSync(parentPath, 'utf8'));
        const record = { ...inherited, job: jobId, inheritedFrom: inheritFrom };
        fs.mkdirSync(path.dirname(targetPath), { recursive: true, mode: 0o700 });
        fs.writeFileSync(targetPath, JSON.stringify(record, null, 2), { mode: 0o600 });
        return record;
      } catch { /* fall through to fresh detection */ }
    }
  }

  const detected = detectCallerChat({ env, cwd, homeDir });
  if (!detected) return null;

  const snapshot = detected.transcriptPath
    ? boundSnapshot(readTranscriptMessages(detected.transcriptPath, { limit: MAX_SNAPSHOT_MESSAGES }))
    : [];

  const record = {
    job: jobId,
    harness: detected.harness,
    conversationId: detected.conversationId,
    projectId: detected.projectId,
    cwd: detected.cwd,
    transcriptPath: detected.transcriptPath,
    capturedAt: new Date().toISOString(),
    snapshot,
  };

  fs.mkdirSync(path.dirname(targetPath), { recursive: true, mode: 0o700 });
  fs.writeFileSync(targetPath, JSON.stringify(record, null, 2), { mode: 0o600 });
  return record;
}

function loadCallerRecord(jobId) {
  const visited = new Set();
  let current = jobId;
  while (validJobId(current) && !visited.has(current)) {
    visited.add(current);
    const file = callerContextPath(current);
    if (fs.existsSync(file)) {
      try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
    }
    const job = exactJob(current);
    current = job?.record?.parentJob || null;
  }
  return null;
}

/**
 * Read dispatching chat context for a job (live transcript when locally readable,
 * falling back to the dispatch-time snapshot).
 */
export function readCallerContext(jobId, { limit = DEFAULT_READ_LIMIT, query, live = true } = {}) {
  const resolvedId = jobId || process.env.TR_METAHARNESS_CALLER_JOB || process.env.TR_METAHARNESS_JOB;
  if (!validJobId(resolvedId)) {
    return { ok: true, available: false, reason: 'No valid job ID was supplied or present in the environment.' };
  }

  const record = loadCallerRecord(resolvedId);
  if (!record) {
    return { ok: true, available: false, job: resolvedId, reason: 'No dispatching chat context was recorded for this job.' };
  }

  const cappedLimit = Math.max(1, Math.min(MAX_READ_LIMIT, Number.isInteger(limit) ? limit : DEFAULT_READ_LIMIT));
  let messages = [];
  let source = 'none';

  if (live && record.transcriptPath && fs.existsSync(record.transcriptPath)) {
    messages = readTranscriptMessages(record.transcriptPath, { limit: cappedLimit, query });
    source = 'live';
  } else if (Array.isArray(record.snapshot) && record.snapshot.length) {
    const needle = typeof query === 'string' && query.trim() ? query.trim().toLowerCase() : null;
    const filtered = needle
      ? record.snapshot.filter(m => String(m.text || '').toLowerCase().includes(needle))
      : record.snapshot;
    messages = filtered.slice(-cappedLimit);
    source = 'snapshot';
  }

  return {
    ok: true,
    available: true,
    job: resolvedId,
    harness: record.harness,
    conversationId: record.conversationId,
    ...(record.projectId ? { projectId: record.projectId } : {}),
    ...(record.cwd ? { cwd: record.cwd } : {}),
    capturedAt: record.capturedAt,
    source,
    messageCount: messages.length,
    messages,
  };
}
