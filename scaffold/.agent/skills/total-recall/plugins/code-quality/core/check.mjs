#!/usr/bin/env node
/**
 * code-quality / core/check.mjs — ONE-SHOT quality check (plugin-owned core).
 *
 * Reads the repo layer's config.json (a projection of the skill_config record
 * that `total-recall skill config code-quality …` maintains) and writes
 * reports/ next to it. Upgrades replace this file; never edit it in a repo.
 *
 * Runs the repo's real typecheck/lint commands exactly once, writes a report,
 * and exits. There is no loop, no PID daemon, and nothing that respawns itself.
 *
 * Designed to be launched as a BACKGROUND job by the agent harness:
 *   Bash(command: "node .agent/skills/code-quality/core/check.mjs",
 *        run_in_background: true)
 *
 * Why one-shot: a detached forever-loop has no causal relationship to the edit
 * you just made, so its report can only answer "what was true at some point".
 * A run you launched after your edit answers "what is true now". See
 * references/architecture.md.
 *
 * Invariants:
 *   - Locking is FAIL-CLOSED. If liveness cannot be verified, the lock is
 *     honored and we refuse to start. Refusing is recoverable; two writers
 *     competing over one report file are not.
 *   - Checks run strictly sequentially, one child process at a time.
 *   - Every child is killed on exit, including on SIGINT/SIGTERM.
 */

import { spawn, execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  readFileSync, writeFileSync, openSync, writeSync, closeSync,
  unlinkSync, existsSync, mkdirSync, statSync, readdirSync, realpathSync, renameSync
} from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { attributeLoad, cpuCount, readSample } from './load.mjs';
import { stateDir } from './state.mjs';
import { ensureGateDependencies } from './dependencies.mjs';
import { gateRunStore, qualityLog } from './fleet-io.mjs';
import { hostRoot } from './host.mjs';
import { normalizeTier } from './tier.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SKILL_DIR = stateDir();
// Lock identity: the tail of the path this run was launched through, so a repo
// shim (scripts/check.mjs importing core/check.mjs) and a direct core launch
// are each recognized by the process that holds the lock.
const ENTRY_TAIL = (() => {
  try {
    return realpathSync(process.argv[1]).split(path.sep).slice(-3).join(path.sep);
  } catch {
    return path.join('code-quality', 'core', 'check.mjs');
  }
})();

const argv = process.argv.slice(2);
const hasFlag = (f) => argv.includes(f);
const flagValue = (f) => {
  const i = argv.indexOf(f);
  return i >= 0 ? argv[i + 1] : undefined;
};

const STEAL_LOCK = hasFlag('--steal-lock');
const NO_GLOBAL_LOCK = hasFlag('--no-global-lock');
const ONLY = flagValue('--only');
const requestedTier = hasFlag('--tier') ? flagValue('--tier') : 'fast';
const TIER = normalizeTier(requestedTier);
const checkTier = check => normalizeTier(check.tier ?? 'fast');

// 'git' normally; 'filesystem' when the workspace has no .git (e.g. an rsynced
// remote test copy). grep gates then walk the tree instead of scanning nothing.
let sourceInventoryMode = 'git';

// ─── Config ───────────────────────────────────────────────────────────────────

const CONFIG_PATH = path.join(SKILL_DIR, 'config.json');

function loadConfig() {
  if (!existsSync(CONFIG_PATH)) {
    fail(
      `No config.json at ${CONFIG_PATH}\n` +
      `Run:  total-recall code-quality detect --apply`
    );
  }
  let cfg;
  let contents;
  try {
    contents = readFileSync(CONFIG_PATH, 'utf8');
    cfg = JSON.parse(contents);
  } catch (err) {
    fail(`config.json is not valid JSON: ${err.message}`);
  }
  if (!Array.isArray(cfg.checks) || cfg.checks.length === 0) {
    fail('config.json defines no checks. Add one: total-recall skill config code-quality gate add …');
  }
  // Validate up front so a malformed check fails loudly at startup rather than
  // halfway through a run that has already burned minutes of compile time.
  const problems = [];
  const seen = new Set();
  cfg.checks.forEach((c, i) => {
    const where = `checks[${i}]${c.id ? ` (${c.id})` : ''}`;
    if (!c.id) problems.push(`${where}: missing "id"`);
    else if (seen.has(c.id)) problems.push(`${where}: duplicate id`);
    else seen.add(c.id);
    if (c.kind === 'grep-forbid') {
      if (!Array.isArray(c.patterns) || c.patterns.length === 0) problems.push(`${where}: grep-forbid needs a non-empty "patterns" array`);
      else c.patterns.forEach((p, j) => {
        if (!p.pattern === !p.patternFile) problems.push(`${where}.patterns[${j}]: needs exactly one of "pattern" and "patternFile"`);
        else if (p.patternFile) {
          try { new RegExp('x', p.flags || ''); }
          catch (e) { problems.push(`${where}.patterns[${j}]: invalid flags — ${e.message}`); }
        } else if (/^\(\?[a-z]+\)/.test(p.pattern)) {
          problems.push(`${where}.patterns[${j}]: JS RegExp has no inline (?i) flags — use "flags": "i" instead`);
        } else {
          try { new RegExp(p.pattern, p.flags || ''); }
          catch (e) { problems.push(`${where}.patterns[${j}]: invalid regex — ${e.message}`); }
        }
      });
    } else if (!Array.isArray(c.cmd) || c.cmd.length === 0) {
      problems.push(`${where}: needs "cmd" (array) or kind:"grep-forbid"`);
    }
    if (c.tier !== undefined && !normalizeTier(c.tier)) problems.push(`${where}: unknown tier "${c.tier}"`);
    if (c.stallSeconds !== undefined && !(Number.isInteger(c.stallSeconds) && c.stallSeconds >= 1)) problems.push(`${where}: stallSeconds must be an integer of at least 1`);
  });
  if (cfg.stallSeconds !== undefined && !(Number.isInteger(cfg.stallSeconds) && cfg.stallSeconds >= 1)) problems.push('stallSeconds must be an integer of at least 1');
  const m = cfg.monitor;
  if (m !== undefined) {
    if (!m || typeof m !== 'object' || Array.isArray(m)) problems.push('monitor must be an object');
    else {
      if (m.maxLoadPerCore !== undefined && !(typeof m.maxLoadPerCore === 'number' && m.maxLoadPerCore >= 0)) problems.push('monitor.maxLoadPerCore must be a number of at least 0');
      if (m.overloadSeconds !== undefined && !(Number.isInteger(m.overloadSeconds) && m.overloadSeconds >= 0)) problems.push('monitor.overloadSeconds must be an integer of at least 0');
      if (m.sampleSeconds !== undefined && !(Number.isInteger(m.sampleSeconds) && m.sampleSeconds >= 1)) problems.push('monitor.sampleSeconds must be an integer of at least 1');
      if (m.maxHostLoadPerCore !== undefined && !(typeof m.maxHostLoadPerCore === 'number' && m.maxHostLoadPerCore >= 0)) problems.push('monitor.maxHostLoadPerCore must be a number of at least 0');
      else if (typeof m.maxHostLoadPerCore === 'number' && typeof m.maxLoadPerCore === 'number' && m.maxHostLoadPerCore < m.maxLoadPerCore) {
        // A ceiling below the contention threshold would make the threshold unreachable, silently disabling it.
        problems.push('monitor.maxHostLoadPerCore must be at least monitor.maxLoadPerCore');
      }
    }
  }
  if (problems.length) fail(`config.json is invalid:\n   - ${problems.join('\n   - ')}`);
  return { config: cfg, configDigest: createHash('sha256').update(contents).digest('hex') };
}

