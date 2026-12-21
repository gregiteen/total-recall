/**
 * Metaharness Smart Router
 * Manages honest quota/readiness tracking, benchmark matrices, RouteLLM complexity routing,
 * and cost-vs-frontier harness selection.
 *
 * Design Invariant:
 * - Zero hardcoded hostnames, IP addresses, or personal node topologies.
 * - Zero fabricated or simulated quota percentages: a figure is reported only when a real
 *   provider API or local telemetry file supplies it; otherwise `unknown` is reported honestly.
 * - Candidates are the harnesses that can take work now; `resolvePool` reports why the others cannot.
 */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { ADAPTER_CATALOG, classifyTaskComplexity, computeEmpiricalScorecard } from '../capability/index.mjs';
import { inspectAgents } from './worker.mjs';
import { inspectNode } from './executor.mjs';
import { agyModelEvidence, ensureAgyCatalog, getModelCatalog, joinHarnessModels } from './model-catalog.mjs';
import { readReceipts, activeQuotaWalls, activeAgyBucketWalls, includedBillingReceipts, quotaWallCanRecheck, recordRunReceipt } from './learner.mjs';
import { resolvePool, exclusionReason, isLocalExecutionNode } from './pool.mjs';
import { readCodexRateLimits, measuredWalls, codexWindowsByLength, readAgyUsage, agyModelBucket, harnessAuthChangedAt } from './telemetry.mjs';
import { activeIncludedAuthWalls, allowedOpenRouterBinding, authValue, claudeProofCurrent, claudeTokenCurrent, INCLUDED_AGENTS, openRouterAdmission, readIncludedPolicy, includedAdmission } from './included-usage.mjs';
import { derivedDir } from './paths.mjs';
import { createModelValidator } from './model-selection.mjs';
import { codexAccountInventory } from './codex-models.mjs';
import { getActiveAdapters, modelRefusal, readClaudeAccountModels } from './worker.mjs';
import { forwardRemoteOperation } from './remote-operation.mjs';
import { modelEvidence, observedPerformance, requestRoutingSelection } from './routing-decision.mjs';
import { roleModelRefusal, routingProfileName } from './model-policy.mjs';
import { readMetaharnessConfiguration, routingProfiles } from './configuration.mjs';

/**
 * Helper to safely query host Total Recall CLI without assumptions
 */
function runHostCli(args = []) {
  try {
    const totalRecallBin = process.env.TOTAL_RECALL_BIN || 'total-recall';
    const output = execFileSync(totalRecallBin, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      timeout: 20000,
      encoding: 'utf8'
    });
    return output.trim();
  } catch { return null; }
}

const gigabytes = bytes => (typeof bytes === 'number' ? +(bytes / 1024 ** 3).toFixed(2) : null);
function normalizeFleetRow(row) {
  return { hostname: row.hostname, ip: row.ip, online: row.online !== false, self: Boolean(row.self), telemetry: row.state || null, cpuCores: row.cores ?? null, loadAvg1m: row.loadAvg?.[0] ?? null, freeMemGB: gigabytes(row.memory?.free), totalMemGB: gigabytes(row.memory?.total), memoryUtilizationPercent: row.memory?.usedPercent ?? null };
}
function fleetTelemetry(run = runHostCli) {
  try {
    const parsed = JSON.parse(run(['system-monitor', 'fleet', '--json']) || 'null');
    if (!parsed?.rows) return { ok: false, error: 'Fleet telemetry is unavailable', nodes: [] };
    return { ok: true, machines: parsed.machines, answered: parsed.answered, nodes: parsed.rows.map(normalizeFleetRow) };
  } catch (error) {
    return { ok: false, error: String(error.message), nodes: [] };
  }
}

const METERED_HARNESSES = new Set(['dsh', 'hermes', 'openclaw', 'pi', 'aider', 'goose', 'openhands', 'cline']);
const METERED_TTL_MS = 5 * 60 * 1000;
const QUOTA_CACHE_TTL_MS = 60 * 1000;
const meteredCacheFile = () => path.join(derivedDir(), 'metered-quota.json');
const quotaCacheFile = () => path.join(derivedDir(), 'quota-snapshot.json');

export function readFleetQuotaSnapshot({ maxAgeMs = 15 * 60 * 1000 } = {}) {
  try {
    const cached = JSON.parse(fs.readFileSync(quotaCacheFile(), 'utf8'));
    const newestAuth = Math.max(harnessAuthChangedAt('agy'), harnessAuthChangedAt('codex'), harnessAuthChangedAt('claude'));
    if (cached?.at && Date.now() - cached.at <= maxAgeMs && newestAuth <= cached.at && cached.result?.ok) return cached.result;
  } catch { /* no usable snapshot */ }
  return null;
}

function writeFleetQuotaSnapshot(result) {
  try {
    fs.mkdirSync(path.dirname(quotaCacheFile()), { recursive: true, mode: 0o700 });
    fs.writeFileSync(quotaCacheFile(), JSON.stringify({ at: Date.now(), result }), { mode: 0o600 });
  } catch { /* best-effort cache */ }
}

/** The balance changes slowly and costs two secret reads and two requests. The file holds figures, never a key. */
async function cachedMeteredQuota(options) {
  if (!options.meteredTtlMs || options.fresh || options.openRouterKey !== undefined || options.openRouterManagementKey !== undefined || options.fetchImpl) {
    return readMeteredQuota(options);
  }
  try {
    const cached = JSON.parse(fs.readFileSync(meteredCacheFile(), 'utf8'));
    if (Date.now() - cached.at < options.meteredTtlMs) return cached.quota;
  } catch { /* no usable cache: read it */ }
  const quota = await readMeteredQuota(options);
  try {
    fs.mkdirSync(path.dirname(meteredCacheFile()), { recursive: true, mode: 0o700 });
    fs.writeFileSync(meteredCacheFile(), JSON.stringify({ at: Date.now(), quota }), { mode: 0o600 });
  } catch { /* a cache that cannot be written only costs the next read */ }
  return quota;
}

