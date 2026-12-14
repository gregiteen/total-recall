import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readdirSync, realpathSync, renameSync, rmSync, statfsSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { registeredPathState, registeredRepositories } from './_registry.mjs';
import { failure, gitText, helpOnly, invocation, output, tr } from './_support.mjs';
import { disposablePatterns, protectedIgnoredPaths } from './_worktree-ignored.mjs';
import { checkoutContext, gitOperationMarkers, HOUR_MS, inspectTree, listWorktrees, processSnapshot, within } from './_worktree-inspection.mjs';
import { defaultBranch } from './unmerged.mjs';
import { worktreePlacement, worktreeRoot } from './worktree-root.mjs';

const ALERT_AGE = 7 * 24 * HOUR_MS;
const GIT_OPERATION_AGE = 24 * HOUR_MS;

function exists(file) {
  try { lstatSync(file); return true; }
  catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}

function originDefault(local) {
  const head = gitText(local, ['ls-remote', '--symref', '--exit-code', 'origin', 'HEAD']).split('\n');
  const ref = head.find(line => line.startsWith('ref: refs/heads/') && line.endsWith('\tHEAD'))?.slice(5, -5);
  const advertised = head.find(line => /^(?:[a-f0-9]{40}|[a-f0-9]{64})\tHEAD$/.test(line))?.split('\t')[0];
  if (!ref || !advertised || local.git(['check-ref-format', ref]).status !== 0) {
    throw new Error('Origin did not advertise a default branch and commit');
  }
  const isolated = `refs/total-recall/worktree-sweep/${randomUUID()}`;
  try {
    gitText(local, ['fetch', '--no-auto-gc', '--no-tags', '--no-recurse-submodules', '--no-write-fetch-head',
      '--refmap=', 'origin', `${ref}:${isolated}`], { timeout: 30000 });
    const tip = gitText(local, ['rev-parse', '--verify', `${isolated}^{commit}`]).trim();
    if (tip !== advertised) throw new Error('The origin default branch moved during fetch');
    return { name: ref.slice('refs/heads/'.length), tip };
  } finally {
    gitText(local, ['update-ref', '-d', isolated]);
  }
}

function stashEntries(local) {
  const ref = local.git(['show-ref', '--verify', '--quiet', 'refs/stash']);
  if (ref.status === 1) return [];
  if (ref.status !== 0) throw new Error('Could not read the stash ref');
  return gitText(local, ['reflog', 'show', '--format=%gd%x00%H%x00%gs', 'refs/stash']).split('\n').filter(Boolean).map(row => {
    const [selector, oid, description] = row.split('\0');
    const branch = description?.match(/^(?:WIP on|On) ([^:]+):/)?.[1] ?? null;
    return { selector, oid, description, branch };
  });
}

function operationReasons(gitDir, inUse, now) {
  const current = [], stale = [];
  for (const { name, mtimeMs } of gitOperationMarkers(gitDir)) {
    const markers = inUse === false && now - mtimeMs >= GIT_OPERATION_AGE ? stale : current;
    markers.push(name);
  }
  return [
    ...(current.length ? [`Git operation in progress: ${current.join(', ')}`] : []),
    ...(stale.length ? [`Possibly stale Git operation (at least 24h old, no detected worktree process): ${stale.join(', ')}`] : []),
  ];
}

function localProtection(local, tree, now) {
  const work = checkoutContext(local.rootContext, tree.path);
  const reasons = [];
  try {
    const gitDir = gitText(work, ['rev-parse', '--absolute-git-dir']).replace(/\n$/, '');
    reasons.push(...operationReasons(gitDir, tree.inUse, now));
    const index = gitText(work, ['ls-files', '-v', '-z']);
    if (index.split('\0').some(entry => /^[a-zS] /.test(entry))) reasons.push('index has hidden or sparse paths');
  } catch { reasons.push('cannot verify Git operation or index'); }
  return reasons;
}

