/** Operator alerts go through the alerts plugin. A failed send is reported as failed. */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { FileLeaseStore } from '@gregiteen/ssss-cli/leases';
import { readReceipts, activeQuotaWalls } from './learner.mjs';
import { readSessionUsageAnalytics, readCodexRateLimits, codexWindowsByLength } from './telemetry.mjs';
import { configDir } from './paths.mjs';
import { recordTestAlert } from './test-alerts.mjs';

const SEVERITY = { info: 'info', warning: 'high', high: 'high', critical: 'critical' };
const RECOVERY_WINDOW_MS = 15 * 60_000;

function velocityAlertEventId(now = Date.now()) {
  return `meta-harness-runaway-${Math.floor(now / (15 * 60_000))}`;
}

export async function priorityCacheProjects({ add, remove } = {}, store) {
  if (!store) {
    const { PluginStateStore } = await import('./ssss-store.mjs');
    store = new PluginStateStore(path.join(configDir(), 'priority-cache.json'), 'meta-harness');
  }
  const state = store.read({ roots: [] });
  if (!Array.isArray(state?.roots) || !state.roots.every(root => typeof root === 'string' && path.isAbsolute(root) && root !== path.parse(root).root)) {
    throw new Error('Invalid Metaharness priority cache configuration.');
  }
  let roots = state.roots;
  if (add !== undefined || remove !== undefined) {
    if (process.env.TR_META_HARNESS_RUN) throw new Error('Only the operator may change cache priority.');
    if (add !== undefined && remove !== undefined) throw new Error('Select either --add or --remove.');
    const candidate = add ?? remove;
    if (!path.isAbsolute(candidate)) throw new Error('Specify an absolute project checkout path.');
    const root = add === undefined ? path.resolve(candidate) : fs.realpathSync(candidate);
    if (add !== undefined && !fs.existsSync(path.join(root, '.git'))) throw new Error('Priority cache requires a Git checkout root.');
    roots = add === undefined ? roots.filter(entry => entry !== root) : [...new Set([...roots, root])];
    if (roots.length !== state.roots.length) store.write({ ...state, roots });
  }
  return { ok: true, roots };
}

const usageTotal = usage => Math.max(0, (Number(usage?.inputTokens) || 0) - (Number(usage?.cachedInputTokens ?? usage?.cachedTokens) || 0)) + (Number(usage?.outputTokens) || 0);

/**
 * Metaharness job records are the authoritative list of background work on this machine. Each job
 * reports real launches and per-launch usage. Owner records and mirrored frames are display copies.
 */
export function readMetaharnessJobs({ now = Date.now(), windowMs = 3600_000, dir = path.join(configDir(), 'jobs') } = {}) {
  const since = now - windowMs;
  let names;
  try { names = fs.readdirSync(dir); } catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  const jobs = [];
  for (const name of names) {
    if (!name.endsWith('.events.jsonl')) continue;
    const file = path.join(dir, name);
    try { if (fs.statSync(file).mtimeMs < since) continue; } catch { continue; }
    let raw;
    try { raw = fs.readFileSync(file, 'utf8'); } catch { continue; }
    const id = name.slice(0, -'.events.jsonl'.length);
    const starts = [], runs = [];
    let run = null;
    for (const line of raw.split('\n')) {
      if (!line) continue;
      let event;
      try { event = JSON.parse(line); } catch { continue; }
      const at = Date.parse(event.t);
      if (event.kind === 'start') {
        run = null;
        if (Number.isFinite(at) && !event.record && !event.mirror) {
          starts.push(at);
          run = { sessionIds: new Set(), measured: null, legacy: 0 };
          runs.push(run);
        }
      }
      if (!run) continue;
      for (const key of ['sessionId', 'session', 'rootSessionId']) {
        if (typeof event[key] === 'string' && event[key]) run.sessionIds.add(event[key]);
      }
      if (at < since || at > now || !Number.isFinite(at)) continue;
      const usage = event.kind === 'usage' ? event.runUsage : event.kind === 'finish' ? event.usage : null;
      if (usage && (usage.inputTokens != null || usage.outputTokens != null)) {
        run.measured = Math.max(run.measured ?? 0, usageTotal(usage));
      } else if (event.kind === 'usage') {
        run.legacy = Math.max(run.legacy, usageTotal(event));
      }
    }
    let request = null;
    try { request = JSON.parse(fs.readFileSync(path.join(dir, `${id}.session.json`), 'utf8')).request; } catch { /* a job without a saved request */ }
    const usageRuns = runs.map(run => ({ sessionIds: [...run.sessionIds], tokens1h: run.measured ?? run.legacy }));
    const sessionIds = [...new Set(usageRuns.flatMap(run => run.sessionIds))];
    const tokens1h = usageRuns.reduce((sum, run) => sum + run.tokens1h, 0);
    jobs.push({ id, internal: request?.internalReasoning === true, starts, sessionIds, tokens1h, usageRuns });
  }
  return jobs;
}

