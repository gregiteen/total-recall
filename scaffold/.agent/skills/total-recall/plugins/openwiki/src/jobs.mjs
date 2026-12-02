/**
 * Wiki generation as Metaharness jobs.
 *
 * A wiki update takes longer than the 10 minutes a scheduled plugin task may run,
 * and OpenWiki owns neither a model nor a credential: the model comes from the
 * ai-models profile `openwiki/wiki`, and the work runs as a background
 * `meta-harness dispatch` on the harness's included usage. The scheduled run only
 * starts jobs and, on a later run, collects their results.
 *
 * A write job commits on its own branch. Its result reaches the checkout only
 * after it passes the checks in `collectJob`, and only as working-tree changes
 * under openwiki/, so the repository owner commits the pages with their work.
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { effectiveIgnores, ensureDefaultIgnores, hasWiki, isGitRepo, staleness } from './refresh.mjs';

export const PROFILE = Object.freeze({ app: 'openwiki', use: 'wiki' });
export const DEFAULT_JOB_TIMEOUT_MS = 30 * 60 * 1000;
export const UPDATE_JOB_MAX_TOKENS = 3_000_000;
const HARNESS_FOR_PROVIDER = Object.freeze({ openai: 'codex', anthropic: 'claude' });
/** Files the plugin itself writes in openwiki/. A job never needs to change them, and the checks ignore them. */
export const MARKER_FILES = Object.freeze(['.last-update.json', '.generation.json', '.refresh-started.json', '.refresh-attempt.json', '.run.json']);
export const NO_PROFILE = `No ai-models profile ${PROFILE.app}/${PROFILE.use}. Set one: total-recall ai-models profile set --app ${PROFILE.app} --use ${PROFILE.use} --provider <openai|anthropic> --model <model> --verify`;

const tr = (args, options = {}) => spawnSync('total-recall', args, { encoding: 'utf8', timeout: 120_000, ...options });
const gitRun = (_command, args, options) => spawnSync('total-recall', ['git', ...args], options);

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