function classify(tree, { local, otherTrees, processes, refs, now, idleMs, remoteError, registeredPaths = [], pluginPaths = [] }) {
  const { ignoredPaths, ...row } = inspectTree(tree, local, refs, processes, { ignored: true, details: true });
  const reasons = [...row.errors];
  if (remoteError) reasons.push(remoteError);
  if (row.locked) reasons.push('worktree is locked');
  if (row.inUse === true) reasons.push('running process uses the worktree');
  if (row.inUse === null) reasons.push('cannot verify running processes');
  if (row.exists === false) {
    // A missing branch checkout still has its branch. A missing detached
    // checkout may be the only live ref to its commit.
    if ((!row.branch && row.unmergedCommits !== 0)) reasons.push('missing detached checkout may hold commits outside the default branch');
    return { ...row, action: reasons.length ? 'kept' : 'would-prune', reasons: reasons.length ? reasons : ['folder is missing'] };
  }
  if (!row.exists) return { ...row, action: 'kept', reasons };
  if (row.prunable) reasons.push('Git marks the existing checkout prunable');
  if (row.nestedGitPath) reasons.push(`contains nested Git metadata: ${JSON.stringify(row.nestedGitPath)}`);
  if (otherTrees.some(other => other.path !== tree.path && within(tree.path, other.path))) reasons.push('contains another registered worktree');
  if (registeredPaths.some(file => within(tree.path, file) && !within(file, tree.path))) reasons.push('contains another registered repository');
  if (pluginPaths.some(file => within(tree.path, file))) reasons.push('contains a live plugin');
  if (row.unmergedCommits === null) reasons.push('cannot verify commit reachability');
  else if (row.unmergedCommits > 0) reasons.push(`${row.unmergedCommits} commit(s) outside the default branch`);
  if (row.uncommitted > 0) reasons.push(`${row.uncommitted} uncommitted file(s)`);
  if (ignoredPaths?.length) {
    try {
      const primary = otherTrees[0].head ? otherTrees[0].path : null;
      const ignored = protectedIgnoredPaths(tree.path, primary, ignoredPaths, disposablePatterns(local));
      row.protectedIgnoredCount = ignored.count;
      row.protectedIgnoredPaths = ignored.paths;
      if (ignored.count) {
        const names = ignored.paths.map(file => JSON.stringify(file)).join(', ');
        reasons.push(`${ignored.count} protected ignored path(s): ${names}${ignored.count > ignored.paths.length ? ', …' : ''}`);
      }
    } catch {
      reasons.push('cannot verify ignored paths or disposable path config');
    }
  }
  if (idleMs !== null) {
    if (row.lastCommitMs === null) reasons.push('last commit time is unknown');
    else if (now - row.lastCommitMs < idleMs) reasons.push('last commit is too recent');
    if (row.lastChangeMs === null) reasons.push('last file change is unknown');
    else if (now - row.lastChangeMs < idleMs) reasons.push('last file change is too recent');
  }
  reasons.push(...localProtection(local, row, now));
  return { ...row, action: reasons.length ? 'kept' : 'would-remove', reasons: reasons.length ? reasons : ['clean, unused and landed'] };
}

function checkedRemoval(initial, options) {
  const { local } = options;
  const trees = listWorktrees(local);
  const tree = trees.slice(1).find(entry => entry.path === initial.path);
  if (!tree) return { ...initial, action: 'kept', reasons: ['linked registration changed during sweep'] };
  const latest = classify(tree, { ...options, otherTrees: trees, processes: processSnapshot({ openFiles: options.openFiles }) });
  if (latest.action !== initial.action || tree.head !== initial.head || tree.branch !== initial.branch) {
    return { ...latest, action: 'kept', reasons: latest.action === 'kept' ? latest.reasons : ['worktree changed during sweep'] };
  }
  // Git performs its own clean and lock checks. Pin the max untracked setting
  // even if the repository normally hides untracked files from status.
  const result = local.git(['-c', 'status.showUntrackedFiles=all', '-c', 'core.fsmonitor=false',
    'worktree', 'remove', '--', tree.path]);
  if (result.status !== 0) {
    return { ...latest, action: 'kept', error: 'Git refused targeted worktree removal',
      reasons: ['Git refused targeted worktree removal'] };
  }
  const gone = !exists(tree.path) && !listWorktrees(local).some(entry => entry.path === tree.path);
  const stashes = latest.branch ? options.stashes.filter(entry => entry.branch === latest.branch) : [];
  return gone ? { ...latest, action: initial.action === 'would-prune' ? 'pruned' : 'removed', stashes }
    : { ...latest, action: 'kept', error: 'Could not verify removal', reasons: ['could not verify removal'] };
}

