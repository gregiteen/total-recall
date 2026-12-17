import './source-daemon-startup.mjs';
import { localDaemonDisabled } from './local-daemon-policy.mjs';
import { loadPluginModule as __loadOwnedPlugin } from './plugin-runtime.mjs';
/**
 * Total Recall Active Intelligence Daemon Loop — v3
 *
 * Durable worker over the open task envelope queue.
 * - Dispatches via executor registry (fail-loud on unknown)
 * - Automations owns scheduled maintenance; empty queues stay empty
 * - Executes dream tasks scheduled by the automations plugin
 * - Ingests sessions on boot; recompiles surfaces every N ticks
 * - Auto-syncs all .md files from registered repos into Total Recall
 *
 * Spawned by `total-recall daemon start`.
 */

import path from 'path';
import { DAEMON_PID_FILE } from './daemon-control.mjs';
import fs from 'fs';
import { fileURLToPath } from 'node:url';
import { readProcessCommand, entryPathHint, shouldHonorPidLock } from './pid-lock.mjs';
import { createScheduler, updateTaskStatus } from './scheduler.mjs';
import { scanAndIngest } from './session-watcher.mjs';
import { syncAllRepos } from './repo-sync.mjs';
import { refreshProviderUsage } from './usage-fetcher.mjs';
import { logger } from './logger.mjs';
import { agentDir, brainDir, detectProjectBrain } from './config.mjs';
import { runCrons } from './crons.mjs';
import { dispatchTask as registryDispatch } from './task-executors.mjs';
import { publishTaskSchedulerProtocol } from './task-envelope.mjs';
import { globalBrainDirFor } from './brain-registry.mjs';
import { expireStaleLessonQueues, nextProjectLessonReview, projectLessonScopes, waitForLessonQueueChange } from './lesson-scheduling.mjs';
import { runCapacityGatedLessonAudit } from './lesson-placement.mjs';
import { resolveDaemonMode, recordDaemonRuntimeMode, memoryMaintenancePass, runMemoryMaintenanceLoop } from './daemon-memory-mode.mjs';

const AGENT_DIR = agentDir;
const BRAIN_DIR = brainDir;
const VAULT_DIR = path.join(BRAIN_DIR, 'memory-vault');
const SKILLS_DIR = path.join(AGENT_DIR, 'skills');
const DERIVED_DIR = path.join(BRAIN_DIR, 'memory-derived');
const SESSIONS_DIR = path.join(BRAIN_DIR, 'sessions');
const QUEUE_DIR = path.join(BRAIN_DIR, 'scheduler', 'queue');
// The surface is the workspace root's INSTRUCTIONS.md, which is NOT the agent
// root for a project brain. The previous comment here asserted "surface shims
// resolve from the agent root (.agent/)" -- that was the defect written down as
// intent, and it made the daemon recompile `<repo>/.agent/INSTRUCTIONS.md` while
// harnesses read `<repo>/INSTRUCTIONS.md`. For the global brain the two coincide,
// which is why this looked correct. `detectProjectBrain()` (used just below for
// the source watcher) already returns the true `projectRoot`.
function resolveDaemonInstructionsFile() {
  try {
    const project = detectProjectBrain();
    if (project?.projectRoot) return path.join(project.projectRoot, 'INSTRUCTIONS.md');
  } catch {
    // Detection is optional; fall through to the agent root (the global shape).
  }
  return path.join(AGENT_DIR, 'INSTRUCTIONS.md');
}
const INSTRUCTIONS_FILE = resolveDaemonInstructionsFile();

// How often to recompile surfaces (every N task ticks)
const RECOMPILE_EVERY_N_TASKS = 20;

// Empty-queue sleep (ms) — longer when idle so we don't spin
const TASK_SLEEP_MS = 10000;
const EMPTY_SLEEP_MS = 30000;
const CONCISE_TASK_INTERVAL = 4;
const LESSON_AUDIT_INTERVAL_MS = 5 * 60_000;

/** Expire stale pending lesson reviews across global + project queues, then run capacity-gated HEAD audits. */
export async function runLessonMaintenancePass({
  brainDir: targetBrain = BRAIN_DIR,
  lessonScopes,
  runtimeConfig,
  expireQueues = expireStaleLessonQueues,
  runAudit = runCapacityGatedLessonAudit,
  now = Date.now(),
  limit = 5,
} = {}) {
  const expiry = await expireQueues(targetBrain, { scopes: lessonScopes, now });
  const audit = await runAudit({ globalBrain: targetBrain, scopes: lessonScopes, runtimeConfig, limit, now });
  return { expiry, audit };
}

/** An empty queue only sleeps. Plugin services own recurring task creation. */
export async function nextDaemonTask(scheduler, { localOnly = false, taskCount, lessonScopes = [], sleep = ms => new Promise(resolve => setTimeout(resolve, ms)) } = {}) {
  const preferConcise = taskCount % CONCISE_TASK_INTERVAL === 0;
  const review = () => nextProjectLessonReview(lessonScopes);
  const earlyReview = !preferConcise && taskCount % 2 === 0 ? review() : undefined;
  if (earlyReview) return earlyReview;
  const next = scheduler.next({ localOnly, ...(preferConcise && { preferConcise }) });
  if (!next.task) {
    const pendingReview = review();
    if (pendingReview) return pendingReview;
    const sleepMs = localOnly ? TASK_SLEEP_MS : EMPTY_SLEEP_MS;
    logger.info({ subsystem: 'daemon-loop', message: `Queue empty — sleeping ${sleepMs}ms` });
    await sleep(sleepMs);
  }
  return next;
}

