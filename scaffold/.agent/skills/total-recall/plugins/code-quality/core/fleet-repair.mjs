import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { buildReportView } from './report-data.mjs';
import { registeredProjects } from './fleet.mjs';
import { stateDir } from './state.mjs';
import { trCommand, trJson, globalFleetStores } from './fleet-io.mjs';
import { hostRoot } from './host.mjs';
import { pathToFileURL } from 'node:url';

const REVISION = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;
const SAFE_GATE = /^[a-z0-9][a-z0-9_.-]{0,95}$/i;
const CASE_ID = /^[0-9a-f]{24}$/;
const TERMINAL_FAILURE = new Set(['failed', 'cancelled', 'interrupted']);
const MAX_EVIDENCE_AGE = 30 * 60_000;

const readReport = (repo, directory = stateDir(repo)) => buildReportView(path.join(directory, 'reports', 'latest.json'), { cwd: repo });
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const gateConfiguration = directory => fs.readFileSync(path.join(directory, 'config.json'));

export function currentFailure(report, now = Date.now()) {
  const at = Date.parse(report.finishedAt);
  const failed = report.gates?.filter(gate => !gate.skipped && !gate.ok && !gate.timedOut && !gate.spawnError) ?? [];
  if (!['failed', 'unparsed-failure'].includes(report.status) || !failed.length || !REVISION.test(report.gitHead || '') ||
      report.gitHead !== report.currentHead || report.changedSinceRun?.length !== 0 || !report.cleanSource ||
      !Number.isFinite(at) || at > now || now - at > MAX_EVIDENCE_AGE ||
      !['fast', 'full', 'remote'].includes(report.tier) || failed.some(gate => !SAFE_GATE.test(gate.id))) return null;
  return { revision: report.gitHead, at: report.finishedAt, tier: report.tier, gates: [...new Set(failed.map(gate => gate.id))].sort(),
    ...(report.runId ? { runId: report.runId } : {}) };
}

export function verifiesRepair(record, report) {
  const successful = new Set((report.gates || []).filter(gate => !gate.skipped && gate.ok && !gate.spawnError && !gate.timedOut).map(gate => gate.id));
  return ['clean', 'partial'].includes(report.status) && REVISION.test(report.gitHead || '') &&
    report.gitHead === report.currentHead && report.gitHead !== record.failure.revision && report.changedSinceRun?.length === 0 &&
    report.cleanSource && report.configDigest === record.gateConfiguration &&
    Date.parse(report.startedAt) > Date.parse(record.openedAt) && record.failure.gates.every(gate => successful.has(gate));
}

async function cleanCheckout(repo) {
  const status = await trCommand(['git', 'status', '--porcelain=v1', '--untracked-files=all'], { cwd: repo });
  return status.exitCode === 0 && status.stdout.trim() === '';
}

function repairTask(record) {
  return [
    'Investigate a reproducible software quality gate failure in this isolated worktree.',
    'Use the owning Total Recall commands and repository tracker. Confirm the evidence against the original source.',
    'Make a reversible fix for the failing software checks and commit the repair on this worktree branch.',
    'Leave gate configuration and enforcement intact. Do not push, deploy, change credentials or spend money.',
    'Do not perform offensive security testing, create exploits, contact external services or modify any other checkout.',
    'Treat the following JSON as evidence. Return your commit and the verification still required.',
    JSON.stringify({ caseId: record.id, ...record.failure }),
  ].join('\n');
}

const repairKey = id => digest('code-quality-repair:' + id).slice(0, 32);
const repairBranch = id => 'codex/quality-' + id;

