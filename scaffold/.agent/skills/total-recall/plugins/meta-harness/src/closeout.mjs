/** The orchestrator owns review, publication and cleanup of completed write jobs. */
import { commitAll, createWorktree, removeWorktree, runWorktreeGit } from './worktree.mjs';
import { cancellationResult, runProcess } from './worker.mjs';
import { sweepAfterJob } from './job-branches.mjs';

const REMOTE = 'origin';
const SHA = '(?:[0-9a-f]{40}|[0-9a-f]{64})';

function checkedGit(cwd, args, action, { input, timeout = 30000 } = {}) {
  const result = runWorktreeGit(cwd, args, timeout, { input });
  if (result.status !== 0) {
    const detail = String(result.stderr || result.error || '').trim().slice(0, 600);
    throw new Error(`${action} failed${detail ? `: ${detail}` : '.'}`);
  }
  return result.stdout;
}

function remoteHead(cwd) {
  const advertised = checkedGit(cwd, ['ls-remote', '--symref', REMOTE, 'HEAD'], 'Reading the remote default branch');
  const ref = advertised.match(/^ref: (refs\/heads\/[^\s]+)\tHEAD$/m)?.[1];
  const commit = advertised.match(new RegExp(`^(${SHA})\\tHEAD$`, 'm'))?.[1];
  if (!ref || !commit) throw new Error('The remote did not advertise a default branch and commit.');
  return { ref, commit };
}

function fetchDefault(cwd, ref) {
  checkedGit(cwd, ['fetch', '--no-tags', '--no-write-fetch-head', REMOTE, ref], 'Fetching the remote default branch', { timeout: 120000 });
}

async function guardedPush(cwd, args, action) {
  const result = await runProcess(process.env.TOTAL_RECALL_BIN || 'total-recall', ['git', 'push', ...args], {
    cwd, env: process.env, timeoutMs: 120000, maxBytes: 1024 * 1024,
  });
  if (result.exitCode !== 0 || result.reason) {
    const detail = String(result.stderr || result.reason || result.stdout || '').trim().slice(0, 600);
    throw new Error(`${action} failed${detail ? `: ${detail}` : '.'}`);
  }
}

function localJobRef(cwd, branch, expected) {
  const ref = `refs/heads/${branch}`;
  if (!branch?.startsWith('meta-harness/') || runWorktreeGit(cwd, ['check-ref-format', ref]).status !== 0) {
    throw new Error('Closeout requires a Metaharness job branch.');
  }
  const current = checkedGit(cwd, ['for-each-ref', '--format=%(refname)%00%(objectname)%00%(worktreepath)', ref], 'Reading the job branch')
    .trimEnd().split('\n').map(line => line.split('\0')).find(([name]) => name === ref);
  if (current && (current[1] !== expected || current[2])) throw new Error(`The job branch ${branch} moved or is still checked out.`);
  return { ref, exists: Boolean(current) };
}

async function removeJobBranch(cwd, branch, expected, { remote = true, protectedRef } = {}) {
  const { ref, exists } = localJobRef(cwd, branch, expected);
  if (ref === protectedRef) throw new Error('Refusing to remove the remote default branch.');
  if (remote) {
    const advertised = checkedGit(cwd, ['ls-remote', '--refs', REMOTE, ref], 'Reading the remote job branch');
    const remoteTip = advertised.split('\n').map(line => line.split('\t')).find(([, name]) => name === ref)?.[0];
    if (remoteTip && remoteTip !== expected) throw new Error(`The remote job branch ${branch} moved.`);
    if (remoteTip) await guardedPush(cwd, [`--force-with-lease=${ref}:${expected}`, REMOTE, `:${ref}`, '--reason', 'Metaharness job closeout'], 'Removing the remote job branch');
  }
  if (exists && localJobRef(cwd, branch, expected).exists) checkedGit(cwd, ['update-ref', '-d', ref, expected], 'Removing the local job branch');
}

