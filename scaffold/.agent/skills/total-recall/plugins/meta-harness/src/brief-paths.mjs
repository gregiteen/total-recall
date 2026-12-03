/**
 * A read-only job cannot create a file, so every repository path its brief names must already exist.
 * A brief that names a missing file costs a full run and then fails its goal check; refuse it before launch.
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const PATH_TOKEN = /(?<![\w@~.\/:\\*<{$-])((?:\.\/)?[\w.@+-]+(?:\/[\w.@+-]+)+\.[A-Za-z][A-Za-z0-9]{0,9})(?![\w\/*>}-])/g;
const COMMIT_TOKEN = /(?<![\w-])[0-9a-f]{7,40}(?![\w-])/g;
const MAX_PATHS = 200;
const MAX_COMMITS = 20;

const git = (cwd, args) => spawnSync('git', args, { cwd, encoding: 'utf8', timeout: 15000 });

/** Repository-relative file paths named in a brief: a directory, a file name and an extension. */
export function briefPaths(prompt) {
  const found = new Set();
  for (const [, raw] of String(prompt).matchAll(PATH_TOKEN)) {
    const token = raw.replace(/^\.\//, '');
    const first = token.split('/')[0];
    // A parent path leaves the repository. A dotted first segment that is not a dot-directory is a host name.
    if (first === '..' || first === '.' || (first.includes('.') && !first.startsWith('.'))) continue;
    found.add(token);
    if (found.size >= MAX_PATHS) break;
  }
  return [...found];
}

/** The commits a brief names: hexadecimal tokens that resolve to a commit in this repository. */
export function briefCommits(cwd, prompt) {
  const commits = new Map();
  for (const [token] of String(prompt).matchAll(COMMIT_TOKEN)) {
    if (!/[a-f]/.test(token) && token.length < 40) continue;
    if (commits.has(token)) continue;
    const resolved = git(cwd, ['rev-parse', '--verify', '--quiet', `${token}^{commit}`]);
    if (resolved.status === 0 && resolved.stdout.trim()) commits.set(token, resolved.stdout.trim());
    if (commits.size >= MAX_COMMITS) break;
  }
  return [...commits.keys()];
}

const atRevision = (cwd, revision, file) => git(cwd, ['cat-file', '-e', `${revision}:${file}`]).status === 0;

/**
 * Returns null when every named path exists, or { missing, commits }.
 * With named commits, a tracked path must exist at one of them or at its first parent (a reviewed deletion);
 * an untracked workspace file passes. Without a named commit, a path must exist in the workspace or at HEAD.
 */
export function checkBriefPaths({ cwd, prompt }) {
  if (typeof cwd !== 'string' || !fs.existsSync(cwd)) return null;
  const top = git(cwd, ['rev-parse', '--show-toplevel']);
  if (top.status !== 0 || !top.stdout.trim()) return null;
  const root = top.stdout.trim();
  const paths = briefPaths(prompt);
  if (!paths.length) return null;
  const commits = briefCommits(cwd, prompt);
  const revisions = commits.length ? commits.flatMap(commit => [commit, `${commit}^`]) : ['HEAD'];
  const exists = file => {
    // A pasted diff prefixes each path with a/ or b/.
    const names = /^[ab]\//.test(file) ? [file, file.slice(2)] : [file];
    return names.some(name => {
      if (revisions.some(revision => atRevision(cwd, revision, name))) return true;
      if (!fs.existsSync(path.join(root, name)) && !fs.existsSync(path.join(cwd, name))) return false;
      // Private untracked files, such as project plans, belong to no commit; a tracked file must be at a named commit.
      return !commits.length || !atRevision(cwd, 'HEAD', name);
    });
  };
  const missing = paths.filter(file => !exists(file));
  return missing.length ? { missing, commits } : null;
}

/** The launch refusal for a local read-only brief, or null when the brief may run. */
export function briefPathRefusal(request) {
  if (!request || request.allowMissingPaths === true || request.internalReasoning) return null;
  if (request.permissions?.write === true) return null;
  if (request.node !== undefined && request.node !== 'local') return null;
  const problem = checkBriefPaths(request);
  if (!problem) return null;
  const where = problem.commits.length ? `at ${problem.commits.join(', ')}` : 'in the workspace';
  return {
    ok: false, agent: request.agent, failureKind: 'brief', launchPrevented: true, exitCode: null,
    missingPaths: problem.missing, commits: problem.commits,
    error: `The brief names files that do not exist ${where}: ${problem.missing.join(', ')}. ` +
      'Correct the file names and dispatch again. Set "allowMissingPaths": true only when a named file is meant to be absent.',
  };
}
