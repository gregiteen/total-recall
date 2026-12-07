/**
 * Git-like version and unified-diff history for Composable CLI changes.
 *
 * Records immutable append-only JSONL history entries (per-command and combined
 * changelog) with SHA-256 digests and unified diffs on every create, update,
 * remove, rollback, or promote mutation.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { COMPOSED_COMMAND_NAME, commandNameAllowed } from './command-surface.mjs';

const MAX_LCS_CELLS = 1_000_000;

export function sha256Text(text) {
  if (text === null || text === undefined) return null;
  return crypto.createHash('sha256').update(String(text), 'utf8').digest('hex');
}

function splitLines(text) {
  if (text === null || text === undefined || text === '') return [];
  const normalized = String(text).replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

/**
 * Compute line-level edit operations (`equal`, `del`, `add`) via LCS.
 * Falls back to full delete+insert when the file pair exceeds MAX_LCS_CELLS.
 */
function diffLines(a, b) {
  const m = a.length;
  const n = b.length;
  if (m === 0) return b.map((line) => ({ type: 'add', line }));
  if (n === 0) return a.map((line) => ({ type: 'del', line }));
  if (m * n > MAX_LCS_CELLS) {
    return [
      ...a.map((line) => ({ type: 'del', line })),
      ...b.map((line) => ({ type: 'add', line })),
    ];
  }

  // Trim common prefix and suffix to keep the DP table small.
  let start = 0;
  while (start < m && start < n && a[start] === b[start]) start++;
  let endA = m - 1;
  let endB = n - 1;
  while (endA >= start && endB >= start && a[endA] === b[endB]) {
    endA--;
    endB--;
  }

  const prefix = a.slice(0, start).map((line) => ({ type: 'equal', line }));
  const suffix = a.slice(endA + 1).map((line) => ({ type: 'equal', line }));
  const midA = a.slice(start, endA + 1);
  const midB = b.slice(start, endB + 1);
  const mm = midA.length;
  const nn = midB.length;

  const dp = Array.from({ length: mm + 1 }, () => new Uint32Array(nn + 1));
  for (let i = mm - 1; i >= 0; i--) {
    for (let j = nn - 1; j >= 0; j--) {
      if (midA[i] === midB[j]) dp[i][j] = dp[i + 1][j + 1] + 1;
      else dp[i][j] = dp[i + 1][j] >= dp[i][j + 1] ? dp[i + 1][j] : dp[i][j + 1];
    }
  }

  const middle = [];
  let i = 0;
  let j = 0;
  while (i < mm && j < nn) {
    if (midA[i] === midB[j]) {
      middle.push({ type: 'equal', line: midA[i] });
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      middle.push({ type: 'del', line: midA[i] });
      i++;
    } else {
      middle.push({ type: 'add', line: midB[j] });
      j++;
    }
  }
  while (i < mm) middle.push({ type: 'del', line: midA[i++] });
  while (j < nn) middle.push({ type: 'add', line: midB[j++] });

  return [...prefix, ...middle, ...suffix];
}

/**
 * Render a git-style unified diff between `beforeText` and `afterText`.
 * Returns an empty string when both inputs are identical.
 */
