/** The orchestrator owns review, publication and cleanup of completed write jobs. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { commitAll, createWorktree, isDirty, linkDependencies, removeWorktree, runWorktreeGit } from './worktree.mjs';
import { cancellationResult, runProcess } from './worker.mjs';
import { sweepAfterJob } from './job-branches.mjs';
import { runQualityGate } from './gate.mjs';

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

function packageRelease(directory) {
  const file = path.join(directory, 'package.json');
  if (!fs.existsSync(file)) return null;
  const { name, version, private: privatePackage, publishConfig } = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (privatePackage) return null;
  if (name?.startsWith('@') && publishConfig?.access !== 'public') return null;
  if (!name?.startsWith('@') && publishConfig?.access && publishConfig.access !== 'public') return null;
  if (!/^(?:@[a-z0-9._-]+\/)?[a-z0-9][a-z0-9._-]*$/.test(name) ||
      !/^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(version)) {
    throw new Error('The publishable package needs a valid name and release version.');
  }
  return { name, version };
}

export async function npmRelease(directory, { name, version }, commit, { publish = false, run = runProcess } = {}) {
  const spec = `${name}@${version}`;
  const registry = () => run('npm', ['view', spec, 'version', 'gitHead', '--json', '--prefer-online'], {
    cwd: directory, timeoutMs: 60_000, maxBytes: 128 * 1024,
  });
  const readRegistry = result => {
    if (result.exitCode !== 0 || !result.stdout.trim()) return null;
    return JSON.parse(result.stdout);
  };
  const before = await registry();
  const published = readRegistry(before);
  if (published && (published.version !== version || published.gitHead !== commit)) {
    throw new Error(`Registry version ${spec} has a different or unverified commit. Bump the package version.`);
  }
  if (!published && before.exitCode !== 0 && !/E404|No match found for version/i.test(before.stderr)) {
    throw new Error(`Could not verify whether ${spec} is already on npm.`);
  }
  if (!publish) return;
  const release = async (action, cwd) => {
    const result = await run(process.env.TOTAL_RECALL_BIN || 'total-recall',
      ['release', action, name, '--version', version, ...(['publish', 'propagate'].includes(action) ? ['--apply'] : []), '--json'],
      { cwd, timeoutMs: 45 * 60_000, maxBytes: 1024 * 1024 });
    if (result.exitCode !== 0 || result.reason) throw new Error(`Release ${action} failed for ${spec}: ${String(result.stderr || result.reason || result.stdout).trim().slice(-600)}`);
  };
  if (!published) {
    // npm requires a regular Git directory to attach gitHead to the published artifact.
    const staging = fs.mkdtempSync(path.join(os.tmpdir(), 'meta-harness-release-'));
    try {
      checkedGit(directory, ['clone', '--shared', '--no-checkout', directory, staging], 'Staging the exact npm release');
      checkedGit(staging, ['checkout', '--detach', commit], 'Checking out the verified publication commit');
      if (!fs.statSync(path.join(staging, '.git')).isDirectory() ||
          checkedGit(staging, ['rev-parse', 'HEAD'], 'Verifying the npm source revision').trim() !== commit) {
        throw new Error('The npm staging checkout does not match the gated commit.');
      }
      linkDependencies(directory, staging);
      await release('publish', staging);
    } finally {
      fs.rmSync(staging, { recursive: true, force: true, maxRetries: 5 });
    }
  }
  await release('propagate', directory);
  await release('verify', directory);
  const after = readRegistry(await registry());
  if (after?.version !== version || after.gitHead !== commit) throw new Error(`Registry version ${spec} did not verify at commit ${commit}.`);
  return { package: name, version, commit, propagated: true, verified: true };
}

const GROUPED_RELEASE_CONFIG = 'metaharness.pendingGroupedRelease';

async function defaultSiblingJobs(cwd, excludeJobId) {
  try {
    const { listActiveManagedSessions } = await import('./jobs.mjs');
    if (typeof listActiveManagedSessions !== 'function') return [];
    const active = listActiveManagedSessions() || [];
    const targetRepo = path.basename(path.resolve(cwd));
    return active.filter(s => s && s.job !== excludeJobId && (s.repo === targetRepo || s.workspace === cwd));
  } catch {
    return [];
  }
}

export async function closeOutJob({ cwd, branch, baseCommit, commit = baseCommit, author, task, evidence, threadId, verifyCandidate,
  dispatchFn, reviewer, availableHarnesses, allowUnknownAuth, includedUsageOnly, retryId, reviewFn, superseded = [], autoLand = true, allowance,
  publishedCommit, releaseFn = npmRelease, deployFn, siblingJobsFn = defaultSiblingJobs }) {
  let directory, review, landing, gate, release;
  let phase = 'landing';
  const approve = async target => {
    phase = 'review-unavailable';
    const { executeCodeReview, reviewUnavailable, reviewBlocksPush } = await import('./review.mjs');
    review = await (reviewFn || executeCodeReview)({ cwd, author, task, evidence, threadId,
      target, dispatchFn, reviewer, availableHarnesses, allowUnknownAuth, includedUsageOnly, retryId, allowance });
    if (review?.ok !== true || reviewUnavailable(review)) {
      if (review?.ok !== true && review?.failureKind === 'goal' && review?.error) {
        phase = 'review';
      }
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
    const releaseConfig = `branch.${branch}.metaharnessReleaseCommit`;
    const retainedRelease = runWorktreeGit(cwd, ['config', '--local', '--get', releaseConfig]).stdout?.trim();
    if (!publishedCommit && retainedRelease && oid.test(retainedRelease) &&
        runWorktreeGit(cwd, ['merge-base', '--is-ancestor', retainedRelease, target.commit]).status === 0) {
      publishedCommit = retainedRelease;
    }
    if (publishedCommit) {
      if (!oid.test(publishedCommit)) throw new Error('Release recovery needs the exact published Git commit.');
      checkedGit(cwd, ['merge-base', '--is-ancestor', publishedCommit, target.commit], 'Verifying the release recovery commit');
    }
    directory = createWorktree(cwd, { ref: publishedCommit || target.commit, prefix: 'meta-harness-landing-' });
    // The job is already landed when its own commit is in the remote history (a worker that
    // pushed its work itself, with later commits on top) or when the remote tip already holds the patch.
    const existing = Boolean(publishedCommit) || runWorktreeGit(cwd, ['merge-base', '--is-ancestor', commit, target.commit]).status === 0
      || runWorktreeGit(directory, ['apply', '--reverse', '--check', '--index', '-'], 30000, { input: patch }).status === 0;
    let candidate = publishedCommit || target.commit;
    if (!existing) {
      checkedGit(directory, ['apply', '--3way', '--index', '-'], 'Applying the job to the remote default branch', { input: patch });
      candidate = commitAll(directory, `Metaharness: ${String(task || 'reviewed job').replace(/\s+/g, ' ').trim().slice(0, 80)}`);
      if (!candidate) throw new Error('The job patch did not produce a landing commit.');

    }
    const pkg = packageRelease(directory);
    if (!existing || publishedCommit) {
      phase = 'gate';
      linkDependencies(cwd, directory);
      gate = await (verifyCandidate || (async workspace => {
        const fast = await runQualityGate(workspace, { tier: 'fast' });
        if (!fast.passed && fast.report && fast.status !== 'unconfigured') return fast;
        return runQualityGate(workspace, { tier: 'full' });
      }))(directory);
      if (!gate.passed || isDirty(directory) || checkedGit(directory, ['rev-parse', 'HEAD'], 'Verifying the gated commit').trim() !== candidate) {
        return { ok: false, failureKind: 'gate', needsLanding: true,
          error: gate.passed ? 'Code Quality changed the release checkout.' : gate.summary, gate };
      }
      evidence = { ...evidence, gate };
    }
    if (!existing) {
      await approve(`${target.commit}...${candidate}`);
      if (cancellationResult()) return { ...cancellationResult(), review };

      phase = 'release-preflight';
      if (pkg) await releaseFn(directory, pkg, candidate);
      phase = 'landing';
      const beforePush = remoteHead(cwd);
      if (beforePush.ref !== target.ref) throw new Error('The repository changed its default branch during review.');
      if (beforePush.commit !== target.commit) {
        phase = 'landing-advanced';
        throw new Error('The remote default changed during review.');
      }
      if (pkg) checkedGit(cwd, ['config', '--local', releaseConfig, candidate], 'Recording the pending package release');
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
    const pendingGrouped = runWorktreeGit(cwd, ['config', '--local', '--get', GROUPED_RELEASE_CONFIG]).stdout?.trim() || null;
    const needsRelease = Boolean(pkg && (!existing || publishedCommit || pendingGrouped));
    const needsDeploy = Boolean(deployFn && (!existing || pendingGrouped));
    let deployment;
    if (needsRelease || needsDeploy) {
      const siblings = await siblingJobsFn(cwd, retryId || branch);
      if (Array.isArray(siblings) && siblings.length > 0) {
        checkedGit(cwd, ['config', '--local', GROUPED_RELEASE_CONFIG, candidate], 'Recording deferred grouped release');
        release = { grouped: true, deferred: true, reason: 'in-progress-sibling-jobs', activeSiblings: siblings.length, commit: candidate };
      } else {
        if (needsRelease) {
          phase = 'release';
          release = await releaseFn(directory, pkg, candidate, { publish: true });
          if (release?.verified !== true) throw new Error('The package release did not verify.');
        }
        if (needsDeploy) {
          phase = 'deploy';
          deployment = await deployFn(directory, candidate, { grouped: Boolean(pendingGrouped) });
          if (deployment?.ok === false) throw new Error(deployment.error || 'Automatic deployment failed.');
        }
        if (pendingGrouped) runWorktreeGit(cwd, ['config', '--local', '--unset', GROUPED_RELEASE_CONFIG]);
      }
    }
    phase = 'cleanup';
    removeWorktree(cwd, directory);
    const worktrees = checkedGit(cwd, ['worktree', 'list', '--porcelain'], 'Verifying the landing worktree was removed');
    if (worktrees.split('\n').includes(`worktree ${directory}`)) throw new Error('The landing worktree is still registered.');
    directory = null;
    for (const prior of superseded) await removeJobBranch(cwd, prior.branch, prior.commit, { protectedRef: target.ref });
    await removeJobBranch(cwd, branch, commit, { protectedRef: target.ref });
    if ((release && !release.deferred) || retainedRelease) runWorktreeGit(cwd, ['config', '--local', '--unset', releaseConfig]);
    return { ok: true, review, ...(gate ? { gate } : {}), ...(release ? { release } : {}), ...(deployment ? { deployment } : {}),
      landing: { ...landing, branchDeleted: true }, push: { pushed: !existing, ...landing } };
  } catch (error) {
    return { ok: false, failureKind: phase, needsLanding: !landing || phase === 'release', error: error.message, review,
      ...(gate ? { gate } : {}), ...(landing ? { landing } : {}), ...(release ? { release } : {}),
      ...(phase === 'review-unavailable' && review?.failureKind === 'quota' ? { resetsAt: review.resetsAt ?? null } : {}) };
  } finally {
    if (directory) removeWorktree(cwd, directory);
    // Every job end clears branches that hold nothing unlanded, so none accumulate when a closeout fails.
    if (phase !== 'release') sweepAfterJob(cwd);
  }
}
