import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { atomicWrite } from '../core/vault.mjs';
import { parseLayerFlag, resolveBrainDir } from './agent-dir.mjs';
import { detectProjectBrain } from '../core/brain-locate.mjs';
import { isBrainEnabled } from '../core/brain-registry.mjs';
import { tickLessons, enqueueSessionReviews, replayCancelledReviews, expireStaleLessonReviews, isExpiredLessonReview, resolveLessonQueueMaxAgeMs, LESSON_PAUSE_CANCELLATION } from '../core/lessons.mjs';
import { expireStaleLessonQueues } from '../core/lesson-scheduling.mjs';
import { isInternalJobEnv, isAutomaticLessonTask, isLessonsPaused, lessonsHeldUntil, lessonReviewHealth, readLessonControl, setLessonFixHolds, setLessonsPaused } from '../core/internal-sessions.mjs';
import { listTasks, cancelTask, resolveQueueDir } from '../core/task-envelope.mjs';
import { lessonOperatorQuestions, lessonPlacementCounts, readLessonPlacement, runCapacityGatedLessonAudit, settleLessonPlacement } from '../core/lesson-placement.mjs';
import { loadRuntimeConfig } from '../core/runtime.mjs';
import { enqueueCliCuratorRuns, getCliCuratorStatus, setCliCuratorEnabled, resolveCliCuratorToggleTarget } from '../core/cli-curator.mjs';
import { consolidateLessonReviews } from '../core/lesson-consolidation.mjs';
import { sweepStaleLessonReviews, LESSON_STALE_AFTER_MS, isStaleArchiveReason } from '../core/lesson-staleness.mjs';

/** Count, and with cancel, cancel pending automatic lesson work. Sessions and memory are untouched. */
async function containLessonQueue(brainDir, { cancel = false } = {}) {
  const queueDir = resolveQueueDir(brainDir);
  // The pending listing includes in-progress tasks.
  const tasks = listTasks(queueDir, { status: 'pending' }).filter(isAutomaticLessonTask);
  // The daemon moves a task to the failed DLQ after three attempts, so a failed review is no
  // longer pending and never appeared in this report. Count those separately.
  const failedTasks = listTasks(queueDir, { status: 'failed' }).filter(isAutomaticLessonTask)
    .map(task => ({ slug: task.slug, last_error: task.last_error ?? null, retry_count: task.retry_count ?? 0 }));
  const expired = listTasks(queueDir, { status: 'cancelled' }).filter(isExpiredLessonReview).length;
  // Archived by the staleness rule: cancelled with the archive reason. Reported
  // separately, because "cancelled: 0" hid 110 archived reviews from every reader.
  const cancelledTasks = listTasks(queueDir, { status: 'cancelled' }).filter(isAutomaticLessonTask);
  const archivedStale = cancelledTasks.filter(task => isStaleArchiveReason(task.cancellation_reason));
  const result = { pending: tasks.filter(task => task.status === 'pending').length,
    inProgress: tasks.filter(task => task.status === 'in-progress').length,
    expired, archived: archivedStale.length,
    archivedSlugs: archivedStale.map(task => task.slug),
    cancelledTotal: cancelledTasks.length,
    failedCount: failedTasks.length, failedTasks, cancelled: 0, failed: [] };
  if (!cancel) return result;
  for (const task of tasks.filter(item => item.status === 'pending')) {
    const outcome = await cancelTask(queueDir, task.slug, { expectedStatus: 'pending', reason: LESSON_PAUSE_CANCELLATION });
    if (outcome.success) result.cancelled++;
    else result.failed.push({ slug: task.slug, error: outcome.error });
  }
  return result;
}

