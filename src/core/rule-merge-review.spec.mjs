import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { pendingRuleMergePairs, reviewRuleMergeBatch, ruleMergeReviewStatus } from './rule-merge-review.mjs';

it('asks included-plan reasoning to judge paraphrases and leaves source rules intact', async () => {
  const brain = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-rule-merge-'));
  try {
    const base = { category: 'invariants', status: 'active' };
    const one = { ...base, slug: 'one', title: 'Pin deployment version', body: 'Record the exact release version before deploying to production.' };
    const two = { ...base, slug: 'two', title: 'Track deployed releases', body: 'Before a production deploy, save the identifier of the release you will activate.' };
    const three = { ...base, slug: 'three', title: 'Separate credentials', body: 'Each application uses its own credentials.' };
    const original = structuredClone([one, two, three]);
    const merged = 'Save the exact release version before deploying to production.';
    const reason = vi.fn(async input => JSON.stringify({ pairs: JSON.parse(input).map(pair => ({ id: pair.id, merged })) }));
    const vector = node => ({ model: 'fixture', embedding: node === three ? [0, 1] : [1, 0] });
    expect(pendingRuleMergePairs(brain, [one, two, three], { vector })).toEqual([
      { rules: [{ id: 'project:one', title: one.title }, { id: 'project:two', title: two.title }] }]);
    expect(reason).not.toHaveBeenCalled();
    expect(await reviewRuleMergeBatch(brain, [one, two, three], { vector, reason })).toEqual({ total: 1, reviewed: 1 });
    expect(pendingRuleMergePairs(brain, [one, two, three], { vector })).toEqual([]);
    expect(ruleMergeReviewStatus(brain, [one, two, three])).toMatchObject({ reviewed_pairs: 1,
      proposals: [{ rules: [{ id: 'project:one' }, { id: 'project:two' }], suggested_wording: merged }] });
    await reviewRuleMergeBatch(brain, [one, two, three], { vector, reason });
    expect(reason).toHaveBeenCalledOnce();
    expect(ruleMergeReviewStatus(brain, [one, { ...two, body: 'Edit the operative meaning.' }, three]).proposals).toEqual([]);
    expect([one, two, three]).toEqual(original);
  } finally { fs.rmSync(brain, { recursive: true, force: true }); }
});
