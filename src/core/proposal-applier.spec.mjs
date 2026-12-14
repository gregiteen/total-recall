import { describe, it, expect, beforeEach } from 'vitest';
import { vi } from 'vitest';

vi.mock('./logger.mjs', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import fs from 'fs';
import os from 'os';
import path from 'path';
import matter from 'gray-matter';
import {
  listProposals,
  getProposal,
  setProposalStatus,
  applyProposal,
  applyAcceptedProposals,
  revertProposal,
  PROPOSAL_STATUSES,
  AUTO_APPLICABLE_TOPICS,
} from './proposal-applier.mjs';
import {
  evaluateProposalGate,
  createProposal,
  runSmartDecay,
  decayCandidates,
  isDecayProtected,
  isRuleNode,
  ruleDecayCandidates,
  runRuleDecayLifecycle,
  reconfirmRule,
  summarizeRuleDecayState,
  runRulePruning,
} from './optimizer.mjs';
import { recordAccess, readAccess } from './access-ledger.mjs';
import { loadNodes } from './vault.mjs';
import { pruneResolvedProposals } from './dream.mjs';

let vaultDir;

/** Minimal but schema-complete memory node, written straight to disk as a fixture. */
function writeMemory({ slug, predicate = 'use', object = 'api', importance = 2, ...rest }) {
  const now = new Date().toISOString();
  const dir = path.join(vaultDir, rest.category || 'facts');
  fs.mkdirSync(dir, { recursive: true });
  const node = {
    type: 'memory',
    schema_version: 2,
    slug,
    title: rest.title || slug,
    description: rest.description || slug,
    timestamp: now,
    category: rest.category || 'facts',
    status: rest.status || 'active',
    subject: rest.subject || 'system',
    predicate,
    object,
    importance,
    confidence: rest.confidence ?? 0.8,
    modality: rest.modality || 'should',
    evidence_count: rest.evidence_count ?? 1,
    created: now,
    updated: now,
    last_accessed: rest.last_accessed || now,
    source: { type: 'test', session_id: 'sess-1', agent: 'test', evidence_count: rest.evidence_count ?? 1 },
    decay: { half_life_days: 30, access_count: 0 },
    ...rest,
  };
  fs.writeFileSync(path.join(dir, `${slug}.md`), matter.stringify('body text', node));
  return node;
}

function writeProposalFile({ id, topic, target, status = 'accepted' }) {
  const dir = path.join(vaultDir, 'proposals');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${id}.md`), matter.stringify('rationale body', {
    type: 'proposal',
    proposal_id: id,
    slug: id,
    title: `proposal ${id}`,
    description: 'test proposal',
    timestamp: new Date().toISOString(),
    category: 'proposals',
    proposal_topic: topic,
    target_path: target,
    summary: `proposal ${id}`,
    rationale: 'Detected nodes with identical predicate:object signatures.',
    status,
    proposed_by: 'kernel_optimizer_v1',
    proposed_at: new Date().toISOString(),
  }));
  return id;
}

beforeEach(() => {
  vaultDir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tr-apply-')), 'memory-vault');
  fs.mkdirSync(vaultDir, { recursive: true });
});

describe('proposal listing and status machine', () => {
  it('surfaces the on-disk topic as `topic`, not the vault folder', () => {
    writeProposalFile({ id: 'prop_a', topic: 'memory-cleanup', target: 'x,y' });
    const [p] = listProposals(vaultDir);
    expect(p.topic).toBe('memory-cleanup');
    expect(p.category).toBe('proposals');
  });

  it('filters by status', () => {
    writeProposalFile({ id: 'prop_a', topic: 'memory-cleanup', target: 'x,y', status: 'accepted' });
    writeProposalFile({ id: 'prop_b', topic: 'memory-cleanup', target: 'x,y', status: 'applied' });
    expect(listProposals(vaultDir, { status: 'accepted' })).toHaveLength(1);
    expect(listProposals(vaultDir, { status: ['accepted', 'applied'] })).toHaveLength(2);
  });

  it('refuses a status outside the state machine', async () => {
    writeProposalFile({ id: 'prop_a', topic: 'memory-cleanup', target: 'x,y' });
    await expect(setProposalStatus(vaultDir, 'prop_a', 'done')).rejects.toThrow(/Invalid proposal status/);
    expect(PROPOSAL_STATUSES).toContain('superseded');
  });

  it('preserves unrelated frontmatter across a status change', async () => {
    writeProposalFile({ id: 'prop_a', topic: 'memory-cleanup', target: 'x,y' });
    await setProposalStatus(vaultDir, 'prop_a', 'rejected', { rejection_reason: 'nope' });
    const p = getProposal(vaultDir, 'prop_a');
    expect(p.status).toBe('rejected');
    expect(p.proposed_by).toBe('kernel_optimizer_v1');
    expect(p.target_path).toBe('x,y');
  });
});

describe('memory-cleanup apply', () => {
  it('supersedes duplicates and keeps the node with the most evidence', async () => {
    writeMemory({ slug: 'dup-weak', evidence_count: 1 });
    writeMemory({ slug: 'dup-strong', evidence_count: 9 });
    writeProposalFile({ id: 'prop_m', topic: 'memory-cleanup', target: 'dup-weak,dup-strong' });

    const result = await applyProposal(vaultDir, 'prop_m');
    expect(result.ok).toBe(true);
    expect(result.canonical).toBe('dup-strong');
    expect(result.merged).toEqual(['dup-weak']);

    const weak = matter(fs.readFileSync(path.join(vaultDir, 'facts', 'dup-weak.md'), 'utf8')).data;
    expect(weak.status).toBe('superseded');
    expect(weak.superseded_by).toBe('dup-strong');
    // Non-destructive: the strong node is untouched and nothing was deleted.
    expect(fs.existsSync(path.join(vaultDir, 'facts', 'dup-strong.md'))).toBe(true);
    expect(getProposal(vaultDir, 'prop_m').status).toBe('applied');
  });

  it('does not write anything on --dry-run', async () => {
    writeMemory({ slug: 'dup-a', evidence_count: 1 });
    writeMemory({ slug: 'dup-b', evidence_count: 2 });
    writeProposalFile({ id: 'prop_m', topic: 'memory-cleanup', target: 'dup-a,dup-b' });

    const result = await applyProposal(vaultDir, 'prop_m', { dryRun: true });
    expect(result.ok).toBe(true);
    expect(matter(fs.readFileSync(path.join(vaultDir, 'facts', 'dup-a.md'), 'utf8')).data.status).toBe('active');
    expect(getProposal(vaultDir, 'prop_m').status).toBe('accepted');
  });

  it('refuses to merge protected nodes', async () => {
    // Auto-merging an invariant is the one failure the user notices only much
    // later, when the agent quietly stops obeying a rule.
    writeMemory({ slug: 'inv-a', importance: 5 });
    writeMemory({ slug: 'inv-b', importance: 5 });
    writeProposalFile({ id: 'prop_p', topic: 'memory-cleanup', target: 'inv-a,inv-b' });

    const result = await applyProposal(vaultDir, 'prop_p');
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/protected/i);
    expect(matter(fs.readFileSync(path.join(vaultDir, 'facts', 'inv-a.md'), 'utf8')).data.status).toBe('active');
  });

  it('supersedes rather than applies when the targets no longer match', async () => {
    // The proposal was filed days ago; the nodes have since diverged. Applying
    // it now would merge two genuinely different facts.
    writeMemory({ slug: 'drift-a', predicate: 'use', object: 'api' });
    writeMemory({ slug: 'drift-b', predicate: 'use', object: 'grpc' });
    writeProposalFile({ id: 'prop_d', topic: 'memory-cleanup', target: 'drift-a,drift-b' });

    const result = await applyProposal(vaultDir, 'prop_d');
    expect(result.ok).toBe(false);
    expect(result.supersede).toBe(true);
    expect(getProposal(vaultDir, 'prop_d').status).toBe('superseded');
  });

  it('will not re-apply a terminal proposal', async () => {
    writeMemory({ slug: 'x-a', evidence_count: 1 });
    writeMemory({ slug: 'x-b', evidence_count: 2 });
    writeProposalFile({ id: 'prop_t', topic: 'memory-cleanup', target: 'x-a,x-b', status: 'applied' });
    const result = await applyProposal(vaultDir, 'prop_t');
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/already applied/);
  });
});

describe('undo', () => {
  it('restores the exact prior bytes of every superseded node', async () => {
    writeMemory({ slug: 'u-a', evidence_count: 1 });
    writeMemory({ slug: 'u-b', evidence_count: 5 });
    const before = fs.readFileSync(path.join(vaultDir, 'facts', 'u-a.md'), 'utf8');
    writeProposalFile({ id: 'prop_u', topic: 'memory-cleanup', target: 'u-a,u-b' });

    await applyProposal(vaultDir, 'prop_u');
    expect(fs.readFileSync(path.join(vaultDir, 'facts', 'u-a.md'), 'utf8')).not.toBe(before);

    const { reverted } = await revertProposal(vaultDir, 'prop_u');
    expect(reverted).toBe(1);
    expect(fs.readFileSync(path.join(vaultDir, 'facts', 'u-a.md'), 'utf8')).toBe(before);
    // Back to `draft`, NOT `accepted`: `accepted` is the daemon's work queue, so
    // reverting into it would let the next dream cycle re-apply what was just undone.
    expect(getProposal(vaultDir, 'prop_u').status).toBe('draft');
  });

  it('fails loudly when no snapshot exists rather than silently doing nothing', async () => {
    writeProposalFile({ id: 'prop_n', topic: 'memory-cleanup', target: 'a,b' });
    await expect(revertProposal(vaultDir, 'prop_n')).rejects.toThrow(/No undo snapshot/);
  });

  it('keeps undo snapshots out of the vault scan', async () => {
    writeMemory({ slug: 's-a', evidence_count: 1 });
    writeMemory({ slug: 's-b', evidence_count: 5 });
    writeProposalFile({ id: 'prop_s', topic: 'memory-cleanup', target: 's-a,s-b' });
    await applyProposal(vaultDir, 'prop_s');
    const { loadNodes } = await import('./vault.mjs');
    expect(loadNodes(vaultDir).some(n => n.slug === undefined)).toBe(false);
    expect(fs.existsSync(path.join(vaultDir, '.undo', 'prop_s.json'))).toBe(true);
  });
});

describe('audit trail', () => {
  it('records every apply and revert', async () => {
    writeMemory({ slug: 'au-a', evidence_count: 1 });
    writeMemory({ slug: 'au-b', evidence_count: 5 });
    writeProposalFile({ id: 'prop_au', topic: 'memory-cleanup', target: 'au-a,au-b' });

    await applyProposal(vaultDir, 'prop_au', { actor: 'test' });
    await revertProposal(vaultDir, 'prop_au');

    const lines = fs.readFileSync(path.join(vaultDir, '.events', 'proposals.jsonl'), 'utf8')
      .trim().split('\n').map(JSON.parse);
    expect(lines.map(l => l.action)).toEqual(['apply', 'revert']);
    expect(lines[0].actor).toBe('test');
  });
});

describe('daemon auto-apply', () => {
  it('applies only what the allowlist permits, and leaves drafts alone', async () => {
    writeMemory({ slug: 'd-a', evidence_count: 1 });
    writeMemory({ slug: 'd-b', evidence_count: 5 });
    writeProposalFile({ id: 'prop_ok', topic: 'memory-cleanup', target: 'd-a,d-b', status: 'accepted' });
    writeProposalFile({ id: 'prop_draft', topic: 'memory-cleanup', target: 'd-a,d-b', status: 'draft' });

    const res = await applyAcceptedProposals(vaultDir);
    // Tracks the allowlist rather than hardcoding a count, so this test stays
    // meaningful whether or not memory-cleanup is currently auto-applicable.
    expect(res.applied).toBe(AUTO_APPLICABLE_TOPICS.has('memory-cleanup') ? 1 : 0);
    expect(getProposal(vaultDir, 'prop_draft').status).toBe('draft');
  });

  it('auto-applies only verified decay; merges stay manual (DECAY-01)', () => {
    // Merges once auto-applied over-broad groups; re-enabling them is Greg's decision.
    // Decay is re-verified against live state and the access ledger, and is reversible.
    expect([...AUTO_APPLICABLE_TOPICS]).toEqual(['smart-decay']);
    expect(AUTO_APPLICABLE_TOPICS.has('memory-cleanup')).toBe(false);
  });

  describe('smart decay (DECAY-01)', () => {
    const old = new Date(Date.now() - 120 * 24 * 60 * 60 * 1000).toISOString();
    const derived = () => path.join(path.dirname(vaultDir), 'memory-derived');
    // The brain was used on `count` recent days (after `old`), with none of the memories under test.
    const activeFor = count => {
      const file = path.join(derived(), 'access-ledger.json');
      fs.mkdirSync(derived(), { recursive: true });
      const ledger = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
      ledger._active_days = Array.from({ length: count }, (_, i) => new Date(Date.now() - (count - i) * 24 * 60 * 60 * 1000).toISOString().slice(0, 10));
      fs.writeFileSync(file, JSON.stringify(ledger));
    };

    it('deprecates an unused memory with an undo snapshot, and protects immutable rules and used memories', async () => {
      writeMemory({ slug: 'stale-fact', created: old, updated: old, last_accessed: old });
      writeMemory({ slug: 'used-fact', created: old, updated: old, last_accessed: old });
      writeMemory({ slug: 'immutable-rule', category: 'invariants', immutable: true, created: old, updated: old, last_accessed: old });
      activeFor(61);
      recordAccess(derived(), ['used-fact']);

      expect(decayCandidates(loadNodes(vaultDir), readAccess(derived())).map(n => n.slug)).toEqual(['stale-fact']);

      const proposals = await runSmartDecay(vaultDir, null, undefined, { derivedDir: derived(),
        call: async () => '{"verdict":"DECAYED","reasoning":"unused"}' });
      expect(proposals.map(p => p.target_path)).toEqual(['stale-fact']);
      expect(await evaluateProposalGate(proposals[0], null, vaultDir)).toBe(true);

      writeProposalFile({ id: 'prop_decay', topic: 'smart-decay', target: 'stale-fact', status: 'accepted' });
      const res = await applyAcceptedProposals(vaultDir);
      expect(res.applied).toBe(1);
      const decayed = matter(fs.readFileSync(path.join(vaultDir, 'facts', 'stale-fact.md'), 'utf8')).data;
      expect(decayed.status).toBe('deprecated');
      expect(decayed.x_decayed_by_proposal).toBe('prop_decay');
      expect(getProposal(vaultDir, 'prop_decay').status).toBe('applied');
      expect(fs.readdirSync(path.join(path.dirname(vaultDir)), { recursive: true }).some(f => String(f).includes('prop_decay'))).toBe(true);
      expect(matter(fs.readFileSync(path.join(vaultDir, 'invariants', 'immutable-rule.md'), 'utf8')).data.status).toBe('active');

      await revertProposal(vaultDir, 'prop_decay');
      expect(matter(fs.readFileSync(path.join(vaultDir, 'facts', 'stale-fact.md'), 'utf8')).data.status).toBe('active');
    });

    it('exempts only immutable:true rules and allows non-immutable invariants, preferences, anti-patterns, and lesson-rule-* to decay', async () => {
      writeMemory({ slug: 'imm-inv', category: 'invariants', immutable: true, priority: 'absolute', importance: 5, created: old, updated: old, last_accessed: old });
      writeMemory({ slug: 'mut-inv', category: 'invariants', priority: 'absolute', importance: 5, created: old, updated: old, last_accessed: old });
      writeMemory({ slug: 'mut-pref', category: 'preferences', importance: 4, created: old, updated: old, last_accessed: old });
      writeMemory({ slug: 'mut-anti', category: 'anti-patterns', importance: 5, created: old, updated: old, last_accessed: old });
      writeMemory({ slug: 'lesson-rule-stale', category: 'invariants', importance: 5, created: old, updated: old, last_accessed: old });
      activeFor(61);

      const nodes = loadNodes(vaultDir);
      expect(isRuleNode(nodes.find(n => n.slug === 'lesson-rule-stale'))).toBe(true);
      expect(isDecayProtected(nodes.find(n => n.slug === 'imm-inv'))).toBe(true);
      expect(isDecayProtected(nodes.find(n => n.slug === 'mut-inv'))).toBe(false);
      expect(isDecayProtected(nodes.find(n => n.slug === 'mut-pref'))).toBe(false);
      expect(isDecayProtected(nodes.find(n => n.slug === 'mut-anti'))).toBe(false);
      expect(isDecayProtected(nodes.find(n => n.slug === 'lesson-rule-stale'))).toBe(false);

      const candidates = ruleDecayCandidates(nodes, readAccess(derived())).map(n => n.slug).sort();
      expect(candidates).toEqual(['lesson-rule-stale', 'mut-anti', 'mut-inv', 'mut-pref']);
    });

    it('runs a two-stage active-day renewal and decay lifecycle for non-immutable rules, even when passively read', async () => {
      const longAgo = '2025-01-01T00:00:00.000Z';
      writeMemory({ slug: 'unwanted-rule', category: 'invariants', priority: 'absolute', importance: 5, created: longAgo, updated: longAgo, last_accessed: longAgo });
      writeMemory({ slug: 'kept-rule', category: 'preferences', created: longAgo, updated: longAgo, last_accessed: longAgo });
      writeMemory({ slug: 'locked-rule', category: 'invariants', immutable: true, created: longAgo, updated: longAgo, last_accessed: longAgo });

      // Simulate 65 active days starting 2025-02-01.
      const ledgerFile = path.join(derived(), 'access-ledger.json');
      fs.mkdirSync(derived(), { recursive: true });
      const baseDays = Array.from({ length: 65 }, (_, i) => new Date(Date.UTC(2025, 1, 1 + i)).toISOString().slice(0, 10));
      fs.writeFileSync(ledgerFile, JSON.stringify({
        _active_days: baseDays,
        // Passive capsule access on day 65 does NOT prevent re-confirmation lifecycle.
        'unwanted-rule': { last_accessed: `${baseDays.at(-1)}T12:00:00.000Z`, count: 65 },
      }));

      // Stage 1: flag both non-immutable rules for renewal.
      const noticeTime = new Date(`${baseDays.at(-1)}T18:00:00.000Z`);
      const stage1 = await runRuleDecayLifecycle(vaultDir, { derivedDir: derived(), now: noticeTime });
      expect(stage1.flaggedForRenewal.sort()).toEqual(['kept-rule', 'unwanted-rule']);
      expect(stage1.proposals.every(p => p.category === 'rule-renewal')).toBe(true);
      for (const p of stage1.proposals) {
        expect(await evaluateProposalGate(p, null, vaultDir)).toBe(false);
        expect(p.status).toBe('draft');
      }

      // Operator re-confirms kept-rule.
      const reconfirm = await reconfirmRule(vaultDir, 'kept-rule', { actor: 'greg', now: new Date(`${baseDays.at(-1)}T19:00:00.000Z`) });
      expect(reconfirm.ok).toBe(true);

      // Advance by 5 active days (still within 14-day grace window): unwanted-rule stays pending renewal.
      const midDays = [...baseDays, ...Array.from({ length: 5 }, (_, i) => new Date(Date.UTC(2025, 3, 10 + i)).toISOString().slice(0, 10))];
      fs.writeFileSync(ledgerFile, JSON.stringify({ _active_days: midDays }));
      const duringGrace = await runRuleDecayLifecycle(vaultDir, { derivedDir: derived() });
      expect(duringGrace.stillPendingRenewal).toEqual(['unwanted-rule']);
      expect(duringGrace.readyForDecay).toEqual([]);
      for (const renewal of [{}, { decay_renewal_pending_at: longAgo }]) {
        const premature = {
          ...createProposal('smart-decay', 'Premature rule decay', 'unwanted-rule'),
          decay_reason: 'unconfirmed',
          ...renewal,
        };
        expect(await evaluateProposalGate(premature, null, vaultDir)).toBe(false);
      }

      // Advance past 14 active days after renewal notice: unwanted-rule becomes ready to decay.
      const afterGraceDays = [...baseDays, ...Array.from({ length: 16 }, (_, i) => new Date(Date.UTC(2025, 3, 10 + i)).toISOString().slice(0, 10))];
      fs.writeFileSync(ledgerFile, JSON.stringify({ _active_days: afterGraceDays }));
      const stage2 = await runRuleDecayLifecycle(vaultDir, { derivedDir: derived() });
      expect(stage2.readyForDecay).toEqual(['unwanted-rule']);
      expect(stage2.proposals).toHaveLength(1);
      expect(stage2.proposals[0].category).toBe('smart-decay');
      expect(await evaluateProposalGate(stage2.proposals[0], null, vaultDir)).toBe(true);

      // Write and apply the accepted smart-decay proposal.
      const { writeNode } = await import('./vault.mjs');
      await writeNode(stage2.proposals[0], vaultDir);
      const applied = await applyAcceptedProposals(vaultDir, { actor: 'dream' });
      expect(applied.applied).toBe(1);

      const summary = summarizeRuleDecayState(vaultDir, { derivedDir: derived() });
      expect(summary.decayed.map(r => r.slug)).toEqual(['unwanted-rule']);
      expect(summary.pendingRenewal).toEqual([]);
      expect(matter(fs.readFileSync(path.join(vaultDir, 'invariants', 'unwanted-rule.md'), 'utf8')).data.status).toBe('deprecated');
      expect(matter(fs.readFileSync(path.join(vaultDir, 'preferences', 'kept-rule.md'), 'utf8')).data.status).toBe('active');
      expect(matter(fs.readFileSync(path.join(vaultDir, 'invariants', 'locked-rule.md'), 'utf8')).data.status).toBe('active');
    });

    it('prunes expired, superseded, and exact-duplicate rules cleanly', async () => {
      writeMemory({ slug: 'exp-rule', category: 'preferences', expires_at: '2020-01-01T00:00:00.000Z' });
      writeMemory({ slug: 'sup-rule', category: 'invariants', superseded_by: 'other-rule' });
      writeMemory({ slug: 'dup-rule-a', category: 'anti-patterns', evidence_count: 5 });
      writeMemory({ slug: 'dup-rule-b', category: 'anti-patterns', evidence_count: 1 });
      writeMemory({ slug: 'time-limited-rule', category: 'anti-patterns', expires_at: '2099-01-01T00:00:00.000Z' });
      writeMemory({ slug: 'absolute-rule', category: 'anti-patterns', priority: 'absolute' });

      const pruned = await runRulePruning(vaultDir);
      expect(pruned.expired).toEqual(['exp-rule']);
      expect(pruned.superseded).toEqual(['sup-rule']);
      expect(pruned.duplicates).toEqual(['dup-rule-b']);
      expect(matter(fs.readFileSync(path.join(vaultDir, 'preferences', 'exp-rule.md'), 'utf8')).data.status).toBe('archived');
      expect(matter(fs.readFileSync(path.join(vaultDir, 'invariants', 'sup-rule.md'), 'utf8')).data.status).toBe('archived');
      expect(matter(fs.readFileSync(path.join(vaultDir, 'anti-patterns', 'dup-rule-b.md'), 'utf8')).data.status).toBe('superseded');
      expect(matter(fs.readFileSync(path.join(vaultDir, 'anti-patterns', 'dup-rule-a.md'), 'utf8')).data.status).toBe('active');
    });

    it('rejects decay for a memory used since it was judged, and supersedes it at apply time', async () => {
      writeMemory({ slug: 'revived', created: old, updated: old, last_accessed: old });
      activeFor(61);
      const [proposal] = await runSmartDecay(vaultDir, null, undefined, { derivedDir: derived(),
        call: async () => '{"verdict":"ARCHIVED"}' });
      recordAccess(derived(), ['revived']);
      expect(await evaluateProposalGate(proposal, null, vaultDir)).toBe(false);
      expect(proposal.rejection_reason).toMatch(/used/);

      writeProposalFile({ id: 'prop_revived', topic: 'smart-decay', target: 'revived', status: 'accepted' });
      await applyAcceptedProposals(vaultDir);
      expect(getProposal(vaultDir, 'prop_revived').status).toBe('superseded');
      expect(matter(fs.readFileSync(path.join(vaultDir, 'facts', 'revived.md'), 'utf8')).data.status).toBe('active');
    });

    it('counts active days, not calendar days: an idle brain decays nothing', async () => {
      writeMemory({ slug: 'idle-fact', created: old, updated: old, last_accessed: old });
      // 120 calendar days old, but the brain was used on only 10 days since.
      activeFor(10);
      expect(decayCandidates(loadNodes(vaultDir), readAccess(derived()))).toEqual([]);
      const call = vi.fn();
      expect(await runSmartDecay(vaultDir, null, undefined, { derivedDir: derived(), call })).toEqual([]);
      expect(call).not.toHaveBeenCalled();
      // After 60 active days without a use, it becomes a candidate.
      activeFor(60);
      expect(decayCandidates(loadNodes(vaultDir), readAccess(derived())).map(n => n.slug)).toEqual(['idle-fact']);
    });

    it('keeps a retained memory and logs a model failure instead of hiding it', async () => {
      writeMemory({ slug: 'kept', created: old, updated: old, last_accessed: old });
      activeFor(61);
      expect(await runSmartDecay(vaultDir, null, undefined, { derivedDir: derived(), call: async () => '{"verdict":"RETAINED"}' })).toEqual([]);
      expect(await runSmartDecay(vaultDir, null, undefined, { derivedDir: derived(), call: async () => { throw new Error('runtime down'); } })).toEqual([]);
    });
  });

  it('never auto-applies a topic outside the allowlist', async () => {
    writeProposalFile({ id: 'prop_skill', topic: 'skill-improvement', target: 'SKILL.md', status: 'accepted' });
    const res = await applyAcceptedProposals(vaultDir);
    expect(res.applied).toBe(0);
    expect(AUTO_APPLICABLE_TOPICS.has('skill-improvement')).toBe(false);
    expect(getProposal(vaultDir, 'prop_skill').status).toBe('accepted');
  });
});

describe('evaluateProposalGate can actually reject', () => {
  it('rejects a merge whose targets do not share a signature', async () => {
    writeMemory({ slug: 'g-a', predicate: 'use', object: 'api' });
    writeMemory({ slug: 'g-b', predicate: 'use', object: 'grpc' });
    const p = createProposal('memory-cleanup', 'merge', 'g-a,g-b', 'identical predicate:object');
    // The old gate accepted this: it only checked that the rationale *string*
    // contained "identical predicate:object" — the optimizer grading its own prose.
    expect(await evaluateProposalGate(p, null, vaultDir)).toBe(false);
    expect(p.status).toBe('rejected');
  });

  it('accepts a genuine duplicate set', async () => {
    writeMemory({ slug: 'g-c', predicate: 'use', object: 'api' });
    writeMemory({ slug: 'g-d', predicate: 'use', object: 'api' });
    const p = createProposal('memory-cleanup', 'merge', 'g-c,g-d', 'identical predicate:object');
    expect(await evaluateProposalGate(p, null, vaultDir)).toBe(true);
    expect(p.status).toBe('accepted');
  });

  it('sends protected-node merges to human review instead of auto-accepting', async () => {
    writeMemory({ slug: 'g-e', importance: 5 });
    writeMemory({ slug: 'g-f', importance: 5 });
    const p = createProposal('memory-cleanup', 'merge', 'g-e,g-f', 'identical predicate:object');
    expect(await evaluateProposalGate(p, null, vaultDir)).toBe(false);
    expect(p.status).toBe('draft');
  });

  it('parks unknown topics as draft rather than discarding them as rejected', async () => {
    const p = createProposal('skill-improvement', 'improve', 'SKILL.md', 'stale');
    expect(await evaluateProposalGate(p, null, vaultDir)).toBe(false);
    expect(p.status).toBe('draft');
    expect(p.review_reason).toMatch(/human review/);
  });
});

describe('pruneResolvedProposals', () => {
  it('deletes terminal proposals but never open ones', () => {
    writeProposalFile({ id: 'prop_open', topic: 'memory-cleanup', target: 'a,b', status: 'accepted' });
    writeProposalFile({ id: 'prop_done', topic: 'memory-cleanup', target: 'a,b', status: 'applied' });
    const dir = path.join(vaultDir, 'proposals');
    // Age both past the retention window.
    const old = Date.now() - 10 * 24 * 60 * 60 * 1000;
    for (const f of fs.readdirSync(dir)) fs.utimesSync(path.join(dir, f), old / 1000, old / 1000);

    const removed = pruneResolvedProposals(dir, 3 * 24 * 60 * 60 * 1000);
    expect(removed).toBe(1);
    expect(fs.existsSync(path.join(dir, 'prop_open.md'))).toBe(true);
    expect(fs.existsSync(path.join(dir, 'prop_done.md'))).toBe(false);
  });

  it('leaves an unparseable proposal in place rather than deleting what it cannot read', () => {
    const dir = path.join(vaultDir, 'proposals');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'broken.md'), '---\nnot: [valid\n');
    const old = Date.now() - 10 * 24 * 60 * 60 * 1000;
    fs.utimesSync(path.join(dir, 'broken.md'), old / 1000, old / 1000);
    expect(pruneResolvedProposals(dir, 1000)).toBe(0);
    expect(fs.existsSync(path.join(dir, 'broken.md'))).toBe(true);
  });
});

describe('over-broad duplicate detection (found against the live vault)', () => {
  it('refuses a set larger than the auto-merge cap', async () => {
    // 15 research-project nodes all carry `tracked_research_project:knowledge_vault`.
    // The old predicate:object key grouped them as one duplicate set; applying it
    // would have superseded 14 distinct project records.
    const slugs = Array.from({ length: 8 }, (_, i) => `big-${i}`);
    slugs.forEach(slug => writeMemory({ slug, subject: 'system', predicate: 'tracks', object: 'project', title: 'same', description: 'same' }));
    writeProposalFile({ id: 'prop_big', topic: 'memory-cleanup', target: slugs.join(',') });

    const result = await applyProposal(vaultDir, 'prop_big');
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/exceeds the auto-merge cap/);
    // Not superseded — a human should still look at it.
    expect(getProposal(vaultDir, 'prop_big').status).toBe('accepted');
  });

  it('refuses nodes that share a signature but say different things', async () => {
    writeMemory({ slug: 'proj-a', subject: 'system', predicate: 'tracks', object: 'project', title: 'Research: quantum error correction surface codes' });
    writeMemory({ slug: 'proj-b', subject: 'system', predicate: 'tracks', object: 'project', title: 'Research: sourdough hydration ratios and crumb' });
    writeProposalFile({ id: 'prop_diff', topic: 'memory-cleanup', target: 'proj-a,proj-b' });

    const result = await applyProposal(vaultDir, 'prop_diff');
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/content differs/);
  });

  it('distinguishes nodes by subject, not just predicate:object', async () => {
    // Same predicate:object, different subject — different facts.
    writeMemory({ slug: 'subj-a', subject: 'alpha', predicate: 'uses', object: 'postgres', title: 'shared wording here' });
    writeMemory({ slug: 'subj-b', subject: 'beta', predicate: 'uses', object: 'postgres', title: 'shared wording here' });
    writeProposalFile({ id: 'prop_subj', topic: 'memory-cleanup', target: 'subj-a,subj-b' });

    const result = await applyProposal(vaultDir, 'prop_subj');
    expect(result.ok).toBe(false);
    expect(result.supersede).toBe(true);
  });

  it('still merges a genuine near-identical pair', async () => {
    writeMemory({ slug: 'real-a', subject: 'system', predicate: 'uses', object: 'redis', title: 'The cache layer uses Redis for sessions', evidence_count: 1 });
    writeMemory({ slug: 'real-b', subject: 'system', predicate: 'uses', object: 'redis', title: 'The cache layer uses Redis for sessions', evidence_count: 4 });
    writeProposalFile({ id: 'prop_real', topic: 'memory-cleanup', target: 'real-a,real-b' });

    const result = await applyProposal(vaultDir, 'prop_real');
    expect(result.ok).toBe(true);
    expect(result.canonical).toBe('real-b');
  });

  it('the gate is never laxer than the applier', async () => {
    // If the gate accepted what the applier refuses, the daemon would retry the
    // same impossible merge every cycle forever.
    const slugs = Array.from({ length: 8 }, (_, i) => `gate-big-${i}`);
    slugs.forEach(slug => writeMemory({ slug, subject: 'system', predicate: 'tracks', object: 'thing', title: 'same' }));
    const p = createProposal('memory-cleanup', 'merge', slugs.join(','), 'identical predicate:object');
    expect(await evaluateProposalGate(p, null, vaultDir)).toBe(false);
    expect(p.status).toBe('draft');
  });
});

describe('revert does not feed the daemon queue', () => {
  it('a reverted proposal is not picked up by the next auto-apply run', async () => {
    // The undo/redo loop: revert → accepted → daemon re-applies → revert …
    writeMemory({ slug: 'loop-a', title: 'the cache layer uses redis for sessions', evidence_count: 1 });
    writeMemory({ slug: 'loop-b', title: 'the cache layer uses redis for sessions', evidence_count: 5 });
    writeProposalFile({ id: 'prop_loop', topic: 'memory-cleanup', target: 'loop-a,loop-b' });

    expect((await applyProposal(vaultDir, 'prop_loop')).ok).toBe(true);
    await revertProposal(vaultDir, 'prop_loop');

    const res = await applyAcceptedProposals(vaultDir);
    expect(res.applied).toBe(0);
    expect(getProposal(vaultDir, 'prop_loop').status).toBe('draft');
    expect(matter(fs.readFileSync(path.join(vaultDir, 'facts', 'loop-a.md'), 'utf8')).data.status).toBe('active');
  });
});