function fail(msg, code = 1) {
  console.error(` [code-quality] ${msg}`);
  process.exit(code);
}

const { config, configDigest } = loadConfig();
const REPO_ROOT = path.resolve(
  flagValue('--repo') || config.repoRoot || path.resolve(SKILL_DIR, '../../..')
);
const REPORT_DIR = path.join(SKILL_DIR, 'reports');
const REPORT_JSON = path.join(REPORT_DIR, 'latest.json');
const REPORT_TXT = path.join(REPORT_DIR, 'latest.txt');
const LOCK_PATH = path.join(SKILL_DIR, '.check.lock');
const GLOBAL_LOCK_PATH = path.join(os.homedir(), '.agent', 'skills', 'code-quality', '.global-check.lock');
const STALE_AFTER_MS = (config.lock?.staleAfterMinutes ?? 45) * 60_000;
// The runner monitors every gate itself, so a full suite needs no operator watching it: a gate that prints nothing for
// the stall window, that leaves load belonging to something else above the limit for the sustained window, or that
// drives the whole host past the ceiling, is stopped and reported.
//
// The overload limit is judged on FOREIGN load — host load minus the load of the gate's own process tree (see
// core/load.mjs). A full test suite legitimately raises host load, and the old host-wide reading could not tell that
// apart from a neighbour hammering the machine, so the monitor stopped the very gate it was measuring and reported a
// working suite as a repository failure. `maxHostLoadPerCore` keeps the protection that reading was there for: a gate
// whose own tree is genuinely taking the host down is still stopped, whatever the attribution says.
const MONITOR = {
  stallSeconds: config.stallSeconds ?? 300,
  maxLoadPerCore: config.monitor?.maxLoadPerCore ?? 2,
  overloadSeconds: config.monitor?.overloadSeconds ?? 120,
  sampleSeconds: config.monitor?.sampleSeconds ?? 10,
  // Deliberately far above the contention threshold: this is the host-survival ceiling, not a second contention limit.
  maxHostLoadPerCore: config.monitor?.maxHostLoadPerCore ?? Math.max(8, (config.monitor?.maxLoadPerCore ?? 2) * 4),
};
// Read once: the load average and the CPU count must describe the same host for
// the whole run, or a resized/hot-plugged CPU count would move the threshold.
const CPU_COUNT = cpuCount();

// ─── Locking (fail-closed) ────────────────────────────────────────────────────

/**
 * A lock is honored only when the recorded PID is alive AND its command line
 * still looks like this program. If the command line cannot be read at all,
 * we honor the lock rather than assuming it is stale — the opposite of the
 * v2 daemon, whose `ps` scan failed with EPERM on every run and started anyway.
 */
function holderState(meta) {
  if (!meta || typeof meta.pid !== 'number') return 'unverifiable';
  try {
    process.kill(meta.pid, 0);
  } catch (err) {
    if (err.code === 'ESRCH') return 'dead';
    if (err.code === 'EPERM') return 'alive-foreign'; // exists, owned by someone else
    return 'unverifiable';
  }
  let cmdline;
  try {
    cmdline = execFileSync('ps', ['-p', String(meta.pid), '-o', 'command='], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000
    });
  } catch {
    return 'unverifiable'; // <- fail CLOSED
  }
  return cmdline.includes(meta.entryTail ?? ENTRY_TAIL) ? 'alive' : 'recycled';
}

