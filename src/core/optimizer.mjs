import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import matter from './frontmatter.mjs';
import { writeNode } from './vault.mjs';
import { updateNodeInPlace } from './validated-write.mjs';
import { getNodes } from './vault-cache.mjs';
import { readAccess, lastUsedMs, activeDaysSince } from './access-ledger.mjs';
import { logger } from './logger.mjs';
import { RULE_CATEGORIES, curationMatches, ruleBody, ruleRoutes } from './context-policy.mjs';

/**
 * Total Recall Optimizer
 * Instead of mutating memory directly, the optimizer generates Proposals.
 * Proposals must pass a local evaluation gate before being accepted.
 */

/**
 * Stable identity for a proposal: its topic plus what it points at.
 *
 * A proposal's slug is random (`prop_<hex>`), so two proposals asking for the
 * exact same work never collide on disk — they just both get written. That is
 * how the global vault reached 16,309 proposals covering only 594 distinct
 * targets: every dream cycle re-filed the same tickets with new names.
 *
 * On read a proposal carries `category: 'proposals'` (the vault folder) with the
 * topic moved to `proposal_topic`; in memory, pre-write, the topic is still in
 * `category`. Normalize both shapes so a freshly generated proposal compares
 * equal to its own persisted copy.
 */
export function proposalKey(proposal = {}) {
  const topic = proposal.proposal_topic
    || (proposal.category && proposal.category !== 'proposals' ? proposal.category : null)
    || 'unknown';
  return `${topic}::${proposal.target_path || ''}`;
}

/**
 * Statuses that suppress re-filing an identical proposal.
 *
 * Everything except `superseded`. The generators are pure functions of vault
 * state, so a proposal the gate rejected yesterday is regenerated — and rejected
 * again — every single cycle. Treating `rejected` as "done, may re-file" leaked 5
 * new files per cycle indefinitely; a decision has to be remembered to be worth
 * making. `applied` suppresses for the same reason.
 *
 * `superseded` is the sole exception, and deliberately so: it means the world
 * changed underneath the proposal, so the same request may legitimately become
 * valid again. Note the key includes the target set, so a genuinely different
 * duplicate group produces a different key and files normally regardless.
 */
const SUPPRESSING_PROPOSAL_STATUSES = new Set(['draft', 'accepted', 'applied', 'rejected']);

/**
 * Keys of proposals already on disk whose existence should stop an identical one
 * being filed again — see {@link SUPPRESSING_PROPOSAL_STATUSES}.
 */
export function loadOpenProposalKeys(vaultDir) {
  const keys = new Set();
  // Read proposals/ off disk directly. getNodes() deliberately returns ONLY
  // type:memory nodes — proposals are invisible to it — so a getNodes()-based
  // check silently sees zero existing proposals and suppresses nothing.
  const proposalsDir = path.join(vaultDir, 'proposals');
  if (!fs.existsSync(proposalsDir)) return keys;

  let files;
  try {
    files = fs.readdirSync(proposalsDir).filter(f => f.endsWith('.md'));
  } catch (err) {
    // Fail loud-ish: an unreadable dir means we cannot dedupe, and writing
    // duplicates is exactly the runaway this guard exists to stop.
    logger.error('optimizer', `Cannot read proposals dir; duplicate suppression disabled: ${err.message}`, { proposalsDir });
    return keys;
  }

  for (const file of files) {
    try {
      const { data } = matter(fs.readFileSync(path.join(proposalsDir, file), 'utf8'));
      if (!SUPPRESSING_PROPOSAL_STATUSES.has(data.status)) continue;
      keys.add(proposalKey(data));
    } catch (err) {
      logger.debug('optimizer: skipping unparseable proposal', { file, err: err.message });
    }
  }
  return keys;
}

/**
 * Drop proposals that duplicate an open one on disk, or each other.
 * @returns {{ kept: object[], suppressed: number }}
 */
export function dedupeProposals(proposals, vaultDir) {
  const seen = loadOpenProposalKeys(vaultDir);
  const kept = [];
  let suppressed = 0;
  for (const p of proposals) {
    const key = proposalKey(p);
    if (seen.has(key)) {
      suppressed++;
      continue;
    }
    seen.add(key);
    kept.push(p);
  }
  return { kept, suppressed };
}