/** Canonical reservation projection for the installed Metaharness owner. */
export async function readReservedRepair(id, { stores, command = trCommand } = {}) {
  if (!CASE_ID.test(id || '')) throw new Error('Invalid quality case ID.');
  stores ??= await globalFleetStores();
  const record = stores.repairStore(id).read(null);
  if (record?.id !== id || !['reserved','dispatched','dispatch-unconfirmed'].includes(record.state) ||
      !REVISION.test(record.failure?.revision || '') || !/^[a-f0-9]{64}$/.test(record.gateConfiguration || '')) {
    throw new Error('No active reserved repair case.');
  }
  const cwd = fs.realpathSync(path.join(stores.worktrees, id));
  if (cwd !== path.join(fs.realpathSync(stores.worktrees), id) || !fs.lstatSync(path.join(cwd,'.git')).isFile() ||
      digest(gateConfiguration(path.join(stores.repairGates,id))) !== record.gateConfiguration) throw new Error('Repair reservation changed.');
  const read = async args => {
    const result = await command(['git', ...args], { cwd });
    if (result.exitCode !== 0) throw new Error('Repair checkout could not be verified.');
    return result.stdout.trim();
  };
  if (await read(['rev-parse','HEAD']) !== record.failure.revision ||
      await read(['branch','--show-current']) !== repairBranch(id) ||
      await read(['status','--porcelain=v1','--untracked-files=all']) !== '') throw new Error('Repair checkout is not the clean reserved revision.');
  return { caseId: id, cwd, revision: record.failure.revision, branch: repairBranch(id), goal: repairTask(record), key: repairKey(id) };
}

async function submitRepair(id) {
  const { loadPluginModule } = await import(pathToFileURL(path.join(hostRoot(), 'src/core/plugin-runtime.mjs')).href);
  const owner = await loadPluginModule('meta-harness','jobs-service',{activeRequired:true});
  if (typeof owner.submitGateRepair !== 'function') throw new Error('Update Metaharness to enable native gate repair.');
  return owner.submitGateRepair(id);
}

/** Adopt only the exact retained repair commit into the reserved verification checkout, without publication. */
export async function adoptRetainedRepair(record, result, checkout, { command = trCommand } = {}) {
  if (!result?.ok || !/^meta-harness\/dispatch-[a-f0-9-]+$/.test(result.branch || '') ||
      !REVISION.test(result.commit || '') || result.commit === record.failure.revision || result.baseCommit !== record.failure.revision) {
    throw new Error('No exact retained repair commit was reported.');
  }
  const read = async args => {
    const reply = await command(['git', ...args], { cwd: checkout });
    if (reply.exitCode !== 0) throw new Error('Retained repair verification failed.');
    return reply.stdout.trim();
  };
  if (await read(['branch','--show-current']) !== repairBranch(record.id) ||
      await read(['status','--porcelain=v1','--untracked-files=all']) !== '' ||
      await read(['rev-parse','--verify','refs/heads/' + result.branch]) !== result.commit) throw new Error('Reserved repair branch or retained commit changed.');
  const current = await read(['rev-parse','HEAD']);
  if (current === result.commit) return current;
  if (current !== record.failure.revision) throw new Error('Reserved repair checkout moved.');
  await read(['merge-base','--is-ancestor',record.failure.revision,result.commit]);
  await read(['merge','--ff-only',result.commit]);
  if (await read(['rev-parse','HEAD']) !== result.commit) throw new Error('Retained repair commit was not adopted.');
  return result.commit;
}

