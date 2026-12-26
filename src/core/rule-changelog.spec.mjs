import { describe, it, expect } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { classifyEnshrinementStage, parseSinceDuration, buildRuleChangelog } from './rule-changelog.mjs';
import { resolveContextProfile, CONTEXT_PROFILES, compileContext } from './context-compiler.mjs';
import { conciseSourceHash } from './context-policy.mjs';
import { writeNodeValidatedAsync } from './validated-write.mjs';
import { stageAgyAcknowledgment, deliverAgyPart } from './agy-preflight-delivery.mjs';
import { lastSessionAck, sessionReadProjectDocs } from './preflight-receipt.mjs';

describe('rule enshrinement changelog', () => {
  it('classifies every lifecycle stage', () => {
    expect(classifyEnshrinementStage({ status: 'draft' })).toBe('candidate');
    expect(classifyEnshrinementStage({ status: 'active', x_rule_revision_of: 'r' })).toBe('candidate');
    expect(classifyEnshrinementStage({ status: 'active', tags: ['context:universal'] })).toBe('universal');
    expect(classifyEnshrinementStage({ status: 'active', tags: ['context:shared', 'context:action:publish'] })).toBe('scoped');
    expect(classifyEnshrinementStage({ status: 'active', applies_when: { harnesses: ['agy'] } })).toBe('scoped');
    expect(classifyEnshrinementStage({ status: 'archived', x_written_into_skill: 'git' })).toBe('codified');
    expect(classifyEnshrinementStage({ status: 'archived', x_enforced_by_gate: 'cli-first' })).toBe('codified');
    expect(classifyEnshrinementStage({ status: 'archived', superseded_by: 'other' })).toBe('retired');
  });

  it('parses relative and ISO --since values and rejects invalid input', () => {
    const now = Date.parse('2026-12-26T00:00:00.000Z');
    expect(parseSinceDuration('24h', now)).toBe(now - 24 * 3_600_000);
    expect(parseSinceDuration('7d', now)).toBe(now - 7 * 86_400_000);
    expect(parseSinceDuration('2026-12-20T00:00:00.000Z', now)).toBe(Date.parse('2026-12-20T00:00:00.000Z'));
    expect(() => parseSinceDuration('not-a-date', now)).toThrow();
  });

  it('aggregates cross-brain mutation events and token savings', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-changelog-'));
    try {
      const projVault = path.join(dir, 'proj', 'memory-vault');
      const globVault = path.join(dir, 'glob', 'memory-vault');
      const base = {
        slug: 'concise-rule',
        category: 'invariants',
        status: 'active',
        title: 'Concise rule',
        body: 'Always verify the full real command exit status and log before claiming anything succeeded.',
        tags: ['context:universal'],
      };
      const conciseNode = {
        ...base,
        x_context_concise: {
          verdict: 'verified',
          directive: 'Verify real exit status and logs.',
          source_hash: conciseSourceHash(base),
        },
      };
      await writeNodeValidatedAsync(conciseNode, projVault);
      await writeNodeValidatedAsync({
        slug: 'codified-rule',
        category: 'invariants',
        status: 'archived',
        title: 'Codified rule',
        body: 'Written directly into the git skill.',
        x_written_into_skill: 'git',
      }, globVault);

      fs.mkdirSync(path.join(projVault, '.events'), { recursive: true });
      fs.writeFileSync(path.join(projVault, '.events', '2026-12.jsonl'), [
        JSON.stringify({ event_type: 'ssss.mutation', action: 'create', subject: 'invariants/concise-rule.md', timestamp: '2026-12-26T01:00:00Z', before_hash: 'sha256:0000', after_hash: 'sha256:1111222233334444' }),
        JSON.stringify({ event_type: 'ssss.mutation', action: 'update', subject: 'decisions/context-policy.md', timestamp: '2026-12-26T02:00:00Z', before_hash: 'sha256:aaaa', after_hash: 'sha256:bbbbccccddddeeee' }),
      ].join('\n') + '\n');
      fs.mkdirSync(path.join(globVault, '.events'), { recursive: true });
      fs.writeFileSync(path.join(globVault, '.events', '2026-12.jsonl'),
        JSON.stringify({ event_type: 'ssss.mutation', action: 'update', subject: 'invariants/codified-rule.md', timestamp: '2026-12-26T03:00:00Z', before_hash: 'sha256:1111', after_hash: 'sha256:2222333344445555' }) + '\n');

      const report = buildRuleChangelog({
        brains: [
          { layer: 'project', brainDir: path.join(dir, 'proj') },
          { layer: 'global', brainDir: path.join(dir, 'glob') },
        ],
        limit: 10,
      });
      // 2 real SSSS mutation events from writeNodeValidatedAsync + 3 synthetic fixture events
      expect(report.total_events).toBe(5);
      const codifiedEvent = report.events.find(e => e.slug === 'codified-rule' && e.at === '2026-12-26T03:00:00Z');
      expect(codifiedEvent).toMatchObject({ slug: 'codified-rule', layer: 'global', stage: 'codified', rationale: 'written into skill:git' });
      expect(report.events.find(e => e.slug === 'context-policy')).toMatchObject({ layer: 'project', stage: 'scoped', rationale: 'workspace context-policy updated' });
      expect(report.summary.stage_counts.universal).toBe(1);
      expect(report.summary.stage_counts.codified).toBe(1);
      expect(report.summary.concise_verified_rules).toBe(1);
      expect(report.summary.concise_saved_tokens).toBeGreaterThan(0);
      expect(report.summary.codified_saved_tokens).toBeGreaterThan(0);

      const filtered = buildRuleChangelog({
        brains: [{ layer: 'global', brainDir: path.join(dir, 'glob') }],
        stageFilter: 'codified',
        sinceMs: Date.parse('2026-12-26T00:00:00Z'),
      });
      expect(filtered.events.some(e => e.slug === 'codified-rule')).toBe(true);
      expect(filtered.events.every(e => e.stage === 'codified')).toBe(true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('context compilation profiles', () => {
  it('supports full, delta, focused, mesh-worker, and audit profiles', () => {
    expect(CONTEXT_PROFILES).toEqual(['full', 'delta', 'focused', 'mesh-worker', 'audit']);
    expect(resolveContextProfile('focused').budget.total).toBe(3200);
    expect(resolveContextProfile('focused').knowledgeOptions.limit).toBe(1);
    expect(resolveContextProfile('mesh-worker').includeLocalAttention).toBe(false);
    expect(resolveContextProfile('audit').actions).toEqual(['read']);
    expect(resolveContextProfile('delta').includeInstructionDelivery).toBe(true);
    expect(() => resolveContextProfile('unknown')).toThrow();
  });

  it('produces compact delta reuse output when retained instruction delivery matches', async () => {
    const nodes = [{
      slug: 'core-rule',
      category: 'invariants',
      status: 'active',
      title: 'Core rule',
      body: 'Follow the core rule strictly.',
      tags: ['context:universal'],
    }];
    const first = await compileContext({
      query: 'first task',
      actions: ['read'],
      nodes,
      includeKnowledge: false,
      profile: 'delta',
      deliverySession: 'sess-1',
      deliveryGeneration: 'gen-1',
    });
    expect(first.stats.profile).toBe('delta');
    expect(first.deltaDelivery.mode).toBe('full');

    const second = await compileContext({
      query: 'second task',
      actions: ['read'],
      nodes,
      includeKnowledge: false,
      profile: 'delta',
      deliverySession: 'sess-1',
      deliveryGeneration: 'gen-1',
      retainedDelivery: first.deltaDelivery.receipt,
    });
    expect(second.deltaDelivery.mode).toBe('reuse');
    expect(second.deltaDelivery.retained_count).toBe(1);
    expect(second.deltaDelivery.delta_count).toBe(0);
    expect(second.deltaDelivery.text).toBe('');
  });
});

describe('Antigravity paged delivery standing parity', () => {
  it('records per-rule binding metadata and project docs stamp on final part delivery', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-agy-repo-'));
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-agy-home-'));
    try {
      for (const rel of ['.agent/skills/total-recall/SKILL.md', '.agent/skills/ssss/SKILL.md']) {
        fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
        fs.writeFileSync(path.join(root, rel), `# ${rel}\n`);
      }
      const session = 'agy-session-parity-1';
      const body = 'line\n'.repeat(400);
      const receipt = {
        at: new Date().toISOString(),
        repo: root,
        task: 'parity test',
        actions: 'read,edit,test',
        ready: true,
        rules_hash: 'deadbeef12345678',
        rules: { 'global:core-rule': 'abc123' },
        rule_generations: { 'global:core-rule': ['1', '2', '3'] },
        skills: {},
      };
      // Populate matching skill hashes
      for (const rel of ['.agent/skills/total-recall/SKILL.md', '.agent/skills/ssss/SKILL.md']) {
        receipt.skills[rel] = crypto.createHash('sha256').update(fs.readFileSync(path.join(root, rel))).digest('hex');
      }
      const staged = stageAgyAcknowledgment({ root, session, body, result: { receipt }, home, maxChunkBytes: 500 });
      expect(staged.ok).toBe(true);
      let finalResult = null;
      for (let part = 2; part <= staged.totalParts; part += 1) {
        finalResult = deliverAgyPart({ root, session, requestedPart: part, home });
        expect(finalResult.ok).toBe(true);
      }
      expect(finalResult.complete).toBe(true);
      const ack = lastSessionAck(session, { home });
      expect(ack.rules).toEqual({ 'global:core-rule': 'abc123' });
      expect(ack.rule_generations).toEqual({ 'global:core-rule': ['1', '2', '3'] });
      expect(ack.task).toBe('parity test');
      expect(ack.actions).toBe('read,edit,test');
      expect(sessionReadProjectDocs(root, session, { home })).toBe(true);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});