/** Metered balance, from the provider. */
export async function readMeteredQuota(options = {}) {
  let keyName, management;
  if (options.openRouterKey === undefined || options.openRouterManagementKey === undefined) {
    const [policy, configuration] = await Promise.all([readIncludedPolicy(), readMetaharnessConfiguration()]);
    keyName = policy.openRouter?.dsh?.keyName;
    management = configuration.openRouterManagementCredential;
  }
  let meteredQuota = { billingModel: 'metered', creditRemainingUSD: null, usageUSD: null, usageDailyUSD: null, usageWeeklyUSD: null, usagePercent: null, quotaNote: 'No OpenRouter key in the auth store', status: 'unconfigured' };
  try {
    const key = options.openRouterKey ?? (keyName ? await authValue(keyName) : '');
    if (key) {
      const response = await (options.fetchImpl || fetch)('https://openrouter.ai/api/v1/key', { headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(6000) });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const data = (await response.json()).data || {};
      const usage = typeof data.usage === 'number' ? +data.usage.toFixed(4) : null;
      const limit = typeof data.limit === 'number' && data.limit > 0 ? data.limit : null;
      const remaining = typeof data.limit_remaining === 'number' ? data.limit_remaining : null;
      const periodUsed = remaining !== null && limit !== null
        ? Math.max(0, limit - remaining)
        : data.limit_reset === 'daily' && typeof data.usage_daily === 'number' ? data.usage_daily
          : data.limit_reset === 'weekly' && typeof data.usage_weekly === 'number' ? data.usage_weekly
            : data.limit_reset === 'monthly' && typeof data.usage_monthly === 'number' ? data.usage_monthly
              : usage;
      meteredQuota = {
        billingModel: 'metered', creditRemainingUSD: remaining !== null ? +remaining.toFixed(4) : null,
        keyRemainingUSD: remaining,
        usageUSD: usage, usageDailyUSD: data.usage_daily ?? null, usageWeeklyUSD: data.usage_weekly ?? null,
        limitUSD: data.limit ?? null, limitReset: data.limit_reset ?? null,
        usagePercent: limit !== null && periodUsed !== null ? Math.min(100, Math.round((periodUsed / limit) * 100)) : null,
        quotaNote: data.limit ? `Limit $${data.limit}` : 'No spending limit on this key', quotaSource: 'openrouter', status: 'ready',
      };
    }
  } catch (error) {
    meteredQuota.quotaNote = `OpenRouter could not be reached: ${error.message}`;
    meteredQuota.status = 'unavailable';
  }
  // Per-key usage says nothing about whether the account can pay. Only the account balance does.
  try {
    const key = options.openRouterManagementKey ?? (management ? await authValue(management) : '');
    if (key) {
      const response = await (options.fetchImpl || fetch)('https://openrouter.ai/api/v1/credits', { headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(6000) });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const { total_credits: credits, total_usage: used } = (await response.json()).data || {};
      if (typeof credits === 'number' && typeof used === 'number') {
        meteredQuota.creditRemainingUSD = +(credits - used).toFixed(2);
        meteredQuota.accountBalanceUSD = credits - used;
        meteredQuota.quotaNote = `Account balance $${meteredQuota.creditRemainingUSD} of $${credits}`;
        if (credits - used <= 0) meteredQuota.status = 'exhausted';
      }
    }
  } catch (error) {
    meteredQuota.balanceError = `The OpenRouter balance could not be read: ${error.message}`;
  }
  return meteredQuota;
}

/**
 * Inspect Quota and Readiness status across harnesses and host compute.
 * Dynamically queries whatever host hardware, installed binaries, and auth stores the user has.
 * Never fabricates or hardcodes synthetic subscription percentages.
 */
