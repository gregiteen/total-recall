/**
 * Execution receipts and the learning loop.
 * Receipts are an append-only SSSS ledger. Scorecards, quota walls and proposals fold from it.
 */
import { computeEmpiricalScorecard } from '../capability/index.mjs';
import { receiptsFile } from './paths.mjs';
import { liveReceipts } from './execution-proof.mjs';
import { classifyFailure } from './worker.mjs';
import { agyBucketFromText, agyModelBucket, harnessAuthChangedAt } from './telemetry.mjs';

async function store() {
  const { PluginStateStore } = await import('./ssss-store.mjs');
  return new PluginStateStore(receiptsFile(), 'meta-harness');
}
/** Classify old failures with today's knowledge, so an early misreading cannot keep penalizing a harness. */
export const readReceipts = async () => liveReceipts((await store()).read([])).map(run => (run.failureKind === 'agent' && run.error ? { ...run, ...withoutAgent(classifyFailure(run.error, new Date(run.timestamp)), run) } : run));
const withoutAgent = (found, run) => (found.failureKind === 'agent' ? {} : { failureKind: found.failureKind, resetsAt: run.resetsAt || found.resetsAt || null });

/** The ledger is append-only, so a wrong row is voided by a later entry, never rewritten. Both stay on record. */
export async function voidReceipts({ ids = [], reason = '' } = {}) {
  if (!ids.length) throw new Error('--void needs at least one receipt id');
  if (!String(reason).trim()) throw new Error('--void needs a --reason: a voided receipt stays on record with why');
  const ledger = await store();
  const live = new Set(liveReceipts(ledger.read([])).map(row => row.id));
  const unknown = ids.filter(id => !live.has(id));
  if (unknown.length) throw new Error(`No live receipt with id: ${unknown.join(', ')}`);
  const entry = { id: `void-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`, timestamp: new Date().toISOString(), voids: ids, reason: String(reason) };
  ledger.append(entry);
  return { ok: true, voided: ids.length, id: entry.id, reason: entry.reason };
}