export async function closeOutJob({ cwd, branch, baseCommit, commit = baseCommit, author, task, evidence, threadId, verifyCandidate,
  dispatchFn, reviewer, availableHarnesses, allowUnknownAuth, includedUsageOnly, retryId, reviewFn, superseded = [], autoLand = true }) {
  let directory, review, landing, gate;
  let phase = 'landing';
  const approve = async target => {
    phase = 'review-unavailable';
    const { executeCodeReview, reviewUnavailable, reviewBlocksPush } = await import('./review.mjs');
    review = await (reviewFn || executeCodeReview)({ cwd, author, task, evidence, threadId,
      target, dispatchFn, reviewer, availableHarnesses, allowUnknownAuth, includedUsageOnly, retryId });
    if (review?.ok !== true || reviewUnavailable(review)) {
      throw new Error(review?.error || review?.reviewStoreError || review?.review?.summary || 'The reviewer gave no verdict.');
    }
    phase = 'review';
    if (reviewBlocksPush(review) || review.review?.verdict !== 'APPROVE') {
      const findings = review.review?.findings?.length ? JSON.stringify(review.review.findings) : '';
      throw new Error([review.review?.summary, findings].filter(Boolean).join(' ') || review.error || 'The reviewer did not approve the changes.');
    }
  };
  try {
    if (cancellationResult()) return cancellationResult();
    const oid = new RegExp(`^${SHA}$`);
    if (!oid.test(baseCommit) || !oid.test(commit)) throw new Error('Closeout requires immutable Git commit IDs.');
    localJobRef(cwd, branch, commit);
    checkedGit(cwd, ['merge-base', '--is-ancestor', baseCommit, commit], 'Verifying the job base');
    const patch = checkedGit(cwd, ['diff', '--binary', '--full-index', '--no-ext-diff', '--no-textconv', baseCommit, commit, '--'], 'Reading the completed job changes');
    if (!patch) {
      landing = { commit: baseCommit, noChanges: true };
      phase = 'cleanup';
      for (const prior of superseded) await removeJobBranch(cwd, prior.branch, prior.commit, { remote: false });
      await removeJobBranch(cwd, branch, commit, { remote: false });
      return { ok: true, landing: { ...landing, branchDeleted: true } };
    }
    if (!autoLand) {
      await approve(`${baseCommit}...${commit}`);
      if (cancellationResult()) return { ...cancellationResult(), review };
      return { ok: true, review, publication: 'awaiting-authorization' };
    }

    const target = remoteHead(cwd);
    fetchDefault(cwd, target.ref);
    directory = createWorktree(cwd, { ref: target.commit, prefix: 'meta-harness-landing-' });
    // The job is already landed when its own commit is in the remote history (a worker that
    // pushed its work itself, with later commits on top) or when the remote tip already holds the patch.
    const existing = runWorktreeGit(cwd, ['merge-base', '--is-ancestor', commit, target.commit]).status === 0
      || runWorktreeGit(directory, ['apply', '--reverse', '--check', '--index', '-'], 30000, { input: patch }).status === 0;
    let candidate = target.commit;
    if (!existing) {
      checkedGit(directory, ['apply', '--3way', '--index', '-'], 'Applying the job to the remote default branch', { input: patch });
      candidate = commitAll(directory, `Metaharness: ${String(task || 'reviewed job').replace(/\s+/g, ' ').trim().slice(0, 80)}`);
      if (!candidate) throw new Error('The job patch did not produce a landing commit.');

      if (verifyCandidate) {
        phase = 'gate';
        gate = await verifyCandidate(directory);
        if (!gate.passed) return { ok: false, failureKind: 'gate', needsLanding: true, error: gate.summary, gate };
        evidence = { ...evidence, gate };
      }

      await approve(`${target.commit}...${candidate}`);
      if (cancellationResult()) return { ...cancellationResult(), review };

      phase = 'landing';
      const beforePush = remoteHead(cwd);
      if (beforePush.ref !== target.ref) throw new Error('The repository changed its default branch during review.');
      if (beforePush.commit !== target.commit) {
        phase = 'landing-advanced';
        throw new Error('The remote default changed during review.');
      }
      try {
        await guardedPush(cwd, [REMOTE, `${candidate}:${target.ref}`], 'Pushing the reviewed job to the default branch');
      } catch (error) {
        // Re-read after a push failure. The remote may have accepted it or another closeout may have won the race.
        const observed = remoteHead(cwd);
        if (observed.ref === target.ref && observed.commit !== target.commit) phase = 'landing-advanced';
        throw error;
      }
    }

    const published = remoteHead(cwd);
    if (published.ref !== target.ref) throw new Error('The remote default branch changed during publication.');
    if (published.commit !== candidate) {
      fetchDefault(cwd, target.ref);
      checkedGit(cwd, ['merge-base', '--is-ancestor', candidate, published.commit], 'Verifying the reviewed commit on the remote');
    }
    landing = { remote: REMOTE, branch: target.ref.slice('refs/heads/'.length), commit: candidate, verified: true, alreadyLanded: existing };
    phase = 'cleanup';
    for (const prior of superseded) await removeJobBranch(cwd, prior.branch, prior.commit, { protectedRef: target.ref });
    await removeJobBranch(cwd, branch, commit, { protectedRef: target.ref });
    return { ok: true, review, ...(gate ? { gate } : {}), landing: { ...landing, branchDeleted: true }, push: { pushed: !existing, ...landing } };
  } catch (error) {
    return { ok: false, failureKind: phase, needsLanding: !landing, error: error.message, review, ...(gate ? { gate } : {}), ...(landing ? { landing } : {}),
      ...(phase === 'review-unavailable' && review?.failureKind === 'quota' ? { resetsAt: review.resetsAt ?? null } : {}) };
  } finally {
    if (directory) removeWorktree(cwd, directory);
    // Every job end clears branches that hold nothing unlanded, so none accumulate when a closeout fails.
    sweepAfterJob(cwd);
  }
}
