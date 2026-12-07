/**
 * Job branches live only while their job runs or while they hold work that has not landed.
 * Every job end sweeps its repository, so a landed, empty or superseded branch never accumulates.
 * A branch with unique unlanded work is kept and reported; nothing here discards work.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const PREFIX = 'refs/heads/meta-harness/';

function run(cwd, args, { input, env } = {}) {
  return spawnSync('git', args, { cwd, encoding: 'utf8', timeout: 60000, maxBuffer: 256 * 1024 * 1024, input,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', ...env } });
}
const text = (cwd, args, options) => { const result = run(cwd, args, options); return result.status === 0 ? result.stdout.trim() : null; };

/** The default branch as the remote last advertised it, and its local counterpart. */
export function defaultRefs(cwd) {
  const refs = [];
  const remote = text(cwd, ['symbolic-ref', '-q', 'refs/remotes/origin/HEAD']);
  if (remote) refs.push(remote);
  const names = [remote?.slice('refs/remotes/origin/'.length), text(cwd, ['config', '--get', 'init.defaultBranch']), 'main', 'master'].filter(Boolean);
  const local = names.map(name => `refs/heads/${name}`).find(ref => text(cwd, ['rev-parse', '-q', '--verify', `${ref}^{commit}`]));
  if (local) refs.push(local);
  return [...new Set(refs)];
}

/** True when the branch's whole change is already present in the target tree, however it was committed there. */
function patchLanded(cwd, tip, target) {
  const base = text(cwd, ['merge-base', tip, target]);
  if (!base) return false;
  const patch = run(cwd, ['diff', '--binary', '--full-index', '--no-ext-diff', '--no-textconv', base, tip, '--']);
  if (patch.status !== 0) return false;
  if (!patch.stdout) return true;
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'meta-harness-index-'));
  try {
    const env = { GIT_INDEX_FILE: path.join(directory, 'index') };
    if (run(cwd, ['read-tree', target], { env }).status !== 0) return false;
    return run(cwd, ['apply', '--reverse', '--check', '--cached', '-'], { env, input: patch.stdout }).status === 0;
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
}

export function listJobBranches(cwd) {
  const listed = text(cwd, ['for-each-ref', '--format=%(refname)%00%(objectname)%00%(worktreepath)', PREFIX]);
  if (!listed) return [];
  return listed.split('\n').map(line => line.split('\0')).map(([ref, tip, worktree]) => ({ ref, branch: ref.slice('refs/heads/'.length), tip, worktree: worktree || null }));
}

const UNFINISHED_ATTEMPT_PREFIX = 'meta-harness: unfinished attempt';
const DEFAULT_UNFINISHED_MAX_AGE_MS = 24 * 60 * 60 * 1000;

function unfinishedAttemptInfo(cwd, tip) {
  const meta = text(cwd, ['show', '-s', '--format=%ct%x00%s', tip]);
  if (!meta) return null;
  const sep = meta.indexOf('\0');
  if (sep < 0) return null;
  const epochSeconds = Number(meta.slice(0, sep));
  const subject = meta.slice(sep + 1).trim();
  if (!Number.isFinite(epochSeconds) || !subject.toLowerCase().startsWith(UNFINISHED_ATTEMPT_PREFIX)) return null;
  return { committedAtMs: epochSeconds * 1000, subject };
}

/**
 * Decide every `meta-harness/*` branch in one repository. With `apply`, delete the ones that hold nothing
 * the default branch or a later job branch lacks, plus stale unchecked-out unfinished-attempt branches
 * older than `unfinishedMaxAgeMs`. A checked-out branch belongs to a running job.
 */
export function sweepJobBranches(cwd, { apply = true, now = Date.now(), unfinishedMaxAgeMs = DEFAULT_UNFINISHED_MAX_AGE_MS } = {}) {
  if (run(cwd, ['rev-parse', '--git-dir']).status !== 0) return { ok: true, deleted: [], kept: [], skipped: 'not a git repository' };
  if (apply) run(cwd, ['worktree', 'prune']);
  const targets = defaultRefs(cwd);
  const pinned = new Set((text(cwd, ['config', '--get-all', 'totalrecall.keepBranch']) || '').split('\n').filter(Boolean));
  const branches = listJobBranches(cwd);
  const deleted = [], kept = [];
  const decided = new Map();
  for (const item of branches) {
    let reason = null;
    if (item.worktree) decided.set(item.ref, { keep: 'in use by a running job' });
    else if (text(cwd, ['config', '--local', '--get', `branch.${item.branch}.metaharnessReleaseCommit`])) {
      decided.set(item.ref, { keep: 'has a pending package release' });
    }
    else if (pinned.has(item.branch)) decided.set(item.ref, { keep: 'pinned with totalrecall.keepBranch' });
    else if (!targets.length) decided.set(item.ref, { keep: 'no default branch to compare with' });
    else {
      if (targets.some(target => run(cwd, ['merge-base', '--is-ancestor', item.tip, target]).status === 0)) reason = 'already in the default branch';
      else if (targets.some(target => patchLanded(cwd, item.tip, target))) reason = 'its changes are already in the default branch';
      else {
        const unfinished = unfinishedAttemptInfo(cwd, item.tip);
        if (unfinished && now - unfinished.committedAtMs >= unfinishedMaxAgeMs) {
          reason = 'stale unfinished attempt';
        }
      }
      decided.set(item.ref, reason ? { drop: reason } : { keep: 'holds work that has not landed' });
    }
  }
  // A branch whose tip another surviving job branch contains is a superseded attempt: the later branch carries its work.
  const survivors = () => branches.filter(item => decided.get(item.ref).keep);
  for (const item of branches) {
    if (decided.get(item.ref).keep !== 'holds work that has not landed') continue;
    const carrier = survivors().find(other => other.ref !== item.ref &&
      (other.tip !== item.tip ? run(cwd, ['merge-base', '--is-ancestor', item.tip, other.tip]).status === 0 : other.ref > item.ref || Boolean(other.worktree)));
    if (carrier) decided.set(item.ref, { drop: `superseded by ${carrier.branch}` });
  }
  for (const item of branches) {
    const verdict = decided.get(item.ref);
    if (verdict.keep) { kept.push({ branch: item.branch, commit: item.tip, reason: verdict.keep }); continue; }
    // Compare-and-swap: a branch that moved since it was read is left alone.
    if (!apply || run(cwd, ['update-ref', '-d', item.ref, item.tip]).status === 0) deleted.push({ branch: item.branch, commit: item.tip, reason: verdict.drop });
    else kept.push({ branch: item.branch, commit: item.tip, reason: 'moved during the sweep' });
  }
  return { ok: true, cwd, applied: apply, deleted, kept };
}

