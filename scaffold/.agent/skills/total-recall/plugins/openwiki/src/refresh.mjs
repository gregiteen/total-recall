/**
 * Fleet OpenWiki refresh.
 *
 * The generated `openwiki/` pages are a per-repository projection: they are
 * written into <repo>/openwiki/ and describe that repository's code. They rot
 * silently, because nothing in the repository is obliged to regenerate them —
 * repositories have carried pages three months and 78-149 commits out of date
 * while still looking authoritative.
 *
 * The driver belongs here rather than in every repository: the plugin is one of
 * the bundled defaults served from the shared brain, so one implementation
 * covers every registered project and every mesh node that resolves it. No host
 * runtime is required — this reads the project registry and measures each
 * wiki against its repository. Pages are written by Metaharness jobs
 * (src/jobs.mjs); this module holds no model, provider or credential.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { loadOpenWikiConfig } from './config.mjs';

/** Registry written by the core when a project is registered. */
const RETENTION_NOTE = 'pages are a projection, not canonical memory';
const DEFAULT_LOCK_MS = 6 * 60 * 60 * 1000;

// Read-only probes only (rev-parse, log, rev-list). They run plain git: each
// `total-recall git` call starts the whole CLI (~1 s), and a due check issues
// several of them per repository, which pushed the nightly run past its timeout.
// Writes stay on `total-recall git` in src/jobs.mjs.
const gitRun = (_command, args, options) => spawnSync('git', args, options);

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

/**
 * Paths outside every wiki. Total Recall rewrites them in every repository on each
 * release (version pins in lockfiles, compiled agent instructions, copied skills), so
 * counting them as changes paid a model to re-check pages after every release.
 * `.openwikiignore` syntax: a leading "/" anchors at the repository root, a trailing
 * "/" names a directory, a bare name matches at any depth.
 */
export const DEFAULT_IGNORES = Object.freeze([
  'package-lock.json', 'npm-shrinkwrap.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lock', 'bun.lockb',
  '/CLAUDE.md', '/AGENTS.md', '/GEMINI.md', '/INSTRUCTIONS.md',
  '/.cursorrules', '/.windsurfrules', '/.clinerules',
  '/.cursor/rules/total-recall.mdc', '/.github/copilot-instructions.md', '/.agents/rules/AGENTS.md',
  '/.agent/skills/total-recall/', '/.agent/skills/ssss/', '/.claude/skills/total-recall/', '/.claude/skills/ssss/',
]);
const IGNORE_BLOCK_START = '# >>> total-recall openwiki defaults (managed; add your own rules outside this block)';
const IGNORE_BLOCK_END = '# <<< total-recall openwiki defaults';

/** Does a DEFAULT_IGNORES pattern cover this repository-relative file path? */
export function ignoreMatches(pattern, file) {
  if (pattern.startsWith('/')) {
    const body = pattern.slice(1);
    return body.endsWith('/') ? file.startsWith(body) : file === body;
  }
  return file === pattern || file.endsWith(`/${pattern}`);
}

/**
 * Repository paths the existing wiki cites as evidence (claims and page sources).
 * OpenWiki refuses a run whose evidence path is ignored ("Evidence path is excluded
 * by .openwikiignore"), so a cited path is never ignored.
 */
