/**
 * Operational watch: reuse verified Total Recall plugin CLIs to emit deduplicated,
 * auto-clearing OS and Telegram alerts across the six operational domains.
 *
 * No harnesses or models are pinned anywhere in this module.
 */
import { execFile as nodeExecFile } from 'node:child_process';
import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { WATCH_ORIGIN, loadConfig, reviewIncident, sendNotification } from './notify-core.mjs';
import { safeAlertText } from './source-context.mjs';
import { PluginStateStore } from './ssss-store.mjs';

const execFileAsync = promisify(nodeExecFile);

export const WATCH_DOMAINS = Object.freeze([
  'lesson-review',
  'meta-harness',
  'auth-quota',
  'capacity-cloudroom',
  'project-manager',
  'git-drift',
]);

// Explicit opt-in only: do not change the default scheduled watch.
export const OPTIONAL_WATCH_DOMAINS = Object.freeze(['wifi']);

export const DEFAULT_WATCH_CONFIG = Object.freeze({
  sustainedChecks: 2,
  stallMinutes: 20,
  lookbackHours: 24,
  lessonFailedThreshold: 3,
  maxLoadPerCore: 2,
  minDiskFreeBytes: 10 * 1024 * 1024 * 1024,
  probeTimeoutMs: 90_000,
});

const ARCHIVED_LEGACY_DEAD_END = /Legacy internal reasoning has no replay request|original record is archived/i;
// A plugin the operator intentionally turned off is a configured state, not a watch failure.
// Its probes cannot observe anything, so the domain is reported as inactive and is left neither
// alerting nor clearing; real probe failures still fail the run.
const PLUGIN_INACTIVE = /Plugin [\w-]+ is inactive/i;
export const isPluginInactiveError = message => typeof message === 'string' && PLUGIN_INACTIVE.test(message);
const WATCH_CHANNELS = ['os', 'telegram'];

const homeDir = () => process.env.TR_NOTIFY_HOME || path.join(os.homedir(), '.total-recall', 'notifications');
export const watchStateStore = () => new PluginStateStore(path.join(homeDir(), 'watch-state.json'), 'operator-alerts');

const emptyWatchState = () => ({
  schemaVersion: 1,
  lastRunAt: null,
  lastCampaignScope: null,
  conditions: {},
});

/** Deterministic, notify-core-safe event ID for one watch condition episode. */
export function watchEventId(key, episode = 1) {
  const digest = crypto.createHash('sha256').update(String(key)).digest('hex').slice(0, 24);
  return `watch:${digest}:ep${episode}`;
}

/** Resolve OS and Telegram channels from operator configuration (fallback to os). */
export function resolveWatchChannels(config = {}) {
  const configured = WATCH_CHANNELS.filter(channel => Object.hasOwn(config || {}, channel));
  return configured.length ? configured : ['os'];
}

function isThrottledFetchLog(value) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value)
    && value.subsystem === 'throttled-fetch' && typeof value.level === 'string' && typeof value.message === 'string');
}

/**
 * Parse a structured JSON object from a Total Recall CLI stdout stream.
 * Handles pretty multi-line JSON and trailing subsystem log lines even when the CLI exits non-zero.
 */
export function parseCliJson(stdout) {
  const text = String(stdout || '').trim();
  if (!text) return null;
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === 'object' && !isThrottledFetchLog(parsed)) return parsed;
  } catch { /* fall through to line/stripped parsing */ }

  const lines = text.split(/\r?\n/);
  const kept = lines.filter(line => {
    const trimmed = line.trim();
    if (!trimmed) return false;
    try {
      const candidate = JSON.parse(trimmed);
      return !isThrottledFetchLog(candidate);
    } catch {
      return true;
    }
  });
  if (kept.length) {
    try {
      const joined = JSON.parse(kept.join('\n'));
      if (joined && typeof joined === 'object' && !isThrottledFetchLog(joined)) return joined;
    } catch { /* fall through to single-line scan */ }
  }
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) continue;
    try {
      const candidate = JSON.parse(trimmed);
      if (candidate && typeof candidate === 'object' && !isThrottledFetchLog(candidate)) return candidate;
    } catch { /* keep scanning */ }
  }
  return null;
}

async function runTotalRecallCli(args, { env = process.env, timeoutMs = DEFAULT_WATCH_CONFIG.probeTimeoutMs } = {}) {
  const binary = env.TOTAL_RECALL_BIN || 'total-recall';
  const script = binary.endsWith('.mjs');
  const command = script ? process.execPath : binary;
  const fullArgs = [...(script ? [binary] : []), ...args];
  try {
    const { stdout, stderr } = await execFileAsync(command, fullArgs, {
      env, timeout: timeoutMs, maxBuffer: 24 * 1024 * 1024, encoding: 'utf8',
    });
    return { exitCode: 0, stdout, stderr, json: parseCliJson(stdout) };
  } catch (error) {
    const stdout = typeof error.stdout === 'string' ? error.stdout : '';
    const stderr = typeof error.stderr === 'string' ? error.stderr : '';
    const json = parseCliJson(stdout);
    return {
      exitCode: typeof error.code === 'number' ? error.code : 1,
      stdout,
      stderr,
      json,
      error: safeAlertText(error.message || 'CLI command failed', 240),
    };
  }
}

function summarizeList(items, limit = 5) {
  const clean = items.map(item => safeAlertText(item, 120)).filter(Boolean);
  if (clean.length <= limit) return clean.join(', ');
  return `${clean.slice(0, limit).join(', ')} (+${clean.length - limit} more)`;
}

