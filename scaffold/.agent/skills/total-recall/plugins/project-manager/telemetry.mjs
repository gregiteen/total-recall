import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const GIT_TIMEOUT_MS = 2500;

function cleanGitEnv() {
  const env = { ...process.env };
  for (const name of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR']) delete env[name];
  return env;
}

async function runGit(cwd, args) {
  try {
    const { stdout } = await execFileAsync('git', ['-C', cwd, ...args], {
      cwd,
      env: cleanGitEnv(),
      encoding: 'utf8',
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: 1024 * 1024,
    });
    return { ok: true, stdout };
  } catch (error) {
    return { ok: false, stdout: '', error: error.message };
  }
}

function readPackageMeta(repoPath) {
  const pkgPath = path.join(repoPath, 'package.json');
  const pluginPath = path.join(repoPath, 'plugin.json');
  let pkg = null;
  let plugin = null;
  try {
    if (existsSync(pkgPath)) pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
  } catch { /* ignore malformed package.json */ }
  try {
    if (existsSync(pluginPath)) plugin = JSON.parse(readFileSync(pluginPath, 'utf8'));
  } catch { /* ignore malformed plugin.json */ }
  const version = pkg?.version ?? plugin?.version ?? null;
  const packageName = pkg?.name ?? plugin?.id ?? null;
  const isPrivate = pkg ? pkg.private === true : true;
  const versionMismatch = Boolean(pkg?.version && plugin?.version && pkg.version !== plugin.version);
  return { version, packageName, isPrivate, versionMismatch, pluginVersion: plugin?.version ?? null };
}

function parsePorcelainV2(stdout) {
  let branch = null;
  let upstream = null;
  let ahead = 0;
  let behind = 0;
  let modified = 0;
  let untracked = 0;
  let unmerged = 0;
  for (const line of stdout.split(/\r?\n/)) {
    if (!line) continue;
    if (line.startsWith('# branch.head ')) branch = line.slice('# branch.head '.length).trim();
    else if (line.startsWith('# branch.upstream ')) upstream = line.slice('# branch.upstream '.length).trim();
    else if (line.startsWith('# branch.ab ')) {
      const m = line.match(/\+(\d+)\s+-(\d+)/);
      if (m) {
        ahead = Number(m[1]);
        behind = Number(m[2]);
      }
    } else if (line.startsWith('? ')) untracked++;
    else if (line.startsWith('u ')) unmerged++;
    else if (line.startsWith('1 ') || line.startsWith('2 ')) modified++;
  }
  return { branch, upstream, ahead, behind, modified, untracked, unmerged, dirty: modified > 0 || untracked > 0 || unmerged > 0 };
}

function parseWorktrees(stdout, repoPath) {
  const worktrees = [];
  let current = null;
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.trim()) {
      if (current) worktrees.push(current);
      current = null;
      continue;
    }
    if (line.startsWith('worktree ')) current = { path: line.slice('worktree '.length).trim(), branch: null, detached: false, bare: false, primary: false };
    else if (current && line.startsWith('branch ')) current.branch = line.slice('branch '.length).trim().replace(/^refs\/heads\//, '');
    else if (current && line === 'detached') current.detached = true;
    else if (current && line === 'bare') current.bare = true;
  }
  if (current) worktrees.push(current);
  const resolvedRoot = path.resolve(repoPath);
  for (const wt of worktrees) {
    wt.primary = path.resolve(wt.path) === resolvedRoot;
  }
  return worktrees;
}

function parseCommits(stdout) {
  const commits = [];
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const [sha, date, subject] = line.split('\x00');
    if (sha) commits.push({ sha, date: date || null, subject: subject || '' });
  }
  return commits;
}

function computePublishStatus({ isPrivate, version, versionMismatch, dirty, ahead, upstream, headTags, latestTag }) {
  if (versionMismatch) return { state: 'version-mismatch', label: 'Version mismatch (package vs plugin)' };
  if (isPrivate) {
    if (dirty) return { state: 'private-dirty', label: 'Private · uncommitted changes' };
    if (upstream && ahead > 0) return { state: 'private-unpushed', label: `Private · ${ahead} unpushed` };
    return { state: 'private', label: 'Private repo' };
  }
  const versionTag = version ? `v${version}` : null;
  const headMatchesVersion = Boolean(versionTag && (headTags.includes(versionTag) || headTags.includes(version)));
  if (dirty) return { state: 'dirty', label: 'Publishable · dirty tree' };
  if (upstream && ahead > 0) return { state: 'unpushed', label: `Publishable · ${ahead} unpushed` };
  if (headMatchesVersion) return { state: 'tagged', label: `Tagged ${versionTag}` };
  if (version && latestTag && latestTag !== versionTag && latestTag !== version) {
    return { state: 'unreleased', label: `v${version} (last tag ${latestTag})` };
  }
  return { state: 'publishable', label: version ? `Publishable v${version}` : 'Publishable' };
}