export function createProposal(category, summary, targetPath = null, rationale = '') {
  const proposalId = `prop_${crypto.randomBytes(6).toString('hex')}`;
  return {
    type: 'proposal',
    proposal_id: proposalId,
    slug: proposalId,
    // Vault folder for proposal documents (distinct from proposal.category topic)
    // prepareNodeForContract falls back to category=proposals when absent; set explicitly.
    // Note: SSSS field `category` here is the proposal topic (memory-cleanup, etc.).
    title: summary || proposalId,
    description: rationale || summary || 'Optimizer proposal',
    timestamp: new Date().toISOString(),
    category,
    status: 'draft',
    target_path: targetPath,
    summary,
    rationale,
    proposed_by: 'kernel_optimizer_v1',
    proposed_at: new Date().toISOString(),
  };
}

/**
 * Scans the vault for duplicate or contradictory memories and generates a cleanup proposal.
 */
export async function generateMemoryCleanupProposals(vaultDir) {
  const nodes = getNodes(vaultDir);
  const proposals = [];
  
  // Simple heuristic: find nodes with the same predicate and object but different subjects, or duplicate subjects.
  // In a real system, we would use local LLM / embeddings to find semantic duplicates.
  const conceptMap = new Map();
  
  for (const node of nodes) {
    if (node.type !== 'memory') continue;
    // Key on the FULL triple. Keying on predicate:object alone treats every node
    // sharing a type marker as a duplicate set: 15 distinct research projects all
    // carry `tracked_research_project:knowledge_vault` and differ only by subject.
    // The old key flagged them as one duplicate group — merging it would have
    // destroyed 14 legitimate records.
    const key = `${node.subject}:${node.predicate}:${node.object}`;
    if (!conceptMap.has(key)) {
      conceptMap.set(key, []);
    }
    conceptMap.get(key).push(node);
  }
  
  for (const [key, similarNodes] of conceptMap.entries()) {
    if (similarNodes.length > 1) {
      const paths = similarNodes.map(n => n.slug).join(', ');
      const proposal = createProposal(
        'memory-cleanup',
        `Merge similar memory nodes for concept [${key}]`,
        paths,
        `Detected ${similarNodes.length} nodes with identical predicate:object signatures. Merging them will reduce fragmentation.`
      );
      proposals.push(proposal);
    }
  }
  
  return proposals;
}

/**
 * Nodes that are important but have gone untouched — computed on demand.
 *
 * "Which memories are stale?" is a question, not a filing cabinet. Deriving it
 * at read time costs one vault scan and is always current; the previous design
 * answered it by writing one .md ticket per stale node every dream cycle, which
 * is how 594 real answers became 16,309 files.
 *
 * @returns {object[]} stale nodes, most stale first
 */
export function findStaleNodes(vaultDir, { days = 30, minImportance = 4 } = {}) {
  const cutoff = Date.now() - days * 24 * 60 * 60 * 1000;
  return getNodes(vaultDir)
    .filter(n => n.type === 'memory'
      && n.status === 'active'
      && n.last_accessed
      && n.importance >= minImportance
      && new Date(n.last_accessed).getTime() < cutoff)
    .sort((a, b) => new Date(a.last_accessed) - new Date(b.last_accessed));
}

/**
 * Local Eval Gate for Proposal Promotion
 * Uses the local runtime to evaluate the validity of a proposal.
 */