/* -------------------------------------------------------------------------- */
/* Domain 1: Lesson Review holds / pauses / stalls                            */
/* -------------------------------------------------------------------------- */
export function evaluateLessonReview(data, { now = Date.now(), config = DEFAULT_WATCH_CONFIG } = {}) {
  if (!data || typeof data !== 'object') return [];
  const conditions = [];
  if (data.paused === true) {
    conditions.push({
      key: 'lesson-review:paused',
      domain: 'lesson-review',
      severity: 'high',
      title: 'Lesson Review is paused',
      message: 'Automatic Lesson Review is currently paused. Run `total-recall lessons resume --global` when ready to resume.',
      owner: 'total-recall',
      respond: false,
      sustainedRequired: 1,
      operation: 'lessons status --global',
      evidenceSummary: 'paused=true',
    });
  }
  const heldAt = Date.parse(data.heldUntil || '');
  if (Number.isFinite(heldAt) && heldAt > now) {
    conditions.push({
      key: 'lesson-review:held',
      domain: 'lesson-review',
      severity: 'high',
      title: 'Lesson Review is held',
      message: `Lesson Review is held until ${new Date(heldAt).toISOString()}.`,
      owner: 'total-recall',
      respond: false,
      sustainedRequired: 1,
      operation: 'lessons status --global',
      evidenceSummary: `heldUntil=${new Date(heldAt).toISOString()}`,
    });
  }
  const fixHolds = Array.isArray(data.fixHoldPaths) ? data.fixHoldPaths.filter(Boolean) : [];
  if (fixHolds.length > 0) {
    conditions.push({
      key: 'lesson-review:fix-holds',
      domain: 'lesson-review',
      severity: 'high',
      title: `Lesson Review fix holds active (${fixHolds.length})`,
      message: `Lesson Review fix holds are active on: ${summarizeList(fixHolds)}.`,
      owner: 'total-recall',
      respond: false,
      sustainedRequired: 1,
      operation: 'lessons status --global',
      evidenceSummary: `fixHoldPaths=${fixHolds.length}`,
    });
  }
  const queue = data.queue || {};
  const pending = Number(queue.pending || 0);
  const inProgress = Number(queue.inProgress || 0);
  const failedCount = Number(queue.failedCount || 0);
  if (pending > 0 && inProgress === 0 && data.paused !== true && !(Number.isFinite(heldAt) && heldAt > now)) {
    conditions.push({
      key: 'lesson-review:queue-stalled',
      domain: 'lesson-review',
      severity: 'high',
      title: `Lesson Review queue stalled (${pending} pending)`,
      message: `Lesson Review has ${pending} pending task(s) with 0 in progress across consecutive checks.`,
      owner: 'total-recall',
      respond: true,
      sustainedRequired: config.sustainedChecks,
      operation: 'lessons status --global',
      evidenceSummary: `pending=${pending}, inProgress=0`,
    });
  }
  if (failedCount >= config.lessonFailedThreshold) {
    const slugs = Array.isArray(queue.failedTasks) ? queue.failedTasks.map(task => task?.slug).filter(Boolean) : [];
    conditions.push({
      key: 'lesson-review:failures',
      domain: 'lesson-review',
      severity: 'high',
      title: `Lesson Review has ${failedCount} failed task(s)`,
      message: `Lesson Review queue reports ${failedCount} failed task(s)${slugs.length ? `: ${summarizeList(slugs)}` : ''}.`,
      owner: 'total-recall',
      respond: true,
      sustainedRequired: config.sustainedChecks,
      operation: 'lessons status --global',
      evidenceSummary: `failedCount=${failedCount}`,
    });
  }
  return conditions;
}

