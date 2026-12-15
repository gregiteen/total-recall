import fs from 'node:fs';
import { AsyncLocalStorage } from 'node:async_hooks';
import { PEER_ADMISSION_FLAG, verifyPeerAdmission } from './src/peer-admission.mjs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { configDir } from './src/paths.mjs';
import { inspectAgents, getActiveAdapters, getCustomAdaptersDirs, loadCustomAdapters, validateCustomAdapter, adapterPath } from './src/worker.mjs';
import { inspectNode, listTargets, executeCommand, executeOnNode, hostModule, readPeerMetaHarness } from './src/executor.mjs';
import { DOC_SOURCES } from './src/documentation.mjs';
import { runDocumentationCommand } from './src/documentation-authority.mjs';
import { manageRuntime, validateRuntimeOperation } from './src/runtime.mjs';
import { dispatchRequest, launchBackgroundDispatch, launchDetachedJob, offloadHeldDispatch, runDispatch } from './src/background-dispatch.mjs';
import { briefPathRefusal } from './src/brief-paths.mjs';
import { PRIORITIES, readOnlyDispatch } from './src/dispatch-request.mjs';
import { setupIntegrations } from './src/setup.mjs';
import { maintainIntegrations } from './src/maintenance.mjs';
import { inspectUpstreamFleet, getAgentChangelog } from './src/tracker.mjs';
import { inspectQuotas, getBenchmarks, routeTask } from './src/router.mjs';
import { coordinateTask } from './src/coordinator.mjs';
import { executeRoutedTask } from './src/cascade.mjs';
import { isLocalExecutionNode, resolvePool } from './src/pool.mjs';
import { checkAlerts, evaluateRunawayBreakers, notifyAlert, priorityCacheProjects } from './src/alerts.mjs';
import { learnFromHistory, voidReceipts } from './src/learner.mjs';
import { decomposeTask } from './capability/index.mjs';
import { listThreads, getThread, createThread, updateThread, closeThread, deleteThread, cleanupFixtureThreads } from './src/threads.mjs';
import { readReviews } from './src/reviews.mjs';
import { executeCodeReview } from './src/review.mjs';
import { stopOnTermination, finishCancellation } from './src/termination.mjs';
import { cancellationResult, readProgressStatus } from './src/worker.mjs';
import { startJob, recordHeldJob, newJobId, cancelJob, exactJob, isProjectManagerTrackingTitle, resolveJob, jobForBranch, jobSuccessors, jobSummary } from './src/jobs.mjs';
import { heldForCapacity, readCapacityStatus, readDiskAdmission, readFleetCapacity, readManagedJobCount, reserveCapacity } from './src/capacity.mjs';
import { appendAgentMessage, appendCommand, readAgentMessages, waitingRequests } from './src/control.mjs';
import { readCallerContext } from './src/caller-context.mjs';
import { sessionOptions } from './src/session/run.mjs';
import { placementOptions, workspaceProjectId } from './src/fleet-placement.mjs';
import { continueJob } from './src/session-jobs.mjs';
import { manualOrchestrationRefusal } from './src/configuration.mjs';
import { ORCHESTRATOR_ISSUED_FLAG, SUBMISSION, requireOrchestratorSubmission, runInOrchestratorContext, submissionDetail, submissionProvenance } from './src/submission-guard.mjs';

import { chatTarget, setChatDefault } from './src/chat.mjs';

const peerInput = new AsyncLocalStorage();
const VALUE_FLAGS = ['--result-schema-json', '--goal', '--max-turns', '--max-budget-usd', '--max-tokens', '--result-schema', '--at', '--node', '--mode', '--orchestrator', '--branch', '--reviewer', '--thread', '--status', '--platform', '--agent', '--url', '--query', '--tier', '--threshold', '--author', '--explorer', '--architect', '--implementer', '--verifier', '--title', '--summary', '--cwd', '--tools', '--setting-sources', '--model', '--name', '--tail', '--timeout-ms', '--void', '--reason', '--approvals', '--question-timeout-ms', '--brains'];
VALUE_FLAGS.push('--k', '--repeats', '--catalog-samples', '--corpus', '--baseline', '--min-recall', '--min-mrr', '--max-p95-ms', '--max-recall-drop', '--core-root');
VALUE_FLAGS.push('--background-key');
VALUE_FLAGS.push('--enable', '--disable', '--max-usage-percent');
VALUE_FLAGS.push('--configuration');
VALUE_FLAGS.push('--ids', '--fingerprint', '--resets-at');
VALUE_FLAGS.push('--peer-workspaces', '--sandbox-workspace');
VALUE_FLAGS.push('--root', '--repo', '--missing', '--land');
VALUE_FLAGS.push('--set');
VALUE_FLAGS.push('--priority', '--role', '--exclude-harnesses', '--limit', '--kind', '--urgency');
const EVALUATION_FLAGS = ['--baseline', '--candidate', '--node', '--source', '--verify-node', '--verify-source'];
VALUE_FLAGS.push(...EVALUATION_FLAGS.filter(flag => !VALUE_FLAGS.includes(flag)));
const BOOLEAN_VALUES = ['true', 'false'];
// A retry of a read-only dispatch on a busy node first offers the work to the mesh.
let placeReadOnlyRetry = false;

/** A boolean flag is on when present, unless an explicit `false` follows it (`--background false`). */
export function flagOn(args, name) {
  const index = args.indexOf(name);
  return index >= 0 && args[index + 1] !== 'false';
}

/** Removes a boolean flag and its optional explicit value. */
export function withoutFlag(args, name) {
  return args.filter((arg, index) => arg !== name && !(BOOLEAN_VALUES.includes(arg) && args[index - 1] === name));
}

export function parseArguments(args) {
  const positional = [];
  for (let index = 1; index < args.length; index += 1) {
    if (VALUE_FLAGS.includes(args[index])) { index += 1; continue; }
    if (args[index].startsWith('--')) {
      // A boolean flag may carry an explicit true/false; it is the flag's value, never a positional.
      if (BOOLEAN_VALUES.includes(args[index + 1])) index += 1;
      continue;
    }
    positional.push(args[index]);
  }
  const value = name => {
    const index = args.indexOf(name);
    if (index < 0) return undefined;
    if (!args[index + 1] || args[index + 1].startsWith('--')) throw new Error(`${name} requires a value`);
    return args[index + 1];
  };
  return { positional, value, has: name => flagOn(args, name) };
}

const TASK_OPERATIONS = ['dispatch', 'fork', 'resume', 'usage-retry', 'review'];
const PLAN_OPERATIONS = ['route', 'coordinate', 'orchestrate'];
const WORKER_BLOCKED_OPERATIONS = new Set(['usage-drain', 'evaluation-run', 'profile-evaluation-run', 'profile-study-round']);
const AUTOMATIC_JOB_OPERATIONS = new Set([...WORKER_BLOCKED_OPERATIONS, 'profile-study-regrade']);

// A configuration write carries its values as repeatable `--set key=value`, so it can also run
// through the peer transport, which has no stdin.
function configurationSets(args) {
  const sets = [];
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] !== '--set') continue;
    const raw = args[index + 1];
    if (!raw || raw.startsWith('--') || !raw.includes('=')) throw new Error('--set requires key=value');
    sets.push(raw);
  }
  return sets;
}

function configurationValue(set) {
  const text = set.slice(set.indexOf('=') + 1);
  if (text === 'true') return true;
  if (text === 'false') return false;
  if (/^-?\d+(\.\d+)?$/.test(text)) return Number(text);
  try { return JSON.parse(text); } catch { return text; }
}

function taskMode(args) {
  const [operation] = args;
  const executePlan = PLAN_OPERATIONS.includes(operation) && flagOn(args, '--execute');
  const executes = TASK_OPERATIONS.includes(operation) || executePlan;
  return { executes, detached: executes && flagOn(args, '--background') };
}

// The direct worker-management arms the standing orchestrator-only rule names. `orchestrate` is the
// sanctioned submission command and is never refused; `review` of a diff is an explicit operator control.
const DIRECT_SUBMISSION_OPERATIONS = new Set(['dispatch', 'resume', 'fork', 'usage-retry']);
const EXECUTE_SUBMISSION_OPERATIONS = new Set(['route', 'coordinate']);

/**
 * The shared refusal for a direct submission, or null when this invocation is authorized. Every gated arm
 * calls this before any launch, job log or agent turn.
 */
export function directSubmissionRefusal(operation, args, env = process.env) {
  const direct = DIRECT_SUBMISSION_OPERATIONS.has(operation) ||
    (EXECUTE_SUBMISSION_OPERATIONS.has(operation) && flagOn(args, '--execute'));
  if (!direct) return null;
  const suffix = EXECUTE_SUBMISSION_OPERATIONS.has(operation) ? ' --execute' : operation === 'dispatch' ? ' --stdin' : '';
  const verdict = requireOrchestratorSubmission({ operation, args, env,
    surface: `\`total-recall meta-harness ${operation}${suffix}\`` });
  // The guard answers `true` for an admitted call; this helper answers `null` so callers launch normally.
  return verdict === true ? null : verdict;
}

export function replayArguments(args, workspace) {
  const saved = [...args];
  const cwdIndex = saved.indexOf('--cwd');
  if (cwdIndex >= 0) saved[cwdIndex + 1] = workspace;
  else saved.push('--cwd', workspace);
  return saved;
}

export function portableOrchestration(args) {
  if (args[0] !== 'orchestrate') return false;
  const { has, value } = parseArguments(args);
  return has('--execute') && !has('--background') && value('--node') === undefined &&
    !['--read-only', '--peer-workspaces', '--sandbox-workspace', '--planner-model', '--planner-effort', '--gate', '--help', '-h']
      .some(flag => args.includes(flag));
}