export function formatUnifiedDiff(beforeText, afterText, {
  fromLabel = 'command.mjs',
  toLabel = fromLabel,
  contextLines = 3,
} = {}) {
  if (beforeText === afterText) return '';
  const a = splitLines(beforeText);
  const b = splitLines(afterText);
  const ops = diffLines(a, b);
  if (!ops.some((op) => op.type !== 'equal')) return '';

  const fromHeader = beforeText === null || beforeText === undefined ? '--- /dev/null' : `--- a/${fromLabel}`;
  const toHeader = afterText === null || afterText === undefined ? '+++ /dev/null' : `+++ b/${toLabel}`;

  // Group changed indices into unified hunks with `contextLines` context.
  const changed = [];
  ops.forEach((op, idx) => {
    if (op.type !== 'equal') changed.push(idx);
  });

  const hunks = [];
  let hStart = Math.max(0, changed[0] - contextLines);
  let hEnd = Math.min(ops.length - 1, changed[0] + contextLines);
  for (let k = 1; k < changed.length; k++) {
    const nextStart = Math.max(0, changed[k] - contextLines);
    const nextEnd = Math.min(ops.length - 1, changed[k] + contextLines);
    if (nextStart <= hEnd + 1) {
      hEnd = Math.max(hEnd, nextEnd);
    } else {
      hunks.push([hStart, hEnd]);
      hStart = nextStart;
      hEnd = nextEnd;
    }
  }
  hunks.push([hStart, hEnd]);

  // Precompute 1-based old/new line numbers at each op index.
  const oldLineAt = new Array(ops.length + 1);
  const newLineAt = new Array(ops.length + 1);
  let oldCursor = 1;
  let newCursor = 1;
  for (let idx = 0; idx < ops.length; idx++) {
    oldLineAt[idx] = oldCursor;
    newLineAt[idx] = newCursor;
    if (ops[idx].type === 'equal' || ops[idx].type === 'del') oldCursor++;
    if (ops[idx].type === 'equal' || ops[idx].type === 'add') newCursor++;
  }
  oldLineAt[ops.length] = oldCursor;
  newLineAt[ops.length] = newCursor;

  const out = [fromHeader, toHeader];
  for (const [start, end] of hunks) {
    let oldCount = 0;
    let newCount = 0;
    const body = [];
    for (let idx = start; idx <= end; idx++) {
      const op = ops[idx];
      if (op.type === 'equal') {
        oldCount++;
        newCount++;
        body.push(` ${op.line}`);
      } else if (op.type === 'del') {
        oldCount++;
        body.push(`-${op.line}`);
      } else {
        newCount++;
        body.push(`+${op.line}`);
      }
    }
    const oldStart = oldCount === 0 ? Math.max(0, oldLineAt[start] - 1) : oldLineAt[start];
    const newStart = newCount === 0 ? Math.max(0, newLineAt[start] - 1) : newLineAt[start];
    out.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`);
    out.push(...body);
  }
  return out.join('\n') + '\n';
}

function readJsonl(filePath) {
  if (!fs.existsSync(filePath)) return [];
  const entries = [];
  for (const line of fs.readFileSync(filePath, 'utf8').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try { entries.push(JSON.parse(trimmed)); } catch { /* ignore truncated line */ }
  }
  return entries;
}

/**
 * Append a versioned, git-like unified diff record for a Composable CLI mutation.
 */
export function recordCliChange({
  historyDir,
  name,
  action,
  scope = 'project',
  before = null,
  after = null,
  actor = process.env.AGENT_ID || process.env.USER || 'operator',
  targetPlugin = null,
  summary = null,
  timestamp = new Date().toISOString(),
} = {}) {
  if (!historyDir) throw new Error('historyDir is required to record CLI change history');
  if (!name || !COMPOSED_COMMAND_NAME.test(name)) {
    throw new Error('Valid command name is required to record CLI change history');
  }
  fs.mkdirSync(historyDir, { recursive: true });

  const commandLog = path.join(historyDir, `${name}.jsonl`);
  const changelog = path.join(historyDir, 'changelog.jsonl');
  const existing = readJsonl(commandLog);
  const version = existing.length ? Number(existing[existing.length - 1].version || existing.length) + 1 : 1;

  const fromLabel = `${name}.mjs`;
  const toLabel = action === 'promote' && targetPlugin
    ? `plugins/${targetPlugin}/commands/${name}.mjs`
    : `${name}.mjs`;
  const diff = formatUnifiedDiff(before, after, { fromLabel, toLabel });

  const record = {
    version,
    name,
    action,
    scope,
    timestamp,
    actor,
    beforeSha256: sha256Text(before),
    afterSha256: sha256Text(after),
    targetPlugin: targetPlugin || null,
    summary: summary || `${action} ${name} (${scope})`,
    diff,
  };

  const line = JSON.stringify(record) + '\n';
  fs.appendFileSync(commandLog, line, 'utf8');
  fs.appendFileSync(changelog, line, 'utf8');
  return record;
}

/**
 * Read append-only version/diff history for one command or the full changelog.
 */
export function readCliChangeHistory({ historyDir, name = null, limit = 50 } = {}) {
  if (!historyDir) return [];
  if (name && !COMPOSED_COMMAND_NAME.test(name)) return [];
  const file = path.join(historyDir, name ? `${name}.jsonl` : 'changelog.jsonl');
  const entries = readJsonl(file);
  if (!Number.isFinite(limit) || limit <= 0) return entries;
  return entries.slice(-limit);
}

/**
 * Snapshot every composed command `.mjs` file across the given scope directories.
 * Returns a Map keyed by `${scope}:${name}`.
 */
export function snapshotCommandFiles(dirs = []) {
  const map = new Map();
  const visited = new Set();
  for (const { scope, dir, names } of dirs) {
    if (!dir) continue;
    const real = path.resolve(dir);
    const key = JSON.stringify([real, names === undefined ? null : [...new Set(names)].sort()]);
    if (visited.has(key)) continue;
    visited.add(key);
    let files = [];
    try { files = fs.readdirSync(real).filter((f) => f.endsWith('.mjs')).sort(); } catch { continue; }
    for (const file of files) {
      const name = file.slice(0, -4);
      if (!COMPOSED_COMMAND_NAME.test(name) || !commandNameAllowed(name, names)) continue;
      const full = path.join(real, file);
      try {
        if (!fs.statSync(full).isFile()) continue;
        const content = fs.readFileSync(full, 'utf8');
        const entryKey = `${scope}:${name}`;
        if (!map.has(entryKey)) {
          map.set(entryKey, { name, scope, path: full, content, sha256: sha256Text(content) });
        }
      } catch { /* skip unreadable file */ }
    }
  }
  return map;
}

/**
 * Compare before/after command snapshots and produce structured change descriptors.
 */
export function diffCommandSnapshots(beforeMap, afterMap, {
  action = 'update',
  commandName = null,
  targetPlugin = null,
} = {}) {
  const before = beforeMap instanceof Map ? beforeMap : new Map();
  const after = afterMap instanceof Map ? afterMap : new Map();
  const keys = new Set([...before.keys(), ...after.keys()]);
  const changes = [];

  for (const key of [...keys].sort()) {
    const prev = before.get(key) || null;
    const next = after.get(key) || null;
    if (!prev && next) {
      changes.push({
        name: next.name,
        scope: next.scope,
        action: action === 'promote' ? 'promote' : 'create',
        before: null,
        after: next.content,
        targetPlugin,
      });
    } else if (prev && !next) {
      changes.push({
        name: prev.name,
        scope: prev.scope,
        action: 'remove',
        before: prev.content,
        after: null,
        targetPlugin,
      });
    } else if (prev && next && prev.sha256 !== next.sha256) {
      changes.push({
        name: next.name,
        scope: next.scope,
        action: action === 'rollback' ? 'rollback' : 'update',
        before: prev.content,
        after: next.content,
        targetPlugin,
      });
    }
  }

  // `promote` copies an existing command into a plugin without removing the source file.
  if (action === 'promote' && commandName && !changes.some((c) => c.name === commandName)) {
    const match = [...after.values(), ...before.values()].find((entry) => entry.name === commandName);
    if (match) {
      changes.push({
        name: match.name,
        scope: match.scope,
        action: 'promote',
        before: null,
        after: match.content,
        targetPlugin,
      });
    }
  }

  return changes;
}