/* -------------------------------------------------------------------------- */
/* Domain 2: Metaharness review/job stalls & canRetry:false dead-ends         */
/* -------------------------------------------------------------------------- */
export function evaluateMetaHarness({ activeSessions, reviews, usageQueue } = {}, { now = Date.now(), config = DEFAULT_WATCH_CONFIG } = {}) {
  const conditions = [];
  const stallMs = config.stallMinutes * 60_000;
  const lookbackMs = config.lookbackHours * 60 * 60_000;

  // 1. Stalled active sessions
  const sessions = Array.isArray(activeSessions?.sessions) ? activeSessions.sessions : [];
  for (const session of sessions) {
    if (!session?.job) continue;
    const observedAt = Date.parse(session.observedAt || session.startedAt || '');
    const staleRunning = session.status === 'running' && Number.isFinite(observedAt) && now - observedAt >= stallMs;
    if (session.status === 'stalled' || staleRunning) {
      const repoLabel = session.repo ? ` (${session.repo})` : '';
      conditions.push({
        key: `meta-harness:job-stalled:${session.job}`,
        domain: 'meta-harness',
        severity: 'high',
        title: `Metaharness job stalled: ${session.job}${repoLabel}`,
        message: `Job ${session.job}${repoLabel} is ${session.status}${session.observedAt ? ` (last observed ${session.observedAt})` : ''}. Title: ${safeAlertText(session.title || 'untitled', 160)}.`,
        owner: 'meta-harness',
        respond: false,
        sustainedRequired: 1,
        operation: 'meta-harness active-sessions',
        evidenceSummary: `job=${session.job}, status=${session.status}`,
      });
    }
  }

  // 2. Stalled or quota-blocked recent reviews (latest per workspace/target)
  const reviewList = Array.isArray(reviews?.reviews) ? reviews.reviews : [];
  const latestByScope = new Map();
  for (const review of reviewList) {
    const ts = Date.parse(review?.timestamp || '');
    if (!Number.isFinite(ts) || now - ts > lookbackMs) continue;
    const scopeKey = `${review.workspace || ''}|${review.commit || review.target || review.id}`;
    const existing = latestByScope.get(scopeKey);
    if (!existing || ts > existing.ts) latestByScope.set(scopeKey, { ts, review });
  }
  for (const { review } of latestByScope.values()) {
    const stalled = review.disposition === 'stalled'
      || review.verdict === 'STALLED'
      || (review.verdict === 'FAILED' && ['stalled', 'quota'].includes(review.result?.failureKind));
    if (!stalled) continue;
    const reason = safeAlertText(review.result?.error || review.disposition || review.verdict, 200);
    conditions.push({
      key: `meta-harness:review-stalled:${review.id}`,
      domain: 'meta-harness',
      severity: 'high',
      title: `Metaharness review stalled: ${review.id}`,
      message: `Review ${review.id} (${review.result?.failureKind || review.disposition || 'stalled'}) did not complete: ${reason}`,
      owner: 'meta-harness',
      respond: false,
      sustainedRequired: 1,
      operation: 'meta-harness reviews',
      evidenceSummary: `review=${review.id}, kind=${review.result?.failureKind || review.disposition}`,
    });
  }

  // 3. Recent non-archived canRetry:false dead-ends in usage-queue
  const queueJobs = Array.isArray(usageQueue?.jobs) ? usageQueue.jobs : [];
  for (const job of queueJobs) {
    if (!job?.id || job.status !== 'failed' || job.canRetry !== false) continue;
    if (ARCHIVED_LEGACY_DEAD_END.test(job.lastError || '')) continue;
    const ts = Date.parse(job.finishedAt || job.queuedAt || '');
    if (!Number.isFinite(ts) || now - ts > lookbackMs) continue;
    const repoLabel = job.repo ? ` (${job.repo})` : '';
    conditions.push({
      key: `meta-harness:dead-end:${job.id}`,
      domain: 'meta-harness',
      severity: 'high',
      title: `Metaharness dead-end (canRetry=false): ${job.id}${repoLabel}`,
      message: `Job ${job.id}${repoLabel} failed with canRetry=false (${job.reason || 'failed'}): ${safeAlertText(job.lastError || 'no error detail', 240)}`,
      owner: 'meta-harness',
      respond: false,
      sustainedRequired: 1,
      operation: 'meta-harness usage-queue',
      evidenceSummary: `job=${job.id}, canRetry=false, reason=${job.reason || 'failed'}`,
    });
  }

  return conditions;
}

/* -------------------------------------------------------------------------- */
/* Domain 3: Auth & quota walls                                               */
/* -------------------------------------------------------------------------- */
const NON_ROUTED_STATUSES = new Set(['outside_routing_profile', 'not_installed', 'blocked', 'not-read']);

export function evaluateAuthQuota({ quota, status, auth } = {}) {
  const conditions = [];
  const quotas = quota?.quotas && typeof quota.quotas === 'object' ? quota.quotas : null;
  if (quotas) {
    const routed = [];
    for (const [id, entry] of Object.entries(quotas)) {
      if (id === 'system' || id === 'metered' || !entry || typeof entry !== 'object') continue;
      if (entry.installed !== true) continue;
      if (NON_ROUTED_STATUSES.has(entry.status)) continue;
      routed.push({ id, entry });
    }
    const readyCount = routed.filter(({ entry }) => entry.status === 'ready').length;
    if (routed.length > 0 && readyCount === 0) {
      conditions.push({
        key: 'auth-quota:all-routed-exhausted',
        domain: 'auth-quota',
        severity: 'critical',
        title: 'All routed Metaharness harnesses are unavailable or exhausted',
        message: `Zero active harnesses are ready (${routed.map(({ id, entry }) => `${id}:${entry.status}`).join(', ')}). ${safeAlertText(quota.summary || '', 240)}`,
        owner: 'meta-harness',
        respond: false,
        sustainedRequired: 1,
        operation: 'meta-harness quota',
        evidenceSummary: `ready=0/${routed.length}`,
      });
    }
    for (const { id, entry } of routed) {
      const isWall = entry.status === 'exhausted' || entry.status === 'auth_required' || entry.status === 'auth_failed' || Boolean(entry.wallMessage);
      if (!isWall) continue;
      conditions.push({
        key: `auth-quota:harness:${id}`,
        domain: 'auth-quota',
        severity: 'high',
        title: `Harness quota/auth wall: ${id} (${entry.status})`,
        message: `${id} is ${entry.status}${entry.resetsAt ? ` until ${entry.resetsAt}` : ''}. ${safeAlertText(entry.wallMessage || entry.quotaNote || '', 240)}`,
        owner: 'meta-harness',
        respond: false,
        sustainedRequired: 1,
        operation: 'meta-harness quota',
        evidenceSummary: `harness=${id}, status=${entry.status}`,
      });
    }
  }

  const agents = Array.isArray(status?.agents) ? status.agents : [];
  for (const agent of agents) {
    if (agent?.installed === true && agent.authenticated === false) {
      conditions.push({
        key: `auth-quota:unauthenticated:${agent.id}`,
        domain: 'auth-quota',
        severity: 'high',
        title: `Harness authentication required: ${agent.name || agent.id}`,
        message: `Installed harness ${agent.id} reports authenticated=false. Re-authenticate via the owning auth/harness flow.`,
        owner: 'auth',
        respond: false,
        sustainedRequired: 1,
        operation: 'meta-harness status',
        evidenceSummary: `harness=${agent.id}, authenticated=false`,
      });
    }
  }

  if (auth && typeof auth === 'object') {
    const degraded = auth.ok === false || (auth.google_oauth2?.configured === true && auth.google_oauth2?.has_secret === false);
    if (degraded) {
      conditions.push({
        key: 'auth-quota:auth-degraded',
        domain: 'auth-quota',
        severity: 'critical',
        title: 'Auth plugin configuration degraded',
        message: `Total Recall Auth reports degraded state (${safeAlertText(auth.error || 'missing Google OAuth secret', 200)}).`,
        owner: 'auth',
        respond: false,
        sustainedRequired: 1,
        operation: 'auth status',
        evidenceSummary: 'auth-degraded',
      });
    }
  }

  return conditions;
}