function writeMarker(root, name, value) {
  const dir = path.join(root, 'openwiki');
  fs.mkdirSync(dir, { recursive: true });
  const target = path.join(dir, name);
  const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
    fs.renameSync(tmp, target);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

function parseJson(text) {
  try { return JSON.parse(String(text || '').trim()); } catch { return null; }
}

/**
 * The harness and model for wiki jobs: the profile's primary target, then each
 * fallback, taking the first one `ai-models validate` accepts for its harness.
 */
export function resolveRunner({ run = tr } = {}) {
  const got = run(['ai-models', 'profile', 'get', '--app', PROFILE.app, '--use', PROFILE.use, '--json']);
  const body = parseJson(got.stdout);
  if (!body?.ok || !body.profile?.primary) {
    if (body?.error?.code === 'not_found' || /not.?found/i.test(String(body?.error?.message || got.stderr || ''))) throw new Error(NO_PROFILE);
    throw new Error(`Could not read the ai-models profile ${PROFILE.app}/${PROFILE.use}: ${body?.error?.message || String(got.stderr || got.error?.message || `exit ${got.status}`).trim()}`);
  }
  const refused = [];
  for (const target of [body.profile.primary, ...(body.profile.fallbacks || [])]) {
    const agent = HARNESS_FOR_PROVIDER[target.provider];
    if (!agent || !target.model) { refused.push(`${target.provider}:${target.model || '?'} has no coding harness`); continue; }
    const check = run(['ai-models', 'validate', '--harness', agent, '--model', target.model, '--json']);
    const verdict = parseJson(check.stdout);
    if (check.status === 0 && verdict?.ok === true) return { agent, model: target.model, provider: target.provider };
    refused.push(`${agent} ${target.model}: ${verdict?.reason || `validate exit ${check.status}`}`);
  }
  throw new Error(`No usable target in ai-models profile ${PROFILE.app}/${PROFILE.use}: ${refused.join('; ')}`);
}

/** The instructions a wiki job receives. Kept to what the checks in collectJob enforce, plus the page conventions. */
export function buildJobPrompt({ name, root, mode, generationCommit = null, head = '', ignores = [] }) {
  const scope = mode === 'init'
    ? [
      `Create the OpenWiki documentation for the repository "${name}" in openwiki/.`,
      'Read the source and tests first. Write openwiki/quickstart.md (what the project is, how to run it, a map of the other pages) and openwiki/index.md (links to every page), then one page per major area: architecture, each subsystem, data and storage, interfaces (CLI, API, UI), configuration, testing and operations. Use subdirectories with their own index.md when an area needs several pages.',
    ]
    : [
      `Update the OpenWiki documentation of the repository "${name}" in openwiki/ so it matches the code at HEAD${head ? ` (${head})` : ''}.`,
      generationCommit
        ? `The pages were last generated at commit ${generationCommit}. Start from \`git log --stat ${generationCommit}..HEAD\` and \`git diff ${generationCommit}..HEAD\`, then read the source each changed area depends on.`
        : 'No generation commit is recorded. Compare every page with the current source.',
      'Correct every statement the code no longer supports, document new behavior, and add a page under the existing structure when an area has none. Do not delete or rename existing pages; when a page\'s subject is gone, say so on that page.',
    ];
  return [
    ...scope,
    '',
    'Rules for every page:',
    '- Write only under openwiki/. Do not change any other file, and do not edit the dot files in openwiki/ (the plugin maintains them).',
    '- Every page starts with YAML front matter containing at least `title` and `description` (one sentence), plus `type` (overview, architecture, guide, reference or concept) and `tags`.',
    '- State only what the source shows. Cite the files you used as relative Markdown links or `path:line` references. Prefer exact command names, flags, file paths and defaults over general description.',
    '- Keep links between pages relative and working; every page must be reachable from quickstart.md or an index.md.',
    ignores.length ? `- These paths are not documentation subjects: ${ignores.join(', ')}.` : '',
    '- Do not commit; Metaharness commits your changes.',
    '',
    `Repository: ${root}`,
    'Finish with a short summary of the pages you created and updated.',
  ].filter((line) => line !== '').join('\n');
}

/** Start one background wiki job and record it in openwiki/.refresh-started.json. */
export function startJob(project, { mode, runner, timeoutMs = DEFAULT_JOB_TIMEOUT_MS, run = tr, git = gitRun, clock = Date.now } = {}) {
  if (!isGitRepo(project.root, { git })) return { ...project, action: 'skipped', reason: 'not a git repository' };
  const before = staleness(project.root, { git });
  if (!before.head) return { ...project, action: 'failed', reason: 'Cannot start a wiki job without a source commit' };
  const jobMode = mode || (hasWiki(project.root) ? 'update' : 'init');
  ensureDefaultIgnores(project.root);
  const prompt = buildJobPrompt({ name: project.name, root: project.root, mode: jobMode, generationCommit: before.generationCommit, head: before.head, ignores: effectiveIgnores(project.root) });
  const request = { agent: runner.agent, model: runner.model, cwd: project.root, prompt, permissions: { read: true, write: true },
    timeoutMs, questionTimeoutMs: 60_000, name: `openwiki ${jobMode} ${project.name}`,
    ...(jobMode === 'update' ? { maxTokens: UPDATE_JOB_MAX_TOKENS } : {}) };
  const startedAt = new Date(clock()).toISOString();
  const launched = run(['meta-harness', 'dispatch', '--stdin', '--background', '--json'], { input: JSON.stringify(request) });
  const body = parseJson(launched.stdout);
  if (launched.status !== 0 || !body?.ok || !body.job) {
    const reason = body?.error || String(launched.stderr || launched.error?.message || `exit ${launched.status}`).trim();
    return { ...project, action: 'failed', reason: `Metaharness did not start the job: ${reason}`, mode: jobMode };
  }
  const record = { startedAt, sourceCommit: before.head, mode: jobMode, job: body.job, log: body.log, agent: runner.agent, model: runner.model };
  writeMarker(project.root, '.refresh-started.json', record);
  return { ...project, action: 'dispatched', mode: jobMode, job: body.job, log: body.log, agent: runner.agent, model: runner.model };
}

/** The recorded job of a project that has not been collected yet, or null. */
export function pendingJob(root) {
  const record = readJson(path.join(root, 'openwiki', '.refresh-started.json'));
  return record?.job && !record.collectedAt ? record : null;
}

/** running | finished (with the final result) | lost (no result and no live process). */
export function jobState(record, { exists = fs.existsSync, read = (file) => fs.readFileSync(file, 'utf8'), alive = processAlive } = {}) {
  let text = '';
  try { text = read(record.log); } catch { return { state: 'lost', reason: `job log ${record.log} is missing` }; }
  const lines = text.split('\n').map((line) => line.trim()).filter(Boolean);
  for (let index = lines.length - 1; index > 0; index -= 1) {
    const line = parseJson(lines[index]);
    if (line && typeof line.ok === 'boolean') return { state: 'finished', result: line };
  }
  const pidFile = record.log.replace(/\.log$/, '.pid');
  const pid = exists(pidFile) ? Number(read(pidFile).trim()) : Number(parseJson(lines[0])?.pid);
  return Number.isInteger(pid) && pid > 0 && alive(pid) ? { state: 'running' } : { state: 'lost', reason: 'the job stopped without a result' };
}

function processAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; }
}

