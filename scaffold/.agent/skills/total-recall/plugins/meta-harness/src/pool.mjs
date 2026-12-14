/** The harnesses that can actually take work right now, and why the others cannot. */
import { ADAPTER_CATALOG } from '../capability/index.mjs';
import { inspectAgents, getActiveAdapters } from './worker.mjs';
import { readReceipts, activeQuotaWalls, includedBillingReceipts, quotaWallCanRecheck } from './learner.mjs';
import { measuredWalls } from './telemetry.mjs';
import { activeIncludedAuthWalls, allowedOpenRouterBinding, claudeProofCurrent, claudeTokenCurrent, INCLUDED_AGENTS, readIncludedPolicy } from './included-usage.mjs';
import os from 'node:os';
import { codexModelRefusal } from './codex-models.mjs';

const describe = (id, extra = {}) => {
  const cap = ADAPTER_CATALOG[id] || {};
  const spec = getActiveAdapters().find(a => a.id === id) || {};
  return { id, name: cap.name || spec.name || id, family: cap.family || spec.family || 'custom', tier: cap.tier || spec.tier || 'budget', qualityScore: cap.qualityScore ?? spec.qualityScore ?? 6, costScore: cap.costScore ?? spec.costScore ?? 4, ...extra };
};

export function exclusionReason(agent, wall, credentialBlock, { allowUnknownAuth = false } = {}) {
  if (!agent.installed) return 'not installed';
  if (!agent.versionVerified) return 'did not report a version';
  if (agent.authenticated === false) return 'not signed in';
  if (agent.authenticated !== true && !allowUnknownAuth) return 'authentication is unverified; explicit --allow-unknown-auth is required';
  if (agent.blockedBy === 'no-chat-model') return 'no chat model installed';
  if (wall) return `out of quota until ${wall.until}`;
  if (credentialBlock) return String(credentialBlock.message || 'authentication failed');
  return null;
}

/** An explicit list is the caller's decision and is not filtered. */
export async function resolvePool({ availableHarnesses, inspect = inspectAgents, receipts = readReceipts, allowUnknownAuth = false, policy, model, codexRefusal = codexModelRefusal, decision = false, cwd } = {}) {
  policy ??= await readIncludedPolicy();
  if (!decision && !policy.enabled && Array.isArray(availableHarnesses) && availableHarnesses.length) return { ready: availableHarnesses.map(id => describe(id)), excluded: [], walls: {} };
  // A token bound from Total Recall Auth stands in for any per-machine login, so no native login is probed.
  const claudeToken = policy.enabled && claudeTokenCurrent(policy);
  const claudePlan = policy.enabled && !claudeToken ? policy.claudePlan?.organization : undefined;
  // Probe only harnesses that can actually be admitted under the active policy/scope.
  // Spawning all 15 installed CLIs (including slow Python binaries like aider/openhands)
  // on every route starves fast CLIs like agy past their version timeout and adds 20-40s latency.
  const probeIds = policy.enabled
    ? [...new Set([...INCLUDED_AGENTS, ...Object.keys(policy.openRouter || {})])]
      .filter(id => !Array.isArray(availableHarnesses) || availableHarnesses.includes(id))
    : (Array.isArray(availableHarnesses) && availableHarnesses.length ? [...new Set(availableHarnesses)] : undefined);
  const [{ agents = [] }, entries] = await Promise.all([
    inspect({ env: process.env, cwd, claudePlan, ...(probeIds ? { ids: probeIds } : {}) }),
    receipts(),
  ]);
  const billingEntries = policy.enabled ? includedBillingReceipts(entries) : entries;
  const walls = { ...activeQuotaWalls(billingEntries), ...(!policy.enabled ? measuredWalls() : {}) };
  const blocks = activeIncludedAuthWalls(billingEntries, policy.enabled ? policy : null);
  const ready = [], excluded = [];
  for (const installed of agents) {
    // Antigravity has no sign-in probe: the operator's plan binding is its evidence, and a signed-out CLI fails the run.
    const openRouterBound = policy.enabled && allowedOpenRouterBinding(installed.id, policy.openRouter?.[installed.id]);
    const agent = policy.enabled && installed.id === 'claude' && !claudePlan ? { ...installed, authenticated: claudeToken || claudeProofCurrent(policy) }
      : policy.enabled && installed.id === 'agy' && policy.agy ? { ...installed, authenticated: true }
      : openRouterBound ? { ...installed, authenticated: true } : installed;
    const unbound = policy.enabled && agent.id === 'agy' && !policy.agy;
    const policyBlocked = policy.enabled && (unbound || (!INCLUDED_AGENTS.includes(agent.id) && !openRouterBound) || (Array.isArray(availableHarnesses) && !availableHarnesses.includes(agent.id)));
    const wall = walls[agent.id];
    const blockedByQuota = wall && !(policy.enabled && quotaWallCanRecheck(agent.id, wall));
    const reason = decision && !agent.installed ? 'not installed'
      : decision && Array.isArray(availableHarnesses) && !availableHarnesses.includes(agent.id) ? 'outside the requested harness scope'
      : unbound ? 'not bound to a Google plan; the operator runs: total-recall meta-harness included-bind-agy'
      : policyBlocked ? 'outside the included usage route' : exclusionReason(agent, blockedByQuota ? wall : null, blocks[agent.id], { allowUnknownAuth: !policy.enabled && allowUnknownAuth })
      // Without a requested model Codex runs its configured default, which the account may not have.
      || (!decision && agent.id === 'codex' && model === undefined ? codexRefusal() : null);
    if (!reason) ready.push(describe(agent.id, { authVerified: agent.authenticated === true }));
    else if (decision || agent.installed) {
      const authBlock = !policyBlocked && agent.versionVerified && !agent.blockedBy ? blocks[agent.id] : null;
      excluded.push({ harness: agent.id, reason,
        ...(authBlock ? { failureKind: 'auth', observedAt: authBlock.observedAt }
          : policy.enabled && !policyBlocked && agent.authenticated === true && agent.versionVerified && !agent.blockedBy && blockedByQuota
            ? { failureKind: 'quota', resetsAt: wall.resetReported ? wall.until : null } : {}) });
    }
  }
  return { ready, excluded, walls, ...(decision ? { agents, entries } : {}) };
}

export function isLocalExecutionNode(node = 'local') {
  const hostname = os.hostname();
  return ['local', hostname, hostname.split('.')[0]].includes(node);
}

/** Automatic placement needs a workspace mapping before it can become a remote job. */
export function localExecutionNode(options = {}, placement) {
  const node = options.node || placement?.node || 'local';
  if (!isLocalExecutionNode(node)) {
    throw new Error(`Automatic placement on mesh node ${node} has no explicit remote workspace. Select --node and an absolute --cwd before execution; no local fallback was run.`);
  }
  return 'local';
}