/* -------------------------------------------------------------------------- */
/* Domain 4: Sustained capacity / Cloudroom issues                            */
/* -------------------------------------------------------------------------- */
export function evaluateCapacityCloudroom({ capacity, fleetCapacity, cloudroomCapacity, systemCapacity, cloudroom } = {}, { config = DEFAULT_WATCH_CONFIG } = {}) {
  const conditions = [];

  const fleetNodes = Array.isArray(fleetCapacity?.nodes) ? fleetCapacity.nodes : [];
  const localCap = capacity || fleetNodes.find(entry => entry?.self)?.capacity || null;
  const sample = systemCapacity?.sample || {};
  const maxLoad = Number(localCap?.limits?.maxLoadPerCore ?? config.maxLoadPerCore);
  const loadPerCore = Number(localCap?.loadPerCore ?? sample.loadPerCore);
  const diskFree = Number(sample.diskFree);
  const swapUsed = Number(sample.swapUsed);
  const swapTotal = Number(sample.swapTotal);
  const reasons = [];
  if (localCap?.verdict === 'hold') reasons.push(`verdict=hold (${(localCap.reasons || []).join(',') || 'capacity'})`);
  if (localCap?.saturated === true) reasons.push('host saturated');
  if (Number.isFinite(loadPerCore) && loadPerCore >= maxLoad) reasons.push(`loadPerCore=${loadPerCore.toFixed(2)} >= ${maxLoad}`);
  if (Number.isFinite(diskFree) && diskFree > 0 && diskFree < config.minDiskFreeBytes) {
    reasons.push(`diskFree=${(diskFree / (1024 ** 3)).toFixed(1)} GiB`);
  }
  if (Number.isFinite(swapUsed) && swapUsed > 0 && (
    (Number.isFinite(swapTotal) && swapTotal > 0 && swapUsed / swapTotal >= 0.7) || swapUsed >= 2 * 1024 ** 3
  )) {
    const swapGiB = (swapUsed / (1024 ** 3)).toFixed(1);
    const totalGiB = Number.isFinite(swapTotal) && swapTotal > 0 ? `/${(swapTotal / (1024 ** 3)).toFixed(1)} GiB` : ' GiB';
    reasons.push(`swapUsed=${swapGiB}${totalGiB}`);
  }
  if (reasons.length > 0) {
    conditions.push({
      key: 'capacity:host-pressure',
      domain: 'capacity-cloudroom',
      severity: 'high',
      title: 'Sustained host capacity pressure',
      message: `Host capacity remains under pressure across consecutive checks: ${reasons.join('; ')}.`,
      owner: 'system-monitor',
      respond: false,
      sustainedRequired: config.sustainedChecks,
      operation: 'system-monitor capacity',
      evidenceSummary: reasons.join('; '),
    });
  }

  for (const peer of fleetNodes) {
    if (!peer?.node || peer.self) continue;
    if (peer.status === 'access-unavailable' || peer.status === 'offline') continue;
    const peerReasons = [];
    let hardBlock = false;
    if (peer.status === 'unavailable') {
      peerReasons.push(safeAlertText(peer.error || 'capacity probe unavailable', 140));
      hardBlock = true;
    } else if (peer.capacity && typeof peer.capacity === 'object') {
      if (peer.capacity.verdict === 'hold') {
        const holdList = Array.isArray(peer.capacity.reasons) && peer.capacity.reasons.length
          ? peer.capacity.reasons.join(', ')
          : 'capacity';
        peerReasons.push(`verdict=hold (${holdList})`);
        if (peer.capacity.reasons?.some(r => ['disk-free-limit', 'capacity-disk-unavailable', 'capacity-source-unavailable'].includes(r))) {
          hardBlock = true;
        }
      }
      if (!peer.capacity.disk || peer.capacity.disk.version !== 1) {
        peerReasons.push('capacity-disk-unavailable (missing disk telemetry)');
        hardBlock = true;
      }
    }
    if (peerReasons.length > 0) {
      conditions.push({
        key: `capacity:peer-blocked:${peer.node}`,
        domain: 'capacity-cloudroom',
        severity: 'high',
        title: `Mesh node cannot accept jobs: ${peer.node}`,
        message: `Peer ${peer.node} is unable to accept Metaharness jobs: ${peerReasons.join('; ')}.`,
        owner: 'meta-harness',
        respond: false,
        sustainedRequired: hardBlock ? 1 : config.sustainedChecks,
        operation: 'meta-harness capacity-status --all',
        evidenceSummary: peerReasons.join('; '),
      });
    }
  }

  if (cloudroom && typeof cloudroom === 'object') {
    const cloudReasons = [];
    if (cloudroom.ok === false) cloudReasons.push(safeAlertText(cloudroom.error || 'status ok=false', 160));
    if (cloudroom.core?.reachable === false) cloudReasons.push('core unreachable');
    if (cloudroom.core?.ready === false) cloudReasons.push('core not ready');
    if (cloudroom.localCli?.state === 'error') {
      cloudReasons.push(`localCli error: ${safeAlertText(cloudroom.localCli.message || 'unusable', 140)}`);
    }
    const storageLevel = cloudroom.core?.health?.storage?.level;
    if (storageLevel && storageLevel !== 'normal') cloudReasons.push(`storage level=${storageLevel}`);
    if (cloudReasons.length > 0) {
      const unique = [...new Set(cloudReasons)];
      conditions.push({
        key: 'cloudroom:unhealthy',
        domain: 'capacity-cloudroom',
        severity: 'high',
        title: 'Cloudroom unhealthy',
        message: `Cloudroom reports degradation: ${unique.join('; ')}.`,
        owner: 'cloudroom',
        respond: true,
        sustainedRequired: 1,
        operation: 'cloudroom status',
        evidenceSummary: unique.join('; '),
      });
    }
  }

  if (cloudroomCapacity && typeof cloudroomCapacity === 'object') {
    const accounts = Array.isArray(cloudroomCapacity.accounts) ? cloudroomCapacity.accounts : [];
    if (cloudroomCapacity.ok === false || cloudroomCapacity.eligiblePairs === 0) {
      conditions.push({
        key: 'cloudroom:no-eligible-accounts',
        domain: 'capacity-cloudroom',
        severity: 'high',
        title: 'Cloudroom has no eligible harness accounts',
        message: safeAlertText(cloudroomCapacity.error || 'Cloudroom reports 0 eligible harness/model pairs.', 200),
        owner: 'cloudroom',
        respond: false,
        sustainedRequired: 1,
        operation: 'meta-harness capacity-status --cloudroom',
        evidenceSummary: `ok=${cloudroomCapacity.ok}, eligiblePairs=${cloudroomCapacity.eligiblePairs ?? 0}`,
      });
    }
    for (const account of accounts) {
      if (!account?.harness || account.state === 'connected') continue;
      conditions.push({
        key: `cloudroom:account-degraded:${account.harness}`,
        domain: 'capacity-cloudroom',
        severity: 'high',
        title: `Cloudroom ${account.harness} account not connected`,
        message: `Cloudroom ${account.harness} account is ${account.state || 'unavailable'} (${account.reason || 'unconnected'}).`,
        owner: 'cloudroom',
        respond: false,
        sustainedRequired: 1,
        operation: 'meta-harness capacity-status --cloudroom',
        evidenceSummary: `harness=${account.harness}, state=${account.state}, reason=${account.reason}`,
      });
    }
  }

  return conditions;
}