function acquireLock(lockPath, label) {
  mkdirSync(path.dirname(lockPath), { recursive: true });
  const meta = {
    pid: process.pid,
    entryTail: ENTRY_TAIL,
    skillDir: SKILL_DIR,
    repoRoot: REPO_ROOT,
    startedAt: new Date().toISOString(),
    host: os.hostname()
  };
  const payload = JSON.stringify(meta, null, 2);

  const tryCreate = () => {
    const fd = openSync(lockPath, 'wx');       // O_CREAT|O_EXCL — atomic
    writeSync(fd, payload);
    closeSync(fd);
  };

  try {
    tryCreate();
    return meta;
  } catch (err) {
    if (err.code !== 'EEXIST') throw err;
  }

  let held = null;
  try {
    held = JSON.parse(readFileSync(lockPath, 'utf8'));
  } catch {
    held = null;
  }

  const state = holderState(held);
  const ageMs = held?.startedAt ? Date.now() - Date.parse(held.startedAt) : Infinity;
  const expired = Number.isFinite(ageMs) && ageMs > STALE_AFTER_MS;

  const protectedHolder = state === 'alive' || state === 'alive-foreign' ||
    (state === 'unverifiable' && !expired);
  if (STEAL_LOCK && protectedHolder) {
    // The machine-wide lock is shared by every repo on this host. A verified
    // live holder is another repo's (or this repo's) real run: stealing its
    // lock, or killing it, silently destroys that run's result.
    fail(
      `--steal-lock refused: the ${label} lock has a protected holder (state=${state}) ` +
      `(pid ${held.pid}, ${held.repoRoot ?? 'unknown repo'}, started ${held.startedAt ?? 'unknown'}).\n` +
      `   Wait for it to finish, or stop that process yourself if you own it.`,
      3
    );
  } else if (STEAL_LOCK) {
    console.error(`  [code-quality] --steal-lock: taking ${label} lock from pid ${held?.pid ?? '?'} (state=${state}).`);
  } else if (state === 'dead' || state === 'recycled') {
    console.error(` [code-quality] Clearing stale ${label} lock (pid ${held?.pid ?? '?'}, state=${state}).`);
  } else if (state === 'unverifiable' && expired) {
    console.error(` [code-quality] Clearing ${label} lock: unverifiable and older than ${STALE_AFTER_MS / 60000}min.`);
  } else {
    fail(
      `A check is already running (${label} lock, pid ${held?.pid ?? '?'}, state=${state}, ` +
      `started ${held?.startedAt ?? 'unknown'}).\n` +
      `   This is deliberate: only one check may run at a time.\n` +
      `   If you are certain it is dead:  node ${path.relative(process.cwd(), __filename)} --steal-lock`,
      3
    );
  }

  try { unlinkSync(lockPath); } catch { /* raced away */ }
  tryCreate();
  return meta;
}

const heldLocks = [];
function releaseLocks() {
  for (const lockPath of heldLocks.splice(0)) {
    try {
      const meta = JSON.parse(readFileSync(lockPath, 'utf8'));
      if (meta.pid !== process.pid) continue; // never delete someone else's lock
    } catch { /* unreadable — fall through and remove our own best guess */ }
    try { unlinkSync(lockPath); } catch { /* already gone */ }
  }
}

// ─── Child process lifecycle ──────────────────────────────────────────────────

let currentChild = null;
let shuttingDown = false;

function killCurrentChild(signal = 'SIGTERM') {
  if (!currentChild || currentChild.killed) return;
  try { process.kill(-currentChild.pid, signal); } catch { /* no group */ }
  try { currentChild.kill(signal); } catch { /* already gone */ }
}

function shutdown(code) {
  if (shuttingDown) return;
  shuttingDown = true;
  killCurrentChild('SIGTERM');
  setTimeout(() => killCurrentChild('SIGKILL'), 2000).unref();
  releaseLocks();
  process.exit(code);
}

process.on('exit', releaseLocks);
process.on('SIGINT', () => shutdown(130));
process.on('SIGTERM', () => shutdown(143));
process.on('uncaughtException', (err) => {
  console.error(` [code-quality] ${err.stack || err.message}`);
  shutdown(1);
});

// ─── Parsers ──────────────────────────────────────────────────────────────────

