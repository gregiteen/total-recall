import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const exec = promisify(execFile);
export const eligibleLegacy = project => project.lane === 'completed' &&
  project.status === 'needs-verification' && project.state === 'blocked' &&
  Boolean(project.documentDigest) && !project.job?.ambiguous &&
  (!project.closure || project.closure.terminal);

export function archiveMatches(project, record, { claims = [], closure = null } = {}) {
  return Boolean(record && project.lane === 'completed' &&
    project.issue === 'needs-verification' && !claims.length &&
    (!closure || closure.terminal) && record.documentDigest === project.documentDigest);
}

export function parseCutoff(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(value))
    throw new Error('Supply an exact UTC cutoff with --before (ISO 8601).');
  const time = Date.parse(value);
  if (!Number.isFinite(time) || new Date(time).toISOString() !== value.replace(/Z$/, value.includes('.') ? 'Z' : '.000Z') || time > Date.now())
    throw new Error('Invalid or future archival cutoff.');
  return time;
}

async function git(repo, args) {
  const env = { ...process.env, GIT_OPTIONAL_LOCKS: '0' };
  for (const name of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR']) delete env[name];
  return (await exec('git', ['-C', repo, ...args], { env, encoding: 'utf8', timeout: 5000, maxBuffer: 1024 * 1024 })).stdout.trim();
}

export async function legacyEvidence(repo, project, cutoff, readGit = git) {
  const relative = path.relative(repo.path, project.folder);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) return { reason: 'invalid-source-path' };
  const files = Object.values(project.suite ?? {}).map(file => path.relative(repo.path, file));
  if (!files.length || files.some(file => !file.startsWith(relative + path.sep))) return { reason: 'missing-tracked-source' };
  try {
    if (await readGit(repo.path, ['status', '--porcelain', '--untracked-files=all', '--ignored=matching', '--', relative])) return { reason: 'source-dirty' };
    await readGit(repo.path, ['ls-files', '--error-unmatch', '--', ...files]);
    const history = await readGit(repo.path, ['log', '-1', '--format=%H%x00%cI', '--', relative]);
    const [commit, committedAt] = history.split('\0');
    if (!/^[0-9a-f]{40,64}$/.test(commit ?? '') || !Number.isFinite(Date.parse(committedAt))) return { reason: 'no-committed-history' };
    if (Date.parse(committedAt) >= cutoff) return { reason: 'not-before-cutoff' };
    return { commit, committedAt };
  } catch (error) { return { reason: 'git-evidence-unavailable', detail: error.message }; }
}

export async function planLegacyArchive(report, { before, identify = id => id, readEvidence = legacyEvidence, retireUnverified = false } = {}) {
  const cutoff = parseCutoff(before);
  const candidates = [], skipped = [];
  const rows = report.repositories.flatMap(repo => repo.projects.filter(eligibleLegacy).map(project => ({ repo, project })));
  for (let i = 0; i < rows.length; i += 4) {
    const batch = await Promise.all(rows.slice(i, i + 4).map(async ({ repo, project }) => {
      const evidence = await readEvidence(repo, project, cutoff);
      const row = { key: identify(project.id), repository: repo.name, project: project.name, folder: project.folder,
        documentDigest: project.documentDigest, gaps: project.verificationGaps, cutoff: new Date(cutoff).toISOString() };
      // Explicit operator retirement is classification, not proof of a clean historical revision.
      // Keep the original evidence failure and exact observed digest for posterity.
      if (retireUnverified) {
        const { reason, detail, ...verifiedHistory } = evidence;
        return { ...row, ...verifiedHistory, retirement: 'operator-unverified',
          sourceEvidence: reason ? { status: 'unverified', reason, ...(detail ? { detail } : {}) } : { status: 'committed' } };
      }
      return { ...row, ...evidence };
    }));
    for (const row of batch) (row.reason ? skipped : candidates).push(row);
  }
  return { candidates, skipped };
}