export async function inspectQuotas(options = {}) {
  const remote = options.node && options.node !== 'local';
  const useCache = !remote && !options.fresh && !options.all && !options.inspect && !options.inspectNodeFn && !options.fleet && !options.receipts && !options.policy && options.agyUsage === undefined;
  if (useCache) {
    const cached = readFleetQuotaSnapshot({ maxAgeMs: options.cacheTtlMs ?? QUOTA_CACHE_TTL_MS });
    if (cached) return { ...cached, cached: true };
  }
  const policy = options.policy || await readIncludedPolicy();
  const disabledSet = new Set(Array.isArray(policy.disabledHarnesses) ? policy.disabledHarnesses : []);
  const quotas = {};
  const fleet = (options.fleet || fleetTelemetry)();
  const rowFor = node => fleet.nodes.find(row => [row.hostname, row.ip].includes(node) || String(row.hostname || '').split('.')[0] === node);

  if (remote) {
    const row = rowFor(options.node);
    if (!row || row.freeMemGB === null) throw new Error(`No telemetry from mesh node ${options.node}${fleet.ok ? '' : `: ${fleet.error}`}`);
    quotas.system = { ...row, node: options.node };
  } else {
    // os.freemem() on macOS excludes reclaimable memory, so the monitor's figure wins when it answered.
    const totalMemBytes = os.totalmem(), freeMemBytes = os.freemem();
    const self = fleet.nodes.find(row => row.self);
    quotas.system = {
      hostname: os.hostname(), platform: os.platform(), arch: os.arch(), cpuCores: os.cpus()?.length || 1,
      loadAvg1m: parseFloat((os.loadavg()?.[0] || 0).toFixed(2)),
      totalMemGB: parseFloat((totalMemBytes / 1024 ** 3).toFixed(2)), freeMemGB: parseFloat((freeMemBytes / 1024 ** 3).toFixed(2)),
      memoryUtilizationPercent: Math.round(((totalMemBytes - freeMemBytes) / totalMemBytes) * 100), node: 'local',
      ...(typeof self?.freeMemGB === 'number' ? { freeMemGB: self.freeMemGB, totalMemGB: self.totalMemGB, memoryUtilizationPercent: self.memoryUtilizationPercent } : {}),
    };
  }

  // Harness state comes from the selected machine. Quota walls are this machine's receipts.
  const claudeToken = policy.enabled && claudeTokenCurrent(policy);
  const claudePlan = policy.enabled && !claudeToken ? policy.claudePlan?.organization : undefined;
  const scopedIds = !remote && !options.all && policy.enabled
    ? [...new Set([...INCLUDED_AGENTS, ...Object.keys(policy.openRouter || {})])].filter(id => !disabledSet.has(id))
    : undefined;
  const inspected = remote ? await (options.inspectNodeFn || inspectNode)(options.node) :
    await (options.inspect || inspectAgents)({ env: process.env, cwd: options.cwd, claudePlan, ...(scopedIds?.length ? { ids: scopedIds } : {}) });
  const codexLimits = remote ? null : readCodexRateLimits();
  const agyUsage = remote ? null : (options.agyUsage !== undefined
    ? options.agyUsage
    : (process.env.TR_META_HARNESS_TEST_MODE === '1'
      ? null
      : (inspected.agents?.some(a => a.id === 'agy' && a.installed) ? readAgyUsage() : null)));
  const receipts = remote ? [] : (policy.enabled ? includedBillingReceipts : runs => runs)(await (options.receipts || readReceipts)());
  const walls = remote ? {} : { ...activeQuotaWalls(receipts), ...(!policy.enabled ? measuredWalls(codexLimits) : {}) };
  const agyBucketWalls = remote ? {} : activeAgyBucketWalls(receipts);
  const metered = METERED_HARNESSES;

  const blocks = remote ? {} : activeIncludedAuthWalls(receipts, policy.enabled ? policy : null);
  for (const disabledId of disabledSet) {
    quotas[disabledId] = {
      installed: null,
      version: null,
      billingModel: INCLUDED_AGENTS.includes(disabledId) ? 'subscription' : metered.has(disabledId) ? 'metered' : 'local',
      rolling5hUsedPercent: null,
      weeklyUsedPercent: null,
      usagePercent: null,
      quotaSource: 'operator',
      quotaNote: `Disabled by operator (enable with: total-recall meta-harness harness enable ${disabledId})`,
      status: 'disabled',
      disabledByOperator: true,
    };
  }
  for (const installed of inspected.agents || []) {
    if (disabledSet.has(installed.id)) continue;
    const agent = policy.enabled && !remote && installed.id === 'claude' && !claudePlan
      ? { ...installed, authenticated: claudeToken || claudeProofCurrent(policy) }
      : policy.enabled && !remote && installed.id === 'agy' && policy.agy
      ? { ...installed, authenticated: true }
      : installed;
    const wall = walls[agent.id];
    const canRecheck = policy.enabled && quotaWallCanRecheck(agent.id, wall);
    const block = blocks[agent.id];
    const policyBlocked = policy.enabled && !INCLUDED_AGENTS.includes(agent.id);
    const explicitOpenRouter = !remote && Boolean(policy.openRouter?.[agent.id]);
    const reason = policyBlocked ? (explicitOpenRouter ? 'available through explicit OpenRouter dispatch' : 'outside the included usage route') : exclusionReason(agent, canRecheck ? null : wall, block);
    let status = 'ready';
    if (!agent.installed) status = 'not_installed';
    else if (policyBlocked) status = 'blocked';
    else if (agent.authenticated === false || block) status = 'needs_auth';
    else if (agent.blockedBy) status = 'blocked';
    else if (wall) status = canRecheck ? 'unverified' : 'exhausted';
    else if (agent.authenticated === 'unknown') status = 'unverified';
    const quota = {
      installed: Boolean(agent.installed), version: agent.version || null,
      billingModel: policy.enabled && !remote && !claudePlan && !claudeToken && agent.id === 'claude' ? 'included-api-credits' :
        agent.id === 'ollama' ? 'local' : metered.has(agent.id) ? 'metered' : 'subscription',
      rolling5hUsedPercent: null, weeklyUsedPercent: null, usagePercent: null,
      quotaSource: 'none', quotaNote: reason || (canRecheck ? 'The last quota refusal is old enough for an admission recheck' : 'No usage figure is available from this harness'), status,
      ...(explicitOpenRouter ? { explicitOpenRouter: true } : {}),
      ...(block ? { authError: block.message, authObservedAt: block.observedAt } : {}),
      ...(wall ? { resetsAt: wall.until, wallMessage: wall.message } : {}),
      ...(options.operatorResets?.[agent.id] ? { operatorResets: options.operatorResets[agent.id] } : {}),
    };
    if (agent.id === 'codex' && codexLimits) {
      const { fiveHour, weekly } = codexWindowsByLength(codexLimits);
      quota.rolling5hUsedPercent = fiveHour?.used_percent ?? null;
      quota.weeklyUsedPercent = weekly?.used_percent ?? null;
      if (codexLimits.primary || codexLimits.secondary) quota.usagePercent = Math.max(quota.rolling5hUsedPercent ?? 0, quota.weeklyUsedPercent ?? 0);
      quota.quotaSource = 'codex-session-log';
      quota.observedAt = codexLimits.observedAt;
      quota.windows = [codexLimits.primary, codexLimits.secondary].filter(Boolean).map(window => ({
        usedPercent: window.used_percent, windowMinutes: window.window_minutes ?? null,
        resetsAt: Number.isFinite(window.resets_at) ? new Date(window.resets_at * 1000).toISOString() : null,
      }));
      if (!reason) quota.quotaNote = `Measured in the Codex session log at ${codexLimits.observedAt}`;
    }
    if (agent.id === 'agy' && agyUsage?.buckets) {
      const bucketList = Object.values(agyUsage.buckets);
      const geminiBucket = agyUsage.buckets.gemini || null;
      const availableBuckets = bucketList.filter(b => !b.exhausted);
      const exhaustedBuckets = bucketList.filter(b => b.exhausted);
      // Antigravity only admits Gemini models: claudeGpt exhaustion must never mark agy exhausted.
      const agyExhausted = geminiBucket ? geminiBucket.exhausted : (bucketList.length > 0 && availableBuckets.length === 0);
      const metricBuckets = geminiBucket ? [geminiBucket] : (availableBuckets.length ? availableBuckets : bucketList);
      const fiveHourUsed = metricBuckets.map(b => b.fiveHourUsedPercent).filter(n => typeof n === 'number');
      const weeklyUsed = metricBuckets.map(b => b.weeklyUsedPercent).filter(n => typeof n === 'number');
      quota.quotaSource = 'agy-usage';
      quota.observedAt = agyUsage.observedAt;
      quota.buckets = agyUsage.buckets;
      quota.availableBuckets = availableBuckets.map(b => b.key);
      quota.exhaustedBuckets = exhaustedBuckets.map(b => b.key);
      if (fiveHourUsed.length) quota.rolling5hUsedPercent = Math.min(...fiveHourUsed);
      if (weeklyUsed.length) quota.weeklyUsedPercent = Math.min(...weeklyUsed);
      if (fiveHourUsed.length || weeklyUsed.length) {
        quota.usagePercent = Math.max(quota.rolling5hUsedPercent ?? 0, quota.weeklyUsedPercent ?? 0);
      }
      if (agyExhausted) {
        if (!['not_installed', 'blocked', 'needs_auth'].includes(quota.status)) quota.status = 'exhausted';
        const resetAt = geminiBucket?.resetsAt || bucketList.map(b => b.resetsAt).filter(Boolean).sort()[0] || null;
        if (resetAt) quota.resetsAt = resetAt;
      } else if (['unverified', 'exhausted'].includes(quota.status)) {
        // Live agy usage proves Gemini still has quota; do not mark agy globally exhausted.
        quota.status = 'ready';
        delete quota.resetsAt;
        delete quota.wallMessage;
      }
      const bucketSummary = bucketList.map(b =>
        `${b.label}: ${b.fiveHourRemainingPercent ?? '?'}% 5h / ${b.weeklyRemainingPercent ?? '?'}% weekly remaining${b.exhausted ? ' (exhausted)' : ''}`).join('; ');
      if (!policyBlocked && quota.status !== 'needs_auth') quota.quotaNote = bucketSummary;
    } else if (agent.id === 'agy' && agyBucketWalls.gemini && !wall) {
      quota.bucketWalls = { gemini: agyBucketWalls.gemini };
    }
    quotas[agent.id] = quota;
  }

  const hasBoundOpenRouter = Boolean(policy.openRouter?.dsh || options.openRouterKey || options.openRouterManagementKey || options.readSecret || options.fetchImpl || options.fetch);
  const meteredQuota = options.skipMetered || (policy.enabled && !hasBoundOpenRouter)
    ? { billingModel: 'metered', status: 'not-read', quotaNote: 'Not read: no metered harness is in this route pool' }
    : await cachedMeteredQuota({ meteredTtlMs: METERED_TTL_MS, ...options });
  quotas.metered = meteredQuota;
  if (meteredQuota.status === 'exhausted') for (const id of ['dsh', 'hermes', 'pi']) {
    if (quotas[id]?.installed && !['needs_auth', 'blocked'].includes(quotas[id].status)) Object.assign(quotas[id], { status: 'exhausted', quotaNote: `Bills OpenRouter. ${meteredQuota.quotaNote}` });
  }

  const summary = INCLUDED_AGENTS.map(id => {
    const q = quotas[id];
    if (!q) return null;
    if (id === 'agy' && q.buckets) {
      const parts = Object.values(q.buckets).map(b =>
        `${b.label} ${b.fiveHourRemainingPercent ?? '?'}% 5h/${b.weeklyRemainingPercent ?? '?'}% wk${b.exhausted ? ' EXHAUSTED' : ''}`).join(', ');
      return `${id}: ${q.status} (${parts})`;
    }
    return `${id}: ${q.status}${q.status === 'exhausted' && q.resetsAt ? ` until ${q.resetsAt}` : ''}`;
  }).filter(Boolean).join(' | ');

  const result = { ok: true, timestamp: new Date().toISOString(), node: options.node || 'local', ...(summary ? { summary } : {}), fleet: { ok: fleet.ok, error: fleet.error, machines: fleet.machines, answered: fleet.answered, nodes: fleet.nodes }, quotas };
  if (!remote && !options.all && !options.inspect && !options.inspectNodeFn && !options.fleet && !options.receipts && !options.policy && options.agyUsage === undefined) {
    writeFleetQuotaSnapshot(result);
  }
  return result;
}