export function inspectJobBranch(cwd, name) {
  const branch = name.startsWith('meta-harness/') ? name : `meta-harness/${name}`;
  const item = listJobBranches(cwd).find(row => row.branch === branch);
  if (!item) throw new Error(`No local Metaharness branch named ${branch}.`);
  const [target] = defaultRefs(cwd);
  const base = target && text(cwd, ['merge-base', target, item.tip]);
  if (!base) throw new Error('No common base with the default branch.');
  const changes = run(cwd, ['diff', '--name-only', '-z', '--no-renames', base, item.tip, '--']);
  if (changes.status !== 0) throw new Error('Could not read the job branch changes.');
  const merge = run(cwd, ['merge-tree', '--write-tree', '--name-only', '--no-messages', target, item.tip]);
  if (![0, 1].includes(merge.status)) throw new Error(`Could not check the branch merge: ${String(merge.stderr || merge.error || '').trim().slice(0, 300)}`);
  const [tree, ...conflicts] = merge.stdout.trimEnd().split('\n');
  const targetTree = text(cwd, ['rev-parse', `${target}^{tree}`]);
  const pinned = (text(cwd, ['config', '--get-all', 'totalrecall.keepBranch']) || '').split('\n').includes(branch);
  return {
    ok: true, branch, commit: item.tip, target, base, worktree: item.worktree, pinned,
    changes: changes.stdout.split('\0').filter(Boolean),
    merges: merge.status === 0, conflicts: conflicts.filter(Boolean),
    alreadyLanded: merge.status === 0 && tree === targetTree,
  };
}

export async function landJobBranch(cwd, name, { apply = false } = {}) {
  const plan = inspectJobBranch(cwd, name);
  if (!apply) return { ...plan, applied: false };
  if (plan.worktree || plan.pinned || !plan.merges) {
    return { ...plan, ok: false, error: 'The branch is checked out, pinned, or has merge conflicts.' };
  }
  const { exactJob, jobForBranch } = await import('./jobs.mjs');
  const owner = jobForBranch(plan.branch);
  const job = owner?.branch === plan.branch ? exactJob(owner.id) : null;
  const result = job?.result;
  const outcome = result?.branch === plan.branch && result.commit === plan.commit ? result : null;
  const author = outcome?.harness || outcome?.agent;
  const awaitingCloseout = outcome?.needsLanding === true &&
    ['review-unavailable', 'landing-advanced', 'release'].includes(outcome.failureKind);
  if (!(outcome?.ok || awaitingCloseout) || !outcome?.baseCommit || !author) {
    return { ...plan, ok: false, error: 'Landing requires a finished job receipt matching the exact branch tip.' };
  }
  const { closeOutJob } = await import('./closeout.mjs');
  return closeOutJob({
    cwd, branch: plan.branch, baseCommit: outcome.baseCommit, commit: plan.commit, author,
    task: job.record.title, evidence: { goalCheck: outcome.goalCheck }, includedUsageOnly: true,
    ...(result.failureKind === 'release' && result.landing?.verified ? { publishedCommit: result.landing.commit } : {}),
  });
}

function detailSweep(cwd, swept, detail) {
  if (!detail || !swept.ok) return swept;
  return { ...swept, kept: swept.kept.map(row => {
    if (row.reason !== 'holds work that has not landed') return row;
    try { return { ...row, ...inspectJobBranch(cwd, row.branch) }; }
    catch (error) { return { ...row, inspectionError: error.message }; }
  }) };
}

/** Sweep every repository directly inside `root`, for clearing what jobs left before the job-end sweep existed. */
export function sweepRepositories(root, { apply = false, detail = false } = {}) {
  const repositories = [];
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    const cwd = path.join(root, entry.name);
    if (!entry.isDirectory() || !fs.existsSync(path.join(cwd, '.git'))) continue;
    const swept = detailSweep(cwd, sweepAfterJob(cwd, { apply }), detail);
    if (swept.ok === false) repositories.push({ repository: entry.name, error: swept.error });
    else if (swept.deleted.length || swept.kept.length) repositories.push({ repository: entry.name, deleted: swept.deleted.length, kept: swept.kept });
  }
  return { ok: repositories.every(row => !row.error), root, applied: apply, repositories,
    deleted: repositories.reduce((sum, row) => sum + (row.deleted || 0), 0), kept: repositories.reduce((sum, row) => sum + (row.kept?.length || 0), 0) };
}

export function maintainJobBranches(cwd, { apply = false, detail = false } = {}) {
  return detailSweep(cwd, sweepAfterJob(cwd, { apply }), detail);
}

/** Job-end hook: bookkeeping must never change a job's result. */
export function sweepAfterJob(cwd, options) {
  try { return sweepJobBranches(cwd, options); } catch (error) { return { ok: false, error: String(error?.message || error) }; }
}