export async function evaluateProposalGate(proposal, runtimeConfig, vaultDir = null) {
  const stamp = (status, extra = {}) => {
    proposal.status = status;
    proposal.reviewed_at = new Date().toISOString();
    proposal.reviewed_by = 'local_eval_gate';
    Object.assign(proposal, extra);
    return status === 'accepted';
  };

  // memory-cleanup is the one topic a machine can verify end to end, so it is
  // the only one that may reach `accepted` (and therefore auto-apply) unattended.
  // Verify against the live vault rather than the rationale string — the old gate
  // accepted on `rationale.includes('identical predicate:object')`, which is the
  // optimizer grading its own prose.
  if (proposal.category === 'memory-cleanup') {
    const slugs = String(proposal.target_path || '').split(',').map(s => s.trim()).filter(Boolean);
    if (slugs.length < 2) {
      return stamp('rejected', { rejection_reason: `Merge proposal names ${slugs.length} target(s); needs at least 2.` });
    }
    if (vaultDir) {
      const bySlug = new Map(getNodes(vaultDir).map(n => [n.slug, n]));
      const active = slugs.map(s => bySlug.get(s)).filter(n => n && n.status === 'active');
      if (active.length < 2) {
        return stamp('rejected', { rejection_reason: `Only ${active.length} of ${slugs.length} targets are still active nodes.` });
      }
      const signatures = new Set(active.map(n => `${n.subject}:${n.predicate}:${n.object}`));
      if (signatures.size !== 1) {
        return stamp('rejected', { rejection_reason: `Targets span ${signatures.size} distinct subject:predicate:object signatures — not a duplicate set.` });
      }
      // Mirror the applier's safety rules here so an unsafe merge never reaches
      // `accepted` in the first place. The gate is what makes a proposal eligible
      // for unattended application; it must not be laxer than the applier.
      const { MAX_AUTO_MERGE_SET, findDissimilarPair } = await import('./proposal-applier.mjs');
      if (active.length > MAX_AUTO_MERGE_SET) {
        return stamp('draft', { review_reason: `${active.length} targets exceeds the auto-merge cap of ${MAX_AUTO_MERGE_SET}; needs human review.` });
      }
      const dissimilar = findDissimilarPair(active);
      if (dissimilar) {
        return stamp('rejected', { rejection_reason: `Targets share a signature but their content differs (${dissimilar}).` });
      }
      // Invariants and absolute rules are never auto-merged; a wrong merge here
      // is noticed only when the agent quietly stops obeying a rule.
      const guarded = active.filter(n => n.priority === 'absolute' || n.importance >= 5 || RULE_CATEGORIES.has(n.category));
      if (guarded.length > 0) {
        return stamp('draft', { review_reason: `Touches protected nodes (${guarded.map(n => n.slug).join(', ')}); needs human review.` });
      }
    }
    return stamp('accepted');
  }

  // smart-decay is verified mechanically against live state: the memory still exists, is
  // active and unprotected, and the access ledger shows no use since it was judged and for
  // the full decay age. Only then may it reach `accepted` and auto-apply (DECAY-01).
  if (proposal.category === 'smart-decay') {
    const reason = verifySmartDecay(proposal, vaultDir);
    return reason ? stamp('rejected', { rejection_reason: reason }) : stamp('accepted');
  }

  // Non-immutable rule renewal notices require explicit operator re-confirmation or
  // will progress to smart-decay after the renewal grace window.
  if (proposal.category === 'rule-renewal') {
    return stamp('draft', { review_reason: 'Non-immutable rule requires operator re-confirmation before the renewal grace window expires.' });
  }

  // Near-duplicate rule merges require operator review of the proposed combined wording.
  if (proposal.category === 'rule-merge') {
    return stamp('draft', { review_reason: 'Near-duplicate rule merge proposal queued for operator review.' });
  }

  // Retain historical refresh proposals for human review.
  if (proposal.category === 'stale-knowledge-refresh') {
    return stamp('draft', { review_reason: 'Staleness needs a human decision.' });
  }

  // Everything else is real work that needs judgement (skill rewrites, stalled
  // workflows, model routing). `draft` parks it for review. The old gate marked
  // these `rejected`, which quietly discarded legitimate findings and made the
  // gate's accept rate look meaningful when it was ~100% of what it kept.
  return stamp('draft', { review_reason: `No automated verifier for topic "${proposal.category}"; queued for human review.` });
}

// ─── Smart Decay ────────────────────────────────────────────────────────────────

const DECAY_SYSTEM = `You are a Memory Retention Analyst for an AI memory system.

Given a memory node that has not been accessed recently, evaluate whether it should be:
1. RETAINED — still relevant and valuable
2. ARCHIVED — no longer active but worth keeping as historical record
3. DECAYED — safe to archive with low confidence flag

Output valid JSON:
{
  "verdict": "RETAINED" | "ARCHIVED" | "DECAYED",
  "confidence_adjustment": -0.2 to 0.0,
  "reasoning": "string"
}

Criteria:
- RETAINED: Foundational principles, architectural decisions, active rules
- ARCHIVED: Historical context, superseded patterns, solved problems
- DECAYED: Temporary workarounds, version-specific hacks, stale configs

Output ONLY valid JSON.`;

/**
 * LLM-powered Smart Decay — evaluates each node individually rather than
 * applying blind half-life. Produces decay proposals for the optimizer gate.
 *
 * @param {string} vaultDir
 * @param {object} runtimeConfig
 * @param {number} [ageThresholdDays=60]  Active days of the brain without a use before considering decay
 * @returns {object[]} decay proposals
 */