/** Models with sourced figures, the leaderboards they came from, and pass rates measured on this machine. */
export async function getBenchmarks(options = {}) {
  const catalog = getModelCatalog();
  const receipts = options.ledger || await readReceipts();
  return {
    ok: true, updatedAt: catalog.updatedAt, synced: Boolean(catalog.updatedAt),
    note: catalog.updatedAt ? undefined : 'Run `total-recall meta-harness maintenance --models` to fetch real figures.',
    sources: catalog.sources, harnessSources: catalog.harnessSources, models: joinHarnessModels(catalog), leaderboards: catalog.leaderboards,
    local: computeEmpiricalScorecard(receipts),
  };
}

/** Local-tier work goes to the online machine with the most free memory that reported telemetry. */
export function placeLocalWork(fleet = {}) {
  const nodes = (fleet.nodes || []).filter(node => node.online !== false && typeof node.freeMemGB === 'number');
  if (!nodes.length) return null;
  const best = nodes.reduce((a, b) => (b.freeMemGB > a.freeMemGB ? b : a));
  return { node: best.hostname, freeMemGB: best.freeMemGB };
}

function discoveredModels(agent, catalog, native, agy) {
  const rows = catalog.harnessModels?.[agent.id] || [];
  const live = agent.id === 'ollama' ? agent.chatModels ?? []
    : ['codex', 'claude'].includes(agent.id) ? native?.ids ?? [] : agent.id === 'agy' ? agy.models.map(row => row.id) : null;
  if (live) {
    const source = agent.id === 'ollama' ? 'ollama list' : agent.id === 'agy' ? agy.source?.source : native?.source;
    return [
      ...live.map(id => ({ ...rows.find(row => row.id === id), id, source })),
      ...rows.filter(row => !live.includes(row.id)).map(row => ({ ...row, source: 'cached harness model list' })),
    ];
  }
  return rows.map(row => ({ ...row, source: 'cached harness model list' }));
}