/* -------------------------------------------------------------------------- */
/* Domain 5: Project Manager stuck or narrowed campaigns                      */
/* -------------------------------------------------------------------------- */
function normalizeScope(scope) {
  if (!scope || typeof scope !== 'object') return { narrowed: false, repos: [], project: null };
  const repos = [];
  if (typeof scope.repo === 'string' && scope.repo) repos.push(scope.repo);
  if (Array.isArray(scope.repos)) {
    for (const repo of scope.repos) if (typeof repo === 'string' && repo && !repos.includes(repo)) repos.push(repo);
  }
  const project = typeof scope.project === 'string' && scope.project ? scope.project : null;
  return { narrowed: repos.length > 0 || Boolean(project), repos: repos.sort(), project };
}

function isScopeNarrowerThan(current, previous) {
  if (!previous) return false;
  const cur = normalizeScope(current);
  const prev = normalizeScope(previous);
  if (!prev.narrowed && cur.narrowed) return true;
  if (prev.repos.length > 0 && cur.repos.length > 0 && cur.repos.length < prev.repos.length) return true;
  if (!prev.project && cur.project) return true;
  return false;
}

export function evaluateProjectManager(data, { state = emptyWatchState(), config = DEFAULT_WATCH_CONFIG } = {}) {
  if (!data || typeof data !== 'object') return [];
  const conditions = [];
  const campaign = data.campaign;
  const running = Number(data.jobCounts?.running ?? 0);
  const waiting = Number(data.jobCounts?.waiting ?? 0);
  const ready = Number(data.totals?.ready ?? 0);

  if (campaign?.startedAt && running === 0 && (waiting > 0 || ready > 0)) {
    conditions.push({
      key: 'project-manager:campaign-stuck',
      domain: 'project-manager',
      severity: 'high',
      title: `Project Manager campaign stuck (0 running, ${waiting} waiting, ${ready} ready)`,
      message: `Active Project Manager campaign started ${campaign.startedAt} has 0 running jobs with ${waiting} waiting and ${ready} ready project(s).`,
      owner: 'project-manager',
      respond: true,
      sustainedRequired: config.sustainedChecks,
      operation: 'project-manager status',
      evidenceSummary: `running=0, waiting=${waiting}, ready=${ready}`,
    });
  }

  const repos = Array.isArray(data.repositories) ? data.repositories : [];
  const blockedActive = [];
  const outOfScopeOpen = [];
  const currentScope = normalizeScope(campaign?.scope);

  for (const repo of repos) {
    const projects = Array.isArray(repo?.projects) ? repo.projects : [];
    for (const project of projects) {
      if (project.lane === 'completed') continue;
      if (['operator-blocked', 'duplicate', 'invalid-folder'].includes(project.status)) {
        blockedActive.push(`${repo.name}/${project.name} (${project.status})`);
      }
      if (currentScope.narrowed && ['ready', 'running', 'waiting'].includes(project.status)) {
        const repoIncluded = currentScope.repos.length === 0 || currentScope.repos.includes(repo.name);
        const projectIncluded = !currentScope.project || currentScope.project === project.name;
        if (!repoIncluded || !projectIncluded) outOfScopeOpen.push(`${repo.name}/${project.name}`);
      }
    }
  }

  if (blockedActive.length > 0) {
    conditions.push({
      key: 'project-manager:blocked-projects',
      domain: 'project-manager',
      severity: 'high',
      title: `Project Manager has ${blockedActive.length} blocked/invalid active project(s)`,
      message: `Active projects require attention: ${summarizeList(blockedActive)}.`,
      owner: 'project-manager',
      respond: false,
      sustainedRequired: 1,
      operation: 'project-manager status',
      evidenceSummary: `blockedActive=${blockedActive.length}`,
    });
  }

  if (campaign?.startedAt && currentScope.narrowed && (outOfScopeOpen.length > 0 || isScopeNarrowerThan(campaign.scope, state.lastCampaignScope))) {
    const scopeLabel = [
      currentScope.repos.length ? `repos=${currentScope.repos.join(',')}` : null,
      currentScope.project ? `project=${currentScope.project}` : null,
    ].filter(Boolean).join(' ');
    conditions.push({
      key: 'project-manager:campaign-narrowed',
      domain: 'project-manager',
      severity: 'high',
      title: 'Project Manager campaign scope narrowed',
      message: `Active campaign scope is narrowed (${scopeLabel})${outOfScopeOpen.length ? ` while ${outOfScopeOpen.length} open project(s) remain outside scope: ${summarizeList(outOfScopeOpen)}` : ' compared to the previously recorded broader campaign'}.`,
      owner: 'project-manager',
      respond: true,
      sustainedRequired: 1,
      operation: 'project-manager status',
      evidenceSummary: scopeLabel || 'narrowed',
    });
  }

  return conditions;
}