export async function run(argv = [], { backgroundJobId, placementAdmission } = {}) {
  // MCP owns stdin/stdout for its whole lifetime. The CLI result wrapper must stay out of that stream.
  if (argv[3] === 'mcp' && !argv.includes('--help') && !argv.includes('-h')) {
    try { await runOperation(argv); }
    catch (error) { console.error(`Metaharness MCP: ${error.message}`); process.exitCode = 1; }
    return;
  }
  const args = argv.slice(3);
  const [command] = args;
  if (command === 'peer-admission-status') {
    if (args.includes('--help') || args.includes('-h')) return runOperation(argv);
    console.log(JSON.stringify({ ok: true, protocol: 1 }));
    return;
  }
  if (args.includes(PEER_ADMISSION_FLAG)) {
    try {
      if (args.filter(arg => arg === PEER_ADMISSION_FLAG).length !== 1) throw new Error('Duplicate admission flag');
      const original = args.filter(arg => arg !== PEER_ADMISSION_FLAG);
      const raw = fs.readFileSync(0, 'utf8');
      if (Buffer.byteLength(raw) > 150000) throw new Error('Admission packet too large');
      const input = await verifyPeerAdmission({ argv: ['total-recall', 'meta-harness', ...original], cwd: process.cwd(), packet: JSON.parse(raw) });
      return await peerInput.run(input, () => runInOrchestratorContext(() => run([...argv.slice(0, 3), ...original], { backgroundJobId, placementAdmission }), SUBMISSION.ORCHESTRATOR_ISSUED));
    } catch (error) {
      process.exitCode = 1;
      console.log(JSON.stringify({ ok: false, failureKind: 'submission-bypass', launchPrevented: true, error: 'Verified Mesh orchestration admission is required.' }));
      return;
    }
  }
  const { executes, detached } = taskMode(args);
  const help = args.includes('--help') || args.includes('-h');
  if (process.env.TR_META_HARNESS_RUN && !help && (executes || WORKER_BLOCKED_OPERATIONS.has(command) ||
      (command === 'process' && parseArguments(args).positional[0] === 'spawn'))) {
    process.exitCode = 1;
    console.log(JSON.stringify({ ok: false, failureKind: 'worker-submission',
      error: 'A managed worker cannot submit Metaharness jobs. Continue the current assignment.' }));
    return;
  }
  if (!help && (executes || command === 'orchestrate' || AUTOMATIC_JOB_OPERATIONS.has(command) ||
      (command === 'process' && parseArguments(args).positional[0] === 'spawn'))) {
    const refusal = await manualOrchestrationRefusal(command === 'orchestrate' && flagOn(args, '--manual'));
    if (refusal) {
      if (command === 'usage-drain') {
        const { reconcileQueueJobs } = await import('./src/usage-queue.mjs');
        await reconcileQueueJobs();
        console.log(JSON.stringify({ ok: true, status: 'idle', reason: refusal.failureKind }));
      }
      else {
        process.exitCode = 1;
        console.log(JSON.stringify(refusal));
      }
      return;
    }
  }
  // Refuse before reservation, receipt creation or child launch on every direct entry path.
  if (!help) {
    const bypass = directSubmissionRefusal(command, args);
    if (bypass) {
      process.exitCode = 1;
      console.log(JSON.stringify(bypass));
      return;
    }
  }
  if (!backgroundJobId && executes && !detached && !['fork', 'resume'].includes(command) &&
      !args.some(arg => arg === '--help' || arg === '-h') &&
      (['dispatch', 'review'].includes(command) || parseArguments(args).positional.length > 0)) {
    let result;
    try {
      // A direct submission is refused before any job log, detached process or agent launch exists.
      result = directSubmissionRefusal(command, args);
      if (!result) {
      let launch;
      if (command === 'dispatch') {
        const { value } = parseArguments(args);
        const request = dispatchRequest(readDispatchBody(args), commandControls(value), value('--model'), { background: false });
        const refusal = isLocalExecutionNode(request.node) ? briefPathRefusal(request) : null;
        if (refusal) result = refusal;
        else {
          const provenance = submissionProvenance({ args, env: process.env, operation: command });
          launch = await runInOrchestratorContext(() => launchBackgroundDispatch(request, { submission: provenance }), provenance);
          if (!launch.held) console.error(JSON.stringify({ agent: request.agent,
            edits: request.permissions.write ? 'reviewed and pushed to the default branch on success'
              : 'discarded; pass permissions {"read":true,"write":true}, or use route --execute, to preserve them' }));
        }
      } else launch = await detachRun(argv);
      if (launch) result = await observeManagedJob(launch, command);
      }
    }
    catch (error) { result = { ok: false, failureKind: 'process', error: error.message }; }
    // 75 (temporary failure) tells the caller the job is held and will resume, not that it failed.
    if (!result.ok) process.exitCode = result.held ? 75 : result.cancelled ? result.exitCode || 130 : 1;
    console.log(JSON.stringify(result));
    return;
  }
  stopOnTermination();
  let job, result, reservation, preparedDispatch, details, fleetCapacity;
  placeReadOnlyRetry = false;
  const previousJob = process.env.TR_METAHARNESS_JOB;
  try {
    const operation = args[0];
    const { executes, detached } = taskMode(args);
    if (executes && !detached && !args.includes('--help') && !args.includes('-h')) {
      const { positional, value, has } = parseArguments(args);
      if (operation === 'dispatch') {
        preparedDispatch = dispatchRequest(readDispatchBody(args), commandControls(value), value('--model'),
          { background: Boolean(backgroundJobId) });
      }
      const cwd = path.resolve(preparedDispatch?.cwd || value('--cwd') || process.cwd());
      const task = preparedDispatch?.prompt || positional.join(' ');
      const parentJob = ['resume', 'fork', 'usage-retry'].includes(operation) ? positional[0] : undefined;
      details = { id: backgroundJobId || newJobId(), title: preparedDispatch?.title || value('--title'), task, cwd, parentJob,
        ...submissionDetail({ args, env: process.env, operation }),
        ...(operation === 'orchestrate' ? { priority: priorityOption(value) } : preparedDispatch?.priority ? { priority: preparedDispatch.priority } : {}) };
      const retryQueue = operation === 'usage-retry' ? await import('./src/usage-queue.mjs') : null;
      if (retryQueue) {
        const display = await retryQueue.includedJobDisplay(parentJob);
        Object.assign(details, { task: undefined, title: display?.title || 'Retry queued job', repo: display?.repo ?? null });
      }
      const local = isLocalExecutionNode(preparedDispatch?.node || value('--node') || 'local');
      const offloaded = operation === 'orchestrate' && placementOptions({ value, has, controls: orchestrationOptions(value, has) }) ||
        retryQueue && (await retryQueue.offloadedRetries([parentJob], savedOffload)).has(parentJob);
      if (task && !offloaded && (operation === 'orchestrate' || operation === 'usage-retry' ||
          local && (PLAN_OPERATIONS.includes(operation) || operation === 'dispatch'))) {
        const offloadRetry = retryQueue && (await retryQueue.offloadableRetries([parentJob])).has(parentJob);
        const meshRetry = retryQueue && (await retryQueue.meshOrchestrationRetries([parentJob], portableOrchestration)).has(parentJob);
        const readOnly = preparedDispatch ? readOnlyDispatch(preparedDispatch)
          : Boolean(retryQueue && !offloadRetry && (await retryQueue.readOnlyRetries([parentJob])).has(parentJob));
        const admissionCwd = retryQueue ? await retryQueue.includedJobAdmissionWorkspace(parentJob)
          : placementAdmission?.repository ? (await import('./src/mesh-checkout.mjs')).meshCheckoutDiskPath(details.id, cwd)
          : cwd;
        reservation = await reserveCapacity(details.id, { readOnly, cwd: admissionCwd });
        const queue = reservation.release ? null : await import('./src/usage-queue.mjs');
        // A held read-only dispatch retries by offering itself to an admitting mesh node (AH-08).
        if (queue && offloadRetry) {
          placeReadOnlyRetry = true;
        } else if (queue && placementAdmission) {
          result = { ok: false, failureKind: 'host-capacity', launchPrevented: true, capacity: reservation.capacity,
            error: `The destination capacity is held (${reservation.capacity.reasons.join(', ')}).` };
          job = startJob(operation, { ...details, observerOnly: true });
        } else if (queue && (meshRetry || portableOrchestration(args) && await registeredPlacementWorkspace(cwd))) {
          fleetCapacity = true;
        } else if (queue) {
          const replay = preparedDispatch ? { kind: 'host-dispatch', request: preparedDispatch }
            : { kind: 'host-command', operation, argv: replayArguments(args, cwd) };
          result = { ...(operation === 'usage-retry' ? await queue.holdHostRetry(parentJob, reservation.capacity)
            : await queue.holdHostJob({ ...details, workspace: cwd, replay }, reservation.capacity)),
            job: parentJob || details.id };
          recordHeldJob(operation, details, result);
          process.exitCode = result.held ? 75 : result.cancelled ? 130 : 1;
        }
      }
      if (!result) {
        job = startJob(operation, { ...details, observerOnly: Boolean(offloaded || placeReadOnlyRetry || fleetCapacity) });
        process.env.TR_METAHARNESS_JOB = job.job;
        if (placementAdmission) {
          try {
            const workspace = placementAdmission.repository
              ? await (await import('./src/mesh-checkout.mjs')).provisionMeshCheckout(details.id, placementAdmission)
              : (await (await import('./src/jobs-service.mjs')).verifyPlacementWorkspace(placementAdmission)).cwd;
            if (workspace !== cwd) throw new Error('The destination checkout moved before launch.');
            const disk = await readDiskAdmission({ cwd: workspace });
            if (!disk.ok) result = { ok: false, failureKind: 'host-capacity', launchPrevented: true,
              error: 'Destination disk capacity is held after checkout verification.', reasons: disk.reasons };
          } catch (error) {
            result = { ok: false, failureKind: 'peer-admission', launchPrevented: true, error: error.message };
          }
        }
      }
    }
    if (!result && fleetCapacity && operation === 'orchestrate') {
      result = await tryOrchestrationPlacement(args, details.cwd, details.id, {
        hold: capacity => import('./src/usage-queue.mjs').then(queue => queue.holdHostJob({
          ...details, workspace: details.cwd, replay: { kind: 'host-command', operation, argv: replayArguments(args, details.cwd) },
        }, capacity)),
        runLocal: () => runOperation(argv),
      });
    }
    if (!result) result = await runOperation(argv, {
      background: Boolean(backgroundJobId), preparedDispatch, fleetCapacity, placementWorkspace: placementAdmission ? details.cwd : undefined,
    });
  }
  catch (error) {
    const message = String(error?.message || error);
    result = { ok: false, error: message };
    if (backgroundJobId && details && !job) {
      job = startJob(command, details);
      result.failureKind = 'admission-unavailable';
      result.launchPrevented = true;
    }
    if (!argv.includes('--json')) console.error(`meta-harness: ${message}`);
    process.exitCode = 1;
  }
  try {
    result = finishCancellation(result);
    if (result !== undefined) {
      if (job) {
        if (result.execution?.remote && result.job && !result.execution.remoteJob && !result.execution.sessionId) {
          result.execution = { ...result.execution, remoteJob: result.job };
        }
        result = { ...result, job: job.job };
        if (placementAdmission?.repository && result.launchPrevented && !result.queued) {
          (await import('./src/mesh-checkout.mjs')).discardUnusedMeshCheckout(job.job, details.cwd);
        }
      }
      job?.finish(result);
      if (result.held && !backgroundJobId) process.exitCode = 75;
      if (!backgroundJobId) console.log(JSON.stringify(result));
    }
  } finally {
    try { await reservation?.release?.(); }
    finally {
      if (previousJob === undefined) delete process.env.TR_METAHARNESS_JOB;
      else process.env.TR_METAHARNESS_JOB = previousJob;
    }
  }
}