function usageEvidence(quota, admission, wall) {
  return {
    status: admission?.failureKind === 'quota' ? 'exhausted' : quota?.status ?? null,
    source: admission?.windows ? 'Codex account allowance' : quota?.quotaSource ?? null,
    observedAt: admission?.observedAt ?? quota?.observedAt ?? wall?.observedAt ?? null,
    usedPercent: admission?.usagePercent ?? quota?.usagePercent ?? null,
    rolling5hUsedPercent: quota?.rolling5hUsedPercent ?? null, weeklyUsedPercent: quota?.weeklyUsedPercent ?? null,
    windows: admission?.windows ?? quota?.windows ?? null,
    buckets: admission?.buckets ?? quota?.buckets ?? null,
    resetsAt: admission?.resetsAt ?? quota?.resetsAt ?? (wall?.resetReported ? wall.until : null),
    creditRemainingUSD: quota?.creditRemainingUSD ?? null, usageUSD: quota?.usageUSD ?? null,
    usageDailyUSD: quota?.usageDailyUSD ?? null, usageWeeklyUSD: quota?.usageWeeklyUSD ?? null,
    limitUSD: quota?.limitUSD ?? null, limitReset: quota?.limitReset ?? null,
    note: quota?.quotaNote ?? null,
  };
}

