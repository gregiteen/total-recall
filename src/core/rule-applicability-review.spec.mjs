import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { reviewRuleApplicabilityBatch, ruleApplicabilityStatus } from './rule-applicability-review.mjs';
import { ruleFingerprint } from './context-policy.mjs';

it('asks included-plan reasoning for each rule once and proposes actions without changing a rule', async () => {
  const brain = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-rule-applicability-'));
  try {
    const base = { category: 'invariants', status: 'active' };
    const release = { ...base, slug: 'release', title: 'Tag releases', body: 'Tag every release before publishing it.' };
    const answer = { ...base, slug: 'answer', title: 'Answer first', body: 'Answer the question before acting.', _layer: 'global' };
    const original = structuredClone([release, answer]);
    const verdicts = { 'project:release': ['publish', 'publish', 'deploy'], 'global:answer': ['read', 'universal'] };
    const reason = vi.fn(async input => JSON.stringify({ rules: JSON.parse(input).map(rule => ({ id: rule.id, actions: verdicts[rule.id] })) }));
    expect(ruleApplicabilityStatus(brain, [release, answer])).toEqual({ total: 2, reviewed: 0, rules: {} });
    expect(await reviewRuleApplicabilityBatch(brain, [release, answer], { reason })).toEqual({ total: 2, reviewed: 2 });
    expect(ruleApplicabilityStatus(brain, [release, answer])).toEqual({ total: 2, reviewed: 2, rules: {
      'project:release': { source_hash: ruleFingerprint(release), actions: ['publish', 'deploy'], title: 'Tag releases' },
      'global:answer': { source_hash: ruleFingerprint(answer), actions: ['universal'], title: 'Answer first' },
    } });
    await reviewRuleApplicabilityBatch(brain, [release, answer], { reason });
    expect(reason).toHaveBeenCalledOnce();

    const edited = { ...release, body: 'Tag every release after its gates pass.' };
    expect(ruleApplicabilityStatus(brain, [edited, answer]).rules['project:release']).toBeUndefined();
    reason.mockResolvedValueOnce(JSON.stringify({ rules: [{ id: 'project:release', actions: ['invented'] }] }));
    await expect(reviewRuleApplicabilityBatch(brain, [edited, answer], { reason })).rejects.toThrow('Invalid applicability verdict for project:release');
    reason.mockResolvedValueOnce(JSON.stringify({ rules: [] }));
    await expect(reviewRuleApplicabilityBatch(brain, [edited, answer], { reason })).rejects.toThrow('did not decide every rule');
    expect(ruleApplicabilityStatus(brain, [release, answer]).reviewed).toBe(2);
    expect([release, answer]).toEqual(original);
  } finally { fs.rmSync(brain, { recursive: true, force: true }); }
});