/** Active days (days the brain was used), never calendar days: an idle brain never decays. */
export const DECAY_AGE_DAYS = 60;
/** Active days of a brain before a non-immutable rule enters the decay/re-confirmation lifecycle. */
export const RULE_DECAY_AGE_DAYS = 60;
/** Active days a pending-renewal rule waits for re-confirmation before becoming eligible to decay. */
export const RULE_RENEWAL_GRACE_DAYS = 14;

/** True when a vault node is a rule (invariants, preferences, anti-patterns, type:rule, or lesson-rule-*). */
export function isRuleNode(node) {
  if (!node) return false;
  return RULE_CATEGORIES.has(node.category)
    || node.type === 'rule'
    || String(node.slug || '').startsWith('lesson-rule-');
}

/**
 * Latest explicit confirmation or content edit of a rule.
 * Ignores passive reads (`last_accessed` / ledger reads) so an unwanted rule
 * injected into capsules still comes due for re-confirmation.
 */
export function lastConfirmedMs(node) {
  const times = [node?.x_reconfirmed_at, node?.x_confirmed_at, node?.updated, node?.created]
    .map(value => new Date(value || 0).getTime())
    .filter(Number.isFinite);
  return times.length ? Math.max(...times) : 0;
}

/**
 * Memories decay never touches:
 * - For rules (invariants, preferences, anti-patterns, lesson-rule-*): ONLY `immutable: true` exempts them.
 * - For non-rule memories: `immutable: true`, `priority === 'absolute'`, or `importance >= 5`.
 */
export function isDecayProtected(node) {
  if (!node) return false;
  if (node.immutable === true) return true;
  if (isRuleNode(node)) return false;
  return node.priority === 'absolute' || node.importance >= 5;
}

/**
 * Why a non-immutable rule has entered the decay/re-confirmation lifecycle, or null when current.
 */
export function ruleDecayReason(node, ledger = {}, { ageThresholdDays = RULE_DECAY_AGE_DAYS } = {}) {
  if (!node || node.status !== 'active' || node.type === 'proposal' || node.superseded_by) return null;
  if (!isRuleNode(node) || isDecayProtected(node)) return null;
  const unusedDays = activeDaysSince(ledger, lastUsedMs(node, ledger));
  if (unusedDays >= ageThresholdDays) {
    return { kind: 'unused', activeDays: unusedDays, thresholdDays: ageThresholdDays };
  }
  const unconfirmedDays = activeDaysSince(ledger, lastConfirmedMs(node));
  if (unconfirmedDays >= ageThresholdDays) {
    return { kind: 'unconfirmed', activeDays: unconfirmedDays, thresholdDays: ageThresholdDays };
  }
  return null;
}

/** Active, non-immutable rules due for decay or re-confirmation, oldest first. */
export function ruleDecayCandidates(nodes, ledger = {}, { ageThresholdDays = RULE_DECAY_AGE_DAYS } = {}) {
  return nodes
    .filter(n => ruleDecayReason(n, ledger, { ageThresholdDays }) !== null)
    .sort((a, b) => lastConfirmedMs(a) - lastConfirmedMs(b) || lastUsedMs(a, ledger) - lastUsedMs(b, ledger));
}

/**
 * Why a smart-decay proposal may not be applied, or null when live state supports it.
 * Shared by the gate and the applier so both check the same facts.
 */
export function verifySmartDecay(
  proposal,
  vaultDir,
  { now = Date.now(), ageThresholdDays = DECAY_AGE_DAYS, renewalGraceDays = RULE_RENEWAL_GRACE_DAYS } = {},
) {
  if (!vaultDir) return 'No vault to verify against.';
  const slug = String(proposal.target_path || '').trim();
  const node = getNodes(vaultDir).find(n => n.slug === slug);
  if (!node) return `Memory ${slug} no longer exists.`;
  if (node.status !== 'active') return `Memory ${slug} is already ${node.status}.`;
  if (isDecayProtected(node)) return `Memory ${slug} is protected from decay.`;
  const ledger = readAccess(path.join(path.dirname(vaultDir), 'memory-derived'));

  if (isRuleNode(node)) {
    const confirmed = lastConfirmedMs(node);
    if (proposal.decay_last_confirmed_at && confirmed > new Date(proposal.decay_last_confirmed_at).getTime()) {
      return `Rule ${slug} was re-confirmed after it was judged.`;
    }
    const pendingMs = Date.parse(node.x_renewal_pending_at);
    if (!Number.isFinite(pendingMs) || pendingMs !== Date.parse(proposal.decay_renewal_pending_at)) {
      return `Rule ${slug} has no matching pending renewal.`;
    }
    if (activeDaysSince(ledger, pendingMs) < renewalGraceDays) {
      return `Rule ${slug} is still within its ${renewalGraceDays}-active-day renewal grace window.`;
    }
    if (proposal.decay_reason === 'unconfirmed') {
      if (activeDaysSince(ledger, confirmed) < ageThresholdDays) {
        return `Rule ${slug} was confirmed within the brain's last ${ageThresholdDays} active days.`;
      }
      return null;
    }
  }

  const used = lastUsedMs(node, ledger);
  if (proposal.decay_last_used_at && used > new Date(proposal.decay_last_used_at).getTime()) return `Memory ${slug} was used after it was judged.`;
  if (activeDaysSince(ledger, used) < ageThresholdDays) return `Memory ${slug} was used within the brain's last ${ageThresholdDays} active days.`;
  return null;
}