/* -------------------------------------------------------------------------- */
/* Domain 6: Git / checkout / closeout drift                                  */
/* -------------------------------------------------------------------------- */
export function evaluateGitDrift(data, { config = DEFAULT_WATCH_CONFIG } = {}) {
  if (!data || typeof data !== 'object') return [];
  const nodes = Array.isArray(data.nodes) ? data.nodes : [];
  const abandoned = [];
  const diverged = [];
  const missingPaths = [];
  const closeoutDrift = [];

  for (const node of nodes) {
    const nodeName = node?.node || 'local';
    for (const err of (node?.errors || [])) {
      if (err?.path) missingPaths.push(`${nodeName}:${path.basename(err.path)} (${err.error || 'error'})`);
    }
    for (const repo of (node?.repositories || [])) {
      if (!repo?.path || repo.notRepository) continue;
      const label = `${nodeName}:${path.basename(repo.path)}`;
      if (repo.error && !(node?.errors || []).some(err => err?.path === repo.path)) {
        missingPaths.push(`${label} (${repo.error})`);
      }
      if (Array.isArray(repo.abandonedWorktrees) && repo.abandonedWorktrees.length > 0) {
        abandoned.push(`${label} (${repo.abandonedWorktrees.length})`);
      }
      if (repo.diverged === true) diverged.push(label);
      if ((Number(repo.unpushed) || 0) > 0 || (Number(repo.behind) || 0) > 0) {
        closeoutDrift.push(`${label} (unpushed=${repo.unpushed || 0}, behind=${repo.behind || 0})`);
      }
    }
  }

  const conditions = [];
  if (abandoned.length > 0) {
    conditions.push({
      key: 'git-drift:abandoned-worktrees',
      domain: 'git-drift',
      severity: 'high',
      title: `Git drift: abandoned worktrees in ${abandoned.length} repo(s)`,
      message: `Abandoned worktrees detected: ${summarizeList(abandoned)}. Run \`total-recall git worktree-sweep\` to inspect and clean up.`,
      owner: 'git',
      respond: false,
      sustainedRequired: 1,
      operation: 'git fleet',
      evidenceSummary: `abandoned=${abandoned.length}`,
    });
  }
  if (diverged.length > 0) {
    conditions.push({
      key: 'git-drift:diverged',
      domain: 'git-drift',
      severity: 'high',
      title: `Git drift: ${diverged.length} diverged checkout(s)`,
      message: `Diverged branches detected in: ${summarizeList(diverged)}.`,
      owner: 'git',
      respond: false,
      sustainedRequired: 1,
      operation: 'git fleet',
      evidenceSummary: `diverged=${diverged.length}`,
    });
  }
  if (missingPaths.length > 0) {
    conditions.push({
      key: 'git-drift:missing-paths',
      domain: 'git-drift',
      severity: 'high',
      title: `Git drift: ${missingPaths.length} missing registered checkout path(s)`,
      message: `Registered repository paths could not be read: ${summarizeList(missingPaths)}.`,
      owner: 'git',
      respond: false,
      sustainedRequired: 1,
      operation: 'git fleet',
      evidenceSummary: `missing=${missingPaths.length}`,
    });
  }
  if (closeoutDrift.length > 0) {
    conditions.push({
      key: 'git-drift:closeout-drift',
      domain: 'git-drift',
      severity: 'high',
      title: `Git closeout drift in ${closeoutDrift.length} repo(s)`,
      message: `Repositories have unpushed or behind branches across consecutive checks: ${summarizeList(closeoutDrift)}.`,
      owner: 'git',
      respond: false,
      sustainedRequired: config.sustainedChecks,
      operation: 'git fleet',
      evidenceSummary: `closeoutDrift=${closeoutDrift.length}`,
    });
  }
  return conditions;
}

