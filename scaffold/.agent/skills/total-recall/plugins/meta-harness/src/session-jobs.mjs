/** Continue a stored job on its branch, without reusing a deleted checkout. */
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { configDir } from './paths.mjs';
import { resolveJob } from './jobs.mjs';
import { appendCommand, jobPaths } from './control.mjs';
import { createWorktree, removeWorktree, commitAll, gitPointerProblem, isDirty, provideDependencies, headCommit, runWorktreeGit } from './worktree.mjs';
import { dispatchWithReceipt } from './dispatch.mjs';
import { ORCHESTRATOR_ISSUED_FLAG, orchestratorMarker, runInOrchestratorContext, isOrchestratorContext } from './submission-guard.mjs';
import { closeOutJob } from './closeout.mjs';
import { continuationTimeoutMs } from './dispatch-request.mjs';
import { runQualityGate } from './gate.mjs';
import { lessonWorkerTools } from './session/run.mjs';

function readSavedSession(file) {
  if (typeof file !== 'string' || !file.endsWith('.events.jsonl')) return null;
  try {
    return {
      saved: JSON.parse(fs.readFileSync(file.replace('.events.jsonl', '.session.json'), 'utf8')),
      status: JSON.parse(fs.readFileSync(file.replace('.events.jsonl', '.status.json'), 'utf8')),
    };
  } catch (error) {
    if (error.code === 'ENOENT' || error instanceof SyntaxError) return null;
    throw error;
  }
}

function routedSession(job, attempt) {
  const workspace = attempt.workspace || job.result.workspace || job.record?.cwd;
  for (const file of [jobPaths(job.id).events, attempt.progressFile]) {
    const receipt = readSavedSession(file);
    if (receipt?.status?.session_id !== attempt.sessionId || receipt.saved?.branch !== attempt.branch ||
        receipt.status.harness !== attempt.harness || receipt.saved.request?.agent !== attempt.harness ||
        !path.isAbsolute(receipt.saved.workspace || '') || (workspace && receipt.saved.workspace !== workspace)) continue;
    return receipt;
  }
  throw new Error('The recorded route has no matching resumable session.');
}

/**
 * The continuation engine. It runs inside the orchestrator context so its resume or fork launch is an internal
 * submission; the operator-facing `resume` and `fork` CLI arms are allowed and enter the same context.
 */
export async function continueJob(target, text, options = {}) {
  if (isOrchestratorContext()) return continueJobInContext(target, text, options);
  return runInOrchestratorContext(() => continueJobInContext(target, text, options));
}