/** Explicitly detached jobs report through the job log and thread. */
async function detachRun(argv) {
  const entry = new URL('./cli.mjs', import.meta.url).href;
  const keyIndex = argv.indexOf('--background-key');
  const key = keyIndex < 0 ? undefined : argv[keyIndex + 1];
  if (keyIndex >= 0 && (!key || !argv.includes('--background'))) throw new Error('Supply --background-key only for a detached job.');
  const command = keyIndex < 0 ? argv : argv.filter((_value, index) => index !== keyIndex && index !== keyIndex + 1);
  const args = [...withoutFlag(command, '--background'), ...(command.includes('--execute') && !command.includes('--wait') ? ['--wait'] : [])];
  const provenance = submissionProvenance({ args: command, env: process.env });
  const child = new URL('./src/detached-admission.mjs', import.meta.url).href;
  return runInOrchestratorContext(() => launchDetachedJob(id => ['--input-type=module', '-e',
    `Promise.all([import(${JSON.stringify(entry)}),import(${JSON.stringify(child)})]).then(([m,a])=>a.runDetachedCommand(${JSON.stringify(args)},${JSON.stringify(id)},undefined,m.run)).catch(e=>{console.error(e.message);process.exitCode=1})`],
    { key, admission: { purpose: 'command', request: [args, null], provenance: provenance || SUBMISSION.ORCHESTRATOR } }), provenance || SUBMISSION.ORCHESTRATOR);
}

async function observeManagedJob(launch, operation) {
  if (launch.held) return launch;
  console.error(JSON.stringify({ job: launch.job, progress: launch.log }));
  const interrupt = () => {
    try { process.kill(launch.pid, 'SIGINT'); } catch { /* The job may have already stopped. */ }
  };
  process.on('SIGINT', interrupt);
  try {
    for (;;) {
      const record = exactJob(launch.job);
      if (record?.result) return record.result;
      try { process.kill(launch.pid, 0); }
      catch (error) {
        if (error.code !== 'ESRCH') throw error;
        const terminal = exactJob(launch.job)?.result;
        if (terminal) return terminal;
        const { orchestrationJob } = await import('./src/usage-queue.mjs');
        const owned = operation === 'orchestrate' && await orchestrationJob(launch.job);
        return { ok: false, job: launch.job, failureKind: 'lost', error: 'The managed process stopped before reporting a result.',
          ...(owned ? { queued: true, queueId: launch.job } : {}) };
      }
      await delay(500);
    }
  } finally {
    process.off('SIGINT', interrupt);
  }
}

export function orchestrationOptions(value, has) {
  return { ...commandControls(value), execute: has('--execute'), orchestrator: value('--orchestrator'),
    ...(has('--manual') ? { manual: true } : {}),
    ...(has('--direct') || has('--no-plan') ? { direct: true } : {}),
    autoReview: has('--auto-review'), gate: has('--gate'), gateOptions: { tier: value('--tier') || 'fast' },
    allowSameFamily: !has('--require-cross-family'), node: value('--node') || 'local', cwd: value('--cwd'),
    allowUnknownAuth: has('--allow-unknown-auth'), model: value('--model'),
    ...(priorityOption(value) ? { priority: priorityOption(value) } : {}),
    ...timeoutOption(value) };
}

/** Queue priority for a held orchestration: critical (operator alerts), high, normal (default) or background. */
function priorityOption(value) {
  const priority = value('--priority');
  if (priority === undefined) return undefined;
  if (!PRIORITIES.includes(priority)) throw new Error(`--priority must be ${PRIORITIES.join(', ')}`);
  return priority;
}

function savedOffload(args) {
  const { value, has } = parseArguments(args);
  try { return Boolean(placementOptions({ value, has, controls: orchestrationOptions(value, has) })); }
  catch { return false; }
}

/** Retain one owner when moving a read-only retry from mesh placement to the local runner. */
async function offloadRetry(request, options) {
  const jobId = process.env.TR_METAHARNESS_JOB;
  const placed = await offloadHeldDispatch(request, jobId);
  if (!placed.fallbackSafe) return placed;
  const reservation = await reserveCapacity(jobId, { readOnly: true, cwd: request.cwd });
  if (!reservation.release) return { ok: false, failureKind: 'host-capacity', launchPrevented: true, capacity: reservation.capacity, error: 'Local fallback capacity is held.' };
  try { return await runDispatch(request, { ...options, jobId }); }
  finally { await reservation.release(); }
}

async function registeredPlacementWorkspace(cwd) {
  try { return Boolean(await workspaceProjectId(cwd)); }
  catch { return false; }
}

async function tryOrchestrationPlacement(args, cwd, id, { hold, runLocal }) {
  const { placeMeshOrchestration } = await import('./src/mesh-orchestration.mjs');
  const placed = await runInOrchestratorContext(() => placeMeshOrchestration(args, cwd));
  if (!placed.fallbackSafe) return placed;
  const reservation = await reserveCapacity(process.env.TR_METAHARNESS_JOB, { cwd });
  if (!reservation.release) {
    const outcome = hold ? await hold(reservation.capacity) : heldForCapacity(id, reservation.capacity);
    return { ...outcome, placementReports: placed.reports };
  }
  try { return await runLocal(); }
  finally { await reservation.release(); }
}

function timeoutOption(value) {
  const raw = value('--timeout-ms');
  if (raw === undefined) return {};
  const timeoutMs = Number(raw);
  if (!Number.isInteger(timeoutMs)) throw new Error('--timeout-ms must be a whole number of milliseconds');
  return { timeoutMs };
}

function commandControls(value) {
  return sessionOptions({ cwd: value('--cwd') || process.cwd(),
    ...(value('--result-schema-json') !== undefined ? { resultSchema: JSON.parse(value('--result-schema-json')) } : {}),
    ...Object.fromEntries([['goal', '--goal'], ['maxTurns', '--max-turns'], ['maxBudgetUsd', '--max-budget-usd'], ['maxTokens', '--max-tokens'],
      ['resultSchema', '--result-schema'], ['questionTimeoutMs', '--question-timeout-ms']]
      .filter(([, flag]) => value(flag) !== undefined).map(([key, flag]) => [key, ['maxTurns', 'maxBudgetUsd', 'maxTokens', 'questionTimeoutMs'].includes(key) ? Number(value(flag)) : value(flag)])) });
}

function readDispatchBody(args) {
  if (!args.includes('--stdin')) throw new Error('Task requests must arrive through stdin: pass --stdin with JSON {agent, cwd, prompt}');
  const input = peerInput.getStore() ?? fs.readFileSync(0, 'utf8');
  if (Buffer.byteLength(input) > 65536) throw new Error('Task request too large');
  return JSON.parse(input);
}