export async function collectRepoTelemetry(repoPath) {
  const pkg = readPackageMeta(repoPath);
  const isGit = existsSync(path.join(repoPath, '.git'));
  if (!isGit) {
    return {
      isGit: false,
      version: pkg.version,
      packageName: pkg.packageName,
      isPrivate: pkg.isPrivate,
      branch: null,
      upstream: null,
      ahead: 0,
      behind: 0,
      statusAvailable: null,
      statusError: null,
      dirty: null,
      modified: null,
      untracked: null,
      unmerged: null,
      worktrees: [],
      extraWorktrees: 0,
      latestCommits: [],
      headTags: [],
      latestTag: null,
      publishStatus: { state: 'non-git', label: pkg.version ? `v${pkg.version} (non-git)` : 'Non-git folder' },
    };
  }

  const [statusRes, logRes, wtRes, headTagRes, latestTagRes] = await Promise.all([
    runGit(repoPath, ['status', '--porcelain=v2', '--branch']),
    runGit(repoPath, ['log', '-n', '3', '--format=%h%x00%cI%x00%s']),
    runGit(repoPath, ['worktree', 'list', '--porcelain']),
    runGit(repoPath, ['tag', '--points-at', 'HEAD']),
    runGit(repoPath, ['describe', '--tags', '--abbrev=0']),
  ]);

  const status = statusRes.ok
    ? parsePorcelainV2(statusRes.stdout)
    : { branch: null, upstream: null, ahead: null, behind: null, modified: null, untracked: null, unmerged: null, dirty: null };
  const latestCommits = logRes.ok ? parseCommits(logRes.stdout) : [];
  const worktrees = wtRes.ok ? parseWorktrees(wtRes.stdout, repoPath) : [];
  const extraWorktrees = worktrees.filter(wt => !wt.primary).length;
  const headTags = headTagRes.ok ? headTagRes.stdout.split(/\r?\n/).map(s => s.trim()).filter(Boolean) : [];
  const latestTag = latestTagRes.ok ? latestTagRes.stdout.trim() || null : null;
  const publishStatus = !statusRes.ok
    ? { state: 'status-unavailable', label: 'Git status unavailable' }
    : status.unmerged > 0
      ? { state: 'conflicted', label: `${status.unmerged} unmerged path(s)` }
      : computePublishStatus({
    isPrivate: pkg.isPrivate,
    version: pkg.version,
    versionMismatch: pkg.versionMismatch,
    dirty: status.dirty,
    ahead: status.ahead,
    upstream: status.upstream,
    headTags,
    latestTag,
  });

  return {
    isGit: true,
    version: pkg.version,
    packageName: pkg.packageName,
    isPrivate: pkg.isPrivate,
    versionMismatch: pkg.versionMismatch,
    ...status,
    statusAvailable: statusRes.ok,
    statusError: statusRes.ok ? null : statusRes.error,
    worktrees,
    extraWorktrees,
    latestCommits,
    headTags,
    latestTag,
    publishStatus,
  };
}

export async function attachPortfolioTelemetry(report, { concurrency = 8 } = {}) {
  const repos = Array.isArray(report?.repositories) ? report.repositories : [];
  const results = new Array(repos.length);
  for (let offset = 0; offset < repos.length; offset += concurrency) {
    const slice = repos.slice(offset, offset + concurrency);
    const batch = await Promise.all(slice.map(async repo => {
      if (repo.error || !repo.path) return { ...repo, telemetry: null };
      const telemetry = await collectRepoTelemetry(repo.path);
      return { ...repo, telemetry };
    }));
    for (let i = 0; i < batch.length; i++) results[offset + i] = batch[i];
  }
  return { ...report, repositories: results };
}