/** Active, unprotected memories (and non-immutable rules) due for decay or renewal. */
export function decayCandidates(nodes, ledger, { now = Date.now(), ageThresholdDays = DECAY_AGE_DAYS, includeRules = true } = {}) {
  return nodes
    .filter(n => n.status === 'active' && n.type !== 'proposal' && !n.superseded_by && !isDecayProtected(n))
    .filter(n => {
      if (isRuleNode(n)) {
        return includeRules && ruleDecayReason(n, ledger, { ageThresholdDays }) !== null;
      }
      return activeDaysSince(ledger, lastUsedMs(n, ledger)) >= ageThresholdDays;
    })
    .sort((a, b) => lastUsedMs(a, ledger) - lastUsedMs(b, ledger));
}

export async function runSmartDecay(
  vaultDir,
  runtimeConfig,
  ageThresholdDays = DECAY_AGE_DAYS,
  { derivedDir = path.join(path.dirname(vaultDir), 'memory-derived'), call, includeRules = true } = {},
) {
  const callLocalRuntime = call || (await import('./runtime.mjs')).callLocalRuntime;
  const nodes = getNodes(vaultDir);
  const now = Date.now();
  const ledger = readAccess(derivedDir);
  const proposals = [];

  // Oldest unused first, up to 5 per run to bound model calls.
  const batch = decayCandidates(nodes, ledger, { now, ageThresholdDays, includeRules })
    .filter(node => {
      if (!isRuleNode(node)) return true;
      const pendingMs = Date.parse(node.x_renewal_pending_at);
      return Number.isFinite(pendingMs) && activeDaysSince(ledger, pendingMs) >= RULE_RENEWAL_GRACE_DAYS;
    })
    .slice(0, 5);

  for (const node of batch) {
    const rule = isRuleNode(node);
    const reason = rule ? ruleDecayReason(node, ledger, { ageThresholdDays }) : null;
    const ageDays = reason ? reason.activeDays : activeDaysSince(ledger, lastUsedMs(node, ledger));

    const prompt = [
      `## Memory Node: ${node.slug}`,
      `Title: "${node.title}"`,
      `Category: ${node.category} | Importance: ${node.importance} | ${reason?.kind === 'unconfirmed' ? `Unconfirmed for ${ageDays}` : `Unused for ${ageDays}`} active days of its brain`,
      `Tags: ${(node.tags || []).join(', ')}`,
      '',
      '## Body',
      (node.body || '').slice(0, 800),
      '',
      `This ${rule ? 'non-immutable rule' : 'node'} has not been ${reason?.kind === 'unconfirmed' ? 're-confirmed' : 'used'} on the last ${ageDays} days its brain was active. Should it be retained, archived, or decayed?`,
    ].join('\n');

    try {
      const rawResponse = await callLocalRuntime(prompt, DECAY_SYSTEM, runtimeConfig);
      const jsonMatch = rawResponse.match(/\{[\s\S]*\}/);
      if (!jsonMatch) continue;

      const result = JSON.parse(jsonMatch[0]);
      const verdict = result.verdict || 'RETAINED';

      if (verdict !== 'RETAINED') {
        proposals.push({
          ...createProposal(
            'smart-decay',
            `Smart Decay [${verdict}]: "${node.title}"`,
            node.slug,
            `${reason?.kind === 'unconfirmed' ? 'Unconfirmed' : 'Unused'} for ${ageDays} active days. Reasoning: ${result.reasoning || 'No reasoning provided.'} Confidence adjustment: ${result.confidence_adjustment || 0}`,
          ),
          // The gate re-checks that the memory has not been used or re-confirmed since this judgement.
          decay_verdict: verdict,
          decay_last_used_at: new Date(lastUsedMs(node, ledger)).toISOString(),
          ...(rule ? {
            decay_kind: 'rule-decay',
            decay_reason: reason?.kind || 'unused',
            decay_last_confirmed_at: new Date(lastConfirmedMs(node)).toISOString(),
            decay_renewal_pending_at: node.x_renewal_pending_at,
          } : {}),
        });
      }
    } catch (err) {
      logger.warn('optimizer', `Smart decay could not evaluate ${node.slug}: ${err.message}`);
      if (err.code === 'REASONING_DEFERRED') break;
    }
  }

  return proposals;
}