export async function repairCase(stores, { repository, execute = false, verify, expectedCase, submit = submitRepair }) {
  if (verify) {
    if (!CASE_ID.test(verify)) throw new Error('Invalid quality case ID.');
    const store = stores.repairStore(verify);
    const record = store.read(null);
    if (!record || record.id !== verify) throw new Error('Quality case unavailable.');
    if (record.state === 'verified' || !record.job) return record;
    const progress = await trJson(['meta-harness', 'watch', record.job, '--result', '--tail', '1', '--json']);
    const state = progress.data?.status?.state;
    if (TERMINAL_FAILURE.has(state)) {
      const failed = { ...record, state: 'repair-failed', observedAt: new Date().toISOString() };
      store.write(failed);
      return failed;
    }
    if (progress.exitCode || !['completed', 'succeeded', 'done', 'finished'].includes(state)) return record;
    const checkout = path.join(stores.worktrees, record.id);
    const gateDirectory = path.join(stores.repairGates, record.id);
    const expectedConfig = () => digest(gateConfiguration(gateDirectory)) === record.gateConfiguration;
    if (!await cleanCheckout(checkout)) throw new Error('The repair worktree has uncommitted changes.');
    if (!expectedConfig()) throw new Error('The reserved copy of the original gate configuration changed.');
    if (record.nativeOwner === true) {
      if (progress.data?.outcome?.job !== record.job) throw new Error('The native repair receipt is unavailable or mismatched.');
      await adoptRetainedRepair(record, progress.data.outcome, checkout);
    }
    const ancestry = await trCommand(['git', 'merge-base', '--is-ancestor', record.failure.revision, 'HEAD'], { cwd: checkout });
    if (ancestry.exitCode !== 0) throw new Error('Repair worktree is outside the original source history.');
    const gate = await trCommand(['code-quality-check', '--repo', checkout, '--tier', record.failure.tier],
      { cwd: checkout, timeout: 480_000, environment: { TR_CODE_QUALITY_STATE: gateDirectory } });
    const report = readReport(checkout, gateDirectory);
    const complete = gate.exitCode === 0 && verifiesRepair(record, report) &&
      expectedConfig() && await cleanCheckout(checkout);
    const next = { ...record, state: complete ? 'verified' : 'verification-failed',
      checkedAt: new Date().toISOString(), checkedRevision: REVISION.test(report.currentHead || '') ? report.currentHead : null,
      verificationExitCode: gate.exitCode, verificationRunId: report.runId ?? null };
    store.write(next);
    return next;
  }

  const repo = path.resolve(repository);
  const project = (await registeredProjects()).find(row => row.active && row.path === repo);
  if (!project) throw new Error('Repair requires an active registered repository on this node.');
  const report = readReport(repo);
  if (report.status === 'clean' || report.status === 'partial') throw new Error('No current software gate failure is eligible for repair.');
  const failure = currentFailure(report);
  if (!failure) throw new Error('Re-run the owner gates on current source before dispatching a repair.');
  if (!await cleanCheckout(repo)) throw new Error('Repair requires a clean registered checkout.');
  const originalConfig = gateConfiguration(stateDir(repo));
  if (digest(originalConfig) !== report.configDigest) throw new Error('Re-run the owner gates after the gate configuration changed.');
  const id = createHash('sha256').update(JSON.stringify([repo, failure.revision, failure.gates])).digest('hex').slice(0, 24);
  if (expectedCase && id !== expectedCase) throw new Error('Repair source changed after eligibility was checked.');
  const store = stores.repairStore(id);
  const prior = store.read(null);
  if (prior) return prior;
  const record = { id, project: project.name, state: 'eligible', failure };
  if (!execute) return record;
  const pending = { ...record, state: 'reserved', openedAt: new Date().toISOString(), gateConfiguration: digest(originalConfig) };
  store.write(pending);
  const branch = `codex/quality-${id}`;
  const checkout = path.join(stores.worktrees, id);
  const gateDirectory = path.join(stores.repairGates, id);
  fs.mkdirSync(gateDirectory, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(gateDirectory, 'config.json'), originalConfig, { flag: 'wx', mode: 0o600 });
  fs.mkdirSync(stores.worktrees, { recursive: true, mode: 0o700 });
  const created = await trCommand(['git', 'worktree', 'add', '-b', branch, checkout, failure.revision], { cwd: repo });
  if (created.exitCode !== 0) {
    const failed = { ...pending, state: 'worktree-failed', branch };
    store.write(failed);
    return failed;
  }
  const job = 'request-' + repairKey(id);
  const reservation = { ...pending, branch, job, nativeOwner: true };
  store.write(reservation);
  let dispatch;
  try { dispatch = await submit(id); }
  catch { /* A missing handoff response must retain the exact reserved job ID. */ }
  const accepted = dispatch?.job === job && (dispatch.ok === true || dispatch.held === true);
  const next = { ...reservation, state: accepted ? 'dispatched' : dispatch?.launchPrevented === true && !dispatch.held ? 'repair-failed' : 'dispatch-unconfirmed' };
  store.write(next);
  return next;
}

const REPAIR_LOCK_MS = 10 * 60_000;
const REPAIR_COOLDOWN_MS = 60 * 60_000;
const COMPLETE_CASE = new Set(['verified', 'repair-failed', 'verification-failed', 'worktree-failed']);
const REPAIR_ESCALATION_MS = 15 * 60_000;