async function continueJobInContext(target, text, { fork = false, atTurn, dispatchFn, reviewFn, execFileFn = promisify(execFile), timeoutMs = 30000,
  deadlineMs, background = false, recordedAttempt, gate = false, gateOptions, includedUsageOnly = false, lesson = false } = {}) {
  const job = recordedAttempt ? { id: target, result: recordedAttempt } : resolveJob(target);
  const retryId = recordedAttempt || includedUsageOnly ? target : undefined;
  if (!fork && !job.result) throw new Error('Resume requires a finished job; use reply for a running job.');
  if (typeof text !== 'string' || !text.trim()) throw new Error('A continuation message is required.');
  const owner = job.result?.execution?.node || job.record?.node;
  if (owner && owner !== 'local') {
    const quote = value => `'${String(value).replaceAll("'", "'\\''")}'`;
    const argv = [fork ? 'fork' : 'resume', job.result?.execution?.remoteJob || job.record?.remoteJob || job.id, ...(fork ? atTurn ? ['--at', atTurn] : [] : [text]),
      ...(deadlineMs !== undefined ? ['--timeout-ms', String(deadlineMs)] : []),
      // The peer runs a fresh process: an orchestrator-owned continuation carries the named context.
      ...(isOrchestratorContext() ? [ORCHESTRATOR_ISSUED_FLAG] : []), '--json'];
    const report = await execFileFn(process.env.TOTAL_RECALL_BIN || 'total-recall', ['mesh', 'exec', owner,
      `total-recall meta-harness ${argv.map(quote).join(' ')}`], { encoding: 'utf8', timeout: 600000 });
    return JSON.parse(report.stdout);
  }
  const routedAttempt = Array.isArray(job.result?.attempts) ? job.result.attempts.findLast(attempt =>
    attempt.sessionId && attempt.branch && attempt.harness && (!job.result.branch || attempt.branch === job.result.branch)) : null;
  const attempt = routedAttempt || job.result?.attempts?.at(-1) || job.result;
  const file = attempt?.progressFile || job.result?.progressFile || path.join(configDir(), 'jobs', `${job.id}.events.jsonl`);
  const stored = routedAttempt ? routedSession(job, routedAttempt) : readSavedSession(file);
  if (!stored) throw new Error('This job has no stored session.');
  const { saved, status } = stored;
  if (saved.request?.ephemeral === true) throw new Error('This was an ephemeral planning session; resume the owning orchestration, not the disposed native thread.');
  if (recordedAttempt && (saved.workspace !== recordedAttempt.workspace ||
      saved.branch !== recordedAttempt.branch || status.session_id !== recordedAttempt.sessionId)) {
    throw new Error('The saved session does not match the orchestration attempt.');
  }
  saved.request = { ...saved.request,
    timeoutMs: recordedAttempt ? deadlineMs ?? saved.request?.timeoutMs
      : continuationTimeoutMs({ override: deadlineMs, saved: saved.request?.timeoutMs, background }) };
  let sessionId = attempt?.sessionId || status.session_id;
  if (!sessionId) throw new Error('This job has no resumable session ID.');
  if (fork && !job.result) {
    const delivery = await appendCommand(job.id, { type: 'fork', atTurn });
    const deadline = Date.now() + timeoutMs;
    let event;
    while (!event && Date.now() < deadline) {
      const rows = fs.readFileSync(jobPaths(job.id).events, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse);
      const ack = rows.find(row => row.commandId === delivery.command.id && row.kind === 'ack');
      if (ack?.ok === false) throw new Error(ack.text);
      event = rows.find(row => row.commandId === delivery.command.id && row.kind === 'fork');
      if (!event) await new Promise(resolve => setTimeout(resolve, 20));
    }
    if (!event?.sessionId) throw new Error('Fork did not return a session ID before the timeout.');
    sessionId = event.sessionId;
  }
  const landed = job.result?.landing?.branchDeleted ? job.result.landing.commit : null;
  const parentBranch = landed ? null : attempt?.branch || job.result?.branch || saved.branch;
  if (!fork && !landed && (!parentBranch || !parentBranch.startsWith('meta-harness/'))) {
    // Legacy jobs can have a saved session without a Git job branch.
    if (!saved.workspace) throw new Error('This job has no saved job branch or workspace.');
    if (includedUsageOnly && !fs.existsSync(saved.workspace)) throw new Error('The recorded workspace for this quota recovery is unavailable.');
    const result = await dispatchWithReceipt({ ...saved.request, sessionId, cwd: saved.workspace, contextCwd: saved.workspace,
      contextTask: text, prompt: text, permissions: saved.request?.permissions || { read: true, write: true } },
      { dispatchFn, reviewFn, role: 'Resume', manageWrites: true, retryId, includedUsageOnly, orchestratorMarker: orchestratorMarker() });
    return { ...result, parentJob: job.id, workspace: saved.workspace };
  }
  const cwd = saved.workspace;
  const newBranch = fork || Boolean(landed);
  const branch = newBranch ? `meta-harness/${fork ? 'fork' : 'resume'}-${randomUUID()}` : parentBranch;
  // A job-end sweep removes a saved branch that held nothing unlanded or that a later branch carries.
  // Its commits remain, so the same branch name is recreated at the job's recorded commit.
  const swept = !newBranch && Boolean(parentBranch) &&
    runWorktreeGit(cwd, ['rev-parse', '-q', '--verify', `refs/heads/${parentBranch}^{commit}`]).status !== 0;
  const sweptCommit = swept ? [job.result?.commit, job.result?.wip, attempt?.commit, attempt?.wip, job.result?.baseCommit]
    .find(commit => commit && runWorktreeGit(cwd, ['cat-file', '-e', `${commit}^{commit}`]).status === 0) : null;
  if (swept && recordedAttempt && !sweptCommit) throw new Error('The recorded continuation branch and commit are unavailable.');
  const ref = landed || (swept ? sweptCommit : parentBranch) || 'HEAD';
  const recordedBase = landed || job.result?.baseCommit;
  const legacyBase = !recordedBase && parentBranch ? runWorktreeGit(cwd, ['merge-base', 'HEAD', ref]) : null;
  if (legacyBase && legacyBase.status !== 0) throw new Error('The saved job branch has no common base with this checkout.');
  const directory = createWorktree(cwd, { branch, existingBranch: !newBranch && !swept, ref });
  const baseCommit = recordedBase || legacyBase?.stdout.trim() || headCommit(directory);
  const startCommit = headCommit(directory);
  let result, keep = false;
  try {
    provideDependencies(cwd, directory);
    const progressFile = recordedAttempt ? path.join(path.dirname(file), `resume-${randomUUID()}.events.jsonl`) : undefined;
    // Antigravity binds each saved --conversation to its original Command Working Directory.
    // Continuing in a newly created temp worktree must start a fresh agy session on the same
    // saved branch so shell commands run inside `directory` instead of the deleted prior checkout.
    const reuseSessionId = saved.request.agent === 'agy' ? undefined : sessionId;
    const continuationPrompt = saved.request.agent === 'agy'
      ? `Continuing saved branch ${branch} in a fresh isolated checkout (${directory}). Prior commits from the previous attempt are already on this branch.\n\n${text}`
      : text;
    result = await dispatchWithReceipt({ ...saved.request, ...(lesson ? lessonWorkerTools(saved.request.agent) : {}),
      ...(reuseSessionId ? { sessionId: reuseSessionId } : {}), forkSession: fork && Boolean(job.result), atTurn, branch,
      cwd: directory, contextCwd: cwd, contextTask: text, prompt: continuationPrompt, isolated: true,
      ...(progressFile ? { progressFile } : {}),
      permissions: { read: true, write: true } }, { dispatchFn, role: fork ? 'Fork' : 'Resume', retryId,
      includedUsageOnly: lesson || saved.request.includedPlanOnly === true || includedUsageOnly,
      orchestratorMarker: orchestratorMarker() });
    if (result.ok && gate) {
      const verification = await runQualityGate(directory, gateOptions);
      result = { ...result, gate: verification, ...(verification.passed ? {} : {
        ok: false, failureKind: 'gate', error: verification.summary || 'The quality gate did not pass.',
      }) };
    }
    const commit = commitAll(directory, `meta-harness: ${fork ? 'fork' : 'resume'} ${job.id}`) || headCommit(directory);
    result = { ...result, parentJob: job.id, branch, baseCommit,
      ...(recordedAttempt && result.failureKind === 'quota' ? { quotaCheckpoint: {
        branch, commit, baseCommit, harness: saved.request.agent, model: saved.request.model ?? null,
      } } : {}),
      ...(result.ok ? { commit } : commit !== startCommit ? { wip: commit } : {}) };
  } catch (error) {
    keep = Boolean(gitPointerProblem(directory)) || isDirty(directory);
    return { ok: false, error: error.message, branch, ...(keep ? { keptWorktree: directory } : {}) };
  } finally { if (!keep) removeWorktree(cwd, directory); }
  if (!result.ok) return result;
  const closeout = await closeOutJob({ cwd, branch, baseCommit, commit: result.commit, author: saved.request.agent, task: text,
    evidence: { goalCheck: result.goalCheck, gate: result.gate }, dispatchFn, reviewFn, retryId,
    ...(lesson ? { autoLand: false } : {}),
    includedUsageOnly: lesson || saved.request.includedPlanOnly === true, allowUnknownAuth: saved.request.allowUnknownAuth === true });
  return { ...result, ...closeout };
}