/**
 * Two-stage active-day decay/re-confirmation lifecycle for non-immutable rules:
 * 1. When unused or unconfirmed for `ageThresholdDays` active days, mark `x_renewal_pending_at`
 *    and file a `rule-renewal` proposal so the operator can re-confirm or let it expire.
 * 2. When `renewalGraceDays` active days elapse after `x_renewal_pending_at` without re-confirmation,
 *    emit a `smart-decay` proposal so the rule is deprecated (with undo snapshot) rather than
 *    silently persisting forever.
 */
export async function runRuleDecayLifecycle(
  vaultDir,
  {
    derivedDir = path.join(path.dirname(vaultDir), 'memory-derived'),
    ageThresholdDays = RULE_DECAY_AGE_DAYS,
    renewalGraceDays = RULE_RENEWAL_GRACE_DAYS,
    now = new Date(),
  } = {},
) {
  const nowIso = now instanceof Date ? now.toISOString() : new Date(now).toISOString();
  const nodes = getNodes(vaultDir);
  const ledger = readAccess(derivedDir);
  const candidates = ruleDecayCandidates(nodes, ledger, { ageThresholdDays });

  const proposals = [];
  const flaggedForRenewal = [];
  const stillPendingRenewal = [];
  const readyForDecay = [];

  for (const node of candidates) {
    const reason = ruleDecayReason(node, ledger, { ageThresholdDays });
    if (!reason) continue;

    const pendingMs = Date.parse(node.x_renewal_pending_at);
    if (!Number.isFinite(pendingMs)) {
      if (node._filePath) {
        const res = await updateNodeInPlace(node._filePath, (data) => {
          data.x_renewal_pending_at = nowIso;
          data.x_renewal_reason = reason.kind;
        }, { vaultDir, allowLong: true });
        if (!res.success) {
          logger.warn('optimizer', `Could not mark rule ${node.slug} pending renewal: ${res.validation?.errors?.join('; ') || res.error}`);
          continue;
        }
      }
      proposals.push({
        ...createProposal(
          'rule-renewal',
          `Rule Renewal Required: "${node.title || node.slug}"`,
          node.slug,
          `Non-immutable rule (${node.category}) ${reason.kind} for ${reason.activeDays} active days (threshold ${reason.thresholdDays}). Re-confirm to keep active, or it will decay after ${renewalGraceDays} active days.`,
        ),
        decay_kind: 'rule-renewal',
        decay_reason: reason.kind,
        decay_active_days: reason.activeDays,
        decay_last_confirmed_at: new Date(lastConfirmedMs(node)).toISOString(),
        decay_last_used_at: new Date(lastUsedMs(node, ledger)).toISOString(),
        decay_renewal_pending_at: nowIso,
        decay_grace_days: renewalGraceDays,
      });
      flaggedForRenewal.push(node.slug);
      continue;
    }

    const graceElapsed = activeDaysSince(ledger, pendingMs);
    if (graceElapsed >= renewalGraceDays) {
      proposals.push({
        ...createProposal(
          'smart-decay',
          `Rule Decay [UNCONFIRMED]: "${node.title || node.slug}"`,
          node.slug,
          `Non-immutable rule (${node.category}) remained ${reason.kind} for ${reason.activeDays} active days and unconfirmed for ${graceElapsed} active days after renewal notice.`,
        ),
        decay_verdict: 'DECAYED',
        decay_kind: 'rule-decay',
        decay_reason: reason.kind,
        decay_active_days: reason.activeDays,
        decay_last_confirmed_at: new Date(lastConfirmedMs(node)).toISOString(),
        decay_last_used_at: new Date(lastUsedMs(node, ledger)).toISOString(),
        decay_renewal_pending_at: node.x_renewal_pending_at,
      });
      readyForDecay.push(node.slug);
    } else {
      stillPendingRenewal.push(node.slug);
    }
  }

  return { proposals, flaggedForRenewal, stillPendingRenewal, readyForDecay };
}