function sweepRepository(local, trees, settings) {
  const report = { path: trees[0]?.path ?? local.cwd, defaultBranch: null, originCommit: null, worktrees: [], errors: [] };
  if (trees.length < 2) return report;
  let refs = defaultBranch(local)?.refs;
  let remoteError;
  try {
    const origin = originDefault(local);
    report.defaultBranch = origin.name;
    report.originCommit = origin.tip;
    refs = [origin.tip];
  } catch (error) {
    remoteError = 'could not fetch and verify the default branch on origin';
    report.errors.push(`${remoteError} (${error.message})`);
  }
  let stashes = [];
  try { stashes = stashEntries(local); }
  catch {
    report.errors.push('could not verify stashes');
  }
  for (const tree of trees.slice(1)) {
    try {
      const options = { ...settings, local, refs, stashes, remoteError, otherTrees: trees };
      let row = classify(tree, options);
      if (settings.apply && row.action !== 'kept') row = checkedRemoval(row, options);
      if (row.error) report.errors.push(`${row.path}: ${row.error}`);
      if (row.errors?.length) report.errors.push(`${row.path}: ${row.errors.join(', ')}`);
      report.worktrees.push({ ...row, ...worktreePlacement(settings.worktreeRoot, row.path) });
    } catch {
      report.errors.push(`${tree.path}: could not verify worktree safety`);
      report.worktrees.push({ ...tree, ...worktreePlacement(settings.worktreeRoot, tree.path),
        action: 'kept', reasons: ['could not verify worktree safety'] });
    }
  }
  return report;
}

function brainDir(ctx) {
  return ctx.env?.TR_GLOBAL_BRAIN_DIR || ctx.env?.TR_GLOBAL_BRAIN || path.join(os.homedir(), '.agent', 'skills', 'total-recall');
}

function freeBytes(directory) {
  try {
    const { bavail, bsize } = statfsSync(directory);
    return bavail * bsize;
  } catch { return null; }
}

export function livePluginTargets(ctx) {
  const dir = path.join(brainDir(ctx), 'plugins');
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw new Error('Cannot verify linked plugin checkouts');
  }
  return entries.filter(entry => entry.isSymbolicLink()).flatMap(entry => {
    try { return [realpathSync(path.join(dir, entry.name))]; }
    catch (error) {
      if (error.code === 'ENOENT') return [];
      throw new Error('Cannot verify a linked plugin checkout');
    }
  });
}

/** Compare origins without persisting remote URLs or credentials. Distinct Git common
 * directories are independent clones, not linked worktrees. These are review-only. */
export function originFingerprint(value, cwd) {
  const raw = value.trim();
  let identity;
  try {
    if (/^(?:https?|ssh|git):\/\//i.test(raw)) {
      const u = new URL(raw);
      const host = u.hostname.toLowerCase();
      const port = u.port && !(u.protocol === 'ssh:' && u.port === '22') ? ':' + u.port : '';
      let repo = u.pathname.replace(/^\/+|\/+$/g, '').replace(/\.git$/, '');
      if (host === 'github.com') repo = repo.toLowerCase();
      if (!host || !repo) return null;
      identity = 'remote:' + host + port + '/' + repo;
    } else if (/^(?:[^@/]+@)?[^:/]+:[^/].*$/.test(raw)) {
      const match = /^(?:[^@/]+@)?([^:/]+):(.+)$/.exec(raw);
      const host = match[1].toLowerCase();
      let repo = match[2].replace(/^\/+|\/+$/g, '').replace(/\.git$/, '');
      if (host === 'github.com') repo = repo.toLowerCase();
      if (!repo) return null;
      identity = 'remote:' + host + '/' + repo;
    } else {
      if (!raw || raw.includes('::') || raw.includes('://')) return null;
      identity = 'local:' + realpathSync(path.resolve(cwd, raw));
    }
  } catch { return null; }
  return createHash('sha256').update(identity).digest('hex');
}