function executorContext(runtimeConfig, scope = BRAIN_DIR) {
  return {
    brainDir: scope,
    vaultDir: path.join(scope, 'memory-vault'),
    skillsDir: SKILLS_DIR,
    derivedDir: path.join(scope, 'memory-derived'),
    sessionsDir: path.join(scope, 'sessions'),
    queueDir: path.join(scope, 'scheduler', 'queue'),
    conflictsDir: path.join(scope, 'memory-inbox', 'conflicts'),
    instructionsFile: INSTRUCTIONS_FILE,
    runtimeConfig,
  };
}

async function dispatchTask(task, scope) {
  try {
    const { loadRuntimeConfig } = await import('./runtime.mjs');
    const runtimeConfig = await loadRuntimeConfig();
    return await registryDispatch(task, executorContext(runtimeConfig, scope));
  } catch (err) {
    logger.info({
      subsystem: 'daemon-loop',
      message: `Task ${task.slug} failed: ${err.message}`,
    });
    return { success: false, error: err.message };
  }
}

// ─── Interrupt Writer ───────────────────────────────────────────────────────────

/**
 * Write an interrupt to the SKILL.md file so the agent picks it up on next turn.
 * Replaces the old interrupts/pending.md approach.
 */
export function writeInterrupt(message) {
  const skillMdPath = path.join(SKILLS_DIR, 'total-recall', 'SKILL.md');
  if (!fs.existsSync(skillMdPath)) return;

  const content = fs.readFileSync(skillMdPath, 'utf8');
  const marker = '<!-- daemon writes below this line, agent clears after reading -->';
  const idx = content.indexOf(marker);
  if (idx === -1) return;

  const insertPoint = idx + marker.length;
  const timestamp = new Date().toISOString();
  const interrupt = `\n🔔 **[${timestamp}]** ${message}`;

  const updated = content.slice(0, insertPoint) + interrupt + content.slice(insertPoint);
  fs.writeFileSync(skillMdPath, updated);

  logger.info({ subsystem: 'daemon-loop', message: `Interrupt written to SKILL.md: ${message}` });
}

// ─── PID Lockfile ───────────────────────────────────────────────────────────────

const PID_FILE = DAEMON_PID_FILE;

/**
 * Attempt to acquire the PID lockfile. If another daemon is alive, exit.
 * This is process metadata, not application state — uses raw fs, not SSSS.
 */
export function acquirePidLock() {
  try {
    if (fs.existsSync(PID_FILE)) {
      const existingPid = parseInt(fs.readFileSync(PID_FILE, 'utf8').trim(), 10);
      if (existingPid && !isNaN(existingPid) && existingPid !== process.pid) {
        // Liveness alone cannot tell our daemon from whatever else inherited
        // the number after a reboot — observed here holding a PID that had
        // since been handed to an unrelated desktop app, which would refuse
        // every start from then on.
        const verdict = shouldHonorPidLock(existingPid, {
          isAlive: (pid) => {
            try {
              process.kill(pid, 0); // signal 0 = no-op liveness check
              return true;
            } catch {
              return false;
            }
          },
          readCommand: readProcessCommand,
          entryHint: entryPathHint(fileURLToPath(import.meta.url)),
        });
        if (verdict.honor) {
          logger.error({
            subsystem: 'daemon-loop',
            message: `Another daemon is already running (PID: ${existingPid}). Exiting.`,
          });
          // Exit 0, not 1: the desired end state -- exactly one daemon serving
          // this brain -- is already satisfied, so this is a successful no-op,
          // not a failure. Exiting 1 told a supervisor (systemd `Restart=on-
          // failure`, launchd KeepAlive) that the service crashed, so it
          // restarted every RestartSec forever: the cloud unit reached a
          // restart counter of 85+ and filled its journal, while the real
          // daemon had been up for over a day the entire time.
          process.exit(0);
        }
        logger.info({
          subsystem: 'daemon-loop',
          message:
            verdict.reason === 'pid-reused'
              ? `Stale PID file found (PID ${existingPid} now belongs to another program). Overwriting.`
              : `Stale PID file found (PID: ${existingPid} is dead). Overwriting.`,
        });
      }
    }
  } catch {
    // PID file doesn't exist or can't be read — proceed
  }

  fs.writeFileSync(PID_FILE, String(process.pid), { mode: 0o644 });
  logger.info({ subsystem: 'daemon-loop', message: `PID lockfile acquired: ${PID_FILE} (PID: ${process.pid})` });
}

/**
 * Re-check the lock on every heartbeat. A lock file deleted or overwritten after
 * startup (an unrelated stop, cleanup or restart) made the server watchdog see
 * `not_started` and spawn another daemon beside the live one, and the duplicates
 * never converged. A daemon that finds its lock missing or stale takes it back;
 * one that finds a different live daemon holding it is the duplicate and stops.
 * @returns {'owner'|'duplicate'}
 */