export function readBreakerUsage({ now = Date.now(), jobsDir, claudeHome, codexHome } = {}) {
  const jobs = readMetaharnessJobs({ now, ...(jobsDir ? { dir: jobsDir } : {}) });
  const backgroundSessionIds = new Set(jobs.flatMap(job => job.sessionIds));
  let weeklyUsedPercent = null;
  try {
    const limits = readCodexRateLimits({ now });
    const weekly = codexWindowsByLength(limits)?.weekly;
    if (typeof weekly?.used_percent === 'number') weeklyUsedPercent = weekly.used_percent;
  } catch { /* telemetry unavailable */ }
  return { ...readSessionUsageAnalytics({ now, claudeHome, codexHome, windowMs: 3600_000, rollingHour: true, backgroundSessionIds }), jobs, weeklyUsedPercent };
}

export const DEFAULT_BREAKER_LIMITS = Object.freeze({
  maxInternalRunsPer15m: 5,
  maxDispatchesPer15m: 8,
  maxHourlyTokenBurn: 1_500_000,
  maxWeeklyUsagePercent: null,
});

export async function notifyAlert({ title = 'Metaharness', message = '', severity = 'info', eventId, dryRun = false,
  failure = false, respond } = {}) {
  const recorded = recordTestAlert({ title, message, severity, eventId, dryRun, failure, respond });
  if (recorded) return recorded;
  const args = ['alerts', 'send', '--title', title, '--message', message, '--severity', SEVERITY[severity] || 'info', '--source', 'meta-harness', '--json'];
  if (eventId) args.push('--event-id', eventId);
  if (dryRun) args.push('--dry-run');
  if (respond === false) args.push('--no-respond');
  else if (failure) args.push('--failure');
  try {
    const output = execFileSync(process.env.TOTAL_RECALL_BIN || 'total-recall', args, { encoding: 'utf8', stdio: 'pipe', timeout: 15000 });
    const receipts = JSON.parse(output).map(({ channel, status }) => ({ channel, status }));
    return { ok: true, title, delivered: receipts.some(row => ['accepted', 'duplicate'].includes(row.status)), receipts };
  } catch (error) {
    return { ok: false, title, error: String(error.stderr || error.message).slice(0, 300) };
  }
}

/** One alert across the admission guard and monitor while an incident stays open. */
export async function observeVelocityIncident(tripped, alert, { store, leases, notify = notifyAlert, now = Date.now(), dryRun = false } = {}) {
  if (dryRun) return tripped ? notify({ ...alert, eventId: velocityAlertEventId(now), dryRun: true }) : null;
  if (!store) {
    const { PluginStateStore } = await import('./ssss-store.mjs');
    store = new PluginStateStore(path.join(configDir(), 'velocity-incident.json'), 'meta-harness');
  }
  if (!tripped && !store.read(null)) return null;
  leases ||= new FileLeaseStore(path.join(configDir(), 'incident-leases'));
  const lease = await leases.acquire({ workspace_id: 'local', target: 'velocity', principal_id: 'meta-harness', operation_id: 'alert' }, 60_000)
    .catch(error => { if (error.message === 'Lease conflict.') return null; throw error; });
  if (!lease) return null;
  try {
    let active = store.read(null);
    if (!tripped) {
      if (active && active.quietSince === undefined) store.write({ ...active, quietSince: now });
      else if (active && now - active.quietSince >= RECOVERY_WINDOW_MS) store.write(null);
      return null;
    }
    if (!active || active.quietSince !== undefined) {
      active = active ? { eventId: active.eventId, notified: active.notified }
        : { eventId: `meta-harness-runaway-${randomUUID()}`, notified: false };
      store.write(active);
    }
    if (active.notified) return null;
    const result = await notify({ ...alert, eventId: active.eventId });
    if (result?.ok) store.write({ ...active, notified: true });
    return result;
  } finally {
    await leases.release(lease);
  }
}