export function sweepWorktrees(ctx, { apply = false, idleHours = 6, now = Date.now() } = {}) {
  const { directories, errors } = registeredRepositories(ctx);
  const repositories = [];
  const commonDirs = new Set();
  const origins = new Map();
  const registeredPaths = directories.map(file => {
    try { return realpathSync(file); } catch { return file; }
  });
  const { root } = worktreeRoot(ctx);
  const settings = { apply, now, idleMs: idleHours * HOUR_MS, processes: processSnapshot(), worktreeRoot: root,
    registeredPaths, pluginPaths: livePluginTargets(ctx) };
  const freeBeforeBytes = freeBytes(brainDir(ctx));
  for (const directory of directories) {
    const local = checkoutContext(ctx, directory);
    try {
      const state = registeredPathState(directory, ctx, { includeBare: true });
      if (state === 'not-a-repository') continue;
      if (state === 'missing') { errors.push({ path: directory, error: 'Registered path does not exist' }); continue; }
      const common = gitText(local, ['rev-parse', '--path-format=absolute', '--git-common-dir']).replace(/\n$/, '');
      const key = realpathSync(common);
      if (commonDirs.has(key)) continue;
      commonDirs.add(key);
      const trees = listWorktrees(local);
      const primary = trees.length ? checkoutContext(ctx, trees[0].path) : local;
      const origin = primary.git(['remote', 'get-url', 'origin']);
      if (origin.status === 0) {
        const fingerprint = originFingerprint(origin.stdout, primary.cwd);
        if (fingerprint) {
          const copies = origins.get(fingerprint) || [];
          copies.push(primary.cwd);
          origins.set(fingerprint, copies);
        }
      }
      repositories.push(sweepRepository(primary, trees, settings));
    } catch { errors.push({ path: directory, error: 'Could not inspect repository worktrees' }); }
  }
  // Also inventory independent primary clones in explicitly configured directories.
  // Unregistered copies are detection-only, never swept or removed.
  const scan = ctx.git(['config','--global','--no-includes','--null','--path','--get-all','totalrecall.checkoutScanRoot']);
  if (scan.error || ![0,1].includes(scan.status)) errors.push({error:'Could not read checkout scan roots'});
  else if (scan.status === 0) for (const directory of new Set(scan.stdout.split('\0').filter(Boolean))) {
    try {
      if (!path.isAbsolute(directory)) throw new Error('Checkout scan roots must be absolute');
      for (const entry of readdirSync(directory,{withFileTypes:true})) {
        if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
        const candidate = path.join(directory,entry.name);
        try {
          if (!lstatSync(path.join(candidate,'.git')).isDirectory()) continue;
        } catch(error) { if (error.code === 'ENOENT') continue; throw error; }
        const local = checkoutContext(ctx,candidate);
        const common = realpathSync(gitText(local,['rev-parse','--path-format=absolute','--git-common-dir']).trim());
        if (commonDirs.has(common)) continue;
        commonDirs.add(common);
        const remote = local.git(['remote','get-url','origin']);
        if (remote.status !== 0) continue;
        const fingerprint = originFingerprint(remote.stdout,candidate);
        if (!fingerprint) continue;
        const copies = origins.get(fingerprint) || [];
        copies.push(candidate);
        origins.set(fingerprint,copies);
      }
    } catch { errors.push({path:directory,error:'Could not fully inventory configured checkout scan root'}); }
  }
  return { ok: errors.length === 0 && repositories.every(repo => !repo.errors.length), host: os.hostname(),
    observedAt: new Date(now).toISOString(), apply, idleHours, freeBeforeBytes, freeAfterBytes: freeBytes(brainDir(ctx)),
    worktreeRoot: root, repositories, errors,
    duplicateCheckouts: [...origins.entries()].filter(([, copies]) => copies.length > 1)
      .map(([originFingerprint, copies]) => ({ originFingerprint, paths: copies.sort(), action: 'review-only' })) };
}