/* -------------------------------------------------------------------------- */
/* Probe orchestration + SSSS deduplicating/auto-clearing state machine       */
/* -------------------------------------------------------------------------- */
export function evaluateWifiCoverage(data, { config = DEFAULT_WATCH_CONFIG } = {}) {
  const { total, okCount, failedCount, coverage, nodes } = data || {};
  if (data?.ok !== true || !Number.isSafeInteger(total) || total <= 0 ||
      !Number.isSafeInteger(okCount) || okCount < 0 || okCount > total ||
      failedCount !== total - okCount || !Array.isArray(nodes) || nodes.length !== total ||
      nodes.filter(n => n?.ok === true).length !== okCount ||
      nodes.some(n => typeof n?.ok !== 'boolean') ||
      coverage !== (okCount === total ? 'complete' : 'degraded')) {
    throw new Error('Wi-Fi fleet coverage is unobserved or inconsistent.');
  }
  if (coverage === 'complete') return [];
  return [{
    key: 'wifi:observation-coverage', domain: 'wifi', owner: 'wifi',
    severity: 'info', respond: false, sustainedRequired: config.sustainedChecks,
    title: 'Wi-Fi fleet observation coverage degraded',
    message: `Wi-Fi status could be read for ${okCount} of ${total} mesh nodes. This does not establish a network outage.`,
    operation: 'wifi fleet', evidenceSummary: `observed=${okCount}; total=${total}`,
  }];
}

async function probeDomain(domain, { exec, state, now, config }) {
  const call = async args => {
    const res = await exec(args);
    if (!res?.json) throw new Error(res?.error || `No structured JSON from total-recall ${args.join(' ')}`);
    return res.json;
  };
  if (domain === 'wifi') {
    const res = await exec(['wifi', 'fleet', '--json']);
    if (res?.exitCode !== 0) throw new Error('Wi-Fi fleet observation failed.');
    return { conditions: evaluateWifiCoverage(res.json, { config }) };
  }
  if (domain === 'lesson-review') {
    const data = await call(['lessons', 'status', '--global']);
    return { conditions: evaluateLessonReview(data, { now, config }) };
  }
  if (domain === 'meta-harness') {
    const [activeSessions, reviews, usageQueue] = await Promise.all([
      call(['meta-harness', 'active-sessions', '--json']),
      call(['meta-harness', 'reviews', '--json']),
      call(['meta-harness', 'usage-queue', '--json']),
    ]);
    return { conditions: evaluateMetaHarness({ activeSessions, reviews, usageQueue }, { now, config }) };
  }
  if (domain === 'auth-quota') {
    const [quota, status, auth] = await Promise.all([
      call(['meta-harness', 'quota', '--json']),
      call(['meta-harness', 'status', '--json']),
      call(['auth', 'status', '--json']),
    ]);
    return { conditions: evaluateAuthQuota({ quota, status, auth }) };
  }
  if (domain === 'capacity-cloudroom') {
    const [fleetCapacity, cloudroomCapacity, systemCapacity, cloudroom] = await Promise.all([
      call(['meta-harness', 'capacity-status', '--all', '--json']),
      call(['meta-harness', 'capacity-status', '--cloudroom', '--json']),
      call(['system-monitor', 'capacity', '--json']),
      call(['cloudroom', 'status', '--json']),
    ]);
    return { conditions: evaluateCapacityCloudroom({ fleetCapacity, cloudroomCapacity, systemCapacity, cloudroom }, { config }) };
  }
  if (domain === 'project-manager') {
    const data = await call(['project-manager', 'status', '--json']);
    return {
      conditions: evaluateProjectManager(data, { state, config }),
      campaignScope: data?.campaign?.startedAt ? (data.campaign.scope || {}) : null,
    };
  }
  if (domain === 'git-drift') {
    const data = await call(['git', 'fleet', '--json']);
    return { conditions: evaluateGitDrift(data, { config }) };
  }
  throw new Error(`Unknown watch domain: ${domain}`);
}

