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
import { closeOutJob } from './closeout.mjs';
import { continuationTimeoutMs } from './dispatch-request.mjs';

export async function continueJob(target, text, { fork = false, atTurn, dispatchFn, reviewFn, execFileFn = promisify(execFile), timeoutMs = 30000,
  deadlineMs, background = false } = {}) {
  const job = resolveJob(target);
  if (!fork && !job.result) throw new Error('Resume requires a finished job; use reply for a running job.');
  if (typeof text !== 'string' || !text.trim()) throw new Error('A continuation message is required.');
  const owner = job.result?.execution?.node || job.record?.node;
  if (owner && owner !== 'local') {
    const quote = value => `'${String(value).replaceAll("'", "'\\''")}'`;
    const argv = [fork ? 'fork' : 'resume', job.result?.execution?.remoteJob || job.record?.remoteJob || job.id, ...(fork ? atTurn ? ['--at', atTurn] : [] : [text]),
      ...(deadlineMs !== undefined ? ['--timeout-ms', String(deadlineMs)] : []), '--json'];
    const report = await execFileFn(process.env.TOTAL_RECALL_BIN || 'total-recall', ['mesh', 'exec', owner,
      `total-recall meta-harness ${argv.map(quote).join(' ')}`], { encoding: 'utf8', timeout: 600000 });
    return JSON.parse(report.stdout);
  }
  const attempt = job.result?.attempts?.at(-1) || job.result;
  const file = attempt?.progressFile || job.result?.progressFile || path.join(configDir(), 'jobs', `${job.id}.events.jsonl`);
  let saved, status;
  try {
    saved = JSON.parse(fs.readFileSync(file.replace('.events.jsonl', '.session.json'), 'utf8'));
    status = JSON.parse(fs.readFileSync(file.replace('.events.jsonl', '.status.json'), 'utf8'));
  } catch { throw new Error('This job has no stored session.'); }
  saved.request = { ...saved.request,
    timeoutMs: continuationTimeoutMs({ override: deadlineMs, saved: saved.request?.timeoutMs, background }) };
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
    const result = await dispatchWithReceipt({ ...saved.request, sessionId, cwd: saved.workspace, contextCwd: saved.workspace,
      contextTask: text, prompt: text, permissions: saved.request?.permissions || { read: true, write: true } },
      { dispatchFn, reviewFn, role: 'Resume', manageWrites: true });
    return { ...result, parentJob: job.id, workspace: saved.workspace };
  }
  const cwd = saved.workspace;
  const newBranch = fork || Boolean(landed);
  const branch = newBranch ? `meta-harness/${fork ? 'fork' : 'resume'}-${randomUUID()}` : parentBranch;
  const ref = landed || parentBranch || 'HEAD';
  const recordedBase = landed || job.result?.baseCommit;
  const legacyBase = !recordedBase && parentBranch ? runWorktreeGit(cwd, ['merge-base', 'HEAD', ref]) : null;
  if (legacyBase && legacyBase.status !== 0) throw new Error('The saved job branch has no common base with this checkout.');
  const directory = createWorktree(cwd, { branch, existingBranch: !newBranch, ref });
  const baseCommit = recordedBase || legacyBase?.stdout.trim() || headCommit(directory);
  const startCommit = headCommit(directory);
  let result, keep = false;
  try {
    provideDependencies(cwd, directory);
    result = await dispatchWithReceipt({ ...saved.request, sessionId, forkSession: fork && Boolean(job.result), atTurn,
      cwd: directory, contextCwd: cwd, contextTask: text, prompt: text, isolated: true,
      permissions: { read: true, write: true } }, { dispatchFn, role: fork ? 'Fork' : 'Resume' });
    const commit = commitAll(directory, `meta-harness: ${fork ? 'fork' : 'resume'} ${job.id}`) || headCommit(directory);
    result = { ...result, parentJob: job.id, branch, baseCommit,
      ...(result.ok ? { commit } : commit !== startCommit ? { wip: commit } : {}) };
  } catch (error) {
    keep = Boolean(gitPointerProblem(directory)) || isDirty(directory);
    return { ok: false, error: error.message, branch, ...(keep ? { keptWorktree: directory } : {}) };
  } finally { if (!keep) removeWorktree(cwd, directory); }
  if (!result.ok) return result;
  const closeout = await closeOutJob({ cwd, branch, baseCommit, commit: result.commit, author: saved.request.agent, task: text,
    evidence: { goalCheck: result.goalCheck }, dispatchFn, reviewFn, allowUnknownAuth: saved.request.allowUnknownAuth === true });
  return { ...result, ...closeout };
}