async function runOperation(argv, { background = false, preparedDispatch, originalJobId, fleetCapacity, placementWorkspace } = {}) {
  const args = argv.slice(3); const operation = args[0] || 'status';
  const { positional, value, has } = parseArguments(args);
  const remoteTimeout = () => timeoutOption(value);
  // Help anywhere in the arguments prints usage; it must never run an operation.
  if (operation === 'help' || args.some(arg => arg === '--help' || arg === '-h')) {
    const manifest=JSON.parse(fs.readFileSync(new URL('./plugin.json',import.meta.url),'utf8'));
    console.log('Usage: total-recall meta-harness <operation> [options]  (alias: cli-agents)\nEvery agent receives Total Recall bootstrap before dispatch. Runtime syntax: runtime <agent> <maintenance-command...> [--node ID].\n');
    for(const command of manifest.cli.subcommands)console.log(`  ${command.name} ${(command.args || []).map(arg=>arg.flag?(arg.type==='boolean'?`[${arg.flag}]`:`${arg.flag} <${arg.name}>`):`<${arg.name}>`).join(' ')} — ${command.description}`);
    return;
  }
  if (operation !== 'dispatch' && taskMode(args).detached) return detachRun(argv);
  if (['status', 'inspect', 'setup', 'maintenance', 'docs-status', 'docs-refresh', 'docs-ensure', 'docs-sources', 'docs-search', 'docs-read', 'catalog', 'adapter', 'route', 'coordinate', 'orchestrate', 'dispatch', 'harness'].includes(operation)) {
    try {
      const { hydrateHarnessProviders } = await import('./src/harness-providers.mjs');
      await hydrateHarnessProviders();
    } catch { /* broken or missing optional harness plugins never block Metaharness CLI */ }
  }
  const controls = () => commandControls(value);
  const modelOption = () => (value('--model') === undefined ? {} : { model: value('--model') });
  let result;
  if (operation === 'router-benchmark') {
    const allowed = new Set(['--json', '--save', '--allow-catalog-change', '--core-root', ...['--k', '--repeats', '--catalog-samples', '--corpus', '--baseline', '--min-recall', '--min-mrr', '--max-p95-ms', '--max-recall-drop', '--cwd']]);
    for (const arg of args.slice(1)) if (arg.startsWith('--') && !allowed.has(arg)) throw new Error(`Unsupported router-benchmark flag: ${arg}`);
    if (positional.length) throw new Error('router-benchmark takes flags only');
    const { runRouterBenchmark } = await import('./src/router-benchmark.mjs');
    const numeric = Object.fromEntries([['k', '--k'], ['repeats', '--repeats'], ['catalogSamples', '--catalog-samples'], ['minRecall', '--min-recall'], ['minMrr', '--min-mrr'], ['maxP95Ms', '--max-p95-ms'], ['maxRecallDrop', '--max-recall-drop']].filter(([, flag]) => value(flag) !== undefined).map(([key, flag]) => [key, Number(value(flag))]));
    const json = flag => value(flag) === undefined ? undefined : JSON.parse(fs.readFileSync(value(flag), 'utf8'));
    result = await runRouterBenchmark({ ...numeric, coreRoot: value('--core-root'), allowCatalogChange: has('--allow-catalog-change'), corpus: json('--corpus'), baseline: json('--baseline'), projectRoot: value('--cwd') || process.cwd(), save: has('--save') });
    if (!result.ok) process.exitCode = 1;
  }
  else if (operation === 'evaluation-run') {
    if (positional.length || args.slice(1).some(arg => arg.startsWith('--') && ![...EVALUATION_FLAGS, '--json'].includes(arg))) {
      throw new Error('Evaluation accepts only the declared source and Mesh node flags');
    }
    const { runEvaluationBatch } = await import('./src/evaluation-batch.mjs');
    const batch = await runEvaluationBatch({ baseline: value('--baseline'), candidate: value('--candidate'),
      node: value('--node'), source: value('--source'), verifyNode: value('--verify-node'), verifySource: value('--verify-source') });
    result = { ok: batch.verdict === 'verified', batch };
    if (!result.ok) process.exitCode = 1;
  }
  else if (operation === 'profile-evaluation-run') {
    if (positional.length || args.slice(1).some(arg => arg.startsWith('--') && !['--configuration', '--json'].includes(arg))) {
      throw new Error('Profile evaluation accepts --configuration and --json');
    }
    const { evaluateProfiles, resolveEvaluationConfiguration } = await import('./src/model-profile-evaluation.mjs');
    const batch = await evaluateProfiles(await resolveEvaluationConfiguration(value('--configuration')));
    result = { ok: batch.comparisons.every(entry => entry.rows.every(row => row.status === 'measured')), batch };
    if (!result.ok) process.exitCode = 1;
  }
  else if (['profile-study-start', 'profile-study-round', 'profile-study-latest', 'profile-study-interactions', 'profile-study-regrade'].includes(operation)) {
    const { startProfileStudy, runProfileStudyRound, latestProfileStudy, readStudyInteractions, regradeStudy } = await import('./src/model-profile-study.mjs');
    if (operation === 'profile-study-start') {
      if (positional.length) throw new Error('Provide a study configuration');
      result = await startProfileStudy(JSON.parse(value('--configuration') ?? 'null'));
    } else if (operation === 'profile-study-round') {
      if (positional.length !== 2) throw new Error('Provide a study ID and a round number');
      result = await runProfileStudyRound(positional[0], Number(positional[1]));
    } else if (operation === 'profile-study-interactions') {
      if (positional.length > 1) throw new Error('Supply at most one study ID');
      result = await readStudyInteractions(positional[0]);
    } else if (operation === 'profile-study-regrade') {
      if (positional.length !== 1) throw new Error('Provide one study ID');
      result = await regradeStudy(positional[0]);
    } else {
      if (positional.length) throw new Error('Study latest accepts only --json');
      result = await latestProfileStudy();
    }
    if (!result.ok) process.exitCode = 1;
  }
  else if (operation === 'profile-evaluation-latest' || operation === 'model-profiles') {
    if (args.slice(1).some(arg => arg !== '--json')) throw new Error('Profile reads accept only --json');
    const { readModelProfiles, readProfileEvaluation } = await import('./src/model-profile-evaluation.mjs');
    result = await (operation === 'model-profiles' ? readModelProfiles() : readProfileEvaluation());
  }
  else if (operation === 'profile-evaluation-review') {
    if (positional.length !== 2 || args.slice(1).some(arg => arg.startsWith('--') && arg !== '--json')) {
      throw new Error('Provide a batch ID and a configured review choice');
    }
    const { reviewProfileEvaluation } = await import('./src/model-profile-evaluation.mjs');
    result = await reviewProfileEvaluation(...positional);
  }
  else if (operation === 'evaluation-latest') {
    if (args.slice(1).some(arg => arg !== '--json')) throw new Error('Evaluation latest accepts only --json');
    const { latestEvaluationBatch } = await import('./src/evaluation-batch.mjs');
    result = await latestEvaluationBatch();
  }
  else if (operation === 'status') {
    const node = value('--node') || 'local';
    const inspected = await inspectNode(node);
    if (node === 'local' && Array.isArray(inspected.agents)) {
      const [{ activeIncludedAuthWalls, readIncludedPolicy }, { includedBillingReceipts, readReceipts }] = await Promise.all([
        import('./src/included-usage.mjs'), import('./src/learner.mjs'),
      ]);
      const policy = await readIncludedPolicy().catch(() => ({ enabled: false }));
      const rawReceipts = await readReceipts().catch(() => []);
      const billingReceipts = policy.enabled ? includedBillingReceipts(rawReceipts) : rawReceipts;
      const authWalls = activeIncludedAuthWalls(billingReceipts, policy.enabled ? policy : null);
      inspected.agents = inspected.agents.map(agent => {
        const wall = authWalls[agent.id];
        return wall ? { ...agent, authenticated: false, status: 'needs_auth', authError: wall.message, authObservedAt: wall.observedAt } : agent;
      });
    }
    result = {
      ...inspected,
      documentation: await runDocumentationCommand('docs-status').catch(error => ({ ok: false, error: error.message })),
    };
  }
  else if (operation === 'catalog') result = { adapters: getActiveAdapters(), permissions: ['read', 'write', 'send', 'destructive'] };
  else if (operation === 'chat-target') result = chatTarget(value('--brains'));
  else if (operation === 'chat-default') result = setChatDefault(positional[0], value('--url'));
  else if (operation === 'reasoning-config') {
    const allowed = new Set(['--json', '--agent', '--model', '--max-usage-percent', '--enable', '--disable']);
    for (const arg of args.slice(1)) if (arg.startsWith('--') && !allowed.has(arg)) throw new Error(`Unsupported reasoning-config flag: ${arg}`);
    if (positional.length) throw new Error('reasoning-config takes flags only');
    const { reasoningConfig } = await import('./src/reasoning.mjs');
    const percent = value('--max-usage-percent');
    result = await reasoningConfig({ agent: value('--agent'), model: value('--model'), enable: value('--enable'), disable: value('--disable'),
      maxUsagePercent: percent === undefined ? undefined : Number(percent) });
  }
  else if (operation === 'nodes') result = await listTargets();
  else if (operation === 'storage-inventory') {
    const { inventoryNativeStorage } = await import('./src/storage-inventory.mjs');
    result = await inventoryNativeStorage({ details: has('--details') });
  }
  else if (operation === 'capacity-status') {
    const scopes = ['--count-only', '--all', '--cloudroom'];
    if (args.slice(1).some(arg => ![...scopes, '--json'].includes(arg)) || scopes.filter(has).length > 1) {
      throw new Error('Choose --count-only, --all or --cloudroom with --json');
    }
    if (has('--cloudroom')) result = await (await import('./src/sandbox-placement.mjs')).readSandboxCapacity();
    else result = has('--all') ? await readFleetCapacity() : has('--count-only') ? await readManagedJobCount() : await readCapacityStatus();
    if (!result.ok) process.exitCode = 1;
  }
  else if (operation === 'workspace-ownership') {
    if (args.slice(1).some(arg => arg !== '--json')) throw new Error('workspace-ownership accepts only --json');
    const { workspaceOwnership } = await import('./src/workspace-ownership.mjs');
    result = workspaceOwnership();
  }
  else if (operation === 'active-sessions') {
    const { activeSessions, redactSecrets } = await import('./src/jobs.mjs');
    const { listIncludedJobs } = await import('./src/usage-queue.mjs');
    const queuedJobs = new Map((await listIncludedJobs()).map(job => [job.id, job]));
    result = activeSessions({ queuedJobs });
    result.recent = result.recent.map(row => {
      const job = queuedJobs.get(row.job);
      return job?.role === 'Orchestrator' ? { ...row, status: job.status === 'waiting' ? 'queued' : job.status,
        canResume: job.status === 'waiting' && job.canRetry,
        error: job.lastError ? redactSecrets(job.lastError).replace(/\s+/g, ' ').slice(0, 140) : null } : row;
    });
  }
  else if (operation === 'adoption') {
    const node = value('--node');
    if (node && has('--all')) throw new Error('Choose either --node or --all');
    const { inspectLocalAdoption, inspectFleetAdoption } = await import('./src/adoption.mjs');
    result = has('--all') || (node && node !== 'local') ? await inspectFleetAdoption({ node }) : await inspectLocalAdoption();
    if (!result.ok) process.exitCode = 1;
  }
  else if (operation === 'quota') {
    const node = value('--node') || 'local';
    const { operatorUsageResets } = await import('./src/included-usage.mjs');
    result = await inspectQuotas({ node, all: has('--all'), fresh: has('--fresh'), ...(node === 'local' ? { operatorResets: await operatorUsageResets() } : {}) });
  }
  else if (operation === 'configuration') {
    const { readMetaharnessConfiguration, saveMetaharnessConfiguration } = await import('./src/configuration.mjs');
    const sets = configurationSets(args);
    const node = value('--node') || 'local';
    let target = null;
    if (node !== 'local') {
      const { hostModule } = await import('./src/executor.mjs');
      const mesh = await hostModule('mesh');
      target = mesh.findMeshNode(node);
      if (!target) throw new Error(`No enrolled Mesh node matches ${node}`);
    }
    if (target && target.self !== true) {
      // A write travels as the same JSON the local --stdin path takes, so a peer whose plugin
      // predates --set still accepts it.
      const { hostModule, readPeerMetaHarness } = await import('./src/executor.mjs');
      const mesh = await hostModule('mesh');
      const overrides = sets.length
        ? JSON.stringify(Object.fromEntries(sets.map(set => [set.slice(0, set.indexOf('=')), configurationValue(set)])))
        : null;
      result = await readPeerMetaHarness(target, ['configuration', ...(overrides ? ['--stdin'] : [])], { mesh, stdin: overrides });
    } else {
      const values = sets.length
        ? await saveMetaharnessConfiguration(Object.fromEntries(sets.map(set => [set.slice(0, set.indexOf('=')), configurationValue(set)])))
        : has('--stdin')
        ? await saveMetaharnessConfiguration(JSON.parse(fs.readFileSync(0, 'utf8')))
        : await readMetaharnessConfiguration();
      result = { ok: true, values };
    }
  }
  else if (operation === 'usage-reset-report') {
    if (positional.length !== 2 || !/^\d+$/.test(positional[1]) || args.slice(1).some(arg => arg.startsWith('-') && arg !== '--json')) {
      throw new Error('Usage: total-recall meta-harness usage-reset-report <harness> <remaining> --json');
    }
    const { recordOperatorUsageResets } = await import('./src/included-usage.mjs');
    result = await recordOperatorUsageResets(positional[0], Number(positional[1]));
  }
  else if (operation === 'openrouter-bind') {
    const { bindOpenRouter } = await import('./src/included-usage.mjs');
    result = await bindOpenRouter(positional[0], positional[1], value('--model'));
  }
  else if (operation === 'harness') {
    const usage = await import('./src/included-usage.mjs');
    const action = (positional[0] || 'list').toLowerCase();
    if (action === 'list' || action === 'status') {
      result = await usage.listHarnessStates();
    } else if (action === 'enable' || action === 'disable') {
      if (!positional[1]) throw new Error(`Usage: total-recall meta-harness harness ${action} <harness-id> [--json]`);
      result = await usage.setHarnessEnabled(positional[1], action === 'enable');
    } else {
      throw new Error(`Unsupported harness action "${action}". Use list, enable <id>, or disable <id>.`);
    }
  }
  else if (['included-status', 'included-enforce', 'included-bind-claude', 'included-bind-claude-plan', 'included-bind-claude-token', 'included-unbind-claude', 'included-bind-agy'].includes(operation)) {
    const usage = await import('./src/included-usage.mjs');
    if (operation === 'included-status') result = await usage.includedUsageStatus({ probe: has('--probe') });
    else if (operation === 'included-bind-agy') result = await usage.bindAgyPlan();
    else if (operation === 'included-unbind-claude') result = await usage.unbindClaude({ disable: !has('--keep-enabled') });
    else if (operation === 'included-enforce') result = await usage.enforceIncludedUsage();
    else if (operation === 'included-bind-claude-token') result = await usage.bindClaudeToken({ keyName: value('--key') || 'CLAUDE_CODE_OAUTH_TOKEN' });
    else {
      if (!has('--stdin')) throw new Error('Pass verified Claude billing evidence as JSON on stdin.');
      const input = fs.readFileSync(0, 'utf8');
      if (Buffer.byteLength(input) > 4096) throw new Error('Claude billing evidence is too large.');
      const evidence = JSON.parse(input);
      result = await (operation === 'included-bind-claude-plan' ? usage.bindClaudeMaxPlan : usage.bindClaudeIncludedKey)(evidence);
    }
  }
  else if (operation === 'agent-user') {
    const users = await import('./src/agent-user.mjs');
    if (has('--clear')) result = await users.writeAgentUser(null);
    else if (positional[0]) {
      if (users.agentUserRequired()) users.resolveAgentAccount(positional[0]);
      result = await users.writeAgentUser(positional[0]);
    }
    else result = { user: await users.readAgentUser(), required: users.agentUserRequired() };
  }
  else if (operation === 'successors') {
    const original = exactJob(positional[0]);
    if (!original) throw new Error('No local job matches that exact ID.');
    const status = readProgressStatus(original.log.replace(/\.log$/, '.events.jsonl'));
    result = { ok: true, original: original.id, sessionId: status?.session_id || null,
      successors: jobSuccessors(original.id, original.record.startedAt, status?.session_id) };
  }
  else if (['usage-queue', 'usage-retry', 'usage-recover', 'usage-cancel', 'usage-priority', 'usage-reorder', 'usage-allow-same-family', 'usage-reconcile', 'usage-drain',
    'usage-auth-preview', 'usage-auth-rearm'].includes(operation)) {
    const queue = await import('./src/usage-queue.mjs');
    // usage-retry resumes a queued worker directly. The orchestrator, or an operator who names
    // --operator-direct, issues it; a chat caller receives the shared refusal.
    if (operation === 'usage-retry') {
      const bypass = directSubmissionRefusal(operation, args);
      if (bypass) { process.exitCode = 1; result = bypass; }
    }
    if (!result) {
    if (operation === 'usage-queue') {
      if (args.includes('--summary')) {
        const { activeSessions } = await import('./src/jobs.mjs');
        result = await queue.readQueueSummary({ active: activeSessions().sessions || [] });
      } else result = { ok: true, jobs: await queue.listIncludedJobs() };
    }
    else if (operation === 'usage-allow-same-family') {
      if (positional.length !== 1 || args.slice(1).some(arg => arg.startsWith('--') && arg !== '--json')) {
        throw new Error('Use usage-allow-same-family <job> [--json].');
      }
      result = { ok: true, job: await queue.allowSameFamilyReview(positional[0]) };
    }
    else if (operation === 'usage-drain') {
      let wallReprobe = null;
      try {
        const { reprobeQuotaWalls } = await import('./src/included-usage.mjs');
        wallReprobe = await reprobeQuotaWalls();
      } catch (error) {
        wallReprobe = { ok: false, error: error.message, probed: {}, cleared: [], stillWalled: [] };
      }
      const reprobeSummary = wallReprobe && (Object.keys(wallReprobe.probed || {}).length || wallReprobe.ok === false)
        ? { wallReprobe } : {};
      const eligible = await queue.drainableJobs(await queue.eligibleRetries());
      if (!eligible.length) result = { ok: true, status: 'idle', ...reprobeSummary };
      else {
        const capacity = await readCapacityStatus();
        const localHold = capacity.verdict !== 'admit';
        const breaker = !localHold && evaluateRunawayBreakers().tripped;
        const offloaded = await queue.offloadedRetries(eligible, savedOffload);
        const mesh = await queue.meshOrchestrationRetries(eligible, portableOrchestration);
        const readOnly = await queue.readOnlyRetries(eligible);
        const jobLimit = capacity.limits?.maxManagedJobs ?? 1;
        let readOnlySlots = jobLimit === 0 ? Infinity : Math.max(0, jobLimit - await queue.runningReadOnlyRetries());
        if (localHold) await queue.holdHostDrain(eligible.filter(id => !offloaded.has(id) && !mesh.has(id) && !readOnly.has(id)), capacity);
        const started = [];
        const failures = [];
        let blocked;
        // The drain resumes the orchestrator's own queued work, so its detached retry children receive the
        // named orchestrator context: they stay admitted and record that provenance in their receipts.
        await runInOrchestratorContext(async () => {
        for (const next of eligible) {
          if (!offloaded.has(next) && !readOnly.has(next) && (breaker || !mesh.has(next) && (localHold || blocked))) continue;
          if (readOnly.has(next) && readOnlySlots <= 0) continue;
          try {
            const attempt = await detachRun([...argv.slice(0, 3), 'usage-retry', next, '--background', '--json']);
            if (attempt.held) blocked = attempt.capacity;
            else {
              started.push({ ...attempt, queueId: next });
              if (readOnly.has(next)) readOnlySlots -= 1;
            }
          } catch (error) {
            failures.push({ queueId: next, error: error.message });
            try { await queue.recordDrainLaunchFailure(next); }
            catch (stateError) { failures.at(-1).queueError = stateError.message; }
          }
        }
        });
        result = { ok: failures.length === 0, status: started.length ? 'started' : failures.length ? 'failed'
          : localHold || blocked ? 'held' : breaker ? 'in-progress' : 'idle', started,
          ...reprobeSummary,
          ...(failures.length ? { failures } : {}),
          ...(localHold || blocked ? { capacity: blocked || capacity } : {}), ...(breaker ? { reason: 'shared-capacity' } : {}) };
      }
    }
    else if (operation === 'usage-reconcile') result = await queue.archiveUnreplayableReasoning({ apply: has('--apply') });
    else if (operation === 'usage-auth-preview' || operation === 'usage-auth-rearm') {
      if (positional.length) throw new Error('Supply parent IDs with --ids.');
      result = await queue.recoverDecisionAuthParents({ ids: value('--ids')?.split(','), fingerprint: value('--fingerprint'),
        apply: operation === 'usage-auth-rearm' });
    }
    else if (!positional[0]) throw new Error('Choose a queued job ID.');
    else if (operation === 'usage-recover') result = await queue.recoverLegacyQuota(positional[0], { resetsAt: value('--resets-at'), apply: has('--apply') });
    else if (operation === 'usage-cancel') result = { ok: true, job: await queue.cancelIncludedJob(positional[0]) };
    else if (operation === 'usage-priority') {
      const priority = priorityOption(value);
      if (!priority) throw new Error('usage-priority requires --priority');
      result = { ok: true, job: await queue.setIncludedJobPriority(positional[0], priority) };
    }
    else if (operation === 'usage-reorder') {
      const rawIndex = value('--index');
      const targetIndex = rawIndex !== undefined ? Number(rawIndex) : undefined;
      result = await queue.reorderIncludedJob(positional[0], {
        targetIndex,
        beforeJobId: value('--before'),
        afterJobId: value('--after'),
        priority: value('--priority'),
        expectedRevision: value('--expected-revision'),
      });
    }
    else result = await queue.retryIncludedJob(positional[0], {
      retryJobId: process.env.TR_METAHARNESS_JOB,
      replayHostCommand: (saved, options) => {
        const runLocal = () => runOperation([...argv.slice(0, 3), ...saved], options);
        if (!fleetCapacity || !portableOrchestration(saved)) return runLocal();
        const cwd = path.resolve(parseArguments(saved).value('--cwd') || process.cwd());
        return tryOrchestrationPlacement(saved, cwd, options.originalJobId, { runLocal });
      },
      replayHostDispatch: (request, options) => placeReadOnlyRetry ? offloadRetry(request, options) : runDispatch(request, { ...options, jobId: process.env.TR_METAHARNESS_JOB }),
    });
    }
    if (!result.ok) process.exitCode = 1;
  }
  else if (operation === 'benchmarks') result = await getBenchmarks();
  else if (operation === 'route') {
    const task = positional.join(' ');
    if (!task) throw new Error('route requires a task description');
    // route without --execute only reports a routing decision; route --execute drives a worker directly.
    const bypass = directSubmissionRefusal(operation, args);
    if (bypass) result = bypass;
    else {
    const options = { ...controls(), jev: has('--jev'), preferLocal: has('--prefer-local'), preferFrontier: has('--prefer-frontier'), node: value('--node'), cwd: value('--cwd'), allowUnknownAuth: has('--allow-unknown-auth'), ...modelOption(), ...remoteTimeout() };
    const agent = value('--agent');
    if (agent !== undefined) options.agent = agent;
    const exclusions = value('--exclude-harnesses');
    if (exclusions !== undefined) {
      const excludeHarnesses = exclusions.split(',');
      if (excludeHarnesses.some(id => !/^[a-z][a-z0-9-]{0,63}$/.test(id))) throw new Error('Invalid excluded harness IDs.');
      options.excludeHarnesses = excludeHarnesses;
    }
    // --role repair limits a System Monitor repair to Claude Opus or Codex gpt-6.2-sol.
    const role = value('--role');
    if (role !== undefined) options.role = role;
    result = has('--execute') ? await executeRoutedTask(task, { ...options, retryId: originalJobId, gate: has('--gate'), gateOptions: { tier: value('--tier') || 'fast' } }) : await routeTask(task, options);
    }
    if (!result.ok) process.exitCode = 1;
  }
  else if (operation === 'decompose') {
    const task = positional.join(' ');
    if (!task) throw new Error('decompose requires a task description');
    const pool = await resolvePool({ allowUnknownAuth: has('--allow-unknown-auth') });
    result = { ...decomposeTask(task, { availableHarnesses: pool.ready.map(h => h.id) }), excluded: pool.excluded };
  }
  else if (operation === 'coordinate') {
    const task = positional.join(' ');
    if (!task) throw new Error(`${operation} requires a task description`);
    // coordinate without --execute only reports a plan; coordinate --execute drives workers directly.
    const bypass = directSubmissionRefusal(operation, args);
    if (bypass) result = bypass;
    else {
    result = await coordinateTask(task, {
      ...controls(), mode: value('--mode') || 'pipeline', execute: has('--execute'), retryId: originalJobId, orchestrator: value('--orchestrator'), explorer: value('--explorer'), architect: value('--architect'), implementer: value('--implementer'), verifier: value('--verifier'),
      branch: value('--branch'), subagents: !has('--no-subagents'), autoReview: has('--auto-review'), gate: has('--gate'), gateOptions: { tier: value('--tier') || 'fast' }, allowSameFamily: !has('--require-cross-family'), reviewer: value('--reviewer'),
      node: value('--node') || 'local', cwd: value('--cwd'), allowUnknownAuth: has('--allow-unknown-auth'), ...modelOption(), ...remoteTimeout(),
    });
    }
    if (!result.ok) process.exitCode = 1;
  }
  else if (operation === 'orchestrate') {
    const task = positional.join(' ');
    if (!task) throw new Error('orchestrate requires a task description');
    const options = {
      ...orchestrationOptions(value, has),
      orchestrationId: originalJobId || process.env.TR_METAHARNESS_JOB,
      ...(placementWorkspace ? { placementWorkspace } : {}),
    };
    const placement = placementOptions({ value, has, controls: options });
    const { orchestrateGoal } = await import('./src/orchestrator.mjs');
    result = await orchestrateGoal(task, { ...options, ...(placement ? { placement } : {}) });
    if (!result.ok) process.exitCode = result.held ? 75 : 1;
  }
  else if (operation === 'threads') {
    const sub = args[1] || 'list';
    if (sub === 'list') {
      const statusIdx = args.indexOf('--status');
      const platformIdx = args.indexOf('--platform');
      result = listThreads({
        status: statusIdx >= 0 ? args[statusIdx + 1] : undefined,
        platform: platformIdx >= 0 ? args[platformIdx + 1] : undefined
      });
    } else if (sub === 'cleanup-fixtures') {
      result = cleanupFixtureThreads({ dryRun: has('--dry-run') });
    } else if (sub === 'show' || sub === 'get') {
      const id = args[2];
      if (!id) throw new Error('threads show requires a thread id');
      result = getThread(id);
      if (!result) throw new Error(`Thread not found: ${id}`);
    } else if (sub === 'create') {
      const title = value('--title') || positional.slice(1).join(' ');
      result = createThread({
        title: title || 'New Agent Thread',
        platform: value('--platform') || 'universal',
        branch: value('--branch') || null
      });
    } else if (sub === 'update') {
      const id = positional[1];
      if (!id) throw new Error('threads update requires a thread id');
      const patch = Object.fromEntries(['title', 'status', 'platform', 'branch', 'summary'].map(key => [key, value(`--${key}`)]).filter(([, entry]) => entry !== undefined));
      if (!Object.keys(patch).length) throw new Error('threads update requires at least one field');
      result = updateThread(id, patch);
    } else if (sub === 'close') {
      const id = args[2];
      if (!id) throw new Error('threads close requires a thread id');
      result = closeThread(id);
    } else if (sub === 'delete') {
      const id = args[2];
      if (!id) throw new Error('threads delete requires a thread id');
      result = { ok: deleteThread(id) };
    } else {
      throw new Error(`Unsupported threads operation: ${sub}`);
    }
  }
  else if (operation === 'reviews') result = { ok: true, reviews: readReviews() };
  else if (operation === 'review') {
    // The operator-facing review of a diff is an internal reviewer launch, not a new job submission.
    result = await runInOrchestratorContext(() => executeCodeReview({ target: positional[0] || null, reviewer: value('--reviewer'), author: value('--author'),
      threadId: value('--thread'), staged: has('--staged'), node: value('--node') || 'local', cwd: value('--cwd'),
      allowUnknownAuth: has('--allow-unknown-auth'), allowSameFamily: !has('--require-cross-family'), ...remoteTimeout() }));
    if (!result.ok) process.exitCode = 1;
  }
  else if (operation === 'learn') {
    if (has('--emit')) throw new Error('learn --emit was removed. Routing reads run receipts directly.');
    result = value('--void') !== undefined
      ? await voidReceipts({ ids: String(value('--void')).split(',').map(id => id.trim()).filter(Boolean), reason: value('--reason') })
      : await learnFromHistory();
    if (!result.ok) process.exitCode = 1;
  }
  else if (operation === 'priority-cache') {
    result = await priorityCacheProjects({ add: value('--add'), remove: value('--remove') });
  }
  else if (operation === 'alerts') {
    const sub = positional[0] || 'check';
    if (sub === 'check') {
      const { quotas } = await inspectQuotas({});
      result = await checkAlerts({ quotas, threshold: Number(value('--threshold')) || 85, dryRun: has('--dry-run') });
    } else if (sub === 'test') result = await notifyAlert({ title: 'Metaharness: test alert', message: 'Alert delivery check.', dryRun: has('--dry-run') });
    else throw new Error(`Unsupported alerts operation: ${sub}`);
    if (!result.ok) process.exitCode = 1;
  }
  else if (operation === 'upstream') result = await inspectUpstreamFleet(getActiveAdapters());
  else if (operation === 'changelog') result = getAgentChangelog(args[1] || 'agy');
  else if (operation === 'adapter') {
    const sub = args[1] || 'list';
    if (sub === 'list') {
      result = { active: getActiveAdapters(), custom: loadCustomAdapters() };
    } else if (sub === 'add') {
      const target = args[2];
      if (!target) throw new Error('adapter add requires a JSON spec or file path');
      let spec;
      try {
        spec = fs.existsSync(target) ? JSON.parse(fs.readFileSync(target, 'utf8')) : JSON.parse(target);
      } catch {
        throw new Error('Invalid adapter JSON specification');
      }
      spec = validateCustomAdapter(spec);
      const dirs = getCustomAdaptersDirs();
      fs.mkdirSync(dirs[0], { recursive: true });
      const dest = adapterPath(dirs[0], spec.id);
      fs.writeFileSync(dest, JSON.stringify(spec, null, 2), { encoding: 'utf8', mode: 0o600, flag: 'wx' });
      result = { ok: true, added: spec.id, path: dest };
    } else if (sub === 'remove') {
      const id = args[2];
      if (!id) throw new Error('adapter remove requires an adapter identifier');
      const dirs = getCustomAdaptersDirs();
      let removed = false;
      for (const d of dirs) {
        const dest = adapterPath(d, id);
        if (fs.existsSync(dest)) {
          fs.unlinkSync(dest);
          removed = true;
        }
      }
      result = { ok: removed, removed: id };
      if (!removed) process.exitCode = 1;
    } else throw new Error(`Unsupported adapter operation: ${sub}`);
  }
  else if(operation==='docs-sources')result={sources:DOC_SOURCES};
  else if(operation==='docs-read' || operation==='docs-search') {
    const option=name=>{const i=args.indexOf(name);if(i<0)return undefined;if(!args[i+1] || args[i+1].startsWith('--'))throw new Error(`${name} requires a value`);return args[i+1];};
    result = await runDocumentationCommand(operation, { agent: option('--agent'), url: option('--url'), query: option('--query') });
    if (result.ok === false) process.exitCode = 1;
  }
  else if(operation==='setup') {
    const index=args.indexOf('--node');
    if(index>=0 && (!args[index+1] || args[index+1].startsWith('-')))throw new Error('--node requires a recorded node');
    result=await setupIntegrations({node:index>=0?args[index+1]:undefined});
  }
  else if (['docs-status','docs-refresh','docs-ensure','maintenance'].includes(operation)) {
    const selected = args.indexOf('--agent');
    if (selected>=0 && (!args[selected+1] || args[selected+1].startsWith('-'))) throw new Error('--agent requires an adapter identifier');
    const options = selected>=0 ? {agent:args[selected+1]} : {};
    if(operation==='maintenance') {
      if (args.includes('--worktrees')) {
        const { pruneAbandonedWorktrees } = await import('./src/worktree.mjs');
        const { reconcileQueueJobs } = await import('./src/usage-queue.mjs');
        const worktrees = pruneAbandonedWorktrees({ dryRun: has('--dry-run') });
        const orphans = has('--dry-run') ? { ok: true, dryRun: true } : { ok: true, reconciled: (await reconcileQueueJobs()).length };
        result = { ok: worktrees.ok && orphans.ok, worktrees, orphans };
        if (!result.ok) process.exitCode = 1;
      }
      else if (args.includes('--branches')) {
        const allowed = new Set(['--branches', '--apply', '--dry-run', '--root', '--repo', '--detail', '--table', '--missing', '--land', '--json']);
        if (!has('--branches') || positional.length || args.slice(1).some(arg => arg.startsWith('--') && !allowed.has(arg))) {
          throw new Error('Use only the declared branch maintenance flags.');
        }
        const root = value('--root');
        const repo = value('--repo');
        const missing = value('--missing');
        const land = value('--land');
        const apply = has('--apply');
        if ((root && (repo || missing || land)) || (missing && (land || apply)) || (apply && has('--dry-run'))) {
          throw new Error('Choose a sweep scope or one branch action. Apply and dry run are mutually exclusive.');
        }
        const cwd = path.resolve(repo || process.cwd());
        const { inspectJobBranch, landJobBranch, maintainJobBranches, sweepRepositories } = await import('./src/job-branches.mjs');
        if (land) result = await landJobBranch(cwd, land, { apply });
        else if (missing) result = inspectJobBranch(cwd, missing);
        else {
          const detail = has('--detail') || has('--table');
          result = root ? sweepRepositories(path.resolve(root), { apply, detail }) : maintainJobBranches(cwd, { apply, detail });
          if (has('--table') && !has('--json') && result.ok) {
            const rows = result.repositories || [{ repository: path.basename(cwd), kept: result.kept }];
            for (const row of rows) {
              for (const item of row.kept || []) console.log([row.repository, item.branch, item.commit, item.reason].join('\t'));
            }
            return;
          }
        }
      } else if (has('--models')) {
        const { syncModelCatalog } = await import('./src/model-catalog.mjs');
        result = await syncModelCatalog();
      } else if (has('--harnesses')) {
        const { latestHarnessFleetReceipt, localMaintenanceBudget, maintainHarnessFleet } = await import('./src/harness-fleet.mjs');
        const dryRun = has('--dry-run');
        if (has('--receipt')) result = { ok: true, receipt: await latestHarnessFleetReceipt() };
        else if (has('--local-only') || options.agent) {
          const { updateHarnesses } = await import('./src/harness-updates.mjs');
          result = await updateHarnesses({ only: options.agent || null, dryRun, budgetMs: localMaintenanceBudget() });
        } else result = await maintainHarnessFleet({ dryRun });
      } else {
        result=await maintainIntegrations(options);
      }
    } else result = await runDocumentationCommand(operation, options);
    if(!result.ok)process.exitCode=1;
  }
  else if (operation === 'runtime') {
    const runtimeArgs=args.slice(1).filter(arg=>arg!=='--json'), agent=runtimeArgs.shift();
    const index=runtimeArgs.indexOf('--node'); let node='local';
    if(index>=0){node=runtimeArgs[index+1];if(!node || node.startsWith('-'))throw new Error('--node requires an identifier');runtimeArgs.splice(index,2);}
    const command = validateRuntimeOperation(agent, runtimeArgs);
    result = node==='local' ? await manageRuntime(agent,command) : await executeOnNode(node,{operation:'direct',useHome:true,argv:['total-recall','meta-harness','runtime',agent,...command,'--json']});
    if(!result.ok)process.exitCode=1;
  }
  else if (operation === 'process') {
    const processes = await import('./src/process-manager.mjs');
    const [action = 'list', target, ...task] = positional;
    if (action === 'list') result = { ok: true, agents: processes.listAgents() };
    else if (action === 'status') {
      result = processes.listAgents().find(record => record.id === target || String(record.pid) === target);
      if (!result) throw new Error('Managed process not found');
    } else if (action === 'spawn') {
      if (!target || !task.length) throw new Error('process spawn requires a harness and task');
      result = await processes.spawnAgent(target, task.join(' '), {
        node: value('--node') || 'local', cwd: value('--cwd'), name: value('--name'),
        tools: value('--tools'), settingSources: value('--setting-sources'), model: value('--model'),
        detach: !has('--no-detach'), write: !has('--read-only'), allowUnknownAuth: has('--allow-unknown-auth'),
      });
      if (result.status === 'failed') process.exitCode = 1;
    } else if (action === 'kill') {
      if (!target) throw new Error('process kill requires a managed process id');
      result = await processes.killAgent(target);
    } else if (action === 'logs') {
      if (!target) throw new Error('process logs requires a managed process id');
      result = { ok: true, logs: await processes.getAgentLogs(target, Number(value('--tail') || 50)) };
    } else throw new Error(`Unsupported process operation: ${action}`);
  }
  else if (operation === 'fork' || operation === 'resume') {
    if (positional.length !== (operation === 'fork' ? 1 : 2)) throw new Error(`${operation} requires a job${operation === 'resume' ? ' and quoted text' : ''}.`);
    const deadline = value('--timeout-ms');
    if (deadline !== undefined && !/^\d+$/.test(deadline)) throw new Error('--timeout-ms must be a whole number of milliseconds');
    // A continuation drives a worker directly. The orchestrator continues its own attempts; the operator
    // recovery path is explicit with --operator-direct.
    const bypass = directSubmissionRefusal(operation, args);
    if (bypass) result = bypass;
    else result = await continueJob(positional[0], operation === 'fork' ? 'Continue from this session.' : positional[1], { fork: operation === 'fork', atTurn: value('--at'),
      ...(deadline !== undefined ? { deadlineMs: Number(deadline) } : {}), background });
    if (!result.ok) process.exitCode = 1;
  }
  else if (operation === 'cancel') {
    const job = resolveJob(positional[0]);
    const { loadJob } = await import('./src/jobs-service.mjs');
    const snapshot = await loadJob(job.id, job);
    const { cancelIncludedJob } = await import('./src/usage-queue.mjs');
    if (snapshot.finalizing) throw new Error('The recovery is finalizing its terminal receipt.');
    if (snapshot.state === 'queued') result = { ok: true, cancelled: true, job: await cancelIncludedJob(snapshot.queueId || job.id) };
    else if (snapshot.result) throw new Error(`Job ${job.id} has finished.`);
    else result = await cancelJob(snapshot.attemptId || job.id, { exact: true });
  }
  else if (['reply', 'approve', 'interrupt', 'goal'].includes(operation)) {
    if (!positional[0]) throw new Error(`${operation} requires a job ID.`);
    if (positional.length !== (operation === 'approve' ? 3 : operation === 'interrupt' ? 1 : 2)) {
      throw new Error(`${operation}: supply a job${operation === 'approve' ? ', request ID, and allow or deny' : operation === 'interrupt' ? '' : ' and quoted text'}.`);
    }
    const local = exactJob(positional[0]);
    const snapshot = local ? await (await import('./src/jobs-service.mjs')).loadJob(local.id, local) : null;
    if (snapshot?.finalizing) throw new Error('The recovery is finalizing its terminal receipt.');
    if (snapshot?.result) throw new Error(`Job ${local.id} has finished.`);
    const target = snapshot?.attemptId && ['running', 'stalled'].includes(snapshot.state) ? snapshot.attemptId : positional[0];
    result = await appendCommand(target, { type: operation,
      ...(operation === 'approve' ? { requestId: positional[1], value: positional[2] } : operation === 'interrupt' ? {} : { text: positional[1] }) },
    { local: has('--local-delivery') });
  }
  else if (operation === 'caller-context') {
    const target = positional[0] || process.env.TR_METAHARNESS_CALLER_JOB || process.env.TR_METAHARNESS_JOB;
    const rawLimit = value('--limit');
    if (rawLimit !== undefined && (!/^\d+$/.test(rawLimit) || Number(rawLimit) < 1 || Number(rawLimit) > 50)) {
      throw new Error('--limit must be an integer between 1 and 50.');
    }
    const query = value('--query');
    result = readCallerContext(target, {
      ...(rawLimit !== undefined ? { limit: Number(rawLimit) } : {}),
      ...(query !== undefined ? { query } : {}),
    });
  }
  else if (operation === 'send-message') {
    let target;
    let text;
    if (positional.length === 1 && process.env.TR_METAHARNESS_JOB) {
      target = process.env.TR_METAHARNESS_JOB;
      text = positional[0];
    } else if (positional.length === 2) {
      [target, text] = positional;
    } else {
      throw new Error('send-message requires [job] and quoted text (job defaults to $TR_METAHARNESS_JOB).');
    }
    const kind = value('--kind') || 'update';
    const urgency = value('--urgency') || 'normal';
    const entry = appendAgentMessage(target, { text, kind, urgency });
    const { deliverMcpAlert } = await import('./src/mcp-server.mjs');
    await deliverMcpAlert({ kind: `message:${entry.category}`, messageId: entry.messageId, urgency: entry.urgency, text: entry.text }, { job: target }).catch(() => {});
    result = { ok: true, job: target, delivered: true, message: entry };
  }
  else if (operation === 'messages') {
    const target = positional[0] || process.env.TR_METAHARNESS_JOB;
    if (!target) throw new Error('messages requires a job ID.');
    const rawLimit = value('--limit');
    if (rawLimit !== undefined && (!/^\d+$/.test(rawLimit) || Number(rawLimit) < 1 || Number(rawLimit) > 200)) {
      throw new Error('--limit must be an integer between 1 and 200.');
    }
    const local = exactJob(target);
    const snapshot = local ? await (await import('./src/jobs-service.mjs')).loadJob(local.id, local) : null;
    const activeAttempt = snapshot?.attemptId && ['running', 'stalled'].includes(snapshot.state) ? snapshot.attemptId : null;
    const limit = rawLimit !== undefined ? Number(rawLimit) : 50;
    const messages = activeAttempt ? readAgentMessages(activeAttempt, { limit }) : readAgentMessages(target, { limit });
    result = { ok: true, job: target, count: messages.length, messages };
  }
  else if (operation === 'mcp') {
    const { runMcpServer, QUESTION_TIMEOUT_MS } = await import('./src/mcp-server.mjs');
    await runMcpServer({ questionTimeoutMs: value('--question-timeout-ms') === undefined ? QUESTION_TIMEOUT_MS : Number(value('--question-timeout-ms')) });
    return;
  }
  else if (operation === 'watch') {
    // A-107: a dispatched agent's live status and latest events, by log path or job prefix.
    const target = positional[0];
    if (has('--result') && !/^[a-z0-9-]{1,120}$/.test(target || '')) throw new Error('Result observation requires an exact job ID.');
    const selectedNode = value('--node');
    if (selectedNode && selectedNode !== 'local') {
      const mesh = await hostModule('mesh');
      const peer = mesh.findMeshNode(selectedNode);
      if (!peer) throw new Error('Selected mesh node is not recorded');
      if (!peer.self) {
        if (!/^[a-z0-9-]{3,120}$/.test(target || '')) throw new Error('Remote watch requires a job ID');
        const tail = value('--tail');
        result = { ...await readPeerMetaHarness(peer, ['watch', target, ...(tail ? ['--tail', tail] : []), ...(has('--result') ? ['--result'] : [])], { mesh }), node: peer.hostname };
        if (result.ok === false) process.exitCode = 1;
        return result;
      }
    }
    const jobs = path.join(configDir(), 'jobs');
    let file = target && target.endsWith('.events.jsonl') ? path.resolve(target) : null;
    if (target && !file) {
      try {
        const job = resolveJob(target);
        const canonical = path.join(jobs, `${job.id}.events.jsonl`);
        if (fs.existsSync(canonical)) file = canonical;
      } catch (error) {
        if (!error.message.startsWith('No job log matches')) throw error;
      }
    }
    if (target && !file) {
      // A branch whose session has no CLI job log (an attempt or direct session) still has its events.
      const owner = jobForBranch(target);
      if (owner && fs.existsSync(path.join(jobs, `${owner.id}.events.jsonl`))) file = path.join(jobs, `${owner.id}.events.jsonl`);
    }
    if (!file) {
      const names = fs.existsSync(jobs) ? fs.readdirSync(jobs).filter(name => name.endsWith('.events.jsonl') && (!target || name.startsWith(target))) : [];
      const newest = names.map(name => ({ name, at: fs.statSync(path.join(jobs, name)).mtimeMs })).sort((a, b) => b.at - a.at)[0];
      if (!newest) throw new Error(target ? `No job log matches ${target}` : 'No dispatched job has a live log yet');
      file = path.join(jobs, newest.name);
    }
    const { readProgress } = await import('./src/worker.mjs');
    const id = path.basename(file, '.events.jsonl');
    const { includedJobDisplay } = await import('./src/usage-queue.mjs');
    const exact = exactJob(id);
    const receipt = exact?.record;
    const queued = isProjectManagerTrackingTitle(receipt?.title) || receipt?.operation === 'usage-retry'
      ? await includedJobDisplay(receipt.parentJob || id) : null;
    result = { ok: true, file, job: jobSummary(id, { queued }), ...readProgress(file, Number(value('--tail') || 20)), waiting: waitingRequests(file), messages: readAgentMessages(file, { limit: 20 }) };
    const snapshot = exact ? await (await import('./src/jobs-service.mjs')).loadJob(id, exact) : null;
    if (snapshot) {
      const finished = ['finished', 'failed', 'cancelled'].includes(snapshot.state);
      const attemptFile = snapshot.attemptId ? path.join(jobs, `${snapshot.attemptId}.events.jsonl`) : null;
      const active = ['running','stalled'].includes(snapshot.state);
      const outcome = snapshot.result || (snapshot.state === 'queued' ? snapshot.recovery : null);
      result = { ...result, ...(snapshot.hostAdmission ? { hostAdmission: snapshot.hostAdmission } : {}),
        ...(snapshot.orchestration ? { orchestration: snapshot.orchestration } : {}),
        ...(snapshot.queueId ? { queueId: snapshot.queueId } : {}),
        job: { ...result.job, finished, ok: snapshot.state === 'finished' },
        waiting: finished || snapshot.finalizing ? [] : active && attemptFile ? waitingRequests(attemptFile) : result.waiting,
        messages: active && attemptFile ? readAgentMessages(attemptFile, { limit: 20 }) : result.messages,
        ...(snapshot.finalizing ? { finalizing: true } : {}),
        status: { ...(snapshot.status || result.status), state: snapshot.state, result: outcome } };
      if (snapshot.state === 'queued' && snapshot.recovery) result.recovery = snapshot.recovery;
    }
    if (has('--result')) {
      if (!exact || target !== exact.id) throw new Error('Result observation requires an exact job ID.');
      const outcome = snapshot?.result || (snapshot?.state === 'queued' ? snapshot.recovery : null);
      // Watch historically returns a nonterminal held outcome for Mesh handoff callers.
      // The explicit state and finished=false distinguish it from the final result.
      result.outcome = outcome ? { ...outcome, job: exact.id } : null;
    }
  }
  else if(operation==='dispatch') {
    // A direct dispatch is refused before it opens a job log, detaches a process or reaches an agent.
    result = directSubmissionRefusal(operation, args);
    if (result) process.exitCode = 1;
    else if (taskMode(args).detached) {
      const body = readDispatchBody(args);
      // Refuse a brief that names missing files here, so the caller reads it without opening the job log.
      const refusal = briefPathRefusal(dispatchRequest(body, controls(), value('--model'), { background: true }));
      if (refusal) { process.exitCode = 1; return refusal; }
      const provenance = submissionProvenance({ args, env: process.env, operation });
      return runInOrchestratorContext(() => launchBackgroundDispatch(body, { controls: controls(), model: value('--model'), submission: provenance }), provenance);
    }
    else {
    const request = preparedDispatch || dispatchRequest(readDispatchBody(args), controls(), value('--model'), { background });
    result = await runDispatch(request, { jobId: process.env.TR_METAHARNESS_JOB });
    if(!result.ok)process.exitCode=1;
    }
  }
  else if (operation === 'inspect') {
    const index = args.indexOf('--node');
    if (index >= 0 && (!args[index + 1] || args[index + 1].startsWith('--'))) throw new Error('--node requires a recorded node identifier');
    result = await inspectNode(index >= 0 ? args[index + 1] : 'local');
  }
  else if (operation === 'run-command') {
    if (!args.includes('--stdin')) throw new Error('Supply the command request through stdin');
    const input = fs.readFileSync(0, 'utf8'); if (Buffer.byteLength(input) > 65536) throw new Error('Command request is too large');
    const request = JSON.parse(input);
    const root = process.env.TR_PACKAGE_ROOT;
    if (!root) throw new Error('Native host context required');
    if (!path.isAbsolute(root)) throw new Error('Absolute native host context required');
    if (JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).name !== 'total-recall-brain') throw new Error('Native host identity mismatch');
    const { getPlugin } = await import(pathToFileURL(path.join(root, 'src/core/plugin-loader.mjs')));
    const plugin = getPlugin(request.pluginId, request.projectRoot || process.cwd());
    result = await executeCommand({ ...request, plugin });
    if (!result.ok) process.exitCode = 1;
  } else throw new Error(`Unknown operation: ${operation}`);
  if (cancellationResult()) process.exitCode = cancellationResult().exitCode;
  return result;
}
export default run;