export function reassertPidLock() {
  let holder = null;
  try {
    if (fs.existsSync(PID_FILE)) {
      holder = parseInt(fs.readFileSync(PID_FILE, 'utf8').trim(), 10);
    }
  } catch {
    holder = null;
  }
  if (holder && !isNaN(holder) && holder !== process.pid) {
    const verdict = shouldHonorPidLock(holder, {
      isAlive: (pid) => {
        try {
          process.kill(pid, 0);
          return true;
        } catch {
          return false;
        }
      },
      readCommand: readProcessCommand,
      entryHint: entryPathHint(fileURLToPath(import.meta.url)),
    });
    if (verdict.honor) return 'duplicate';
  }
  if (holder !== process.pid) {
    try {
      fs.writeFileSync(PID_FILE, String(process.pid), { mode: 0o644 });
      if (activeDaemonMode) recordDaemonRuntimeMode(PID_FILE, activeDaemonMode);
      if (schedulerProtocolActive) publishTaskSchedulerProtocol(QUEUE_DIR);
      logger.info({ subsystem: 'daemon-loop', message: `PID lockfile restored: ${PID_FILE} (PID: ${process.pid})` });
    } catch {
      // Best effort; the next heartbeat retries.
    }
  }
  return 'owner';
}

export function releasePidLock() {
  try {
    if (fs.existsSync(PID_FILE)) {
      const storedPid = parseInt(fs.readFileSync(PID_FILE, 'utf8').trim(), 10);
      if (storedPid === process.pid) {
        fs.unlinkSync(PID_FILE);
        logger.info({ subsystem: 'daemon-loop', message: 'PID lockfile released.' });
      }
    }
  } catch {
    // Best-effort cleanup
  }
}

// ─── Main Daemon Loop ───────────────────────────────────────────────────────────

let taskCount = 0;
let running = true;
let vaultWatcher = null;
let shuttingDown = false;
let schedulerProtocolActive = false;
let activeDaemonMode = null;
let lastLessonScan = 0;
let lastQueuePrune = 0;
const QUEUE_PRUNE_INTERVAL_MS = 5 * 60_000;
// The operator's standing rule: review work older than the window is archived
// and audited against the current code. Sweeping more often than the window
// keeps the queue honest without touching fresh items.
let lastLessonStaleSweep = 0;
const LESSON_STALE_SWEEP_INTERVAL_MS = 5 * 60_000;
let lastLessonAudit = 0;
let lastConciseScan = 0;
let lastCliCuratorScan = 0;
const CLI_CURATOR_SCAN_INTERVAL_MS = 15 * 60_000;

// Upper bound on a graceful stop. A loop iteration can be mid-task, so the
// signal cannot exit instantly — but it must exit *eventually*.
const SHUTDOWN_GRACE_MS = 30000;

import { releaseLease } from './leader-election.mjs';

/**
 * Graceful stop, with a guaranteed exit.
 *
 * Clearing `running` alone never stopped this process. The vault and source
 * watchers hold the event loop open, so `daemon stop` printed "✅ Daemon
 * stopped" while the daemon kept running — still executing the OLD module code
 * and still ingesting sessions. No "Daemon stopped." line ever reached
 * daemon.log across three separate SIGTERMs. The fallback timer bounds that, so
 * even a wedged iteration cannot keep the daemon alive indefinitely.
 */
let stopPluginServices = null;
let stopCliMaintenance = null;
let stopAutomaticUpdates = null;

function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info({ subsystem: 'daemon-loop', message: `${signal} received — shutting down gracefully` });
  running = false;
  if (vaultWatcher) vaultWatcher.stop();
  if (stopPluginServices) stopPluginServices();
  stopCliMaintenance?.();
  stopAutomaticUpdates?.();

  const fallback = setTimeout(() => {
    logger.info({
      subsystem: 'daemon-loop',
      message: `Graceful shutdown exceeded ${SHUTDOWN_GRACE_MS}ms — forcing exit`,
    });
    process.exit(0);
  }, SHUTDOWN_GRACE_MS);
  fallback.unref();

  Promise.resolve()
    .then(() => releaseLease())
    .catch((err) => {
      logger.info({
        subsystem: 'daemon-loop',
        message: `Lease release failed during shutdown: ${err.message}`,
      });
    })
    .finally(() => {
      // Keep the PID lock until the process really exits (see the 'exit'
      // handler): releasing it here let a new daemon start while this one was
      // still finishing its current task.
    });
}

process.on('exit', () => {
  try {
    releasePidLock();
  } catch {
    // Lock already gone — nothing to release.
  }
});

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

process.on('uncaughtException', (err) => {
  logger.error({ subsystem: 'daemon-loop', message: `Uncaught Exception (suppressed to keep daemon alive): ${err.stack || err.message}` });
});

process.on('unhandledRejection', (reason, promise) => {
  logger.error({ subsystem: 'daemon-loop', message: `Unhandled Rejection (suppressed to keep daemon alive): ${reason}` });
});

