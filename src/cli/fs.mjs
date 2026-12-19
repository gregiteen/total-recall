/**
 * total-recall fs — the owning CLI for reading and finding files.
 *
 * CLI-first policy blocks raw `ls`, `cat`, `head`, `tail`, `sed`, `awk` and `find`; this command is
 * what they are replaced with. It is read-only by construction: it never writes, deletes or runs
 * anything. Output is plain text by default and JSON with `--json` so a harness can parse it.
 *
 * Every form refuses paths outside the working directory unless `--allow-outside` is given, so a
 * search cannot quietly read the user's home directory or credentials.
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const USAGE = `Usage: total-recall fs <command>
  read <path> [--lines A-B] [--json]     Print a file's text (optionally a line range)
  list [dir] [--json]                    List a directory (name, type, size)
  find <pattern> [dir] [--json]          Find files whose path or name matches a glob
  grep <text> [paths...] [--json]        Search tracked files for literal text (no shell)
  help                                   This message

  Options: --limit N (default 200), --max-bytes N (default 200000), --allow-outside
  Use total-recall fs grep instead of grep/rg; it searches tracked files through Git.`;

const DEFAULT_LIMIT = 200;
const DEFAULT_MAX_BYTES = 200_000;

function parseArgs(argv) {
  const out = { command: argv[0] || 'help', rest: [], json: false, lines: null, limit: DEFAULT_LIMIT, maxBytes: DEFAULT_MAX_BYTES, allowOutside: false };
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--json') { out.json = true; continue; }
    if (a === '--allow-outside') { out.allowOutside = true; continue; }
    if (a === '--lines') { out.lines = argv[++i]; continue; }
    if (a === '--limit') { out.limit = Number(argv[++i]); continue; }
    if (a === '--max-bytes') { out.maxBytes = Number(argv[++i]); continue; }
    if (a === '--help' || a === '-h') { out.command = 'help'; continue; }
    out.rest.push(a);
  }
  if (!Number.isFinite(out.limit) || out.limit < 1) out.limit = DEFAULT_LIMIT;
  if (!Number.isFinite(out.maxBytes) || out.maxBytes < 1) out.maxBytes = DEFAULT_MAX_BYTES;
  return out;
}

/** Resolve a path and refuse anything outside the working directory (symlink-safe). */
export function safePath(target, base = process.cwd(), { allowOutside = false } = {}) {
  const resolved = path.resolve(base, target);
  let real = resolved;
  try { real = fs.realpathSync(resolved); } catch { /* missing: still check lexically */ }
  if (!allowOutside) {
    let baseReal = base;
    try { baseReal = fs.realpathSync(base); } catch { /* keep base */ }
    if (real !== baseReal && !real.startsWith(baseReal + path.sep)) {
      throw new Error(`${target} is outside the working directory (${baseReal}); pass --allow-outside to read it`);
    }
  }
  return resolved;
}

function lineRange(text, spec) {
  if (!spec) return text;
  const m = /^(\d+)(?:-(\d+))?$/.exec(String(spec).trim());
  if (!m) throw new Error('--lines expects A-B (for example 20-60)');
  const from = Number(m[1]);
  const to = m[2] ? Number(m[2]) : from;
  if (from < 1 || to < from) throw new Error('--lines expects a range with 1 <= A <= B');
  const lines = text.split('\n');
  return lines.slice(from - 1, to).map((line, i) => `${from + i}: ${line}`).join('\n');
}

export function readFile(args, { cwd = process.cwd() } = {}) {
  const target = args.rest[0];
  if (!target) throw new Error('usage: total-recall fs read <path> [--lines A-B]');
  const file = safePath(target, cwd, args);
  const stat = fs.statSync(file);
  if (stat.isDirectory()) throw new Error(`${target} is a directory; use total-recall fs list ${target}`);
  const raw = fs.readFileSync(file);
  const truncated = raw.length > args.maxBytes;
  const text = raw.subarray(0, args.maxBytes).toString('utf8');
  return { path: path.relative(cwd, file) || file, bytes: raw.length, truncated, lines: text.split('\n').length,
    ...(args.lines ? { text: lineRange(text, args.lines) } : { text }) };
}