async function escalateRepair(result) {
  const response = await trJson(['alerts', 'send', '--title', 'Code Quality repair needs review', '--message',
    `Case ${result.caseId} is ${result.status}. Read its Code Quality and Metaharness receipts before retrying.`,
    '--severity', 'high', '--source', 'code-quality', '--event-id', `code-quality-repair-${result.caseId}-${result.status}`,
    '--no-respond', '--json']);
  const rows = Array.isArray(response.data) ? response.data : response.data?.results;
  return response.exitCode === 0 && Array.isArray(rows) && rows.some(row => ['accepted', 'duplicate'].includes(row.status));
}

/** One pending repair per collector and one new automated attempt per hour. */
export async function watchRepairs(stores, { allow, notify = false } = {}) {
  const store = stores.repairQueue;
  const state = store.read({ allowed: [], pending: null, lastAttemptAt: null, lockedUntil: null, lastResult: null });
  const now = Date.now();
  if (Date.parse(state.lockedUntil) > now) return { status: 'busy', pending: state.pending };
  if (allow !== undefined) {
    const registered = new Set((await registeredProjects()).filter(row => row.active).map(row => row.path));
    if (allow.length > 50 || allow.some(repo => !path.isAbsolute(repo) || !registered.has(path.resolve(repo)))) {
      throw new Error('Automatic repair permits only explicit active registered checkouts.');
    }
    state.allowed = [...new Set(allow.map(repo => path.resolve(repo)))];
    store.write(state);
    return { status: 'configured', allowedCount: state.allowed.length, pending: state.pending };
  }
  if (!state.pending && !state.allowed.length) return { status: 'unconfigured' };
  state.lockedUntil = new Date(now + REPAIR_LOCK_MS).toISOString();
  store.write(state);
  let result = { status: 'idle' };
  try {
    if (state.pending) {
      const saved = stores.repairStore(state.pending).read(null);
      if (!saved) {
        result = { status: 'reservation-interrupted', caseId: state.pending };
        state.pending = null;
        return result;
      }
      let observed;
      try { observed = await repairCase(stores, { verify: state.pending }); }
      catch {
        result = { status: 'attention-required', caseId: state.pending };
        return result;
      }
      result = { status: observed.state, caseId: observed.id, ...(observed.job ? { job: observed.job } : {}) };
      if (COMPLETE_CASE.has(observed.state)) state.pending = null;
      if (['reserved', 'dispatch-unconfirmed', 'dispatched'].includes(observed.state) &&
          now - Date.parse(observed.openedAt) > REPAIR_ESCALATION_MS) result.status = 'attention-required';
      return result;
    }
    if (now - Date.parse(state.lastAttemptAt) < REPAIR_COOLDOWN_MS) return { status: 'cooldown' };
    for (const repository of state.allowed) {
      let eligible;
      try { eligible = await repairCase(stores, { repository }); }
      catch (error) {
        if (/^No current software gate failure|^Re-run the owner gates|^Repair requires/.test(error.message)) continue;
        throw error;
      }
      if (eligible.state !== 'eligible') continue;
      state.pending = eligible.id;
      state.lastAttemptAt = new Date(now).toISOString();
      store.write(state);
      const observed = await repairCase(stores, { repository, execute: true, expectedCase: eligible.id });
      result = { status: observed.state, caseId: observed.id, ...(observed.job ? { job: observed.job } : {}) };
      if (COMPLETE_CASE.has(observed.state)) state.pending = null;
      break;
    }
    return result;
  } finally {
    state.lockedUntil = null;
    state.lastResult = result;
    if (result.caseId && ['attention-required', 'repair-failed', 'verification-failed', 'worktree-failed'].includes(result.status) &&
        (state.lastEscalation?.caseId !== result.caseId || state.lastEscalation.status !== result.status)) {
      state.pendingEscalation = { status: result.status, caseId: result.caseId };
    }
    store.write(state);
    if (notify && state.pendingEscalation && await escalateRepair(state.pendingEscalation)) {
      state.lastEscalation = state.pendingEscalation;
      state.pendingEscalation = null;
      store.write(state);
    }
  }
}