/**
 * The breakers limit background work only: Metaharness jobs, marker-tagged internal sessions and their
 * subagents. The operator's interactive sessions are reported in the metrics and never trip a limit.
 * They read only the 15-minute and 1-hour windows, so older sessions are never parsed.
 */
export function evaluateRunawayBreakers({ analytics = readBreakerUsage(), limits = DEFAULT_BREAKER_LIMITS } = {}) {
  const now = Date.parse(analytics?.observedAt) || Date.now();
  const in15m = at => Number.isFinite(at) && at >= now - 15 * 60_000 && at <= now;
  const jobs = analytics?.jobs || [];
  const sessions = analytics?.rolling?.sessions || [];
  const jobSessions = new Set(jobs.flatMap(job => job.sessionIds));
  const loggedSessions = new Set(sessions.map(session => session.id).filter(Boolean));
  // Marker-tagged sessions that no job record names were started outside Metaharness; they still count.
  const unlinkedInternal15m = sessions.filter(session => session.internal && !session.subagent && !jobSessions.has(session.id) && in15m(session.startedAt)).length;
  const starts15m = job => job.starts.filter(in15m).length;
  const internal15m = jobs.filter(job => job.internal).reduce((sum, job) => sum + starts15m(job), 0) + unlinkedInternal15m;
  const background15m = jobs.reduce((sum, job) => sum + starts15m(job), 0) + unlinkedInternal15m;
  // Ephemeral jobs (internal reasoning) leave no harness log, so their own reported usage counts instead.
  const unloggedJobTokens1h = jobs.flatMap(job => job.usageRuns || [job])
    .filter(run => !run.sessionIds.some(id => loggedSessions.has(id)))
    .reduce((sum, run) => sum + run.tokens1h, 0);
  const tokens1h = (analytics?.rolling?.backgroundTokens || 0) + unloggedJobTokens1h;
  const interactiveTokens1h = analytics?.rolling?.interactiveTokens || 0;
  const reasons = [];
  if (internal15m > limits.maxInternalRunsPer15m) {
    reasons.push(`internal runs in 15m (${internal15m}) exceeded limit (${limits.maxInternalRunsPer15m})`);
  }
  if (background15m > limits.maxDispatchesPer15m) {
    reasons.push(`background runs in 15m (${background15m}) exceeded limit (${limits.maxDispatchesPer15m})`);
  }
  if (tokens1h > limits.maxHourlyTokenBurn) {
    reasons.push(`1h background token burn (${tokens1h.toLocaleString()}) exceeded limit (${limits.maxHourlyTokenBurn.toLocaleString()})`);
  }
  const weeklyUsedPercent = typeof analytics?.weeklyUsedPercent === 'number' ? analytics.weeklyUsedPercent : null;
  const maxWeeklyUsagePercent = typeof limits?.maxWeeklyUsagePercent === 'number' ? limits.maxWeeklyUsagePercent : null;
  if (weeklyUsedPercent !== null && maxWeeklyUsagePercent !== null && weeklyUsedPercent >= maxWeeklyUsagePercent) {
    reasons.push(`weekly subscription usage (${weeklyUsedPercent}%) reached hard-stop limit (${maxWeeklyUsagePercent}%)`);
  }
  return {
    tripped: reasons.length > 0,
    reasons,
    metrics: { internal15m, background15m, tokens1h, unloggedJobTokens1h, interactiveTokens1h, jobs1h: jobs.length, ...(weeklyUsedPercent !== null ? { weeklyUsedPercent } : {}) },
    limits,
  };
}

/**
 * Enforce runaway velocity circuit breaker before starting a dispatch or background reasoning run.
 * Sends an immediate critical operator alert for a new incident and throws when tripped.
 */
