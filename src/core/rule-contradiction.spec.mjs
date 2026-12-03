import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { contradictionDraft, judgeContradiction, nearestRules, resolveContradiction, writeRuleReplacement } from './rule-contradiction.mjs';
import { writeNodeValidatedAsync } from './validated-write.mjs';
import { loadNodes } from './vault.mjs';
import fixtures from '../../fixtures/rule-contradictions/rrb10.json';

let dir, vaultDir, globalVaultDir;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rule-contradiction-'));
  vaultDir = path.join(dir, 'project', 'memory-vault');
  globalVaultDir = path.join(dir, 'shared', 'memory-vault');
});
afterEach(() => fs.rmSync(dir, { force: true, recursive: true }));

const rule = (slug, body, fields = {}) => ({ type: 'memory', category: 'invariants', slug, status: 'active', body, ...fields });
const save = async (node, vault) => expect((await writeNodeValidatedAsync(node, vault)).success).toBe(true);

it('ranks current local Markdown from both brains and excludes inactive and out-of-scope nodes', async () => {
  const text = 'Retain deployment logs during recovery.';
  const candidate = rule('candidate', text, { project: 'app' });
  for (const [slug, fields] of [
    ['candidate', {}], ['project-neighbour', {}], ['draft', { status: 'draft' }], ['fact', { category: 'facts' }],
    ['superseded', { superseded_by: 'successor' }], ['expired', { expires_at: '2020-01-01T00:00:00Z' }],
    ['unrelated-project', { project: 'other' }],
  ]) await save(rule(slug, 'Delete deployment logs during recovery.', fields), vaultDir);
  await save(rule('global-neighbour', 'Deployment logs stay for one month.'), globalVaultDir);
  const nearest = nearestRules(text, [{ vaultDir }, { vaultDir: globalVaultDir }], 1, { candidate, targetVaultDir: vaultDir, globalVaultDir });
  expect(nearest.map(row => [row.node.slug, row.vaultDir])).toEqual([
    ['project-neighbour', vaultDir], ['global-neighbour', globalVaultDir],
  ]);
});

it('refuses to activate when included-plan reasoning fails or returns invalid or ungrounded JSON', async () => {
  const candidate = rule('candidate', 'Retain deployment logs.');
  const old = rule('old', 'Delete deployment logs.');
  await save(old, globalVaultDir);
  const base = { vaultDir, globalVaultDir };
  const answers = [
    () => { throw new Error('no included plan'); },
    () => '',
    () => JSON.stringify({ verdict: 'allow' }),
    () => JSON.stringify({ contradicts: [{ slug: old.slug, quote_new: candidate.body, quote_old: 'fabricated text' }] }),
    () => JSON.stringify({ contradicts: [{ slug: 'invented-slug', quote_new: candidate.body, quote_old: old.body }] }),
  ];
  for (const reason of answers) {
    const decision = await resolveContradiction(candidate, { ...base, reason });
    expect(decision.action).toBe('draft');
    expect(contradictionDraft(candidate, decision)).toMatchObject({ status: 'draft', x_contradicts: [], x_rule_review: expect.stringContaining('unavailable') });
  }
  const reason = vi.fn().mockResolvedValue('{"contradicts":[]}');
  await expect(resolveContradiction(candidate, { ...base, reason })).resolves.toMatchObject({ action: 'active' });
  expect(reason).toHaveBeenCalledTimes(1);
  reason.mockClear();
  await expect(resolveContradiction(rule('fact', candidate.body, { category: 'facts' }), { ...base, reason })).resolves.toMatchObject({ action: 'active' });
  expect(reason).not.toHaveBeenCalled();
});

it('requires exact quotes and one verdict per source', async () => {
  const candidate = rule('candidate', 'Enable receipts.');
  const neighbours = [{ slug: 'old', text: 'Disable receipts.' }];
  const hit = { slug: 'old', quote_new: 'Enable receipts.', quote_old: 'Disable receipts.' };
  const reason = vi.fn().mockResolvedValueOnce('```json\n' + JSON.stringify({ contradicts: [hit] }) + '\n```')
    .mockResolvedValueOnce(JSON.stringify({ contradicts: [hit, hit] }));
  await expect(judgeContradiction({ candidate, neighbours, skillText: [] }, { reason })).resolves.toEqual({ contradicts: [hit] });
  await expect(judgeContradiction({ candidate, neighbours, skillText: [] }, { reason })).rejects.toThrow(/duplicate source/);
});

it('restores the old rule and keeps the successor a draft if activation fails', async () => {
  const old = rule('old', 'Delete archived service logs quarterly.');
  const replacement = rule('new', 'Retain archived service logs indefinitely.');
  await save(old, globalVaultDir);
  const reason = async () => JSON.stringify({ contradicts: [{ slug: old.slug, quote_new: replacement.body, quote_old: old.body }] });
  const decision = await resolveContradiction(replacement, { vaultDir, globalVaultDir, reason, supersedes: [old.slug] });
  expect(decision).toMatchObject({ action: 'active', archives: [{ slug: old.slug }] });
  const write = async (node, where, options) => {
    if (node.slug === replacement.slug && node.status === 'active' && !options.dryRun) {
      expect(loadNodes(globalVaultDir)[0]).toMatchObject({ status: 'archived', superseded_by: replacement.slug });
      return { success: false, error: { message: 'Activation failed' } };
    }
    return writeNodeValidatedAsync(node, where, options);
  };
  await expect(writeRuleReplacement(replacement, vaultDir, decision.archives, {}, write)).rejects.toThrow('Activation failed');
  expect(loadNodes(vaultDir)).toMatchObject([{ slug: replacement.slug, status: 'draft' }]);
  expect(loadNodes(globalVaultDir)).toMatchObject([{ slug: old.slug, status: 'active', body: old.body }]);
});

it.each(fixtures)('refuses R-RB10 contradiction $id ($slug)', async ({ slug, text, against, skill, existing }) => {
  const candidate = rule(slug, text, { routes_to_skills: skill ? [skill] : [] });
  if (against) await save(rule(against, existing), globalVaultDir);
  const expected = against || `skill:${skill}:global`;
  const readSkills = vi.fn(async () => [{ slug: expected, text: existing }]);
  const reason = vi.fn(async payload => {
    const { candidate: input, neighbours, skillText } = JSON.parse(payload);
    const source = [...neighbours, ...skillText].find(item => item.slug === expected);
    return JSON.stringify({ contradicts: source ? [{ slug: source.slug, quote_new: input.text, quote_old: source.text }] : [] });
  });
  const decision = await resolveContradiction(candidate, { vaultDir, globalVaultDir, readSkills, reason });
  expect(decision).toMatchObject({ action: 'block', conflicts: [{ slug: expected, text: existing }] });
  expect(reason).toHaveBeenCalledTimes(1);
  if (skill) {
    expect(readSkills).toHaveBeenCalledWith([skill], undefined);
    await expect(resolveContradiction(candidate, { vaultDir, globalVaultDir, readSkills, reason, supersedes: [expected] }))
      .resolves.toMatchObject({ action: 'block' });
  }
});