export async function runOperationalWatch({
  domains = WATCH_DOMAINS,
  dry = false,
  now = Date.now(),
  config: watchConfig = {},
  notifyConfig = null,
  exec = runTotalRecallCli,
  send = sendNotification,
  review = reviewIncident,
  stateStore = watchStateStore(),
} = {}) {
  const selected = domains.filter(Boolean);
  for (const domain of selected) {
    if (![...WATCH_DOMAINS, ...OPTIONAL_WATCH_DOMAINS].includes(domain)) throw new Error(`Unknown watch domain: ${domain}`);
  }
  const mergedConfig = { ...DEFAULT_WATCH_CONFIG, ...watchConfig };
  const alertConfig = notifyConfig || loadConfig();
  const channels = resolveWatchChannels(alertConfig);
  const nowIso = new Date(now).toISOString();
  const state = stateStore.read(emptyWatchState());
  const nextConditions = { ...(state.conditions || {}) };
  let nextCampaignScope = state.lastCampaignScope ?? null;

  const domainResults = {};
  const detectedByKey = new Map();
  const succeededDomains = new Set();

  const probedEntries = await Promise.all(selected.map(async domain => {
    try {
      const probed = await probeDomain(domain, { exec, state, now, config: mergedConfig });
      return { domain, ok: true, probed };
    } catch (error) {
      const message = error.message || String(error);
      if (isPluginInactiveError(message)) {
        // The domain's owning plugin is intentionally off: nothing to observe, nothing to clear.
        return { domain, ok: true, inactive: true, error: safeAlertText(message, 240) };
      }
      return { domain, ok: false, error: safeAlertText(message, 240) };
    }
  }));

  for (const entry of probedEntries) {
    if (entry.inactive) {
      domainResults[entry.domain] = { ok: true, inactive: true, detected: 0, reason: 'owning-plugin-inactive' };
      continue;
    }
    if (entry.ok) {
      succeededDomains.add(entry.domain);
      if (entry.domain === 'project-manager' && entry.probed.campaignScope !== undefined) {
        nextCampaignScope = entry.probed.campaignScope;
      }
      domainResults[entry.domain] = { ok: true, detected: entry.probed.conditions.length };
      for (const condition of entry.probed.conditions) detectedByKey.set(condition.key, condition);
    } else {
      domainResults[entry.domain] = { ok: false, error: entry.error };
    }
  }

  const actions = [];

  // 1. Handle active / newly detected conditions
  for (const condition of detectedByKey.values()) {
    const prior = nextConditions[condition.key];
    const isFreshEpisode = !prior || prior.status === 'cleared';
    const episode = isFreshEpisode ? (prior?.episode ?? 0) + 1 : prior.episode;
    const consecutiveHits = isFreshEpisode ? 1 : (prior.consecutiveHits ?? 0) + 1;
    const eventId = watchEventId(condition.key, episode);
    const needed = condition.sustainedRequired ?? 1;

    if (prior?.status === 'alerted') {
      nextConditions[condition.key] = { ...prior, consecutiveHits, lastSeenAt: nowIso, title: condition.title, severity: condition.severity };
      actions.push({ key: condition.key, domain: condition.domain, action: 'deduplicated', eventId: prior.eventId, consecutiveHits });
      continue;
    }

    if (consecutiveHits < needed) {
      nextConditions[condition.key] = {
        key: condition.key, domain: condition.domain, status: 'pending', consecutiveHits, episode, eventId,
        incidentId: null, firstSeenAt: isFreshEpisode ? nowIso : prior.firstSeenAt, lastSeenAt: nowIso,
        alertedAt: null, clearedAt: null, title: condition.title, severity: condition.severity, owner: condition.owner,
      };
      actions.push({ key: condition.key, domain: condition.domain, action: 'pending', eventId, consecutiveHits, sustainedRequired: needed });
      continue;
    }

    const delivery = await send({
      title: condition.title,
      message: condition.message,
      channels,
      eventId,
      severity: condition.severity,
      source: condition.owner || 'operator-alerts',
      sourceContext: {
        kind: 'health',
        component: condition.owner || 'operator-alerts',
        operation: condition.key,
        evidenceSummary: condition.evidenceSummary,
      },
      trustedOrigin: WATCH_ORIGIN,
      dry,
      config: alertConfig,
      respond: condition.respond === true,
    });
    const incidentId = delivery.find(row => row?.incident_id)?.incident_id ?? null;
    const accepted = dry || delivery.some(row => row.status === 'accepted' || row.status === 'duplicate');
    if (accepted) {
      nextConditions[condition.key] = {
        key: condition.key, domain: condition.domain, status: 'alerted', consecutiveHits, episode, eventId,
        incidentId, firstSeenAt: isFreshEpisode ? nowIso : prior.firstSeenAt, lastSeenAt: nowIso,
        alertedAt: nowIso, clearedAt: null, title: condition.title, severity: condition.severity, owner: condition.owner,
      };
    }
    actions.push({
      key: condition.key, domain: condition.domain, action: dry ? 'would-alert' : (accepted ? 'alerted' : 'alert-failed'),
      eventId, severity: condition.severity, respond: condition.respond === true, channels,
    });
  }

  // 2. Auto-clear resolved conditions (only for domains whose probe succeeded!)
  for (const [key, entry] of Object.entries(nextConditions)) {
    if (!succeededDomains.has(entry.domain)) continue;
    if (detectedByKey.has(key)) continue;
    if (entry.status === 'pending') {
      delete nextConditions[key];
      actions.push({ key, domain: entry.domain, action: 'transient-cleared' });
      continue;
    }
    if (entry.status === 'alerted') {
      const clearEventId = `${entry.eventId}:cleared`;
      await send({
        title: `Cleared: ${entry.title}`.slice(0, 200),
        message: `Operational condition cleared automatically: ${entry.title} (episode ${entry.episode}).`,
        channels,
        eventId: clearEventId,
        severity: 'info',
        source: entry.owner || 'operator-alerts',
        sourceContext: {
          kind: 'health',
          component: entry.owner || 'operator-alerts',
          operation: `alerts watch clear (${entry.domain})`,
          evidenceSummary: 'condition cleared',
        },
        dry,
        config: alertConfig,
        respond: false,
      });
      if (!dry && entry.incidentId) {
        try { await review(entry.incidentId); } catch { /* already archived or absent */ }
      }
      nextConditions[key] = { ...entry, status: 'cleared', clearedAt: nowIso, consecutiveHits: 0 };
      actions.push({ key, domain: entry.domain, action: dry ? 'would-clear' : 'cleared', eventId: clearEventId });
    }
  }

  if (!dry) {
    await stateStore.writeInProcess({
      schemaVersion: 1,
      lastRunAt: nowIso,
      lastCampaignScope: nextCampaignScope,
      conditions: nextConditions,
    });
  }

  const ok = Object.values(domainResults).every(result => result.ok);
  return {
    ok,
    dry,
    observedAt: nowIso,
    channels,
    domains: domainResults,
    actions,
    activeCount: Object.values(nextConditions).filter(item => item.status === 'alerted').length,
  };
}