export async function enforceVelocityCircuitBreaker({ kind = 'dispatch', analytics, limits, notify = notifyAlert } = {}) {
  if (process.env.TR_DISABLE_CIRCUIT_BREAKER === '1') return { ok: true, skipped: true };
  const check = evaluateRunawayBreakers({ analytics: analytics ?? await readBreakerUsage(), limits });
  if (!check.tripped) return { ok: true, ...check };
  const alert = {
    title: `Metaharness Circuit Breaker Tripped (${kind})`,
    message: `Blocked ${kind}: ${check.reasons.join('; ')}.`,
    severity: 'critical',
  };
  try { await observeVelocityIncident(true, alert, { notify }); }
  catch (error) {
    // State errors must never bypass enforcement or the first critical notification.
    try { await notify({ ...alert, eventId: velocityAlertEventId() }); } catch { /* the guard still blocks */ }
    check.notificationError = error.message;
  }
  throw Object.assign(new Error(`Metaharness circuit breaker tripped: ${check.reasons.join('; ')}`), {
    code: 'CIRCUIT_BREAKER_TRIPPED',
    failureKind: 'circuit-breaker',
    breaker: check,
  });
}

/** Alert on quota walls, measured usage over threshold, and runaway velocity/token burn. */
export async function checkAlerts({ quotas = {}, threshold = 70, dryRun = false, analytics } = {}) {
  const walls = activeQuotaWalls(await readReceipts());
  const candidates = Object.entries(walls)
    .filter(([harness]) => !(harness === 'agy' && quotas.agy?.status === 'ready'))
    .map(([harness, wall]) => ({
      title: `Metaharness: ${harness} is out of quota`,
      message: `${wall.message || 'Quota wall observed.'} Routing avoids ${harness} until ${wall.until}.`,
      severity: 'warning', eventId: `meta-harness-wall-${harness}-${wall.until}`,
    }));
  for (const [id, quota] of Object.entries(quotas)) {
    if (id === 'agy' && quota?.buckets) {
      const gemini = quota.buckets.gemini || null;
      const relevant = gemini ? [gemini] : Object.values(quota.buckets).filter(b => b.key !== 'claudeGpt');
      const exhausted = relevant.length > 0 && relevant.every(b => b.exhausted);
      if (exhausted && !walls.agy) {
        const resetsAt = quota.resetsAt || relevant.map(b => b.resetsAt).filter(Boolean).sort()[0] || 'reset';
        candidates.push({
          title: 'Metaharness: agy is out of quota',
          message: `Antigravity Gemini quota is exhausted. Routing avoids agy until ${resetsAt}.`,
          severity: 'warning', eventId: `meta-harness-wall-agy-${resetsAt}`,
        });
      } else {
        for (const bucket of relevant) {
          if (bucket.exhausted) continue;
          const used = Math.max(bucket.fiveHourUsedPercent ?? 0, bucket.weeklyUsedPercent ?? 0);
          if (used > threshold) {
            candidates.push({
              title: `Metaharness: agy (${bucket.label}) is at ${used}%`,
              message: `Measured usage on agy ${bucket.label} is above ${threshold}%.`,
              severity: used >= 80 ? 'critical' : 'warning', eventId: `meta-harness-usage-agy-${bucket.key}-${new Date().toISOString().slice(0, 10)}`,
            });
          }
        }
      }
      continue;
    }
    if (typeof quota?.usagePercent === 'number' && quota.usagePercent > threshold && quota.billingModel !== 'local') candidates.push({
      title: `Metaharness: ${id} is at ${quota.usagePercent}%`, message: `Measured usage on ${id} is above ${threshold}%.`,
      severity: quota.usagePercent >= 80 ? 'critical' : 'warning', eventId: `meta-harness-usage-${id}-${new Date().toISOString().slice(0, 10)}`,
    });
  }
  const breaker = evaluateRunawayBreakers({ analytics: analytics ?? await readBreakerUsage() });
  const sent = [];
  for (const alert of candidates) sent.push(await notifyAlert({ ...alert, dryRun }));
  const velocity = await observeVelocityIncident(breaker.tripped, {
    title: 'Metaharness: Runaway usage spike detected',
    message: breaker.reasons.join('; '),
    severity: 'critical',
  }, { dryRun });
  if (velocity) sent.push(velocity);
  return { ok: sent.every(row => row.ok), threshold, walls, breaker, alerts: sent };
}