export function listDir(args, { cwd = process.cwd() } = {}) {
  const target = args.rest[0] || '.';
  const dir = safePath(target, cwd, args);
  const stat = fs.statSync(dir);
  if (!stat.isDirectory()) throw new Error(`${target} is not a directory; use total-recall fs read ${target}`);
  const entries = fs.readdirSync(dir, { withFileTypes: true })
    .map((entry) => {
      const full = path.join(dir, entry.name);
      let size = null;
      try { size = entry.isDirectory() ? null : fs.statSync(full).size; } catch { /* broken link */ }
      return { name: entry.name, type: entry.isDirectory() ? 'dir' : entry.isSymbolicLink() ? 'link' : 'file', size };
    })
    .sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === 'dir' ? -1 : 1))
    .slice(0, args.limit);
  return { path: path.relative(cwd, dir) || '.', entries, limit: args.limit };
}

function globToRegex(pattern) {
  const escaped = String(pattern).replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
  return new RegExp(`(^|/)${escaped}$`);
}

export function findFiles(args, { cwd = process.cwd() } = {}) {
  const pattern = args.rest[0];
  if (!pattern) throw new Error('usage: total-recall fs find <pattern> [dir]');
  const base = args.rest[1] || '.';
  const root = safePath(base, cwd, args);
  const re = globToRegex(pattern);
  const matches = [];
  const walk = (dir) => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (entry.name === 'node_modules' || entry.name === '.git') continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) { walk(full); continue; }
      const rel = path.relative(cwd, full).split(path.sep).join('/');
      if (re.test(rel) || re.test(entry.name)) matches.push(rel);
      if (matches.length >= args.limit) return;
    }
  };
  walk(root);
  return { pattern, base: path.relative(cwd, root) || '.', matches: matches.slice(0, args.limit), limit: args.limit };
}

/**
 * Literal search over tracked files through Git — the same contract the gate's tracked-search
 * admission accepts. Runs `git grep` with the fixed flag set so the result is stable.
 */
export function grepTracked(args, { cwd = process.cwd(), run = null } = {}) {
  const text = args.rest[0];
  if (!text) throw new Error('usage: total-recall fs grep <text> [paths...]');
  const paths = args.rest.slice(1);
  const base = paths.length ? safePath('.', cwd, args) : cwd;
  const argv = ['-c', 'grep.fallbackToNoIndex=false', 'grep', '--no-color', '--no-textconv', '--no-recurse-submodules', '-n', '-i', '-I', '-F', '-e', text, '--', ...(paths.length ? paths : ['.'])];
  // Read-only Git owner: the same `git` the repository ships.
  const exec = run || ((bin, gitArgs, options) => spawnSync(bin, gitArgs, options));
  let result;
  try { result = exec('git', argv, { cwd: base, encoding: 'utf8', timeout: 30_000, maxBuffer: 10 * 1024 * 1024 }); }
  catch (error) { throw new Error(`git grep failed: ${error.message}`); }
  if (result.error) throw new Error(`git grep failed: ${result.error.message}`);
  const lines = String(result.stdout || '').split('\n').filter(Boolean);
  if (lines.length === 0 && result.status !== 1) {
    const detail = String(result.stderr || '').trim();
    throw new Error(`git grep exited ${result.status}${detail ? `: ${detail}` : ''}`);
  }
  return { text, paths: paths.length ? paths : ['.'], matches: lines.slice(0, 1000), truncated: lines.length > 1000, exit: result.status };
}

export default async function fsCommand(args = []) {
  const parsed = parseArgs(args);
  if (parsed.command === 'help' || args.length === 0 || parsed.command === '--help' || parsed.command === '-h') return console.log(USAGE);
  const handlers = { read: readFile, list: listDir, find: findFiles, grep: grepTracked };
  const handler = handlers[parsed.command];
  if (!handler) throw new Error(`Unknown fs command: ${parsed.command}. Run: total-recall fs help`);
  const result = handler(parsed);
  if (parsed.json) { console.log(JSON.stringify(result, null, 2)); return; }
  if (parsed.command === 'read') {
    console.log(`# ${result.path} (${result.bytes} bytes${result.truncated ? `, truncated to ${parsed.maxBytes}` : ''})`);
    console.log(result.text);
  } else if (parsed.command === 'list') {
    for (const entry of result.entries) console.log(`${entry.type === 'dir' ? 'd' : entry.type === 'link' ? 'l' : '-'} ${entry.type === 'dir' ? entry.name + '/' : entry.name}${entry.size != null ? `  ${entry.size}` : ''}`);
  } else if (parsed.command === 'find') {
    for (const match of result.matches) console.log(match);
    if (!result.matches.length) console.log(`No files match ${result.pattern}`);
  } else if (parsed.command === 'grep') {
    if (!result.matches.length) console.log(`No match for ${result.text}`);
    else for (const line of result.matches) console.log(line);
  }
}