/**
 * Re-confirm a non-immutable rule, resetting its active-day decay clock, clearing any
 * pending-renewal marker, restoring it if it was deprecated by decay, and superseding
 * open renewal/decay proposals for it.
 */
export async function reconfirmRule(vaultDir, slug, { actor = 'operator', now = new Date() } = {}) {
  const nowIso = now instanceof Date ? now.toISOString() : new Date(now).toISOString();
  const node = getNodes(vaultDir).find(n => n.slug === slug);
  if (!node) throw new Error(`Rule not found: ${slug}`);
  if (!isRuleNode(node)) throw new Error(`Node ${slug} is not a rule.`);

  const restored = node.status === 'deprecated' && Boolean(node.x_decayed_by_proposal);
  const { _filePath, _filepath, body, x_renewal_pending_at, x_renewal_reason, x_decayed_by_proposal, x_decayed_at, ...frontmatter } = node;
  await writeNode({
    ...frontmatter,
    body,
    status: restored ? 'active' : node.status,
    x_reconfirmed_at: nowIso,
    x_reconfirmed_by: actor,
    updated: nowIso,
    last_accessed: nowIso,
  }, vaultDir, { allowLong: true });

  const { listProposals, setProposalStatus } = await import('./proposal-applier.mjs');
  const open = listProposals(vaultDir, { status: ['draft', 'accepted'] })
    .filter(p => (p.topic === 'rule-renewal' || p.topic === 'smart-decay') && String(p.target_path || '').trim() === slug);
  for (const p of open) {
    await setProposalStatus(vaultDir, p.proposal_id, 'superseded', {
      superseded_reason: `Rule ${slug} re-confirmed by ${actor} at ${nowIso}.`,
    });
  }

  return { ok: true, slug, reconfirmed_at: nowIso, restored, superseded_proposals: open.length };
}

/**
 * Read-only summary of decayed and pending-renewal rules for clean surfacing in Dream,
 * daily notes, and CLI reports.
 */
export function summarizeRuleDecayState(
  vaultDir,
  {
    derivedDir = path.join(path.dirname(vaultDir), 'memory-derived'),
    ageThresholdDays = RULE_DECAY_AGE_DAYS,
    renewalGraceDays = RULE_RENEWAL_GRACE_DAYS,
  } = {},
) {
  const nodes = getNodes(vaultDir);
  const ledger = readAccess(derivedDir);
  const pendingRenewal = [];
  const dueForRenewal = [];
  const decayed = [];

  for (const node of nodes) {
    if (!isRuleNode(node) || node.type === 'proposal') continue;
    if (node.status === 'deprecated' && node.x_decayed_by_proposal) {
      decayed.push({
        slug: node.slug,
        title: node.title || node.slug,
        category: node.category,
        decayed_by_proposal: node.x_decayed_by_proposal,
        decayed_at: node.x_decayed_at || node.updated || null,
      });
      continue;
    }
    if (node.status !== 'active' || node.superseded_by || isDecayProtected(node)) continue;
    if (node.x_renewal_pending_at) {
      const pendingMs = new Date(node.x_renewal_pending_at).getTime();
      const graceElapsed = Number.isFinite(pendingMs) ? activeDaysSince(ledger, pendingMs) : 0;
      pendingRenewal.push({
        slug: node.slug,
        title: node.title || node.slug,
        category: node.category,
        reason: node.x_renewal_reason || 'unused',
        pending_since: node.x_renewal_pending_at,
        grace_elapsed_days: graceElapsed,
        grace_remaining_days: Math.max(0, renewalGraceDays - graceElapsed),
      });
      continue;
    }
    const reason = ruleDecayReason(node, ledger, { ageThresholdDays });
    if (reason) {
      dueForRenewal.push({
        slug: node.slug,
        title: node.title || node.slug,
        category: node.category,
        reason: reason.kind,
        active_days: reason.activeDays,
      });
    }
  }

  return { pendingRenewal, dueForRenewal, decayed };
}

/**
 * Deterministic rule pruning for a single brain vault:
 * - Archives active rules whose `expires_at` has passed.
 * - Archives active rules already stamped with `superseded_by`.
 * - Supersedes exact-duplicate active rules (same normalized body + scope), keeping the strongest copy.
 * - Drops stale or orphan entries from a single valid `context:policy` decision node.
 */