async function main() {
  const mode = resolveDaemonMode(BRAIN_DIR, process.argv.includes('--memory-only') ? 'memory-only' : process.env.TR_DAEMON_MODE);
  // ─── PID Lock: prevent duplicate daemons ───
  acquirePidLock();
  recordDaemonRuntimeMode(PID_FILE, mode);
  activeDaemonMode = mode;
  if (mode === 'memory-only') {
    logger.info('daemon-loop', 'Starting memory-only daemon: no task dispatch, model inference, cron, plugin services or automatic updates.');
    const { compileSurface } = await import('./surface.mjs');
    await runMemoryMaintenanceLoop({
      running: () => running,
      assertOwner: reassertPidLock,
      pass: () => memoryMaintenancePass({ ingest: scanAndIngest, sync: syncAllRepos, compile: compileSurface, running: () => running,
        paths: { sessionsDir: SESSIONS_DIR, vaultDir: VAULT_DIR, skillsDir: SKILLS_DIR, derivedDir: DERIVED_DIR, instructionsFile: INSTRUCTIONS_FILE } }),
      report: ({ ok, result, error }) => {
        if (ok) logger.info('daemon-loop', 'Memory-only maintenance pass', { ingested: result.ingest?.ingested ?? 0, synced: result.sync?.totalIngested ?? 0, compiled: result.compile?.nodesProcessed ?? null, semantic: 'deferred' });
        else logger.warn('daemon-loop', 'Memory-only maintenance failed: ' + error);
      },
    });
    process.exit(0);
    return;
  }
  schedulerProtocolActive = true;
  try {
    publishTaskSchedulerProtocol(QUEUE_DIR);
  } catch (error) {
    logger.warn({ subsystem: 'daemon-loop', message: `Guarded task cancellation unavailable: ${error.message}` });
  }

  logger.info({
    subsystem: 'daemon-loop',
    message: `Daemon starting (open task envelope). Vault: ${VAULT_DIR} idle=${process.env.TR_IDLE_TASKS === '1' ? 'on' : 'off'}`,
  });

  // Start vault watcher
  try {
    const { startVaultWatcher } = await import('./vault-watcher.mjs');
    vaultWatcher = startVaultWatcher(VAULT_DIR, SKILLS_DIR, DERIVED_DIR, SESSIONS_DIR, INSTRUCTIONS_FILE);
  } catch (err) {
    logger.info({ subsystem: 'daemon-loop', message: `Failed to start vault watcher: ${err.message}` });
  }

  // Start source watcher (auto-regenerates repo-expert on code changes)
  try {
    const { startCliSurfaceMaintenance } = await import('./cli-maintenance.mjs');
    const maintenance=startCliSurfaceMaintenance({brainDir:BRAIN_DIR});
    stopCliMaintenance=()=>maintenance.stop();
  } catch(error) { logger.error('daemon-loop', `CLI surface maintenance failed: ${error.message}`); }
  try {
    const { detectProjectBrain } = await import('./config.mjs');
    const project = detectProjectBrain();
    if (project && project.projectRoot) {
      const { startSourceWatcher } = await import('./source-watcher.mjs');
      startSourceWatcher(project.projectRoot, SKILLS_DIR);
    }
  } catch (err) {
    logger.info({ subsystem: 'daemon-loop', message: `Failed to start source watcher: ${err.message}` });
  }

  // Initial session ingest
  try {
    const ingestResult = scanAndIngest(SESSIONS_DIR);
    logger.info({
      subsystem: 'daemon-loop',
      message: `Boot ingest: ${ingestResult.ingested} new sessions`,
    });
  } catch (err) {
    logger.info({ subsystem: 'daemon-loop', message: `Boot ingest failed: ${err.message}` });
  }

  // Initial repo sync — auto-ingest all .md files from registered repos
  try {
    const syncResult = await syncAllRepos();
    logger.info({
      subsystem: 'daemon-loop',
      message: `Boot repo-sync: ${syncResult.totalIngested} new files across ${syncResult.repos.length} repos`,
    });
  } catch (err) {
    logger.info({ subsystem: 'daemon-loop', message: `Boot repo-sync failed: ${err.message}` });
  }

  // Automatic mesh enrollment — a node that never authenticated to the control
  // server has no mesh IP, so this must run before the first mesh patch.
  try {
    const { ensureEnrolled } = await import('./mesh-enroll.mjs');
    const enrollment = await ensureEnrolled({ brainDir: BRAIN_DIR });
    if (!enrollment.skipped) {
      logger.info({
        subsystem: 'daemon-loop',
        message: `Boot mesh enrollment: ok=${enrollment.ok} state=${enrollment.state} method=${enrollment.method || 'n/a'}`,
      });
    }
  } catch (err) {
    logger.info({ subsystem: 'daemon-loop', message: `Boot mesh enrollment failed: ${err.message}` });
  }

  // Initial mesh patch
  try {
    const { clearMeshStatusCache, patchOwnMeshNode } = await import('./mesh.mjs');
    clearMeshStatusCache();
    await patchOwnMeshNode();
    logger.info({ subsystem: 'daemon-loop', message: 'Mesh node patched on boot' });
  } catch (err) {
    logger.info({ subsystem: 'daemon-loop', message: `Mesh node patch failed: ${err.message}` });
  }

  // npm total-recall-brain auto-update for registered projects (throttled thereafter via crons)
  try {
    const { startAutomaticBrainUpdates } = await import('./automatic-brain-updates.mjs');
    const maintenance=startAutomaticBrainUpdates({brainDir:BRAIN_DIR});
    stopAutomaticUpdates=()=>maintenance.stop();
  } catch (err) {
    logger.info({ subsystem: 'daemon-loop', message: `Boot package-auto-update failed: ${err.message}` });
  }

  // Deterministic election (lowest mesh IP) — tryAcquire/renew are no-op shims
  // that re-evaluate isLeader(); no node-local lease documents are written.
  const { tryAcquireLease, isLeader, getLeaderInfo, renewLease, leaderPin } = await import('./leader-election.mjs');

  const acquired = await tryAcquireLease();
  if (acquired) {
    logger.info({ subsystem: 'daemon-loop', message: 'Starting as LEADER' });
  } else {
    const info = await getLeaderInfo();
    const leaderStr = info ? info.hostname : 'unknown';
    logger.info({ subsystem: 'daemon-loop', message: `Starting as FOLLOWER (leader: ${leaderStr})` });

    // Lowest-online-IP says nothing about whether the elected node can run Total
    // Recall. On a mesh whose lowest address belongs to a machine that runs no TR at
    // all, every real machine idled as a follower for months: the daemon
    // reported itself healthy while the pipeline stayed silent. A follower with
    // no pin configured anywhere is almost certainly that mistake, and it is
    // invisible without this warning — followers skip the task loop entirely.
    if (!leaderPin()) {
      logger.warn(
        'daemon-loop',
        `No leader pin found — following "${leaderStr}" by lowest-IP order. Followers skip the task loop, ` +
        `so this node will run no dream cycle or surface recompile. ` +
        `Pin the brain host with TR_LEADER_IP=<mesh-ip> or {"leaderIp":"<mesh-ip>"} in config/leader.json.`,
      );
    }

    // Phase 4C: Startup Sync (follower only)
    try {
      const { syncLoop } = await __loadOwnedPlugin('auth', 'secrets-sync');
      // Wait for leader to stabilize
      logger.info({ subsystem: 'daemon-loop', message: 'Waiting 3000ms for leader to stabilize before secrets sync...' });
      await new Promise(r => setTimeout(r, 3000));
      await syncLoop();
    } catch (err) {
      logger.info({ subsystem: 'daemon-loop', message: `Startup secrets sync failed: ${err.message}` });
    }
  }


  // Per-node services owned by plugins (scheduled plugin tasks belong to
  // automations) start here; core runs whatever active plugins declare.
  try {
    const { startPluginDaemonServices } = await import('./plugin-runtime.mjs');
    const services = await startPluginDaemonServices();
    stopPluginServices = services.stop;
    logger.info('daemon-loop', `Plugin daemon services started: ${services.started.join(', ') || 'none'}${services.failed.length ? `; failed: ${services.failed.join(', ')}` : ''}`);
  } catch (err) {
    logger.warn('daemon-loop', `Plugin daemon services failed to start: ${err.message}`);
  }

  while (running) {
    if (!shuttingDown && reassertPidLock() === 'duplicate') {
      logger.warn('daemon-loop', 'Another daemon holds the PID lock; this duplicate is exiting.');
      shutdown('duplicate-daemon');
      break;
    }
    try {
      const leader = await isLeader();
      if (!leader) {
        // Follower: re-evaluate election in case the prior leader went offline.
        const newlyAcquired = await tryAcquireLease();
        if (newlyAcquired) {
          logger.info({ subsystem: 'daemon-loop', message: 'Became LEADER' });
        } else {
          // As a follower, also check for secrets updates periodically (e.g. every 60s)
          // 60000 / TASK_SLEEP_MS (10000) = 6
          if (taskCount > 0 && taskCount % 6 === 0) {
            try {
              const { syncLoop } = await __loadOwnedPlugin('auth', 'secrets-sync');
              await syncLoop();
            } catch (err) {
              logger.info({ subsystem: 'daemon-loop', message: `Secrets sync heartbeat failed: ${err.message}` });
            }
          }
        }
      }

      // Bound the caches. Internally throttled to once every six hours via a
      // marker file, so calling it on the heartbeat costs a stat. Nothing
      // pruned anything before this: one brain reached 3.2 GB, half of it a
      // single unrotated daemon.log.
      if (taskCount > 0 && taskCount % (60000 / TASK_SLEEP_MS) === 0) {
        try {
          const { maybePruneCaches, formatBytes } = await import('./cache-prune.mjs');
          const pruned = maybePruneCaches({ brainDir: BRAIN_DIR });
          if (pruned && pruned.freed_bytes > 0) {
            logger.info(
              'daemon-loop',
              `Pruned caches: freed ${formatBytes(pruned.freed_bytes)} across ${pruned.removed} file(s)`,
            );
          }
          for (const r of pruned?.results || []) {
            if (r.skipped) logger.warn('daemon-loop', `Cache policy ${r.id} skipped — ${r.skipped}`);
            // Retention is not the same as nothing-to-do. A policy that keeps
            // everything it looked at should say so, or a cache that never
            // shrinks looks like a cache that was already small.
            if (r.retained > 0) {
              logger.info(
                'daemon-loop',
                `Cache policy ${r.id} retained ${r.retained} file(s) — guard withheld them as unsafe to delete`,
              );
            }
          }
        } catch (err) {
          // Housekeeping must never take the daemon down.
          logger.warn('daemon-loop', `Cache prune failed: ${err.message}`);
        }
      }

      // Periodically patch own mesh node (heartbeat)
      if (taskCount > 0 && taskCount % (60000 / TASK_SLEEP_MS) === 0) {
        try {
          // Self-heal enrollment: a node that dropped off the control server
          // (logged out, expired node key) rejoins without user intervention.
          // Internally throttled, so this is cheap on every heartbeat.
          const { ensureEnrolled } = await import('./mesh-enroll.mjs');
          const enrollment = await ensureEnrolled({ brainDir: BRAIN_DIR });
          if (enrollment.changed) {
            logger.info({
              subsystem: 'daemon-loop',
              message: `Mesh re-enrolled via ${enrollment.method || 'unknown'}`,
            });
          }
          const { patchOwnMeshNode, ensureMeshNodeEntities } = await import('./mesh.mjs');
          await patchOwnMeshNode();
          // Self-patching describes only this machine, so peers that will never
          // run a brain — a phone, an always-on host without one — stay
          // undescribed forever. The leader fills those in; offline peers are
          // reported rather than created, since a long-dead registration should
          // not be re-legitimised by housekeeping.
          if (await isLeader()) {
            const ents = await ensureMeshNodeEntities();
            if (ents.created.length) {
              logger.info({
                subsystem: 'daemon-loop',
                message: `Created mesh entities for ${ents.created.join(', ')}`,
              });
            }
          }
          // renewLease is a no-op shim (re-checks isLeader); kept for API stability.
          if (await isLeader()) {
            await renewLease();
          }
        } catch (err) {
          logger.info({ subsystem: 'daemon-loop', message: `Mesh heartbeat failed: ${err.message}` });
        }
      }

      const localOnly = !await isLeader();

      // Local transcripts stay on their node. Followers also queue and run reviews.
      if (Date.now() - lastLessonScan >= 60_000) {
        lastLessonScan = Date.now();
        try {
          scanAndIngest(SESSIONS_DIR);
          const { enqueueSessionReviews } = await import('./lessons.mjs');
          enqueueSessionReviews({ brainDir: BRAIN_DIR });
        } catch (error) { logger.warn('daemon-loop', `Local lesson ingest failed: ${error.message}`); }
        try {
          const scopesForExpiry = BRAIN_DIR === globalBrainDirFor()
            ? projectLessonScopes(BRAIN_DIR, { includePaused: true }) : [];
          const expired = await expireStaleLessonQueues(BRAIN_DIR, { scopes: scopesForExpiry });
          if (expired.totalExpired > 0) {
            logger.info('daemon-loop', `Expired ${expired.totalExpired} stale pending lesson review(s)`);
          }
        } catch (error) { logger.warn('daemon-loop', `Stale lesson queue expiry failed: ${error.message}`); }
      }

      // Capacity-gated HEAD-code audit of archived/pending lesson reviews and lesson fixes.
      if (Date.now() - lastLessonAudit >= LESSON_AUDIT_INTERVAL_MS) {
        lastLessonAudit = Date.now();
        try {
          const { loadRuntimeConfig } = await import('./runtime.mjs');
          const runtimeConfig = await loadRuntimeConfig();
          const scopesForAudit = BRAIN_DIR === globalBrainDirFor()
            ? projectLessonScopes(BRAIN_DIR, { includePaused: true }) : [];
          const audit = await runCapacityGatedLessonAudit({
            globalBrain: BRAIN_DIR,
            scopes: scopesForAudit,
            runtimeConfig,
          });
          if (audit.deferred) {
            logger.info('daemon-loop', `Lesson HEAD audit deferred: ${audit.reason}`);
          } else if (audit.archived || audit.superseded || audit.reopened) {
            logger.info('daemon-loop', `Lesson HEAD audit: archived=${audit.archived} superseded=${audit.superseded} reopened=${audit.reopened} valid=${audit.valid}`);
          }
        } catch (error) { logger.warn('daemon-loop', `Lesson HEAD audit failed: ${error.message}`); }
      }

      if (Date.now() - lastConciseScan >= 5 * 60_000) {
        lastConciseScan = Date.now();
        try {
          const { queueMissingConciseRules } = await import('./rule-concise.mjs');
          queueMissingConciseRules({ activeProject: detectProjectBrain() });
        } catch (error) { logger.warn('daemon-loop', `Rule rewrite maintenance failed: ${error.message}`); }
      }

      if (BRAIN_DIR === globalBrainDirFor() && Date.now() - lastCliCuratorScan >= CLI_CURATOR_SCAN_INTERVAL_MS) {
        lastCliCuratorScan = Date.now();
        try {
          const { enqueueCliCuratorRuns, hasAnyCliCuratorEnabled } = await import('./cli-curator.mjs');
          if (hasAnyCliCuratorEnabled(BRAIN_DIR)) {
            const curated = enqueueCliCuratorRuns({ brainDir: BRAIN_DIR });
            if (curated.queued?.length) {
              logger.info('daemon-loop', `Queued ${curated.queued.length} CLI curator run(s): ${curated.queued.map(item => item.id).join(', ')}`);
            }
          }
        } catch (error) { logger.warn('daemon-loop', `CLI curator scheduling failed: ${error.message}`); }
      }

      // Periodically recompile surfaces (LEADER ONLY)
      if (!localOnly && taskCount > 0 && taskCount % RECOMPILE_EVERY_N_TASKS === 0) {
        logger.info({ subsystem: 'daemon-loop', message: 'Running scheduled surface recompile...' });
        try {
          const { compileSurface } = await import('./surface.mjs');
          await compileSurface({
            vaultDir: VAULT_DIR,
            skillsDir: SKILLS_DIR,
            derivedDir: DERIVED_DIR,
            instructionsFile: INSTRUCTIONS_FILE,
          });
        } catch (err) {
          logger.info({ subsystem: 'daemon-loop', message: `Surface recompile error: ${err.message}` });
        }

        try {
          await runCrons({ vaultDir: VAULT_DIR, skillsDir: SKILLS_DIR, brainDir: BRAIN_DIR });
        } catch (err) {
          logger.error({ subsystem: 'daemon-loop', message: `Cron execution failed: ${err.message}` });
        }

        // Periodic repo sync — pick up any new/changed .md files in registered repos
        try {
          const syncResult = await syncAllRepos();
          if (syncResult.totalIngested > 0) {
            logger.info({
              subsystem: 'daemon-loop',
              message: `Periodic repo-sync: ${syncResult.totalIngested} files updated across ${syncResult.repos.length} repos`,
            });
          }
        } catch (err) {
          logger.info({ subsystem: 'daemon-loop', message: `Periodic repo-sync failed: ${err.message}` });
        }

        // Provider usage/billing refresh. Self-throttles to once an hour
        // internally, so calling it every cycle is safe.
        try {
          const usage = await refreshProviderUsage(BRAIN_DIR);
          if (!usage.from_cache) {
            const ok = Object.values(usage.providers).filter(p => p.state === 'ok').length;
            logger.info({ subsystem: 'daemon-loop', message: `Provider usage refreshed (${ok} provider(s) reporting)` });
          }
        } catch (err) {
          logger.info({ subsystem: 'daemon-loop', message: `Provider usage refresh failed: ${err.message}` });
        }
      }

      // Self-pruning queue: dedupe, expire and bound pending work before it is scheduled.
      if (Date.now() - lastQueuePrune >= QUEUE_PRUNE_INTERVAL_MS) {
        lastQueuePrune = Date.now();
        try {
          const { pruneQueue } = await import('./queue-hygiene.mjs');
          const pruned = await pruneQueue(QUEUE_DIR, { apply: true });
          if (pruned.planned) logger.info({ subsystem: 'daemon-loop', message: `Queue hygiene cancelled ${pruned.cancelled}/${pruned.planned} tasks (${JSON.stringify(pruned.counts)}); ${pruned.after.pendingCount} pending` });
          if (pruned.failures.length) logger.warn('daemon-loop', `Queue hygiene could not cancel ${pruned.failures.length} tasks: ${pruned.failures[0].error}`);
        } catch (err) {
          logger.warn('daemon-loop', `Queue hygiene failed: ${err.message}`);
        }
      }

      // The operator's standing rule: review work older than 30 minutes is
      // cancelled and re-reviewed against the current code, with no agent and no
      // operator asking. Sweep this brain, and every project lesson scope when
      // this is the global brain.
      if (Date.now() - lastLessonStaleSweep >= LESSON_STALE_SWEEP_INTERVAL_MS) {
        lastLessonStaleSweep = Date.now();
        try {
          const { sweepStaleLessonReviews, formatSweepResult } = await import('./lesson-staleness.mjs');
          const targets = [BRAIN_DIR];
          if (BRAIN_DIR === globalBrainDirFor()) {
            try {
              for (const scope of projectLessonScopes(BRAIN_DIR)) {
                targets.push(scope.brainDir || path.resolve(scope.queueDir, '..', '..'));
              }
            } catch (error) {
              logger.warn('daemon-loop', `Project lesson scopes unavailable for the staleness sweep: ${error.message}`);
            }
          }
          for (const brain of new Set(targets)) {
            const swept = await sweepStaleLessonReviews(brain, { apply: true });
            if (swept.considered) logger.info({ subsystem: 'daemon-loop', message: `${formatSweepResult(swept)} [${brain}]` });
            if (swept.exhausted.length) logger.warn('daemon-loop', `${swept.exhausted.length} stale review chain(s) reached the replacement limit in ${brain}: ${swept.exhausted.map(item => item.slug).join(', ')}`);
            if (swept.failures.length) logger.warn('daemon-loop', `Staleness sweep could not cancel ${swept.failures.length} item(s) in ${brain}: ${swept.failures[0].error}`);
          }
        } catch (err) {
          logger.warn('daemon-loop', `Lesson staleness sweep failed: ${err.message}`);
        }
      }

      const scheduler = createScheduler({
        queueDir: QUEUE_DIR,
        vaultDir: VAULT_DIR,
        sessionsDir: SESSIONS_DIR,
        localOnly,
      });

      let lessonScopes = [];
      if (BRAIN_DIR === globalBrainDirFor()) {
        try { lessonScopes = projectLessonScopes(BRAIN_DIR); }
        catch (error) { logger.warn('daemon-loop', `Project lesson queues unavailable: ${error.message}`); }
      }
      const waitForReview = ms => waitForLessonQueueChange(ms, [QUEUE_DIR, ...lessonScopes.map(scope => scope.queueDir)]);
      const { task, source, brainDir: taskBrain, queueDir: taskQueue = QUEUE_DIR } =
        await nextDaemonTask(scheduler, { localOnly, taskCount, lessonScopes, sleep: waitForReview });
      if (!task) {
        if (localOnly) taskCount++;
        continue;
      }

      taskCount++;

      logger.info({
        subsystem: 'daemon-loop',
        message: `Task #${taskCount} [${source}] ${task.category || task.kind}: ${task.slug}`,
      });

      if ((source === 'explicit' || source === 'idle' || source === 'system') && task._filepath) {
        try {
          const claim = await updateTaskStatus(task, 'in-progress', taskQueue, null, { expectedStatus: task.status });
          if (!claim.success) {
            logger.info({ subsystem: 'daemon-loop', message: `Task claim skipped: ${claim.error}` });
            continue;
          }
        } catch (statusErr) {
          logger.info({
            subsystem: 'daemon-loop',
            message: `Task not dispatched because its claim failed: ${statusErr.message}`,
          });
          continue;
        }
      }
      const result = await dispatchTask(task, taskBrain);

      if ((source === 'explicit' || source === 'idle' || source === 'system') && task._filepath) {
        try {
          if (result.skippedLLM || result.retryAt) {
            await updateTaskStatus(task, result.job ? 'in-progress' : 'pending', taskQueue, result.error, {
              expectedStatus: 'in-progress', retryAt: result.retryAt, executionJob: result.job, executionAttempt: result.executionAttempt,
            });
            if (result.retryAt && result.error) logger.info('daemon-loop', `Task ${task.slug} deferred until ${result.retryAt}: ${result.error}`);
          } else if (result.cancelled) {
            await updateTaskStatus(task, 'cancelled', taskQueue, null, {
              expectedStatus: 'in-progress', cancellationReason: result.error, executionJob: result.job,
            });
          } else if (result.success) {
            await updateTaskStatus(task, 'completed', taskQueue, null, { expectedStatus: 'in-progress', executionJob: result.job });
            if (task.executor === 'rule-concise') logger.info('daemon-loop', `Task ${task.slug} completed: ${result.output}`);
          } else {
            task.retry_count = (task.retry_count || 0) + 1;
            task.last_error = result.error || 'Unknown error';
            if (result.terminal || task.retry_count >= 3) {
              logger.info({ subsystem: 'daemon-loop', message: `Task ${task.slug} moved to DLQ after ${task.retry_count} attempt(s): ${task.last_error}` });
              await updateTaskStatus(task, 'failed', taskQueue, result.error || 'Unknown error', { expectedStatus: 'in-progress', executionJob: result.job });
            } else {
              const backoffMs = Math.min(Math.pow(2, task.retry_count) * 1000, 60000);
              logger.info({ subsystem: 'daemon-loop', message: `Task ${task.slug} failed. Retry ${task.retry_count}/3 after ${backoffMs}ms backoff. Error: ${task.last_error}` });
              await updateTaskStatus(task, 'pending', taskQueue, result.error || 'Unknown error', { expectedStatus: 'in-progress' });
              await new Promise(r => setTimeout(r, backoffMs));
            }
          }
        } catch (statusErr) {
          logger.info({
            subsystem: 'daemon-loop',
            message: `Failed to mark task complete (non-fatal): ${statusErr.message}`,
          });
        }
      }
      logger.info({
        subsystem: 'daemon-loop',
        message: `Task #${taskCount} done: ${result.output || result.error || 'ok'}`,
      });

      if (task.executor !== 'lesson-review' || result.skippedLLM) await waitForReview(TASK_SLEEP_MS);

    } catch (loopErr) {
      logger.info({
        subsystem: 'daemon-loop',
        message: `Task loop iteration crashed (non-fatal, continuing): ${loopErr.message}`,
      });
      await new Promise(r => setTimeout(r, 1000));
    }
  }

  logger.info({ subsystem: 'daemon-loop', message: 'Daemon stopped.' });
  // The watchers keep the event loop alive, so returning from main() is not
  // enough — without this the process lingers and `daemon stop` lies.
  process.exit(0);
}

async function runDaemon() {
  if (localDaemonDisabled()) {
    console.error('Local daemon disabled by host policy; use the configured cloud daemon.');
    return;
  }
  try { await main(); }
  catch (err) {
    logger.info({ subsystem: 'daemon-loop', message: `Fatal error: ${err.message}` });

    try {
      const { writeEmergencyAlert } = await import('./emergency-alerts.mjs');
      writeEmergencyAlert(
        `The Daemon has CRASHED with a fatal error: ${err.message}. ` +
        `No background automation is running. ` +
        `Restart with: node bin/total-recall.mjs daemon start`
      );
    } catch {
      // If even the alert system fails, we still exit
    }

    process.exit(1);
  }
}

if (process.argv[1] && fs.existsSync(process.argv[1]) && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await runDaemon();
}