const PARSERS = {
  tsc(line) {
    const m = line.match(/^(.+?)\((\d+),(\d+)\):\s+error\s+(TS\d+):\s+(.*)$/);
    return m && { file: m[1].trim(), line: +m[2], col: +m[3], code: m[4], message: m[5].trim() };
  },
  'eslint-stylish'(line, state) {
    const header = line.match(/^(\/.*\S)\s*$/);
    if (header && !line.includes(':')) { state.file = header[1]; return null; }
    if (/^\s*\//.test(line) && !/\d+:\d+/.test(line)) { state.file = line.trim(); return null; }
    const m = line.match(/^\s*(\d+):(\d+)\s+(error|warning)\s+(.*?)\s\s+([\w@/-]+)\s*$/);
    if (m && state.file) {
      return { file: state.file, line: +m[1], col: +m[2], code: m[5], message: m[4].trim(), severity: m[3] };
    }
    return null;
  },
  'eslint-compact'(line) {
    const m = line.match(/^(.+?):\s*line\s+(\d+),\s*col\s+(\d+),\s*(Error|Warning)\s*-\s*(.*?)(?:\s+\(([\w@/-]+)\))?$/i);
    return m && {
      file: m[1].trim(), line: +m[2], col: +m[3],
      code: m[6] || 'eslint', message: m[5].trim(), severity: m[4].toLowerCase()
    };
  },
  flake8(line) {
    const m = line.match(/^(.+?):(\d+):(\d+):\s+([A-Z]+\d+)\s+(.*)$/);
    return m && { file: m[1].trim(), line: +m[2], col: +m[3], code: m[4], message: m[5].trim() };
  },
  mypy(line) {
    const m = line.match(/^(.+?):(\d+):(?:(\d+):)?\s+error:\s+(.*?)(?:\s+\[([\w-]+)\])?$/);
    return m && {
      file: m[1].trim(), line: +m[2], col: m[3] ? +m[3] : 0,
      code: m[5] || 'mypy', message: m[4].trim()
    };
  },
  /**
   * Biome, via `--reporter=github`. Biome's default pretty output is a
   * multi-line box drawing that also truncates at --max-diagnostics, so a gate
   * parsing it would silently under-report. The github reporter is one
   * fully-structured line per diagnostic:
   *
   *   ::warning title=lint/style/useConst,file=a.ts,line=3,endLine=3,col=7,endColumn=9::Use const.
   *
   * Always pair it with --max-diagnostics=none.
   */
  biome(line) {
    const m = line.match(/^::(error|warning|notice)\s+(.+?)::(.*)$/);
    if (!m) return null;
    const attrs = {};
    for (const kv of m[2].split(',')) {
      const i = kv.indexOf('=');
      if (i > 0) attrs[kv.slice(0, i)] = kv.slice(i + 1);
    }
    return {
      file: attrs.file || '?',
      line: +(attrs.line || 0),
      col: +(attrs.col || 0),
      code: attrs.title || 'biome',
      message: m[3].trim(),
      severity: m[1] === 'notice' ? 'info' : m[1]
    };
  },
  black(line) {
    const m = line.match(/^would reformat\s+(.+)$/);
    return m && { file: m[1].trim(), line: 1, col: 1, code: 'BLACK-FORMAT', message: 'File needs black formatting.' };
  },
  generic(line) {
    const m = line.match(/^(.+?):(\d+):(?:(\d+):)?\s*(?:error|ERROR)[:\s]+(.*)$/);
    return m && { file: m[1].trim(), line: +m[2], col: m[3] ? +m[3] : 0, code: 'error', message: m[4].trim() };
  }
};

function parseOutput(text, parserName, checkId) {
  const parse = PARSERS[parserName] || PARSERS.generic;
  const state = {};
  const findings = [];
  for (const raw of text.split('\n')) {
    const line = raw.replace(/\[[0-9;]*m/g, '').trimEnd();
    if (!line) continue;
    let hit;
    try { hit = parse(line, state); } catch { hit = null; }
    if (hit) findings.push({ ...hit, check: checkId, severity: hit.severity || 'error' });
  }
  return findings;
}

// ─── Source fingerprint (causality) ───────────────────────────────────────────

/**
 * The report records when the run STARTED. report.mjs compares that against the
 * mtime of every tracked source file; anything modified after the start is
 * flagged as not-yet-covered. This is what makes "is this report stale?" a
 * question with a real answer instead of a warning banner.
 */
/**
 * Tracked files, filtered to an extension set.
 *
 * `extensions` exists because this used to filter by the GLOBAL
 * config.sourceExtensions only, so a check declaring its own extensions could
 * merely narrow that set and never widen it. A grep-forbid rule over .md/.yaml
 * therefore matched zero files and reported a clean pass — a gate that scans
 * nothing reads exactly like a gate that found nothing.
 */
function trackedSources(extensions) {
  const exts = new Set(extensions || config.sourceExtensions || ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.py', '.vue', '.svelte']);
  try {
    const out = execFileSync('git', ['ls-files', '-z'], {
      cwd: REPO_ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 20_000,
      stdio: ['ignore', 'pipe', 'ignore']
    });
    return out.split('\0').filter((f) => f && exts.has(path.extname(f)));
  } catch {
    // No git metadata (an rsynced test copy): walk the tree so grep gates fail
    // closed instead of scanning zero files.
    sourceInventoryMode = 'filesystem';
    const skipped = new Set(['.git', '.next', '.pnpm-store', '.turbo', '.venv', '__pycache__', 'coverage', 'dist', 'node_modules', 'playwright-report', 'test-results']);
    const results = [];
    const walk = (dir, prefix = '') => {
      let entries;
      try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
      for (const entry of entries) {
        if (entry.isDirectory() && skipped.has(entry.name)) continue;
        const rel = prefix ? path.join(prefix, entry.name) : entry.name;
        if (entry.isDirectory()) walk(path.join(dir, entry.name), rel);
        else if (entry.isFile() && exts.has(path.extname(entry.name))) results.push(rel);
      }
    };
    walk(REPO_ROOT);
    return results;
  }
}

function gitHead() {
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: REPO_ROOT, encoding: 'utf8', timeout: 10_000, stdio: ['ignore', 'pipe', 'ignore']
    }).trim();
  } catch {
    return null;
  }
}

function commandExists(name) {
  return (process.env.PATH || '').split(path.delimiter).some((dir) => {
    try { return dir && statSync(path.join(dir, name)).isFile(); } catch { return false; }
  });
}