export async function routeTask(taskDescription, options = {}) {
  const forwarded = await forwardRemoteOperation('route', taskDescription, options);
  if (forwarded) return forwarded;
  const complexity = classifyTaskComplexity(taskDescription, options);
  const base = { task: taskDescription, classifier: { source: 'heuristic' }, complexity, tier: complexity.tier, placement: null };
  const profiles = routingProfiles((options.configuration ?? await readMetaharnessConfiguration()).routingProfiles);
  const roleProfile = routingProfileName(options.role);
  const profile = roleProfile === 'default' && options.stageContext?.previousAttempt?.failureKind === 'quota' && profiles.quota?.length
    ? 'quota' : roleProfile;
  const approvedPairs = options.approvedPairs ?? profiles[profile];
  const modelError = roleModelRefusal(options.agent, options.model, options.role, profiles);
  if (modelError) return { ...base, ok: false, selected: null, model: null, failureKind: 'model', error: modelError, candidates: [], excluded: [] };
  if (options.agent !== undefined) {
    if (!getActiveAdapters().some(adapter => adapter.id === options.agent)) throw new Error(`Unknown harness ${options.agent}`);
    return { ...base, ok: true, selected: options.agent, model: options.model ?? null, reason: 'Chosen by the operator', excluded: [], candidates: [] };
  }
  if (!approvedPairs?.length && !options.requestDecision) {
    return { ...base, ok: false, selected: null, model: null, failureKind: 'configuration', launchPrevented: true,
      error: `Configure the ${profile} Metaharness routing profile before automatic selection.`, candidates: [], excluded: [] };
  }
  if (options.model !== undefined && approvedPairs?.length && !approvedPairs.some(pair =>
    pair.model === options.model && (!options.requiredHarness || options.requiredHarness === pair.harness))) {
    return { ...base, ok: false, selected: null, model: null, failureKind: 'model', launchPrevented: true,
      error: `The requested model is outside the configured ${profile} routing profile.`, candidates: [], excluded: [] };
  }

  const policy = options.policy ?? await readIncludedPolicy();
  // Scope harness probes to the active routing profile (+ explicit verifier) so routeTask
  // does not spawn unrelated CLIs (e.g. claude auth status) on every planner/worker handoff.
  const probeHarnesses = approvedPairs?.length
    ? [...new Set([...approvedPairs.map(pair => pair.harness), ...(options.verifierHarness ? [options.verifierHarness] : [])])]
    : undefined;
  // Each observation is read once, and the same destination inventory backs admission and Decision.
  const pool = await resolvePool({ ...options, policy, decision: true, probeHarnesses });
  const catalog = options.modelCatalog ? await options.modelCatalog()
    : pool.ready.some(agent => agent.id === 'agy') && !options.excludeHarnesses?.includes('agy')
      ? await (options.ensureAgyCatalog || ensureAgyCatalog)() : getModelCatalog();
  const agy = agyModelEvidence(catalog, options.catalogNow?.());
  const agyIds = new Set(agy.models.map(row => row.id));
  const exclusions = new Map(pool.excluded.map(row => [row.harness, row]));
  const ready = new Set(pool.ready.map(row => row.id));
  const familyOf = id => pool.ready.find(row => row.id === id)?.family || ADAPTER_CATALOG[id]?.family || null;
  const inScope = harness => !options.excludeHarnesses?.includes(harness) &&
    (!approvedPairs || approvedPairs.some(pair => pair.harness === harness &&
      (options.model === undefined || pair.model === options.model)));
  const quotaReport = await inspectQuotas({
    ...options, node: 'local', policy,
    inspect: async () => ({ agents: pool.agents }),
    receipts: async () => pool.entries,
    fleet: options.fleet || (() => ({ ok: false, nodes: [] })),
    meteredTtlMs: METERED_TTL_MS,
    skipMetered: !pool.ready.some(h => METERED_HARNESSES.has(h.id)),
  });
  const agyBucketWalls = activeAgyBucketWalls(policy.enabled ? includedBillingReceipts(pool.entries) : pool.entries);
  const validator = options.modelValidator || createModelValidator({ catalog: () => catalog, exact: true });
  const harnesses = await Promise.all(pool.agents.map(async agent => {
    const harness = agent.id;
    const quota = quotaReport.quotas[harness];
    const metered = METERED_HARNESSES.has(harness) ? quotaReport.quotas.metered : null;
    let excluded = exclusions.get(harness);
    // If live agy usage proves Gemini is available, do not let a stale global quota wall block agy.
    if (harness === 'agy' && excluded?.failureKind === 'quota' && quota?.status === 'ready' &&
        (quota?.buckets?.gemini ? !quota.buckets.gemini.exhausted : quota?.availableBuckets?.length)) {
      excluded = undefined;
      ready.add('agy');
    }
    let admission;
    const reject = (reason, failureKind, resetsAt = null) => {
      excluded = { harness, reason, failureKind, resetsAt };
    };
    if (!inScope(harness)) {
      reject(options.excludeHarnesses?.includes(harness) ? 'already attempted or excluded by stage scope'
        : 'outside the approved model scope', 'scope');
    } else if (ready.has(harness)) {
      if ((options.includedPlanOnly || options.includedUsageOnly) && (!policy.enabled || policy.openRouter?.[harness])) {
        reject('requires verified included usage', 'billing-policy');
      } else if (policy.enabled && policy.openRouter?.[harness]) {
        if (!allowedOpenRouterBinding(harness, policy.openRouter[harness]) || !approvedPairs?.some(pair => pair.harness === harness)) {
          reject('metered binding requires an explicit harness override', 'billing-policy');
        } else if (metered?.status === 'exhausted') {
          reject('metered account balance is exhausted', 'quota');
        } else {
          admission = await (options.admitOpenRouter || openRouterAdmission)(harness, policy);
          if (!admission.ok) reject(admission.error || 'OpenRouter admission failed', admission.failureKind);
        }
      } else if (metered?.status === 'exhausted') reject('metered account balance is exhausted', 'quota');
      else if (policy.enabled) {
        admission = await (options.admit || includedAdmission)(harness, options.cwd || process.cwd(),
          options.includedPlanOnly ? { ...policy, claude: undefined } : policy,
          { codex: options.codexAllowance, agyAllowance: options.agyAllowance, receipts: async () => pool.entries });
        if (!admission.ok) {
          reject(admission.error || 'included usage admission failed', admission.failureKind, admission.resetsAt);
          if ((admission.failureKind === 'quota' || admission.failureKind === 'auth') && !admission.fromWall) {
            try {
              await (options.recordReceipt || recordRunReceipt)({ harness, role: 'Route', task: String(taskDescription).slice(0, 200),
                success: false, failureKind: admission.failureKind, billingMode: 'included', error: admission.error, resetsAt: admission.resetsAt });
            } catch { /* the failed admission still excludes the harness */ }
          }
        }
      }
      if (!excluded && harness === 'codex' && options.maxUsagePercent) {
        const usage = usageEvidence(quota, admission, pool.walls[harness]);
        if (usage.usedPercent >= options.maxUsagePercent) {
          reject(`Codex usage is ${usage.usedPercent}%, at or above the ${options.maxUsagePercent}% reasoning threshold`,
            'quota', usage.windows?.map(window => window.resetsAt).filter(Boolean).sort().at(-1));
        }
      }
    }
    // The account admission probe can refresh the native model cache.
    let native;
    if (harness === 'codex' && agent.installed && inScope(harness)) {
      native = options.codexModels
        ? { ids: options.codexModels() ?? [], source: 'Codex account model list' } : codexAccountInventory();
    } else if (harness === 'claude' && !excluded) {
      native = await (options.claudeModels || readClaudeAccountModels)({ cwd: options.cwd, admission, settingSources: options.settingSources });
    }
    const observedModels = [...new Set(pool.entries.filter(row => row.harness === harness && row.model).map(row => row.model))];
    const previouslySuccessful = new Set(pool.entries.filter(row => row.harness === harness && row.success && row.model).map(row => row.model));
    const models = new Map(discoveredModels(agent, catalog, native, agy).map(row => [row.id, row]));
    const { ids: nativeIds, ...nativeSource } = native || {};
    const inventory = harness === 'agy' ? agy.source
      : native ? { ...nativeSource, count: nativeIds.length } : catalog.harnessSources?.[harness] ?? null;
    // A requested or previously observed ID is a lead, not proof that the harness can run it today.
    const approved = approvedPairs?.filter(pair => pair.harness === harness).map(pair => pair.model);
    const requested = approved ?? (options.model !== undefined ? [options.model] : []);
    const eligibleModels = [], ineligibleModels = [];
    for (const id of new Set([...models.keys(), ...observedModels, ...requested])) {
      const row = models.get(id);
      let support = row?.source ?? null;
      const dshBoundModel = harness === 'dsh' && policy.openRouter?.dsh?.model === id;
      let reason = excluded?.reason || (dshBoundModel ? null : modelRefusal(harness, id));
      if (!reason && approved && !approved.includes(id)) reason = 'outside the approved model scope';
      if (!reason && ['codex', 'claude'].includes(harness) && !nativeIds?.includes(id)) {
        reason = nativeIds?.length ? 'exact model is absent from the current account list'
          : nativeSource.error || 'current account inventory is unavailable';
      }
      if (!reason && harness === 'agy' && !agyIds.has(id)) {
        reason = agy.models.length ? 'exact model is absent from the verified Antigravity account list'
          : agy.source?.error || 'verified Antigravity account inventory is unavailable';
      }
      const agyBucketKey = harness === 'agy' ? agyModelBucket(id) : null;
      const agyBuckets = harness === 'agy' ? (admission?.buckets ?? quota?.buckets ?? null) : null;
      const agyBucket = agyBucketKey === 'gemini' ? agyBuckets?.gemini ?? null : null;
      const agyBucketWall = agyBucketKey === 'gemini' ? agyBucketWalls.gemini ?? null : null;
      if (!reason && agyBucket?.exhausted) {
        reason = `Antigravity ${agyBucket.label} quota is exhausted${agyBucket.resetsAt ? ` until ${agyBucket.resetsAt}` : ''}`;
      } else if (!reason && agyBucketWall && !quotaWallCanRecheck('agy', agyBucketWall) && agyBucket?.exhausted !== false) {
        reason = `Antigravity ${agyBucketKey} bucket is out of quota until ${agyBucketWall.until}`;
      }
      if (!reason && harness === 'ollama' && !agent.chatModels?.includes(id)) {
        reason = 'exact model is absent from the current Ollama model list';
      }
      if (!reason && !row) {
        if (harness === 'dsh' && policy.openRouter?.dsh?.model === id) {
          support = 'OpenRouter operator binding';
        } else if (requested.includes(id) || previouslySuccessful.has(id)) {
          const check = validator(harness, id);
          if (check.ok && check.source !== 'unverified') support = 'validated by model owner';
          else reason = check.reason || check.note || 'exact model support is unverified';
        } else reason = 'exact model support is unverified';
      }
      if (!reason && options.pairExclusion) reason = options.pairExclusion({ harness, model: id }, agent);
      const evidence = { id, name: row?.name ?? null, support, ...modelEvidence(row || { id }, catalog),
        ...(agyBucket ? { quota: { bucket: agyBucket.label, fiveHourRemainingPercent: agyBucket.fiveHourRemainingPercent, fiveHourUsedPercent: agyBucket.fiveHourUsedPercent, fiveHourResetsAt: agyBucket.fiveHourResetsAt, weeklyRemainingPercent: agyBucket.weeklyRemainingPercent, weeklyUsedPercent: agyBucket.weeklyUsedPercent, weeklyResetsAt: agyBucket.weeklyResetsAt, exhausted: agyBucket.exhausted, resetsAt: agyBucket.resetsAt } } : {}),
        ...(agyBucketWall && !agyBucket ? { quota: { bucket: agyBucketKey, exhausted: true, resetsAt: agyBucketWall.until } } : {}),
        performance: observedPerformance(pool.entries, harness, id) };
      if (reason) ineligibleModels.push({ ...evidence, reason });
      else eligibleModels.push(evidence);
    }
    if (!excluded && !eligibleModels.length) {
      const targetIds = approved?.length ? approved : requested;
      const quotaIneligible = harness === 'agy' && targetIds.length
        ? ineligibleModels.filter(m => targetIds.includes(m.id) && m.quota?.exhausted) : [];
      if (quotaIneligible.length && quotaIneligible.length === targetIds.length) {
        const earliestReset = quotaIneligible.map(m => m.quota?.resetsAt).filter(Boolean).sort()[0] || null;
        reject(`All approved Antigravity model buckets are exhausted${earliestReset ? ` until ${earliestReset}` : ''}`, 'quota', earliestReset);
      } else {
        reject(harness === 'agy' && !agy.models.length
          ? agy.source?.error || 'verified Antigravity account inventory is unavailable'
          : ['codex', 'claude'].includes(harness) && !nativeIds?.length ? nativeSource.error || 'current account inventory is unavailable'
            : 'no exact model is verified within the requested scope', 'model');
      }
    }
    return {
      harness, family: familyOf(harness), name: agent.name || harness, installed: Boolean(agent.installed), version: agent.version ?? null,
      authenticated: admission?.ok ? true : agent.authenticated ?? null,
      docs: agent.docs ?? null, inventory, exclusion: excluded ?? null, eligibleModels, ineligibleModels,
      performance: observedPerformance(pool.entries, harness),
      usage: usageEvidence(metered ? { ...quota, ...metered } : quota, admission, pool.walls[harness]),
      billing: { mode: quota?.billingModel ?? null, plan: admission?.plan ?? admission?.agy?.plan ??
        (harness === 'claude' && (admission?.claudePlan || admission?.key) ? 'Claude Max' : null) },
    };
  }));
  // A harness held only by a quota wall reviews after its reset, so the other family can do the work now.
  const verifierCandidates = harnesses.filter(row =>
    (row.eligibleModels.length || (row.exclusion?.failureKind === 'quota' && row.ineligibleModels.length)) &&
    (!options.verifierHarness || row.harness === options.verifierHarness));
  const hasIndependentVerifier = row => verifierCandidates.some(peer => peer.family && row.family &&
    peer.harness !== row.harness && peer.family !== row.family);
  // Whether an independent verifier is possible at all is decided by the operator's approved routing
  // scope, not by what this stage happens to have excluded. A scope offering one model family keeps
  // the documented fallback to a fresh same-family review (review.mjs); a scope offering two or more
  // families requires every candidate to leave behind a verifier that is independent of it.
  const approvedFamilies = new Set(harnesses
    .filter(row => !approvedPairs || approvedPairs.some(pair => pair.harness === row.harness))
    .map(row => row.family).filter(Boolean));
  const noSecondFamily = approvedFamilies.size <= 1;
  const independentFrom = options.independentFrom;
  for (const row of harnesses) {
    if (row.exclusion) continue;
    let reason;
    if (options.requiredHarness && row.harness !== options.requiredHarness) reason = 'outside the operator’s stage selection';
    else if (independentFrom && (row.harness === independentFrom || row.family === familyOf(independentFrom))) {
      reason = 'shares the author’s harness or model family';
    // Judge independence per row. A global "some row has an independent verifier" gate let the last
    // same-family harness through whenever every candidate would leave the verifier without a peer,
    // so the implementer started work no independent verifier could finish. A single-family approved
    // scope is the one case the fallback above covers, because no ordering of it could satisfy this.
    } else if (options.requireIndependentVerifier && !noSecondFamily && !hasIndependentVerifier(row)) {
      reason = 'no admitted independent verifier has an exact model';
    }
    if (!reason && options.excludeModels?.length) {
      const barred = row.eligibleModels.filter(model => options.excludeModels.some(x => x.harness === row.harness && x.model === model.id));
      row.ineligibleModels.push(...barred.map(model => ({ ...model, reason: 'the fallback reviewer must use a different model than the author' })));
      row.eligibleModels = row.eligibleModels.filter(model => !barred.includes(model));
      if (!row.eligibleModels.length) reason = 'no model distinct from the author remains';
    }
    if (!reason && options.model !== undefined) {
      row.ineligibleModels.push(...row.eligibleModels.filter(model => model.id !== options.model)
        .map(model => ({ ...model, reason: 'outside the requested model scope' })));
      row.eligibleModels = row.eligibleModels.filter(model => model.id === options.model);
      if (!row.eligibleModels.length) reason = 'the requested exact model is unavailable';
    }
    if (reason) {
      row.exclusion = { harness: row.harness, reason, failureKind: 'scope' };
      row.ineligibleModels.push(...row.eligibleModels.map(model => ({ ...model, reason })));
      row.eligibleModels = [];
    }
  }
  const inputBytes = Buffer.byteLength(taskDescription, 'utf8');
  const state = {
    task: options.reviewContext || { brief: taskDescription, goal: options.goal ?? null,
      size: { inputBytes, approximateTokens: Math.ceil(inputBytes / 4), estimateBasis: 'UTF-8 bytes divided by four' } },
    stage: { role: options.role || 'Routed', priority: options.priority ?? null, difficulty: complexity,
      context: options.stageContext ?? null },
    constraints: { node: 'local', model: options.model ?? null, includedPolicy: policy.enabled,
      includedPlanOnly: options.includedPlanOnly === true, includedUsageOnly: options.includedUsageOnly === true,
      allowUnknownAuth: options.allowUnknownAuth === true,
      permissions: options.permissions ?? null, maxTurns: options.maxTurns ?? null,
      maxBudgetUsd: options.maxBudgetUsd ?? null, maxTokens: options.maxTokens ?? null, timeoutMs: options.timeoutMs ?? null,
      maxUsagePercent: options.maxUsagePercent ?? null, requiredHarness: options.requiredHarness ?? null,
      independentFrom: options.independentFrom ?? null, requireIndependentVerifier: options.requireIndependentVerifier === true,
      verifierHarness: options.verifierHarness ?? null },
    catalogUpdatedAt: catalog.updatedAt ?? null,
    catalogSources: catalog.sources ?? {},
    harnesses,
  };
  const first = approvedPairs?.find(pair => harnesses.some(row =>
    row.harness === pair.harness && row.eligibleModels.some(model => model.id === pair.model)));
  const policySelection = first ? { ...first, reason: 'Selected the first admitted pair in the configured routing profile.' } : undefined;
  const selection = await requestRoutingSelection(state, { ...options, policySelection });
  const excluded = harnesses.flatMap(row => row.exclusion ? [row.exclusion] : []);
  const selectedHarness = harnesses.find(row => row.harness === selection.harness);
  const usage = selectedHarness?.usage;
  const candidates = harnesses.flatMap(row => row.eligibleModels.map(({ id }) => ({ harness: row.harness, model: id })));
  const candidateEvidence = harnesses.filter(row => row.eligibleModels.length).map(row => ({
    harness: row.harness, inventory: row.inventory,
    models: row.eligibleModels.map(({ id, support }) => ({ id, support })),
  }));
  const warnings = [];
  if (usage?.usedPercent > 85) warnings.push(`${selection.harness} is at ${usage.usedPercent}% measured usage.`);
  if (METERED_HARNESSES.has(selection.harness)) warnings.push(`${selection.harness} bills per token.`);
  const deferred = excluded.find(row => row.failureKind === 'quota' &&
    (!options.requiredHarness || row.harness === options.requiredHarness) &&
    (!independentFrom || (row.harness !== independentFrom && familyOf(row.harness) !== familyOf(independentFrom))));
  return {
    ...base, ...selection, selected: selection.harness ?? null, model: selection.model ?? null,
    selectedFamily: selectedHarness?.family ?? null, selectedName: selectedHarness?.name ?? null, candidates, excluded, warnings,
    decisionReceipt: selection.stateHash ? { id: selection.decisionId ?? null, model: selection.decisionModel ?? null,
      stateHash: selection.stateHash, candidates: candidateEvidence, catalogSources: state.catalogSources } : null,
    ...(selection.ok && policy.enabled && !policy.openRouter?.[selection.harness] ? { requiresIncludedUsage: true } : {}),
    ...(!selection.ok && !candidates.length && policy.enabled ? { deferred: deferred || null } : {}),
    quotaSnapshot: { selectedHarnessStatus: usage?.status ?? null, selectedHarnessUsage: usage?.usedPercent ?? null, freeMemGB: quotaReport.quotas.system.freeMemGB ?? null },
  };
}