export function citedPaths(root) {
  const cited = new Set();
  const walk = (dir) => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.(json|md)$/.test(entry.name)) {
        let text;
        try { text = fs.readFileSync(full, 'utf8'); } catch { continue; }
        for (const match of text.matchAll(/repo:\/\/([^\s"'#)\]]+)/g)) cited.add(match[1].replace(/^\/+/, ''));
      }
    }
  };
  walk(path.join(root, 'openwiki'));
  return cited;
}

/** The default ignores that apply to this repository: every one no wiki evidence cites. */
export function effectiveIgnores(root, cited = citedPaths(root)) {
  return DEFAULT_IGNORES.filter((pattern) => ![...cited].some((file) => ignoreMatches(pattern, file)));
}

/** Git pathspecs that leave the ignored paths out of a commit count. */
export function ignorePathspecs(patterns) {
  return patterns.map((pattern) => (pattern.startsWith('/')
    ? `:(exclude)${pattern.slice(1).replace(/\/$/, '')}`
    : `:(exclude,glob)**/${pattern}`));
}

/**
 * Keep the managed default block in the repository's `.openwikiignore`, leaving
 * every other line as the owner wrote it. Writes only when the block changes.
 */
export function ensureDefaultIgnores(root, patterns = effectiveIgnores(root)) {
  const file = path.join(root, '.openwikiignore');
  const current = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  const start = current.indexOf(IGNORE_BLOCK_START);
  const end = current.indexOf(IGNORE_BLOCK_END);
  const outside = start >= 0 && end > start ? current.slice(0, start) + current.slice(end + IGNORE_BLOCK_END.length) : current;
  const block = [
    IGNORE_BLOCK_START,
    '# Rewritten in every repository by each Total Recall release: lockfiles, compiled agent',
    '# instructions and copied skills. A path the existing wiki cites is left out of this list.',
    ...patterns,
    IGNORE_BLOCK_END,
  ].join('\n');
  const rest = outside.replace(/^\n+|\n+$/g, '');
  const next = `${rest ? `${rest}\n\n` : ''}${block}\n`;
  if (next === current) return { file, written: false, patterns };
  fs.writeFileSync(file, next);
  return { file, written: true, patterns };
}

const VERSION_LINE = /^[+-]\s*"([^"]+)"\s*:\s*"([^"]*)"\s*,?\s*$/;
const VERSION_SPEC = /^(?:npm:(?:@[^/\s]+\/)?[^@\s]+@)?[~^<>=\s]*v?\d+(?:\.\d+)*(?:[-+][\w.-]+)?$/;

/**
 * How many commits in `git log -p -U0 --format=%x1eCOMMIT %H` output changed
 * nothing but version strings in package.json files. A Total Recall release pins
 * its new version into every repository this way; that is not a change to the code
 * the wiki documents. Any other edit to package.json (a script, a new dependency)
 * still counts.
 */
export function versionOnlyCommits(logPatch) {
  let total = 0;
  for (const chunk of logPatch.split('\x1eCOMMIT ').slice(1)) {
    const files = [...chunk.matchAll(/^diff --git a\/(\S+) b\/(\S+)$/gm)].map((m) => m[2]);
    if (!files.length || files.some((file) => path.posix.basename(file) !== 'package.json')) continue;
    const changed = chunk.split('\n').filter((line) => /^[+-]/.test(line) && !/^(\+\+\+|---) /.test(line));
    const removed = [], added = [];
    let versionsOnly = changed.length > 0;
    for (const line of changed) {
      const match = VERSION_LINE.exec(line);
      if (!match || !VERSION_SPEC.test(match[2].trim())) { versionsOnly = false; break; }
      (line[0] === '-' ? removed : added).push(match[1]);
    }
    if (versionsOnly && removed.sort().join('\n') === added.sort().join('\n')) total += 1;
  }
  return total;
}

/** An unfinished init must resume as init, even after it has written pages. */
export function generationMode(root) {
  const state = readJson(path.join(root, 'openwiki', '.run.json'));
  if (state?.mode === 'init' && state.phase && !['complete', 'idle'].includes(state.phase)) return 'init';
  return hasWiki(root) ? 'update' : 'init';
}

export function registryPath(home = os.homedir()) {
  return path.join(home, '.agent', 'skills', 'total-recall', 'config', 'project-registry.json');
}

/**
 * Read the registered projects. The registry is the same source the updater
 * uses to reach every consumer, so fleet scope is defined in exactly one place.
 */
export function readProjects({ registry = registryPath(), exclude = null } = {}) {
  let raw;
  try {
    raw = fs.readFileSync(registry, 'utf8');
  } catch {
    throw new Error(`Project registry not readable: ${registry}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`Project registry is not valid JSON: ${registry}`);
  }
  if (!Array.isArray(parsed)) throw new Error('Project registry must be an array');
  const projects = [];
  for (const entry of parsed) {
    if (!entry || typeof entry !== 'object') continue;
    const root = entry.path;
    if (typeof root !== 'string' || !path.isAbsolute(root)) continue;
    projects.push({ name: String(entry.name || path.basename(root)), root });
  }
  // One project per root: the registry has historically held duplicates.
  const seen = new Set();
  const excluded = new Set((exclude ?? loadOpenWikiConfig().exclude ?? []).map((root) => path.resolve(root)));
  return projects.filter((p) => {
    const key = path.resolve(p.root);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }).map((p) => ({ ...p, excluded: excluded.has(path.resolve(p.root)) }));
}

export const EXCLUDED = "excluded from OpenWiki (total-recall openwiki exclude --remove <name> to include it)";
export const NO_WIKI = "no finished wiki; the nightly refresh only updates existing wikis. Create one with: total-recall openwiki generate --repo <name>";

/** Does this project carry generated Markdown pages? */
export function hasWiki(root) {
  const dir = path.join(root, 'openwiki');
  const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) return false;
  return fs.readdirSync(dir).some((name) => name.endsWith('.md'));
}

/**
 * How far behind is one project? Commits touching anything outside openwiki/
 * since the recorded generation, which is the same measure the per-repo driver
 * used. Uncommitted work is not counted, so an open edit does not read as drift.
 */
export function isGitRepo(root, { git = gitRun } = {}) {
  if (fs.existsSync(path.join(root, '.git'))) return true;
  const res = git('git', ['-C', root, 'rev-parse', '--is-inside-work-tree'], { encoding: 'utf8' });
  if (res.error || res.status !== 0 || String(res.stdout).trim() !== 'true') return false;
  const top = git('git', ['-C', root, 'rev-parse', '--show-toplevel'], { encoding: 'utf8' });
  if (top.error || top.status !== 0) return false;
  return fs.realpathSync(root) === fs.realpathSync(String(top.stdout).trim());
}

export function staleness(root, { git = gitRun } = {}) {
  if (!isGitRepo(root, { git })) {
    return { root, head: '', generationCommit: null, generationTime: null, generatedAt: null, generatedStatus: null, files: null, lastCodeChange: null, commitsSince: 0, stale: false };
  }
  const marker = path.join(root, 'openwiki', '.last-update.json');
  let head = '';
  const headRun = git('git', ['-C', root, 'rev-parse', 'HEAD'], { encoding: 'utf8' });
  if (!headRun.error && headRun.status === 0) head = String(headRun.stdout || '').trim();

  let generatedAt = null;
  let generatedStatus = null;
  try {
    const parsed = JSON.parse(fs.readFileSync(marker, 'utf8'));
    generatedAt = typeof parsed.updatedAt === 'string' ? parsed.updatedAt : null;
    generatedStatus = typeof parsed.status === 'string' ? parsed.status : null;
  } catch { /* no marker: never generated, or unreadable */ }
  const receipt = readJson(path.join(root, 'openwiki', '.generation.json'));
  const validReceipt = typeof receipt?.commit === 'string' && /^[a-f0-9]{7,64}$/i.test(receipt.commit)
    && typeof receipt.completedAt === 'string' && Number.isFinite(Date.parse(receipt.completedAt));
  const generationCommit = validReceipt ? receipt.commit : null;
  const generationTime = validReceipt ? receipt.completedAt : null;

  // The page contents, so a refresh can be judged on what it actually rewrote.
  // openwiki writes its marker when generation begins, so the marker alone
  // cannot tell a completed refresh from one killed moments later.
  let files = null;
  try {
    const dir = path.join(root, 'openwiki');
    files = {};
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.md')) continue;
      files[entry.name] = fs.readFileSync(path.join(dir, entry.name), 'utf8');
    }
  } catch { files = null; }

  // A commit that touches only the ignored paths (a release's version pins and
  // compiled instructions) is not a change to document.
  const scope = ['--', '.', ':!openwiki', ...ignorePathspecs(effectiveIgnores(root))];
  const log = git('git', ['-C', root, 'log', '-1', '--format=%cI', ...scope], { encoding: 'utf8' });
  const lastCodeChange = !log.error && log.status === 0 ? String(log.stdout || '').trim() || null : null;

  let commitsSince = null;
  if (generationCommit || generatedAt) {
    const range = generationCommit ? [`${generationCommit}..HEAD`] : [`--since=${generatedAt}`, 'HEAD'];
    const count = git('git', ['-C', root, 'rev-list', '--count', ...range, ...scope], { encoding: 'utf8' });
    const value = String(count.stdout || '').trim();
    if (!count.error && count.status === 0 && /^\d+$/.test(value)) commitsSince = Number(value);
    if (commitsSince > 0) {
      const patches = git('git', ['-C', root, 'log', '-p', '-U0', '--no-color', '--no-ext-diff', '--format=%x1eCOMMIT %H', ...range, ...scope], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
      if (!patches.error && patches.status === 0) commitsSince = Math.max(0, commitsSince - versionOnlyCommits(String(patches.stdout || '')));
    }
  }
  const incomplete = generatedStatus === 'interrupted' || stillGenerating(root);
  const stale = incomplete || generatedAt === null || commitsSince === null || commitsSince > 0;
  return { root, head, generationCommit, generationTime, generatedAt, generatedStatus, files, lastCodeChange, commitsSince, stale, mode: generationMode(root) };
}

/** Is a generation run still in progress, per its own run state? */
export function stillGenerating(root) {
  try {
    const run = JSON.parse(fs.readFileSync(path.join(root, 'openwiki', '.run.json'), 'utf8'));
    return typeof run.phase === 'string' && run.phase !== 'complete' && run.phase !== 'idle';
  } catch {
    return false;
  }
}

/**
 * Start time (ms) of the latest generation attempt, or NaN when none is recorded.
 * `.refresh-started.json` is written when a job starts and `.refresh-attempt.json`
 * when it is collected; `.last-update.json` when its pages are accepted.
 */
export function lastAttemptStart(root, generatedAt = null) {
  // A job Metaharness refused before launch is not an attempt.
  const started = readJson(path.join(root, 'openwiki', '.refresh-started.json'));
  const attempt = readJson(path.join(root, 'openwiki', '.refresh-attempt.json'));
  const times = [
    started?.notStarted ? null : started?.startedAt,
    attempt?.action === 'not-started' ? null : attempt?.startedAt,
    generatedAt,
  ].map((value) => (typeof value === 'string' ? Date.parse(value) : NaN)).filter(Number.isFinite);
  return times.length ? Math.max(...times) : NaN;
}

/**
 * Is a refresh due for this project under the configured interval?
 *
 * Every attempt, including a retry of an interrupted or failed one, waits the
 * full interval after the previous attempt began. Retrying an interrupted run
 * on every scheduler slot spent about $10 a day on 2026-11-12/13: the task
 * runner killed the same generations every 30 minutes and they never finished.
 */
export function isDue(project, { lockMs = DEFAULT_LOCK_MS, now = Date.now(), git = gitRun, force = false } = {}) {
  if (project.excluded) return { due: false, excluded: true, reason: EXCLUDED };
  if (!isGitRepo(project.root, { git })) {
    return { due: false, skipped: true, reason: 'not a git repository' };
  }
  const job = readJson(path.join(project.root, 'openwiki', '.refresh-started.json'));
  if (job?.job && !job.collectedAt) return { due: false, running: true, job: job.job, reason: `job ${job.job} started ${job.startedAt} is not collected yet` };
  const state = staleness(project.root, { git });
  // Creating a wiki is the most expensive run there is, and a registered
  // repository may be someone else's code. Only an explicit `openwiki generate`
  // creates one or finishes an interrupted creation; refresh, --force included,
  // only updates finished wikis.
  if (generationMode(project.root) === 'init') {
    return { due: false, uninitialized: true, ...state, reason: NO_WIKI };
  }
  if (force) return { due: true, uninitialized: false, ...state };
  const last = lastAttemptStart(project.root, state.generatedAt);
  const retryAt = Number.isFinite(last) && now - last < lockMs ? new Date(last + lockMs).toISOString() : null;
  if (!state.stale) return { due: false, ...state };
  const incomplete = state.generatedStatus === 'interrupted' || stillGenerating(project.root);
  if (retryAt) {
    return incomplete
      ? { due: false, held: true, reason: `incomplete generation attempted recently; resumes after ${retryAt}`, ...state }
      : { due: false, reason: 'refreshed recently', ...state };
  }
  if (incomplete) return { due: true, reason: 'resume incomplete generation', ...state };
  return { due: true, ...state };
}

export function describeRetention() {
  return `OpenWiki ${RETENTION_NOTE}; refresh rewrites openwiki/ only and never vault content.`;
}