/** `${REPO_ROOT}` and `${env:NAME}` in configured env values. */
function expandEnv(env) {
  if (!env) return {};
  return Object.fromEntries(Object.entries(env).map(([key, value]) => [key, String(value)
    .replaceAll('${REPO_ROOT}', REPO_ROOT)
    .replace(/\$\{env:([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, name) => process.env[name] || '')]));
}

// ─── Runner ───────────────────────────────────────────────────────────────────

/**
 * grep-forbid: fails when a forbidden pattern appears in tracked source.
 * This is how the repo's own written invariants become enforceable gates —
 * e.g. "never add @ts-nocheck to silence the typechecker".
 */
/**
 * Files this gate should look at.
 *
 *   scope: "all"      (default) every tracked source file
 *   scope: "changed"  only files modified vs `baseline` (default origin/HEAD)
 *
 * "changed" exists for going-forward naming/style invariants on codebases with
 * large pre-existing violation sets, where a blanket rename would break a live
 * API or schema. The rule still fails the moment new code violates it; the
 * historical backlog is a tracked migration, not a permanently red gate.
 * Never use it for correctness gates (types, lint, bypass) — those must stay
 * repo-wide.
 */
function grepScopeFiles(check) {
  const all = trackedSources(check.extensions);
  if ((check.scope || 'all') !== 'changed') return all;
  // Without git there is no diff: scan everything, then subtract the committed
  // violation baseline (fallbackViolationBaseline) if the check declares one.
  if (sourceInventoryMode === 'filesystem') return all;
  const baseline = check.baseline || 'origin/HEAD';
  let changed;
  try {
    const out = execFileSync('git', ['diff', '--name-only', '--diff-filter=d', baseline], {
      cwd: REPO_ROOT, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, timeout: 20_000,
      stdio: ['ignore', 'pipe', 'ignore']
    });
    changed = new Set(out.split('\n').map((s) => s.trim()).filter(Boolean));
  } catch {
    // Cannot resolve the baseline — fail safe by checking everything rather
    // than silently checking nothing.
    console.error(`  [code-quality] ${check.id}: baseline "${baseline}" unresolvable; falling back to full scope.`);
    return all;
  }
  return all.filter((f) => changed.has(f));
}

/**
 * scope:"changed" on a workspace without git scans every file. A committed
 * baseline (per-file finding count + snippet hash) then drops files whose
 * violations are unchanged, so only new violations fail. Any mismatch or an
 * unreadable baseline keeps every finding (fail closed).
 */
function applyFallbackViolationBaseline(check, findings) {
  if ((check.scope || 'all') !== 'changed' || sourceInventoryMode !== 'filesystem' || !check.fallbackViolationBaseline) {
    return findings;
  }
  let baseline;
  try {
    baseline = JSON.parse(readFileSync(path.resolve(SKILL_DIR, check.fallbackViolationBaseline), 'utf8'));
  } catch (err) {
    console.error(`  [code-quality] ${check.id}: fallback violation baseline unreadable (${err.message}); retaining every finding.`);
    return findings;
  }
  if (baseline?.schema !== 1 || baseline?.rule !== check.patterns?.[0]?.code || !baseline?.files || typeof baseline.files !== 'object') {
    console.error(`  [code-quality] ${check.id}: fallback violation baseline has an invalid schema; retaining every finding.`);
    return findings;
  }
  const grouped = new Map();
  for (const finding of findings) grouped.set(finding.file, [...(grouped.get(finding.file) || []), finding]);
  const retained = [];
  for (const [file, group] of grouped) {
    const sha256 = createHash('sha256').update(group.map((f) => f.snippet).sort().join('\n')).digest('hex');
    const expected = baseline.files[file];
    if (expected?.count === group.length && expected?.sha256 === sha256) continue;
    retained.push(...group);
  }
  return retained;
}

/**
 * Reads a pattern's terms from a file, for words the config must not contain because the config
 * is published and the words are private. Each line is a literal term; a # line is a comment.
 */
function readPatternFile(file) {
  let text;
  try { text = readFileSync(path.resolve(REPO_ROOT, file), 'utf8'); }
  catch (error) { if (error.code === 'ENOENT') return { absent: true }; throw error; }
  const terms = text.split('\n').map((line) => line.trim()).filter((line) => line && !line.startsWith('#'));
  return { terms };
}

function runGrepForbid(check) {
  let findings = [];
  const notes = [];
  const patterns = [];
  for (const p of check.patterns || []) {
    const rule = { message: p.message, code: p.code || 'FORBIDDEN' };
    if (!p.patternFile) { patterns.push({ ...rule, re: new RegExp(p.pattern, p.flags || '') }); continue; }
    const { absent, terms } = readPatternFile(p.patternFile);
    if (absent) {
      // A public clone has no private list. Say the rule did not run; never call that a pass.
      const note = `${check.id}: ${rule.code} did not run, ${p.patternFile} is not present.`;
      notes.push(note);
      console.error(`  [code-quality] ${note}`);
    } else if (!terms.length) {
      findings.push({
        file: '.agent/skills/code-quality/config.json', line: 1, col: 1,
        code: 'CQ-EMPTY-LIST', check: check.id, severity: 'error',
        message: `grep-forbid check "${check.id}" reads no terms from ${p.patternFile}.`, snippet: p.patternFile
      });
    } else {
      patterns.push({ ...rule, re: new RegExp(terms.map((term) => term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'), p.flags || '') });
    }
  }
  const exts = new Set(check.extensions || config.sourceExtensions || ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.py']);
  const ignore = (check.ignorePaths || []).map((p) => new RegExp(p));
  // Optional allowlist: when present, ONLY files matching one of these path
  // regexes are scanned. Needed for a rule that applies to one subtree with
  // different extensions than the repo-wide rule — expressing "scaffold/ only"
  // with ignorePaths alone would mean listing every other directory.
  const only = (check.paths || []).map((p) => new RegExp(p));

  const inScope = (rel) => (!only.length || only.some((re) => re.test(rel)))
    && exts.has(path.extname(rel)) && !ignore.some((re) => re.test(rel));
  // The empty-scope guard asks whether this rule could EVER match a file. For
  // scope:"changed", an empty diff is a clean result, not a misconfiguration.
  const eligible = trackedSources(check.extensions).filter(inScope).length;

  let scanned = 0;
  for (const rel of grepScopeFiles(check)) {
    if (!inScope(rel)) continue;
    let text;
    try { text = readFileSync(path.join(REPO_ROOT, rel), 'utf8'); } catch { continue; }
    scanned++;
    const lines = text.split('\n');
    for (const { re, message, code } of patterns) {
      for (let i = 0; i < lines.length; i++) {
        if (re.test(lines[i])) {
          findings.push({
            file: rel, line: i + 1, col: 1, code, message,
            check: check.id, severity: 'error', snippet: lines[i].trim().slice(0, 160)
          });
        }
      }
    }
  }
  if (eligible === 0) {
    // Never report clean for a rule that looked at nothing — that is how a
    // misconfigured extension list turns an invariant into decoration.
    findings.push({
      file: '.agent/skills/code-quality/config.json', line: 1, col: 1,
      code: 'CQ-EMPTY-SCOPE', check: check.id, severity: 'error',
      message: `grep-forbid check "${check.id}" matched 0 files — check its extensions/paths/ignorePaths.`,
      snippet: `extensions=${JSON.stringify(check.extensions || null)} paths=${JSON.stringify(check.paths || null)}`
    });
  }

  findings = applyFallbackViolationBaseline(check, findings);

  return Promise.resolve({
    id: check.id, ok: findings.length === 0, exitCode: findings.length ? 1 : 0,
    timedOut: false, durationMs: 0, findings, scanned,
    raw: [...notes, ...findings.map((f) => `${f.file}:${f.line}: ${f.code} ${f.message}`)].join('\n')
  });
}

function runCheck(check) {
  if (check.kind === 'grep-forbid') return runGrepForbid(check);
  return new Promise((resolve) => {
    let [cmd, ...args] = check.cmd;
    if (cmd === 'pnpm' && !commandExists('pnpm')) {
      // Test hosts often lack a global pnpm; run the repo's pinned one via npx.
      let packageManager = 'pnpm';
      try {
        const manifest = JSON.parse(readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
        if (typeof manifest.packageManager === 'string' && manifest.packageManager.startsWith('pnpm@')) packageManager = manifest.packageManager;
      } catch { /* default pnpm */ }
      args = ['--yes', packageManager, ...args];
      cmd = 'npx';
    }
    const cwd = path.resolve(REPO_ROOT, check.cwd || '.');
    const timeoutMs = (check.timeoutSeconds ?? config.timeoutSeconds ?? 900) * 1000;
    const heapMb = config.memory?.maxOldSpaceMb;

    const started = Date.now();
    let output = '';
    let timedOut = false;
    let stalled = false;
    let overloaded = false;
    let overloadCause = null;
    let peakLoadPerCore = 0;
    let peakForeignLoadPerCore = 0;
    let ownProcessesSeen = 0;

    const childEnv = {
      ...process.env,
      ...(heapMb ? { NODE_OPTIONS: `${process.env.NODE_OPTIONS || ''} --max-old-space-size=${heapMb}`.trim() } : {}),
      ...expandEnv(config.env),      // repo-wide env, e.g. PYTHONPATH=${REPO_ROOT}
      ...expandEnv(check.env),       // per-check env, e.g. SSSS_ALLOW_AUTO_PROVISION=true
      FORCE_COLOR: '0',
      NO_COLOR: '1'
    };
    // Do not leak the plugin runner's host TR_PACKAGE_ROOT/TR_DAEMON_MODE into repo checks or tests.
    if (!config.env?.TR_PACKAGE_ROOT && !check.env?.TR_PACKAGE_ROOT) delete childEnv.TR_PACKAGE_ROOT;
    if (!config.env?.TR_DAEMON_MODE && !check.env?.TR_DAEMON_MODE) delete childEnv.TR_DAEMON_MODE;

    const child = spawn(cmd, args, {
      cwd,
      detached: process.platform !== 'win32', // own process group => killable as a unit
      env: childEnv,
      stdio: ['ignore', 'pipe', 'pipe']
    });
    currentChild = child;

    const stop = () => {
      killCurrentChild('SIGTERM');
      setTimeout(() => killCurrentChild('SIGKILL'), 5000).unref();
    };
    const stopped = () => timedOut || stalled || overloaded;
    const timer = setTimeout(() => {
      if (stopped()) return;
      timedOut = true;
      stop();
    }, timeoutMs);
    timer.unref();

    const stallMs = (check.stallSeconds ?? MONITOR.stallSeconds) * 1000;
    let stallTimer = null;
    const armStall = () => {
      clearTimeout(stallTimer);
      stallTimer = setTimeout(() => {
        if (stopped()) return;
        stalled = true;
        console.error(`     [code-quality] ${check.id}: no output for ${stallMs / 1000}s; stopping it as stalled.`);
        stop();
      }, stallMs);
      stallTimer.unref();
    };
    armStall();

    let overloadSince = null;
    const stopOverloaded = (cause, message) => {
      overloaded = true;
      overloadCause ??= cause;
      console.error(message);
      stop();
    };
    const sampler = setInterval(() => {
      if (stopped()) return;
      const sample = readSample(child.pid);
      const load = attributeLoad({ hostLoad: sample.hostLoad, ownLoad: sample.ownLoad, cpuCount: CPU_COUNT });
      peakLoadPerCore = Math.max(peakLoadPerCore, load.hostPerCore);
      peakForeignLoadPerCore = Math.max(peakForeignLoadPerCore, load.foreignPerCore);
      ownProcessesSeen = Math.max(ownProcessesSeen, sample.ownProcesses);

      // The ceiling is checked first and ignores attribution: it is the one stop
      // that exists so a gate's own runaway tree cannot take the host down.
      if (load.hostPerCore > MONITOR.maxHostLoadPerCore) {
        overloadSince ??= Date.now();
        if (Date.now() - overloadSince >= MONITOR.overloadSeconds * 1000) {
          stopOverloaded('host-ceiling',
            `     [code-quality] ${check.id}: host load ${load.hostPerCore.toFixed(2)} per core ` +
            `(the gate's own tree is ${load.ownPerCore.toFixed(2)} of it) stayed above the ${MONITOR.maxHostLoadPerCore} ` +
            `host-survival ceiling for ${MONITOR.overloadSeconds}s; stopping it as overloaded.`);
        }
        return;
      }

      // Everything below this line is another client of the host: this gate's own
      // process tree has already been discounted.
      if (load.foreignPerCore <= MONITOR.maxLoadPerCore) { overloadSince = null; return; }
      overloadSince ??= Date.now();
      if (Date.now() - overloadSince >= MONITOR.overloadSeconds * 1000) {
        stopOverloaded('foreign-load',
          `     [code-quality] ${check.id}: host load ${load.hostPerCore.toFixed(2)} per core, ` +
          `${load.foreignPerCore.toFixed(2)} of it beyond this gate's own process tree` +
          `${sample.measured ? ` (${sample.ownProcesses} process(es), ${load.ownLoad} runnable)` : ' (own tree not measurable)'}, ` +
          `stayed above ${MONITOR.maxLoadPerCore} for ${MONITOR.overloadSeconds}s; stopping it as overloaded.`);
      }
    }, MONITOR.sampleSeconds * 1000);
    sampler.unref();
    const clearMonitor = () => { clearTimeout(timer); clearTimeout(stallTimer); clearInterval(sampler); };

    child.stdout.on('data', (d) => { output += d.toString(); armStall(); });
    child.stderr.on('data', (d) => { output += d.toString(); armStall(); });

    child.on('error', (err) => {
      clearMonitor();
      currentChild = null;
      resolve({
        id: check.id, ok: false, spawnError: err.message, durationMs: Date.now() - started,
        findings: [], raw: '', timedOut: false
      });
    });

    child.on('close', (code) => {
      clearMonitor();
      currentChild = null;
      const findings = parseOutput(output, check.parser, check.id);
      if (code !== 0 && findings.length === 0 && !stopped()) {
        // The tool failed but printed nothing the parser recognizes. Surface it
        // as a finding so the report names it; `opaque` keeps exit code 2.
        findings.push({
          file: path.relative(REPO_ROOT, CONFIG_PATH), line: 1, col: 1,
          code: `${check.id.toUpperCase()}-FAIL`, check: check.id, severity: 'error', opaque: true,
          message: `${check.id} exited ${code} with no parsed findings. Inspect: node ${path.relative(process.cwd(), path.join(__dirname, 'report.mjs'))} raw ${check.id}`,
          snippet: output.trim().split('\n').filter(Boolean).slice(-3).join(' ').slice(0, 160)
        });
      }
      resolve({
        id: check.id,
        ok: code === 0 && !stopped(),
        exitCode: code,
        timedOut,
        stalled,
        overloaded,
        // Why the monitor stopped it: load belonging to anything other than this
        // gate ("foreign-load"), or this gate's own tree taking the host down
        // ("host-ceiling"). null when the gate was not stopped for load.
        overloadCause,
        peakLoadPerCore: Math.round(peakLoadPerCore * 100) / 100,
        peakForeignLoadPerCore: Math.round(peakForeignLoadPerCore * 100) / 100,
        ownProcesses: ownProcessesSeen,
        durationMs: Date.now() - started,
        findings,
        raw: output.slice(-200_000)
      });
    });
  });
}

// ─── Main ─────────────────────────────────────────────────────────────────────

async function isSanctionedHost(expected, hostname) {
  if (typeof expected !== 'string') return false;
  const hostLabel = value => value.trim().toLowerCase().replace(/\.$/, '');
  const target = hostLabel(expected);
  const local = hostLabel(hostname);
  if (target === local || target === local.replace(/\.local$/, '')) return true;

  try {
    const runtime = pathToFileURL(path.join(hostRoot(), 'src/core/plugin-runtime.mjs'));
    const { loadPluginModule } = await import(runtime.href);
    const mesh = await loadPluginModule('mesh', 'mesh', { projectRoot: REPO_ROOT });
    if (!mesh.getMeshSelf()) return false;
    const node = await mesh.resolveMeshNode(expected);
    return node?.self === true && !node.vault_only;
  } catch {
    return false;
  }
}

async function main() {
  if (!TIER) fail(`Invalid --tier ${requestedTier ?? '(missing)'} (expected: fast | full)`, 2);

  const checks = config.checks.filter(check => ONLY
    ? check.id === ONLY
    : TIER === 'full' || checkTier(check) === 'fast');

  if (checks.length === 0) {
    fail(ONLY ? `No check matches --only ${ONLY}` : `No checks at tier "${TIER}" or below.`);
  }

  const host = os.hostname();
  const sanctionedHost = process.env.TR_CODE_QUALITY_NODE || config.remoteNode;
  const includesFullTier = TIER === 'full' || checks.some(check => checkTier(check) === 'full');
  if (includesFullTier && sanctionedHost && !await isSanctionedHost(sanctionedHost, host)) {
    fail(`Full gates require the configured test host ${sanctionedHost}. Current host: ${host}.`, 2);
  }

  const skippedChecks = config.checks.filter(check => !checks.includes(check))
    .map(check => ({ id: check.id, tier: checkTier(check) }));
  if (skippedChecks.length && !ONLY) {
    // Never let a bounded run look like full coverage.
    const names = skippedChecks.map(check => `${check.id}(${check.tier})`).join(', ');
    console.error(`ℹ  [code-quality] tier=${TIER}: skipping ${skippedChecks.length} higher-tier check(s): ${names}`);
  }

  // The machine-wide lock is for a single shared host where concurrent gates
  // would contend for the same CPU and disk. That assumption does not hold when
  // work is distributed across several machines and Cloudroom workers, so the
  // lock is opt-in: set `"globalLock": true` in the repo config only when this
  // checkout really is the one shared runner. `--no-global-lock` still forces it
  // off for a one-shot run. The per-repo lock below always applies.
  if (config.globalLock === true && !NO_GLOBAL_LOCK) {
    acquireLock(GLOBAL_LOCK_PATH, 'machine-wide');
    heldLocks.push(GLOBAL_LOCK_PATH);
  }
  acquireLock(LOCK_PATH, 'repo');
  heldLocks.push(LOCK_PATH);
  const managedLoad = await registerManagedLoad();

  const startedAt = new Date().toISOString();
  const startedMs = Date.now();
  const testedHead = gitHead();
  const cleanAtStart = cleanSource();
  console.error(` [code-quality] ${config.toolchain} — tier=${TIER}, ${checks.length} check(s) on ${host} in ${REPO_ROOT}`);

  const dependencies = await ensureGateDependencies(REPO_ROOT, { enabled: config.installDependencies !== false });
  if (dependencies.action === 'failed') {
    console.error(`      dependency readiness failed; no gate ran:\n${dependencies.error}`);
  }

  const results = [];
  for (const check of dependencies.action === 'failed' ? [] : checks) {
    const label = check.kind === 'grep-forbid'
      ? `grep-forbid (${(check.patterns || []).length} pattern(s))`
      : (check.cmd || []).join(' ');
    console.error(`   → ${check.id}: ${label}`);
    const r = await runCheck(check);
    // Mirror the exit contract:  means nothing here blocks a push. Warnings
    // are counted separately so a green gate with warnings does not read as
    // failing, and a failing gate never reads as green.
    const soft = r.findings.filter((f) => f.severity === 'warning' || f.severity === 'info').length;
    const hard = r.findings.length - soft;
    const note = r.spawnError ? `spawn failed: ${r.spawnError}`
      : r.timedOut ? 'TIMED OUT'
      : r.stalled ? 'STALLED (stopped by the monitor)'
      : r.overloaded ? 'OVERLOADED HOST (stopped by the monitor)'
      : `${hard} error(s)${soft ? `, ${soft} warning(s)` : ''}, exit ${r.exitCode}`;
    console.error(`     ${r.ok && !hard ? '' : ' '} ${note} (${(r.durationMs / 1000).toFixed(1)}s)`);
    results.push(r);
  }

  const findings = results.flatMap((r) => r.findings);
  const sources = trackedSources();
  const report = {
    schema: 3,
    runId: randomUUID(),
    toolchain: config.toolchain,
    repoRoot: REPO_ROOT,
    tier: TIER,
    host,
    // Coverage is stated explicitly so a partial run can never be mistaken
    // for a clean full run when someone reads the report later.
    ranChecks: results.map((r) => r.id),
    skippedChecks,
    startedAt,
    finishedAt: new Date().toISOString(),
    durationMs: Date.now() - startedMs,
    gitHead: testedHead,
    configDigest,
    cleanSource: cleanAtStart && testedHead === gitHead() && cleanSource(),
    sourceFileCount: sources.length,
    dependencies,
    monitor: {
      stallSeconds: MONITOR.stallSeconds,
      maxLoadPerCore: MONITOR.maxLoadPerCore,
      overloadSeconds: MONITOR.overloadSeconds,
      sampleSeconds: MONITOR.sampleSeconds,
      maxHostLoadPerCore: MONITOR.maxHostLoadPerCore,
      cpuCount: CPU_COUNT,
    },
    checks: results.map(({ raw, findings: _f, ...meta }) => meta),
    infrastructureFailure: dependencies.action === 'failed' || results.some((r) => r.spawnError || r.timedOut || r.stalled || r.overloaded),
    totalFindings: findings.length,
    findings
  };

  mkdirSync(REPORT_DIR, { recursive: true });
  const candidate = `${REPORT_JSON}.${report.runId}.tmp`;
  writeFileSync(candidate, JSON.stringify(report, null, 2));
  renameSync(candidate, REPORT_JSON);
  writeFileSync(REPORT_TXT, results.map((r) => `# ${r.id}\n${r.raw.trim()}`).join('\n\n'));

  console.error(
    ` [code-quality] ${report.totalFindings} finding(s) in ${(report.durationMs / 1000).toFixed(1)}s ` +
    `— read with: node ${path.relative(process.cwd(), path.join(__dirname, 'report.mjs'))}`
  );

  // Exit contract — meaningful enough to gate a push on:
  //   0 = every gate that ran passed cleanly
  //   1 = findings present (the normal "there is work to do" case)
  //   2 = infrastructure failure, or a gate failed in a way we could not parse
  //       (spawn error, timeout, or non-zero exit with zero findings — that
  //        last one is the dangerous case: it must never read as clean)
  //
  // A gate's verdict is the TOOL's verdict. Linters routinely exit 0 while
  // emitting warnings; turning those into a red gate would mean the gate
  // disagrees with the tool it wraps, and a gate nobody can get green stops
  // being a gate. So warnings/infos are reported but do not fail the run on
  // their own — a non-zero exit from the tool still does.
  const opaqueFailure = results.some(
    (r) => !r.ok && !r.spawnError && !r.timedOut && !r.stalled && !r.overloaded && r.findings.every((f) => f.opaque)
  );
  const toolFailed = results.some((r) => !r.ok);
  const blocking = findings.filter((f) => f.severity !== 'warning' && f.severity !== 'info');
  const exitCode = report.infrastructureFailure || opaqueFailure ? 2 : toolFailed || blocking.length ? 1 : 0;
  const receipt = {
    runId: report.runId, startedAt, finishedAt: report.finishedAt, revision: testedHead, tier: TIER, host, exitCode,
    configuration: configDigest, cleanSource: report.cleanSource,
    ran: report.checks.length, skipped: report.skippedChecks.length, blocking: blocking.length,
    failedGates: results.filter(result => !result.ok).map(result => result.id).filter(id => /^[a-z0-9][a-z0-9_.-]{0,95}$/i.test(id)),
    stoppedGates: results.filter(result => result.stalled || result.overloaded)
      .map(result => ({ id: result.id, reason: result.stalled ? 'stalled' : 'overloaded' }))
      .filter(row => /^[a-z0-9][a-z0-9_.-]{0,95}$/i.test(row.id)),
  };
  try {
    (await gateRunStore(REPORT_DIR)).append(receipt, { idempotencyKey: report.runId });
    await qualityLog('Recorded repository gate run', receipt);
  } catch {
    console.error(JSON.stringify({ subsystem: 'code-quality', level: 'warn', message: 'Gate run receipt could not be recorded', runId: report.runId }));
  }
  try { await managedLoad?.release(); }
  catch { /* The reservation also ends when this process exits. */ }
  releaseLocks();
  process.exit(exitCode);
}

/**
 * A gate run is heavy work on this host. Register it with Metaharness admission so it counts as a managed job while it
 * runs and Metaharness admits fewer agent jobs. The reservation names this process, so it ends when the run exits.
 */
async function registerManagedLoad() {
  // The Cloudroom host has already admitted this isolated worker and reserved
  // its resources. Do not load a host scheduler inside the sandbox.
  // This marker changes advisory accounting only, never locks or gate verdicts.
  if (process.env.TR_CODE_QUALITY_EXECUTION === 'cloudroom') return null;
  try {
    const runtime = pathToFileURL(path.join(hostRoot(), 'src/core/plugin-runtime.mjs'));
    const { loadPluginModule } = await import(runtime.href);
    const capacity = await loadPluginModule('meta-harness', 'capacity', { projectRoot: REPO_ROOT, activeRequired: true });
    if (typeof capacity.registerExternalLoad !== 'function') throw new Error('Metaharness has no external load registration.');
    const id = `code-quality-${path.basename(REPO_ROOT).replace(/[^a-zA-Z0-9._-]/g, '-')}-${process.pid}`.slice(0, 160);
    return await capacity.registerExternalLoad(id, { pid: process.pid });
  } catch (error) {
    if (error.message !== 'Plugin meta-harness is inactive')
      console.error(` [code-quality] Metaharness admission does not count this run: ${error.message}`);
    return null;
  }
}

function cleanSource() {
  try {
    return execFileSync('git', ['status', '--porcelain=v1', '--untracked-files=all'],
      { cwd: REPO_ROOT, encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] }).trim() === '';
  } catch { return false; }
}

main().catch((err) => {
  console.error(` [code-quality] ${err.stack || err.message}`);
  shutdown(1);
});