export default async function lessons(args) {
  const { layer, remainingArgs } = parseLayerFlag(args);
  const [command, ...flags] = remainingArgs;
  if (!command || flags.includes('--help') || ['--help', '-h'].includes(command)) {
    console.log('Usage: total-recall lessons tick|session-end|scan [--session ID] [--transcript PATH] [--harness ID] [--interval N] [--hold]\n       total-recall lessons pause [--cancel-pending] | resume | status [--global]\n       total-recall lessons sweep [--apply] [--max-age-minutes N] [--limit N] [--global]\n       total-recall lessons expire [--max-age-hours N] [--all-brains] [--global|--project]\n       total-recall lessons audit [--limit N] [--all-brains] [--global|--project]\n       total-recall lessons placement <id> [--global|--project]\n       total-recall lessons replay [--apply] [--limit N] [--global]\n       total-recall lessons consolidate [--apply] [--global|--project]\n       total-recall lessons curate [--on|--off] [--all-repos] [--apply] [--force] [--target ID|PATH] [--kind plugin|repo] [--interval-hours N] [--global]\n       total-recall lessons hold-fixes|resume-fixes <absolute workspace>... [--global]\nHooks pass JSON on stdin. Stop queues completed turn ranges; session-end queues the remaining turns. scan reviews locally ingested sessions.\npause stops queueing and running automatic lesson reviews; --cancel-pending cancels queued automatic lesson work.\nsweep archives review work older than the window and queues its batched audit against the current code; preview by default.\nexpire archives stale pending lesson reviews older than lessonQueueMaxAgeHours (default 30m).\naudit runs capacity-gated HEAD-code verification for expired/pending lesson reviews and lesson fixes.\nreplay previews recovery from retained transcripts. --apply resumes up to N recoverable reviews (default 50).\ncurate manages composable-cli owned CLI curation (toggled OFF by default across all repos); --on/--off toggles it; --apply enqueues due enabled runs; --force explicitly requests a pass.');
    return;
  }
  if (command === 'consolidate') {
    if (flags.some(flag => flag !== '--apply')) throw new Error('Use lessons consolidate [--apply] [--global|--project]');
    console.log(JSON.stringify(await consolidateLessonReviews(resolveBrainDir(layer), { apply: flags.includes('--apply'), globalBrain: resolveBrainDir('global') })));
    return;
  }
  if (command === 'curate') {
    let apply = false;
    let force = false;
    let toggleOn = false;
    let toggleOff = false;
    let allRepos = false;
    let targetFilter = null;
    let kindFilter = null;
    let intervalMs;
    for (let i = 0; i < flags.length; i++) {
      const flag = flags[i];
      if (flag === '--apply') apply = true;
      else if (flag === '--force') force = true;
      else if (flag === '--on') toggleOn = true;
      else if (flag === '--off') toggleOff = true;
      else if (flag === '--all-repos') allRepos = true;
      else if (flag === '--target' && flags[i + 1]) targetFilter = flags[++i];
      else if (flag === '--kind' && ['plugin', 'repo'].includes(flags[i + 1])) kindFilter = flags[++i];
      else if (flag === '--interval-hours' && /^\d+(\.\d+)?$/.test(flags[i + 1] || '') && Number(flags[i + 1]) > 0) {
        intervalMs = Math.round(Number(flags[++i]) * 60 * 60_000);
      } else {
        throw new Error(`Invalid lessons curate option: ${flag}`);
      }
    }
    if (toggleOn && toggleOff) throw new Error('Specify either --on or --off, not both');
    const brainDir = resolveBrainDir(layer);
    const result = (toggleOn || toggleOff)
      ? setCliCuratorEnabled(brainDir, toggleOn, {
        targetCwd: resolveCliCuratorToggleTarget({brainDir,targetFilter,kindFilter,allRepos}),
        allRepos,
      })
      : (apply
        ? enqueueCliCuratorRuns({ brainDir, targetFilter, kindFilter, intervalMs, force })
        : getCliCuratorStatus({ brainDir, targetFilter, kindFilter, intervalMs }));
    console.log(JSON.stringify(result));
    return;
  }
  if (command === 'expire') {
    let allBrains = false;
    let maxAgeHours;
    for (let i = 0; i < flags.length; i++) {
      if (flags[i] === '--all-brains') allBrains = true;
      else if (flags[i] === '--max-age-hours' && flags[i + 1] && Number.isFinite(Number(flags[i + 1])) && Number(flags[i + 1]) > 0) {
        maxAgeHours = Number(flags[++i]);
      } else throw new Error(`Invalid lessons expire option: ${flags[i]}`);
    }
    const brainDir = resolveBrainDir(layer);
    const result = allBrains
      ? await expireStaleLessonQueues(brainDir, { maxAgeHours })
      : await expireStaleLessonReviews(brainDir, { maxAgeHours });
    console.log(JSON.stringify(result));
    if (result.failed?.length) process.exitCode = 1;
    return;
  }
  if (command === 'audit') {
    let allBrains = false;
    let limit = 5;
    for (let i = 0; i < flags.length; i++) {
      if (flags[i] === '--all-brains') allBrains = true;
      else if (flags[i] === '--limit' && /^[1-9][0-9]*$/.test(flags[i + 1] || '') && Number.isSafeInteger(Number(flags[i + 1]))) {
        limit = Number(flags[++i]);
      } else throw new Error(`Invalid lessons audit option: ${flags[i]}`);
    }
    const brainDir = resolveBrainDir(layer);
    const runtimeConfig = await loadRuntimeConfig();
    const result = await runCapacityGatedLessonAudit({
      globalBrain: brainDir,
      scopes: allBrains ? undefined : [],
      runtimeConfig,
      limit,
    });
    console.log(JSON.stringify(result));
    if (result.failed?.length) process.exitCode = 1;
    return;
  }
  if (['hold-fixes', 'resume-fixes'].includes(command)) {
    if (!flags.length || !flags.every(folder => path.isAbsolute(folder))) throw new Error('Specify at least one absolute workspace folder');
    const fixHoldPaths = setLessonFixHolds(resolveBrainDir(layer), flags, command === 'hold-fixes');
    console.log(JSON.stringify({ fixHoldPaths }));
    return;
  }
  if (command === 'placement') {
    const id = flags.find(flag => !flag.startsWith('--'));
    if (!id) throw new Error('Usage: total-recall lessons placement <id> [--apply|--reject|--supersede] [--reason <text>] [--superseded-by <slug>] [--provenance <json|text>] [--by <who>] [--global|--project]');
    const decisionFlag = ['--apply', '--reject', '--supersede'].find(flag => flags.includes(flag));
    const brainDir = resolveBrainDir(layer);
    if (!decisionFlag) {
      console.log(JSON.stringify(readLessonPlacement(brainDir, id)));
      return;
    }
    const valueOf = flag => { const at = flags.indexOf(flag); return at >= 0 ? flags[at + 1] : undefined; };
    const rawProvenance = valueOf('--provenance');
    let provenance = rawProvenance;
    if (rawProvenance) { try { provenance = JSON.parse(rawProvenance); } catch { provenance = rawProvenance; } }
    const settled = settleLessonPlacement(brainDir, id, {
      decision: decisionFlag.slice(2),
      reason: valueOf('--reason'),
      supersededBy: valueOf('--superseded-by'),
      provenance,
      decidedBy: valueOf('--by') || 'operator',
    });
    console.log(JSON.stringify(settled));
    return;
  }
  if (command === 'replay') {
    let apply = false;
    let limit = 50;
    for (let i = 0; i < flags.length; i++) {
      if (flags[i] === '--apply') apply = true;
      else if (flags[i] === '--limit' && /^[1-9][0-9]*$/.test(flags[i + 1] || '') && Number.isSafeInteger(Number(flags[i + 1]))) limit = Number(flags[++i]);
      else throw new Error(`Invalid lessons replay option: ${flags[i]}`);
    }
    const result = await replayCancelledReviews(resolveBrainDir(layer), { apply, limit });
    console.log(JSON.stringify(result));
    if (result.failed.length) process.exitCode = 1;
    return;
  }
  if (command === 'sweep') {
    let apply = false;
    let limit = 25;
    let maxAgeMs;
    for (let i = 0; i < flags.length; i++) {
      const flag = flags[i];
      if (flag === '--apply') apply = true;
      else if (flag === '--json') continue;
      else if (flag === '--limit' && /^[1-9][0-9]*$/.test(flags[i + 1] || '')) limit = Number(flags[++i]);
      else if (flag === '--max-age-minutes' && /^\d+(\.\d+)?$/.test(flags[i + 1] || '') && Number(flags[i + 1]) > 0) {
        maxAgeMs = Math.round(Number(flags[++i]) * 60_000);
      } else throw new Error(`Invalid lessons sweep option: ${flag}`);
    }
    // The operator's standing rule: review work older than the window is
    // cancelled and re-reviewed against the current code. Preview by default.
    const result = await sweepStaleLessonReviews(resolveBrainDir(layer), { apply, limit, maxAgeMs: maxAgeMs ?? LESSON_STALE_AFTER_MS });
    console.log(JSON.stringify(result));
    if (result.failures.length) process.exitCode = 1;
    return;
  }
  if (['pause', 'resume', 'status'].includes(command)) {
    const unknown = flags.find(flag => !(command === 'pause' && flag === '--cancel-pending'));
    if (unknown) throw new Error(`Invalid lessons option: ${unknown}`);
    const brainDir = resolveBrainDir(layer);
    if (command !== 'status') setLessonsPaused(brainDir, command === 'pause');
    const queue = await containLessonQueue(brainDir, { cancel: flags.includes('--cancel-pending') });
    const placements = command === 'status' ? {
      placements: lessonPlacementCounts(brainDir),
      operatorQuestions: lessonOperatorQuestions(brainDir),
      cliCurator: getCliCuratorStatus({ brainDir }).counts,
      reviewHealth: lessonReviewHealth(readLessonControl(brainDir), listTasks(resolveQueueDir(brainDir), { status: 'pending' })),
    } : {};
    const queueMaxAgeHours = resolveLessonQueueMaxAgeMs(brainDir) / 3_600_000;
    console.log(JSON.stringify({ brainDir, paused: isLessonsPaused(brainDir), heldUntil: lessonsHeldUntil(brainDir),
      queueMaxAgeHours, fixHoldPaths: readLessonControl(brainDir).fixHoldPaths || [], queue, ...placements }));
    if (queue.failed.length) process.exitCode = 1;
    return;
  }
  if (!['tick', 'session-end', 'scan'].includes(command)) throw new Error(`Unknown lessons command: ${command}`);
  const opts = {};
  for (let i = 0; i < flags.length; i++) {
    const flag = flags[i];
    if (flag === '--hold') { opts.hold = true; continue; }
    if (!['--session', '--transcript', '--harness', '--interval', '--event'].includes(flag) || !flags[i + 1]) throw new Error(`Invalid lessons option: ${flag}`);
    opts[flag.slice(2)] = flags[++i];
  }
  // Metaharness children are Total Recall's own work. Never read or copy their history.
  if (command !== 'scan' && isInternalJobEnv()) {
    console.log(opts.session ? JSON.stringify({ tasks: [], skipped: 'internal-job' }) : '{}');
    return;
  }
  const brainDir = resolveBrainDir(layer);
  if (command === 'scan') {
    console.log(JSON.stringify(enqueueSessionReviews({ brainDir, interval: opts.interval ? Number(opts.interval) : undefined, hold: opts.hold })));
    return;
  }
  let input = {};
  if (!process.stdin.isTTY && !opts.session) {
    const raw = fs.readFileSync(0, 'utf8');
    if (raw.trim()) input = JSON.parse(raw);
  }
  const sessionCwd = input.cwd || input.workspacePaths?.[0];
  const projectBrain = sessionCwd ? detectProjectBrain(sessionCwd) : null;
  const targetBrainDir = (projectBrain && isBrainEnabled(projectBrain.brainDir)) ? projectBrain.brainDir : brainDir;
  const history = input.entries || input.conversation_history || input.extra?.conversation_history;
  if (!opts.transcript && !input.transcript_path && Array.isArray(history)) {
    const id = input.session_id || input.sessionId;
    if (!id) throw new Error('Lesson hook history requires a session id');
    const key = crypto.createHash('sha256').update(`${opts.harness || 'unknown'}:${id}`).digest('hex').slice(0, 12);
    const dir = path.join(targetBrainDir, 'sessions');
    fs.mkdirSync(dir, { recursive: true });
    opts.transcript = path.join(dir, `${key}.jsonl`);
    atomicWrite(opts.transcript, history.map(entry => JSON.stringify(entry)).join('\n') + '\n');
  }
  const result = tickLessons({ brainDir: targetBrainDir, sessionId: opts.session || input.session_id || input.sessionId || input.conversation_id,
    transcriptPath: opts.transcript || input.transcript_path || input.transcriptPath,
    harness: opts.harness || 'unknown', turnId: input.turn_id || input.prompt_id,
    event: command === 'session-end' ? 'SessionEnd' : (opts.event || input.hook_event_name || input.event || 'Stop'),
    interval: opts.interval ? Number(opts.interval) : undefined, hold: opts.hold });
  // Hook JSON must not ask the harness to continue, stop, or approve a tool.
  if (opts.session) console.log(JSON.stringify(result));
  else console.log('{}');
}
