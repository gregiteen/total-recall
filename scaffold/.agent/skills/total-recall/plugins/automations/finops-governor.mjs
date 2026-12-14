/**
 * Token FinOps Governor for scheduled plugin automations.
 * Separates Lane 0 (zero-token deterministic hygiene) from Lane 1 (LLM-powered background tasks),
 * enforcing a global kill switch, daily/hourly run caps, and 24-hour per-signature cooldowns.
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';

export const COST_TIERS = Object.freeze(['zero', 'local', 'frontier']);

const FRONTIER_TASKS = new Set([
  'code-quality:repair-watch --notify --json',
  'operator-alerts:responder-reconcile --json',
  'project-manager:reconcile',
  'meta-harness:usage-drain',
  'openwiki:auto-refresh',
  'skill-manager:optimize',
  'ai-safety:upgrade-plan',
]);

const LOCAL_LLM_TASKS = new Set([
  'automations:dream --all-brains --scheduled',
  'google-accounts:job-mail-check',
]);

export const DEFAULT_FINOPS_POLICY = Object.freeze({
  llmBackgroundEnabled: false,
  maxDailyLlmRuns: 5,
  maxHourlyLlmRuns: 2,
  signatureCooldownHours: 24,
  skipArchivedBrains: true,
});

export function defaultFinOpsPaths(homeDir = os.homedir()) {
  const dir = path.join(homeDir, '.agent', 'skills', 'total-recall', 'config', 'automations');
  return {
    policyPath: path.join(dir, 'finops-policy.json'),
    ledgerPath: path.join(dir, 'finops-ledger.json'),
  };
}

export function taskCostTier(pluginId, task) {
  const declared = String(task?.cost_tier || '').trim().toLowerCase();
  if (COST_TIERS.includes(declared)) return declared;
  const key = `${pluginId}:${String(task?.command || '').trim()}`;
  if (FRONTIER_TASKS.has(key)) return 'frontier';
  if (LOCAL_LLM_TASKS.has(key)) return 'local';
  return 'zero';
}

export function signatureHash(pluginId, command, detail = '') {
  return createHash('sha256')
    .update(JSON.stringify([String(pluginId), String(command), String(detail).slice(0, 200)]))
    .digest('hex')
    .slice(0, 16);
}

export function readFinOpsPolicy(policyPath = defaultFinOpsPaths().policyPath) {
  try {
    const parsed = JSON.parse(fs.readFileSync(policyPath, 'utf8'));
    return { ...DEFAULT_FINOPS_POLICY, ...(parsed && typeof parsed === 'object' ? parsed : {}) };
  } catch {
    return { ...DEFAULT_FINOPS_POLICY };
  }
}

export function readFinOpsLedger(ledgerPath = defaultFinOpsPaths().ledgerPath) {
  try {
    const parsed = JSON.parse(fs.readFileSync(ledgerPath, 'utf8'));
    if (parsed && typeof parsed === 'object') {
      return { runs: Array.isArray(parsed.runs) ? parsed.runs : [], cooldowns: parsed.cooldowns || {} };
    }
  } catch { /* fresh ledger */ }
  return { runs: [], cooldowns: {} };
}

export function writeFinOpsLedger(ledger, ledgerPath = defaultFinOpsPaths().ledgerPath) {
  fs.mkdirSync(path.dirname(ledgerPath), { recursive: true });
  fs.writeFileSync(ledgerPath, JSON.stringify(ledger, null, 2) + '\n', 'utf8');
}

export function evaluateFinOpsGate({ pluginId, task, now = new Date(), policy = DEFAULT_FINOPS_POLICY, ledger = { runs: [], cooldowns: {} } }) {
  const tier = taskCostTier(pluginId, task);
  if (tier === 'zero') return { allow: true, tier, reason: 'zero-token-lane' };

  if (policy.llmBackgroundEnabled !== true) {
    return { allow: false, tier, reason: 'llm-background-paused' };
  }

  const nowMs = now.getTime();
  const dayStart = new Date(now);
  dayStart.setHours(0, 0, 0, 0);
  const hourAgo = nowMs - 3_600_000;

  const recentRuns = (ledger.runs || []).filter((r) => Number.isFinite(r?.at) && r.at >= dayStart.getTime());
  if (recentRuns.length >= (policy.maxDailyLlmRuns ?? DEFAULT_FINOPS_POLICY.maxDailyLlmRuns)) {
    return { allow: false, tier, reason: 'daily-llm-budget-exhausted', usedToday: recentRuns.length };
  }

  const hourlyRuns = recentRuns.filter((r) => r.at >= hourAgo);
  if (hourlyRuns.length >= (policy.maxHourlyLlmRuns ?? DEFAULT_FINOPS_POLICY.maxHourlyLlmRuns)) {
    return { allow: false, tier, reason: 'hourly-velocity-cap-reached', usedThisHour: hourlyRuns.length };
  }

  const sig = signatureHash(pluginId, task?.command || '');
  const cooldownUntil = ledger.cooldowns?.[sig];
  if (Number.isFinite(cooldownUntil) && cooldownUntil > nowMs) {
    return { allow: false, tier, reason: 'signature-cooldown-active', cooldownUntil: new Date(cooldownUntil).toISOString() };
  }

  return { allow: true, tier, reason: 'within-budget' };
}

export function recordFinOpsLlmRun(ledger, { pluginId, command, now = new Date(), ok = true, policy = DEFAULT_FINOPS_POLICY }) {
  const nowMs = now.getTime();
  const cutoff = nowMs - 48 * 3_600_000;
  const runs = [...(ledger.runs || []).filter((r) => Number.isFinite(r?.at) && r.at >= cutoff), { pluginId, command, at: nowMs, ok }];
  const cooldowns = { ...(ledger.cooldowns || {}) };
  if (!ok) {
    const hours = Number.isFinite(policy.signatureCooldownHours) ? policy.signatureCooldownHours : DEFAULT_FINOPS_POLICY.signatureCooldownHours;
    cooldowns[signatureHash(pluginId, command)] = nowMs + hours * 3_600_000;
  }
  return { runs, cooldowns };
}