export function staleWorktrees(report, now) {
  return report.repositories.flatMap(repo => repo.worktrees.filter(tree => tree.action === 'kept' && tree.exists === true
    && tree.createdMs !== null && now - tree.createdMs > ALERT_AGE
    && ((repo.originCommit && tree.unmergedCommits > 0) || tree.uncommitted > 0)));
}

function persistReport(ctx, report) {
  const dir = path.join(brainDir(ctx), 'logs');
  const target = path.join(dir, 'git-worktree-sweep.json');
  const temp = `${target}.${randomUUID()}.tmp`;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    writeFileSync(temp, JSON.stringify(report, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    renameSync(temp, target);
  } finally { rmSync(temp, { force: true }); }
  return target;
}

function alertOldWork(ctx, report, now) {
  const old = staleWorktrees(report, now);
  if (!old.length) return null;
  const signature = createHash('sha256').update(JSON.stringify(old.map(row => row.path).sort())).digest('hex').slice(0, 16);
  const args = ['alerts', 'send', '--title', `Old Git worktrees need review on ${report.host}`,
    '--message', `${old.length} linked worktree(s) older than seven days still hold commits or file changes. See the local Git worktree sweep report.`,
    '--source', 'git', '--event-id', `git-worktree-${report.host}-${report.observedAt.slice(0, 10)}-${signature}`];
  try { tr(ctx, args); return { sent: true, count: old.length }; }
  catch { return { sent: false, count: old.length, error: 'Operator alerts delivery failed' }; }
}

function describe(report) {
  return [`Git worktree sweep on ${report.host}${report.apply ? '' : ' (preview)'}`,
    ...report.errors.map(error => error.error),
    ...report.duplicateCheckouts.map(group => 'Independent checkouts of the same origin (review only): ' + group.paths.join(', ')),
    ...report.repositories.flatMap(repo => [
      ...repo.errors.map(error => `${repo.path}: ${error}`),
      ...repo.worktrees.map(tree => `${tree.action} ${tree.path} (${tree.branch ?? 'detached HEAD'}, ${tree.placement}): ${tree.reasons.join(', ')}${describeStashes(tree)}`),
    ]),
    ...(report.reportPath ? [`Report: ${report.reportPath}`] : []),
  ].join('\n');
}

function describeStashes(tree) {
  return tree.stashes?.length
    ? ` | Shared stashes: ${tree.stashes.map(stash => `${stash.selector} (${stash.oid}) ${stash.description}`).join(', ')}`
    : '';
}

async function run(args, ctx) {
  try {
    const { values } = parseArgs({ args, options: {
      apply: { type: 'boolean' }, scheduled: { type: 'boolean' }, 'min-idle-hours': { type: 'string', default: '6' },
    } });
    const idleHours = Number(values['min-idle-hours']);
    if (!/^\d+(?:\.\d+)?$/.test(values['min-idle-hours']) || !Number.isFinite(idleHours * HOUR_MS)) {
      throw new Error('Supply a nonnegative number for --min-idle-hours');
    }
    if (values.scheduled && !values.apply) throw new Error('--scheduled requires --apply');
    const now = Date.now();
    const report = sweepWorktrees(ctx, { apply: values.apply, idleHours, now });
    if (values.scheduled) report.alert = alertOldWork(ctx, report, now);
    if (report.alert?.sent === false) report.ok = false;
    if (values.apply) {
      try { report.reportPath = persistReport(ctx, report); }
      catch { report.errors.push({ error: 'Could not save the worktree sweep report' }); report.ok = false; }
    }
    if (values.scheduled && !report.ok) {
      report.status = 'review';
      report.reviewSummary = 'Worktree sweep completed with incomplete coverage. Read the local sweep report.';
    }
    output(ctx, report, describe(report));
    return report.ok ? 0 : values.scheduled ? 2 : 1;
  } catch (error) { return failure(ctx, error); }
}

export const operations = {
  'worktree-sweep': { summary: 'Preview or remove safe linked worktrees across registered repositories',
    usage: 'worktree-sweep [--apply] [--min-idle-hours n] [--json]', run },
};

function ancestry(local, tip, base) {
  return local.git(['merge-base', '--is-ancestor', tip, base]).status;
}

export function removeLandedWorktree(ctx, directory) {
  const trees = listWorktrees(ctx);
  const tree = trees.slice(1).find(entry => entry.path === directory);
  if (!tree) throw new Error('Target is not a registered linked worktree of this repository');
  const local = checkoutContext(ctx, trees[0].path);
  const ref = defaultBranch(local)?.refs.find(item => item.startsWith('refs/heads/'));
  const result = { ok: true, path: directory, removed: false };
  if (!ref) return { ...result, reason: 'cannot verify the local default branch' };
  const options = { local, otherTrees: trees, refs: [ref], stashes: stashEntries(local), idleMs: null,
    now: Date.now(), processes: processSnapshot({ openFiles: true }), openFiles: true,
    registeredPaths: registeredRepositories(ctx).directories, pluginPaths: livePluginTargets(ctx) };
  const row = classify(tree, options);
  if (row.action !== 'would-remove') return { ...result, reason: row.reasons.join(', ') };
  const removed = checkedRemoval(row, options);
  if (removed.error) throw new Error(removed.error);
  return removed.action === 'removed' ? { ...result, removed: true } : { ...result, reason: removed.reasons.join(', ') };
}

let landing;
export const guards = [{
  name: 'landed worktree cleanup',
  before(args, ctx) {
    landing = null;
    const call = invocation(args, ctx);
    if (!['merge', 'commit'].includes(call.command) || helpOnly(args)) return;
    try {
      if (call.command === 'commit') {
        const pending = call.ctx.git(['rev-parse', '--verify', '--quiet', 'MERGE_HEAD']);
        if (pending.status !== 0) return;
      }
      const root = gitText(call.ctx, ['rev-parse', '--show-toplevel']).replace(/\n$/, '');
      const local = checkoutContext(ctx, root);
      const base = defaultBranch(local);
      if (!base) return;
      const ref = `refs/heads/${base.name}`;
      if (local.git(['symbolic-ref', '--quiet', 'HEAD']).stdout?.trim() !== ref) return;
      const before = gitText(local, ['rev-parse', '--verify', ref]).trim();
      const candidates = listWorktrees(local).slice(1).filter(tree => tree.branch && tree.head && ancestry(local, tree.head, before) === 1);
      if (candidates.length) landing = { local, ref, before, candidates };
    } catch { /* A read failure must not interfere with the merge itself. */ }
  },
  after(_args, _ctx, status) {
    const started = landing;
    landing = null;
    if (!started || status !== 0) return;
    const { local, ref, before, candidates } = started;
    const tip = gitText(local, ['rev-parse', '--verify', ref]).trim();
    if (tip === before || local.git(['symbolic-ref', '--quiet', 'HEAD']).stdout?.trim() !== ref) return;
    const otherTrees = listWorktrees(local);
    let stashes = [];
    try { stashes = stashEntries(local); }
    catch { console.error('Could not verify shared stashes'); }
    const processes = processSnapshot();
    const options = { local, refs: [tip], otherTrees, stashes, processes, idleMs: null, now: Date.now(),
      registeredPaths: registeredRepositories(local.rootContext).directories, pluginPaths: livePluginTargets(local.rootContext) };
    for (const old of candidates) {
      const tree = otherTrees.find(row => row.path === old.path && row.branch === old.branch && row.head === old.head);
      if (!tree || ancestry(local, old.head, tip) !== 0) continue;
      const row = classify(tree, options);
      if (row.action !== 'would-remove') {
        console.error(`Kept worktree ${row.path}: ${row.reasons.join(', ')}`);
        continue;
      }
      const result = checkedRemoval(row, options);
      console.error(result.action === 'removed' ? `Removed landed worktree ${row.path}${describeStashes(result)}`
        : `Kept worktree ${result.path}: ${result.reasons.join(', ')}`);
    }
  },
}];