export async function runRulePruning(vaultDir, { now = Date.now() } = {}) {
  const nowIso = new Date(now).toISOString();
  const nodes = getNodes(vaultDir);
  const activeRules = nodes.filter(n => RULE_CATEGORIES.has(n.category) && n.status === 'active');

  const expired = [];
  const superseded = [];
  const duplicates = [];
  const retiredSlugs = new Set();

  for (const node of activeRules) {
    if (node.superseded_by) {
      const { _filePath, _filepath, body, ...frontmatter } = node;
      await writeNode({
        ...frontmatter,
        body,
        status: 'archived',
        x_archived_reason: 'superseded',
        updated: nowIso,
      }, vaultDir, { allowLong: true });
      superseded.push(node.slug);
      retiredSlugs.add(node.slug);
      continue;
    }
    if (node.expires_at && Date.parse(node.expires_at) <= now) {
      const { _filePath, _filepath, body, ...frontmatter } = node;
      await writeNode({
        ...frontmatter,
        body,
        status: 'archived',
        x_archived_reason: 'expired',
        updated: nowIso,
      }, vaultDir, { allowLong: true });
      expired.push(node.slug);
      retiredSlugs.add(node.slug);
    }
  }

  const remaining = activeRules.filter(n => !retiredSlugs.has(n.slug));
  const groups = new Map();
  for (const node of remaining) {
    const body = ruleBody(node);
    if (!body) continue;
    const title = node.title === node.slug ? '' : (node.title || '');
    const contextTags = (Array.isArray(node.tags) ? node.tags : [])
      .filter(t => String(t).startsWith('context:'))
      .sort();
    const key = JSON.stringify([
      node.category, node.project, contextTags, ruleRoutes(node).sort(),
      node.modality, node.priority, node.expires_at, title, body,
    ]);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(node);
  }

  for (const group of groups.values()) {
    if (group.length < 2) continue;
    const [keeper, ...dups] = [...group].sort((a, b) => (
      Number(b.immutable === true) - Number(a.immutable === true)
      || (b.evidence_count || 0) - (a.evidence_count || 0)
      || (b.confidence || 0) - (a.confidence || 0)
      || String(a.created || '').localeCompare(String(b.created || ''))
      || String(a.slug).localeCompare(String(b.slug))
    ));
    for (const dup of dups) {
      if (dup.immutable === true) continue;
      const { _filePath, _filepath, body, ...frontmatter } = dup;
      await writeNode({
        ...frontmatter,
        body,
        status: 'superseded',
        superseded_by: keeper.slug,
        updated: nowIso,
      }, vaultDir, { allowLong: true });
      duplicates.push(dup.slug);
      retiredSlugs.add(dup.slug);
    }
  }

  let policyDropped = 0;
  const freshNodes = retiredSlugs.size ? getNodes(vaultDir) : nodes;
  const policies = freshNodes.filter(n => n.category === 'decisions' && n.status === 'active'
    && !n.superseded_by && !(n.expires_at && Date.parse(n.expires_at) <= now)
    && Array.isArray(n.tags) && n.tags.includes('context:policy'));
  if (policies.length === 1) {
    const policyNode = policies[0];
    let parsed = null;
    try {
      const candidate = JSON.parse(policyNode.body || '');
      if (candidate?.rules && typeof candidate.rules === 'object' && !Array.isArray(candidate.rules)) {
        parsed = candidate;
      }
    } catch { /* malformed policy is left untouched */ }
    if (parsed) {
      const activeById = new Map(
        freshNodes
          .filter(n => RULE_CATEGORIES.has(n.category) && n.status === 'active' && !n.superseded_by)
          .map(n => [`${n._layer || 'project'}:${n.slug}`, n]),
      );
      const keptRules = {};
      for (const [id, entry] of Object.entries(parsed.rules)) {
        // Only prune entries scoped to this vault (project:*), leaving global:* entries intact.
        if (id.startsWith('global:')) {
          keptRules[id] = entry;
          continue;
        }
        const target = activeById.get(id);
        if (!target || !curationMatches(entry, target)) {
          policyDropped++;
          continue;
        }
        keptRules[id] = entry;
      }
      if (policyDropped > 0) {
        const { _filePath, _filepath, body, ...frontmatter } = policyNode;
        await writeNode({
          ...frontmatter,
          body: JSON.stringify({ ...parsed, rules: keptRules }),
          updated: nowIso,
        }, vaultDir, { allowLong: true });
      }
    }
  }

  return { expired, superseded, duplicates, policyDropped };
}