export async function recordRunReceipt(receipt = {}) {
  if (!receipt.harness) throw new Error('A run receipt must name its harness');
  const entry = {
    id: receipt.id || `run-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    timestamp: new Date().toISOString(),
    harness: receipt.harness,
    model: receipt.model ?? null,
    ...(receipt.bucket ? { bucket: receipt.bucket } : {}),
    ...(receipt.selection ? { selection: receipt.selection } : {}),
    exitCode: receipt.exitCode ?? null,
    finishedReason: receipt.finishedReason ?? null,
    role: receipt.role || null,
    node: receipt.node || 'local',
    ...(typeof receipt.sessionId === 'string' && receipt.sessionId ? { sessionId: receipt.sessionId } : {}),
    ...(typeof receipt.jobId === 'string' && receipt.jobId ? { jobId: receipt.jobId } : {}),
    task: String(receipt.task || '').slice(0, 300),
    complexityScore: receipt.complexityScore ?? null,
    success: receipt.success === true,
    durationMs: receipt.durationMs || 0,
    failureKind: receipt.failureKind || null,
    ...(receipt.billingMode ? { billingMode: receipt.billingMode } : {}),
    ...(Array.isArray(receipt.tools) && receipt.tools.length ? { tools: receipt.tools.map(({ tool, status, exitCode }) =>
      ({ tool, status, ...(Number.isInteger(exitCode) ? { exitCode } : {}) })) } : {}),
    error: receipt.error ? String(receipt.error).slice(0, 500) : null,
    resetsAt: receipt.resetsAt || null,
    gate: receipt.gate || null,
    escalatedFrom: receipt.escalatedFrom || null,
  };
  (await store()).append(entry);
  return entry;
}

/**
 * Receipts that count under the included usage policy: included runs, plus quota refusals recorded before
 * refusals carried a billingMode. Those legacy walls expire at their reset, so nothing stale lingers.
 */
export const includedBillingReceipts = (entries = []) =>
  entries.filter(run => run.billingMode === 'included' || (!run.billingMode && (run.failureKind === 'quota' || run.failureKind === 'auth')));

// The stored-wall refusal is not another observation of provider capacity.
export const STORED_QUOTA_MESSAGE = 'This harness is waiting for included usage.';
export const QUOTA_RECHECK_MS = 30 * 60_000;
export const REPORTED_WALL_REPROBE_MS = 60 * 60_000;

const AGY_BUCKETS = ['gemini', 'claudeGpt'];

function agyReceiptBucket(run) {
  if (run?.harness !== 'agy') return null;
  if (AGY_BUCKETS.includes(run.bucket)) return run.bucket;
  return agyModelBucket(run.model) || agyBucketFromText(run.error) || null;
}

function buildWall(run, now, unknownResetMs) {
  const observed = Date.parse(run.timestamp);
  const until = run.resetsAt ? Date.parse(run.resetsAt) : observed + unknownResetMs;
  if (until > now) {
    return { until: new Date(until).toISOString(), resetReported: Boolean(run.resetsAt), observedAt: run.timestamp, message: run.error };
  }
  return null;
}

function predatesAccountSwitch(run, now, authChangedAt = harnessAuthChangedAt) {
  if (!run?.harness || !run?.timestamp || typeof authChangedAt !== 'function') return false;
  const switchedAt = authChangedAt(run.harness);
  const runAt = Date.parse(run.timestamp);
  return Number.isFinite(switchedAt) && switchedAt > 0 && switchedAt <= now && Number.isFinite(runAt) && runAt < switchedAt;
}

/** Per-bucket quota walls for Antigravity (`gemini` and `claudeGpt` tracked independently). */
export function activeAgyBucketWalls(entries = [], now = Date.now(), unknownResetMs = 60 * 60 * 1000, { authChangedAt = harnessAuthChangedAt } = {}) {
  const latest = new Map();
  for (const run of entries) {
    if (run.harness !== 'agy') continue;
    if (!run.success && predatesAccountSwitch(run, now, authChangedAt)) continue;
    const isQuota = run.failureKind === 'quota' && run.error !== STORED_QUOTA_MESSAGE;
    if (!run.success && !isQuota) continue;
    const bucket = agyReceiptBucket(run);
    if (bucket) {
      latest.set(bucket, run);
    } else if (run.success) {
      // Unscoped QuotaProbe success clears all buckets only if it did not name specific availableBuckets.
      const targets = Array.isArray(run.availableBuckets) && run.availableBuckets.length ? run.availableBuckets : AGY_BUCKETS;
      for (const b of targets) latest.set(b, run);
    } else {
      for (const b of AGY_BUCKETS) latest.set(b, run);
    }
  }
  const walls = {};
  for (const [bucket, run] of latest) {
    if (run.success) continue;
    const wall = buildWall(run, now, unknownResetMs);
    if (wall) walls[bucket] = wall;
  }
  return walls;
}

/** A harness is walled from its last quota failure until the reported reset, or until a later success or account switch proves it clear. */
export function activeQuotaWalls(entries = [], now = Date.now(), unknownResetMs = 60 * 60 * 1000, { authChangedAt = harnessAuthChangedAt } = {}) {
  const latest = new Map();
  for (const run of entries) {
    if (!run.success && predatesAccountSwitch(run, now, authChangedAt)) continue;
    if (run.harness === 'agy') {
      // Bucket-scoped agy quota failures wall only their own bucket, never the whole agy harness.
      const bucket = agyReceiptBucket(run);
      if (run.success) latest.set('agy', run);
      else if (run.failureKind === 'quota' && run.error !== STORED_QUOTA_MESSAGE && !bucket) latest.set('agy', run);
      continue;
    }
    if (run.success || (run.failureKind === 'quota' && run.error !== STORED_QUOTA_MESSAGE)) latest.set(run.harness, run);
  }
  const walls = {};
  for (const [harness, run] of latest) {
    if (run.success) continue;
    const wall = buildWall(run, now, unknownResetMs);
    if (wall) walls[harness] = wall;
  }
  if (!walls.agy) {
    const bucketWalls = activeAgyBucketWalls(entries, now, unknownResetMs, { authChangedAt });
    if (bucketWalls.gemini) {
      walls.agy = bucketWalls.gemini;
    }
  }
  return walls;
}

export function quotaWallRecheckMs(harness, wall) {
  if (!wall) return Infinity;
  if (harness === 'codex' || harness === 'agy' || !wall.resetReported) return QUOTA_RECHECK_MS;
  return REPORTED_WALL_REPROBE_MS;
}

export function quotaWallCanRecheck(harness, wall, now = Date.now()) {
  return Boolean(wall && Date.parse(wall.observedAt) <= now - quotaWallRecheckMs(harness, wall));
}

export function proposalsFrom(scorecard, entries = []) {
  const proposals = [];
  for (const [harness, stats] of Object.entries(scorecard)) {
    if (stats.total >= 3 && stats.passRate < 75) proposals.push({
      id: `meta-harness-low-pass-${harness}`, targetHarness: harness,
      reason: `${harness} passed ${stats.passRate}% of ${stats.total} attributable runs.`,
      recommendation: `Route complex work away from ${harness}, or require a gate before accepting its output.`,
    });
  }
  const gateFailures = new Map();
  for (const run of entries) if (run.failureKind === 'gate') gateFailures.set(run.harness, (gateFailures.get(run.harness) || 0) + 1);
  for (const [harness, count] of gateFailures) if (count >= 3) proposals.push({
    id: `meta-harness-gate-failures-${harness}`, targetHarness: harness,
    reason: `${harness} output failed quality gates ${count} times.`,
    recommendation: `Review recent ${harness} branches for a recurring defect and record the rule that prevents it.`,
  });
  return proposals;
}

export const AUTH_WALL_REPROBE_MS = 60 * 60_000;

/** Durable auth/subscription-failure walls: persists until a later success receipt or account switch clears it. */
export function activeAuthWalls(entries = [], { now = Date.now(), authChangedAt = harnessAuthChangedAt } = {}) {
  const latest = new Map();
  for (const run of entries) {
    if (!run.success && predatesAccountSwitch(run, now, authChangedAt)) continue;
    if (run.success || run.failureKind === 'auth') latest.set(run.harness, run);
  }
  const walls = {};
  for (const [harness, run] of latest) {
    if (!run.success) {
      walls[harness] = { observedAt: run.timestamp, message: run.error || `${harness} authentication or subscription access failed.` };
    }
  }
  return walls;
}

/** A harness whose last run failed for a missing login or key stays out of the pool for an hour unless the account changed. */
export function activeCredentialBlocks(entries = [], now = Date.now(), holdMs = 60 * 60 * 1000, { authChangedAt = harnessAuthChangedAt } = {}) {
  const latest = new Map();
  for (const run of entries) {
    if (!run.success && predatesAccountSwitch(run, now, authChangedAt)) continue;
    if (run.success || run.failureKind === 'auth') latest.set(run.harness, run);
  }
  const blocks = {};
  for (const [harness, run] of latest) if (!run.success && Date.parse(run.timestamp) + holdMs > now) blocks[harness] = { observedAt: run.timestamp, message: run.error };
  return blocks;
}

/** Read the same receipts the router uses. Proposals stay in this report. */
export async function learnFromHistory() {
  const entries = await readReceipts();
  const scorecard = computeEmpiricalScorecard(entries);
  const proposals = proposalsFrom(scorecard, entries);
  return { ok: true, totalHistoryRuns: entries.length, scorecard, walls: activeQuotaWalls(entries), authWalls: activeAuthWalls(entries), credentialBlocks: activeCredentialBlocks(entries), proposals };
}