/**
 * How many update jobs the Metaharness circuit breaker leaves room for this hour.
 * Returns null when the breaker cannot be read; dispatch's own admission then decides.
 */
export function breakerHeadroom({ run = tr, perJobTokens = UPDATE_JOB_MAX_TOKENS } = {}) {
  const checked = run(['meta-harness', 'alerts', 'check', '--dry-run', '--json']);
  const breaker = parseJson(checked.stdout)?.breaker;
  if (checked.status !== 0 || !breaker) return null;
  if (breaker.tripped) return { tripped: true, slots: 0, reason: `Metaharness circuit breaker is open: ${(breaker.reasons || []).join('; ') || 'tripped'}` };
  const limit = Number(breaker.limits?.maxHourlyTokenBurn), used = Number(breaker.metrics?.tokens1h);
  if (!Number.isFinite(limit) || !Number.isFinite(used)) return { tripped: false, slots: Infinity, reason: null };
  const slots = Math.max(0, Math.floor((limit - used) / perJobTokens));
  return { tripped: false, slots, reason: slots ? null : `Metaharness token budget: ${used} of ${limit} background tokens used this hour; a wiki job may use ${perJobTokens}` };
}

/** Does a page start with front matter that has a title and a description? */
export function hasFrontMatter(text) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(String(text || ''));
  return Boolean(match && /^title:\s*\S/m.test(match[1]) && /^description:\s*\S/m.test(match[1]));
}

function gitOut(git, root, args) {
  const result = git('git', ['-C', root, ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (result.error || result.status !== 0) throw new Error(`git ${args[0]} failed: ${String(result.stderr || result.error?.message || '').trim().slice(0, 300)}`);
  return String(result.stdout || '');
}

/**
 * Check a finished job's commit against the rules, and bring the accepted pages
 * into the working tree. Returns { ok, files } or { ok:false, reason }.
 */
export function acceptJobCommit(root, { commit, base, mode, git = gitRun }) {
  const changes = gitOut(git, root, ['diff', '--name-status', '--no-renames', `${base}..${commit}`]).split('\n').filter(Boolean)
    .map((line) => { const [status, file] = line.split('\t'); return { status, file }; });
  if (!changes.length) return { ok: false, reason: 'the job changed no file' };
  const outside = changes.filter(({ file }) => !file.startsWith('openwiki/'));
  if (outside.length) return { ok: false, reason: `the job changed files outside openwiki/: ${outside.slice(0, 5).map((c) => c.file).join(', ')}` };
  const relevant = changes.filter(({ file }) => !MARKER_FILES.includes(file.slice('openwiki/'.length)));
  const deletedPages = relevant.filter(({ status, file }) => status === 'D' && file.endsWith('.md'));
  if (mode === 'update' && deletedPages.length) return { ok: false, reason: `the job deleted pages: ${deletedPages.slice(0, 5).map((c) => c.file).join(', ')}` };
  const pages = relevant.filter(({ status, file }) => status !== 'D' && file.endsWith('.md'));
  if (!pages.length) return { ok: false, reason: 'the job changed no page' };
  const bad = pages.filter(({ file }) => !hasFrontMatter(gitOut(git, root, ['show', `${commit}:${file}`])));
  if (bad.length) return { ok: false, reason: `pages without title and description front matter: ${bad.slice(0, 5).map((c) => c.file).join(', ')}` };
  if (mode === 'init' && !pages.some(({ file }) => file === 'openwiki/quickstart.md') && !fs.existsSync(path.join(root, 'openwiki', 'quickstart.md'))) {
    return { ok: false, reason: 'a new wiki needs openwiki/quickstart.md' };
  }
  const files = relevant.map(({ file }) => file);
  const dirty = gitOut(git, root, ['status', '--porcelain', '--', ...files]).split('\n').filter(Boolean);
  if (dirty.length) return { ok: false, keep: true, reason: `the checkout has uncommitted edits to ${dirty.length} of the job's pages; commit them, then refresh again` };
  gitOut(git, root, ['restore', `--source=${commit}`, '--worktree', '--', ...files]);
  return { ok: true, files };
}

/** Commit the given openwiki/ paths plus the plugin markers, and only those. Returns the new commit, or null when nothing changed. */
export function commitWiki(root, files, message, { git = gitRun } = {}) {
  const markers = MARKER_FILES.map((name) => `openwiki/${name}`).filter((file) => {
    if (fs.existsSync(path.join(root, file))) return true;
    return git('git', ['-C', root, 'ls-files', '--error-unmatch', '--', file], { encoding: 'utf8' }).status === 0;
  });
  const paths = [...new Set([...files, ...markers])];
  gitOut(git, root, ['add', '-A', '--', ...paths]);
  if (!gitOut(git, root, ['diff', '--cached', '--name-only', '--', ...paths]).trim()) return null;
  gitOut(git, root, ['commit', '-q', '-m', message, '--only', '--', ...paths]);
  return gitOut(git, root, ['rev-parse', 'HEAD']).trim();
}

/**
 * Collect a project's finished job: accept its pages and write the markers, or
 * record why it failed. A job still running is left alone.
 */
export function collectJob(project, { run = tr, git = gitRun, clock = Date.now, state = jobState } = {}) {
  const record = pendingJob(project.root);
  if (!record) return null;
  const status = state(record);
  if (status.state === 'running') return { ...project, action: 'running', job: record.job, mode: record.mode, reason: `job ${record.job} running since ${record.startedAt}` };
  const completedAt = new Date(clock()).toISOString();
  const result = status.result || {};
  let action, reason = null, files = [];
  if (status.state === 'lost') {
    action = 'failed'; reason = status.reason;
  } else if (!result.ok && result.launchPrevented) {
    // Metaharness refused before any agent ran (circuit breaker, quota). That is not an
    // attempt: it must not hold the wiki for the retry interval.
    action = 'not-started';
    reason = `job ${record.job} not started${result.failureKind ? ` (${result.failureKind})` : ''}: ${String(result.error || 'refused at launch').slice(0, 300)}`;
    if (result.queued && result.queueId) run(['meta-harness', 'usage-cancel', String(result.queueId), '--json']);
  } else if (!result.ok) {
    action = 'failed';
    reason = `job ${record.job} failed${result.failureKind ? ` (${result.failureKind})` : ''}: ${String(result.error || result.response || 'no error reported').slice(0, 500)}`;
    // The nightly selection owns retries; a quota-queued copy would run unattended later.
    if (result.queued && result.queueId) {
      const cancelled = run(['meta-harness', 'usage-cancel', String(result.queueId), '--json']);
      reason += cancelled.status === 0 ? '; removed from the usage queue, retried on a later night' : `; could not remove queue entry ${result.queueId}`;
    }
  } else if (!result.commit) {
    // An update that finds nothing to correct is current; a creation that writes nothing failed.
    if (record.mode === 'update') action = 'refreshed';
    else { action = 'failed'; reason = `job ${record.job} finished without writing a page`; }
  } else {
    let accepted;
    try { accepted = acceptJobCommit(project.root, { commit: result.commit, base: record.sourceCommit, mode: record.mode, git }); }
    catch (error) { accepted = { ok: false, keep: true, reason: error.message }; }
    if (accepted.ok) {
      action = record.mode === 'init' ? 'initialized' : 'refreshed';
      files = accepted.files;
    } else {
      action = 'failed';
      reason = `${accepted.reason}; the job's pages stay on branch ${result.branch || result.commit}`;
    }
  }
  const attempt = { startedAt: record.startedAt, completedAt, sourceCommit: record.sourceCommit, action, mode: record.mode, job: record.job, log: record.log, agent: record.agent, model: record.model, branch: result.branch || null, commit: result.commit || null, reason, files };
  writeMarker(project.root, '.refresh-attempt.json', attempt);
  writeMarker(project.root, '.refresh-started.json', { ...record, collectedAt: completedAt, ...(action === 'not-started' ? { notStarted: true } : {}) });
  const report = { ...project, action, reason, mode: record.mode, job: record.job, files: files.length };
  if (action === 'initialized' || action === 'refreshed') {
    writeMarker(project.root, '.last-update.json', { updatedAt: completedAt, command: record.mode, gitHead: record.sourceCommit, model: record.model, status: 'complete' });
    writeMarker(project.root, '.generation.json', { commit: record.sourceCommit, completedAt });
    fs.rmSync(path.join(project.root, 'openwiki', '.run.json'), { force: true });
    if (result.branch) git('git', ['-C', project.root, 'branch', '-D', result.branch], { encoding: 'utf8' });
    report.generationCommit = record.sourceCommit;
    report.generationTime = completedAt;
    // Commit exactly the job's pages and the markers, so no checkout is left dirty
    // and nothing else in it is swept into the commit.
    try {
      report.commit = commitWiki(project.root, files, `Refresh OpenWiki pages (${record.mode}, ${record.agent} ${record.model}, job ${record.job})`, { git });
    } catch (error) {
      report.commitError = error.message;
      report.reason = `pages accepted but not committed: ${error.message}`;
    }
  } else {
    // A failed job whose branch holds nothing beyond its base leaves nothing to review.
    if (result.branch && !result.commit && !result.wip) git('git', ['-C', project.root, 'branch', '-d', result.branch], { encoding: 'utf8' });
    const prior = readJson(path.join(project.root, 'openwiki', '.generation.json'));
    if (prior?.commit) { report.generationCommit = prior.commit; report.generationTime = prior.completedAt; }
  }
  return report;
}
