import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { lessonOperatorQuestions, lessonPlacementCounts, readLessonPlacement, saveLessonPlacement,
  settleLessonPlacement } from './lesson-placement.mjs';
import { loadNodes } from './vault.mjs';
import { writeNodeValidatedAsync } from './validated-write.mjs';

let brainDir;
beforeEach(() => { brainDir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tr-placement-')), 'skills', 'total-recall'); });
afterEach(() => fs.rmSync(path.resolve(brainDir, '../..'), { recursive: true, force: true }));
const evidence = { sourceRef: 'session/turns/1-5', entry: 2, messages: [{ turn: 2, message: 1, role: 'user' }] };
const rule = { title: 'Instruction retention', description: 'Retain the operator-approved section.', provenance: { evidence },
  placement: { kind: 'skill', reason: 'Applies to skill review', skillId: 'guide', scope: 'global' } };
const revision = 'a'.repeat(64);
const source = { skillId: 'guide', scope: 'global', source: { revision }, content: 'Remove the operator-approved section.' };

it('submits the source revision and reconstructed evidence once through the skill owner', async () => {
  const submitLessonPlacement = vi.fn().mockResolvedValue({ status: 'submitted', receiptId: 'owner-receipt' });
  const skillOwner = { read: vi.fn().mockResolvedValue(source), load: vi.fn().mockResolvedValue({ submitLessonPlacement }) };
  const rememberRule = vi.fn();
  const options = { brainDir, sharedBrain: brainDir, rememberRule, skillOwner,
    contradictionOptions: { reason: async () => '{"contradicts":[]}' } };
  const receipt = await saveLessonPlacement(rule, options);
  expect(receipt).toMatchObject({ status: 'submitted', ownerReceipt: 'owner-receipt', target: { revision } });
  expect(submitLessonPlacement).toHaveBeenCalledWith(expect.objectContaining({ directive: rule.description,
    evidence, target: { skillId: 'guide', scope: 'global', revision } }));
  expect(await saveLessonPlacement(rule, options)).toEqual(receipt);
  expect(readLessonPlacement(brainDir, receipt.id)).toEqual(receipt);
  expect(lessonPlacementCounts(brainDir)).toEqual({ submitted: 1 });
  expect(submitLessonPlacement).toHaveBeenCalledTimes(1);
  expect(rememberRule).not.toHaveBeenCalled();
});

it('returns the original final receipt when a legacy quote-backed placement is replayed', async () => {
  const saved = { id: 'b'.repeat(64), status: 'submitted', evidence: { sourceRef: evidence.sourceRef,
    entry: 2, offset: 3, quote: 'Keep the approved section.' }, directive: rule.description, placement: rule.placement };
  const dir = path.join(brainDir, 'memory-inbox', 'lesson-placements');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${saved.id}.json`), JSON.stringify(saved));
  const load = vi.fn();
  expect(await saveLessonPlacement(rule, { brainDir, sharedBrain: brainDir, skillOwner: { load } })).toEqual(saved);
  expect(readLessonPlacement(brainDir, saved.id)).toEqual(saved);
  expect(lessonPlacementCounts(brainDir)).toEqual({ submitted: 1 });
  expect(load).not.toHaveBeenCalled();
});

it('saves a validated skill preview with quote-free provenance and fails on malformed provider output', async () => {
  const revisionAfter = 'c'.repeat(64);
  const preview = vi.fn(async () => ({ status: 'preview', previousRevision: revision, proposedRevision: revisionAfter }));
  const skillOwner = { read: async () => source, load: async () => ({}), preview };
  const reason = vi.fn(async prompt => {
    expect(JSON.parse(prompt).evidence).toEqual(evidence);
    return JSON.stringify({ kind: 'new', before: source.content, after: rule.description });
  });
  const options = { brainDir, sharedBrain: brainDir, skillOwner, reason,
    contradictionOptions: { reason: async () => '{"contradicts":[]}' } };
  const receipt = await saveLessonPlacement(rule, options);
  expect(readLessonPlacement(brainDir, receipt.id)).toMatchObject({ status: 'pending', proposedRevision: revisionAfter, evidence });
  expect(preview).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ revision }),
    expect.objectContaining({ provenance: `session://${evidence.sourceRef}`, after: rule.description }));
  reason.mockResolvedValueOnce('broken provider response');
  await expect(saveLessonPlacement({ ...rule, description: 'Another directive.' }, options)).rejects.toThrow(SyntaxError);
  expect(preview).toHaveBeenCalledTimes(1);
});

it('saves a conflicting skill rule as a draft, asks once, and leaves incomplete targets pending', async () => {
  const load = vi.fn().mockRejectedValue(new Error('Plugin skill-manager does not provide runtime module task-skills'));
  const preview = vi.fn();
  const judge = vi.fn(async payload => {
    const { candidate, skillText } = JSON.parse(payload);
    return JSON.stringify({ contradicts: [{ slug: skillText[0].slug, quote_new: candidate.text, quote_old: source.content }] });
  });
  const options = { brainDir, sharedBrain: brainDir, skillOwner: { read: vi.fn().mockResolvedValue(source), load, preview },
    contradictionOptions: { reason: judge } };
  const draft = await saveLessonPlacement(rule, options);
  expect(draft).toMatchObject({ status: 'draft', detail: expect.stringContaining(source.content), target: { revision } });
  expect(await saveLessonPlacement(rule, options)).toEqual(draft);
  expect(loadNodes(path.join(brainDir, 'memory-vault'))).toMatchObject([
    { slug: draft.target.slug, status: 'draft', routes_to_skills: ['guide'], x_contradicts: ['skill:guide:global'] },
  ]);
  expect(lessonOperatorQuestions(brainDir)).toEqual([{ placementId: draft.id, slug: draft.target.slug, question: draft.operatorQuestion }]);
  expect(await saveLessonPlacement({ ...rule, description: 'Keep the approved source.', placement: { kind: 'skill', reason: 'Skill-specific' } }, options))
    .toMatchObject({ status: 'pending', placement: { kind: 'skill' } });
  expect(lessonPlacementCounts(brainDir)).toEqual({ draft: 1, pending: 1 });
  expect(judge).toHaveBeenCalledTimes(1);
  expect(load).not.toHaveBeenCalled();
  expect(preview).not.toHaveBeenCalled();
});

it('keeps active rules in force when general lessons contradict them or have no model', async () => {
  const vault = path.join(brainDir, 'memory-vault');
  const old = 'Delete the operator-approved section.';
  expect((await writeNodeValidatedAsync({ slug: 'older', category: 'invariants', status: 'active', body: old }, vault)).success).toBe(true);
  const general = { ...rule, placement: { kind: 'general', reason: 'Applies to reviews' } };
  const reason = vi.fn(async payload => {
    const { candidate, neighbours } = JSON.parse(payload);
    return JSON.stringify({ contradicts: [{ slug: neighbours[0].slug, quote_new: candidate.text, quote_old: old }] });
  });
  const options = { brainDir, sharedBrain: brainDir, contradictionOptions: { reason } };
  const conflict = await saveLessonPlacement(general, options);
  expect(conflict).toMatchObject({ status: 'draft', operatorQuestion: expect.stringContaining('older') });
  expect(await saveLessonPlacement(general, options)).toEqual(conflict);
  const unavailable = await saveLessonPlacement({ ...general, description: 'Preserve the operator-approved section for five years.' }, {
    ...options, contradictionOptions: { reason: async () => { throw new Error('no model'); } },
  });
  expect(unavailable).toMatchObject({ status: 'draft', detail: expect.stringContaining('no model') });
  expect(lessonOperatorQuestions(brainDir)).toHaveLength(1);
  expect(loadNodes(vault).map(node => [node.status, node.x_contradicts])).toEqual(expect.arrayContaining([
    ['draft', ['older']], ['draft', []], ['active', undefined],
  ]));
});

function placeReceipt(receipt) {
  const dir = path.join(brainDir, 'memory-inbox', 'lesson-placements');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${receipt.id}.json`), JSON.stringify(receipt));
  return receipt;
}

const draftReceipt = (id, target) => placeReceipt({ id, status: 'draft', title: 'Operator question',
  directive: 'Keep the approved section.', placement: { kind: 'general', reason: 'Cross-cutting' },
  evidence: { sourceRef: 'session/turns/1-5', entry: 2 }, ...(target && { target }),
  operatorQuestion: 'Which instruction should apply: draft or the existing instruction?' });

it('rejects a draft with its reason and provenance, then never asks the operator again', async () => {
  const id = 'd'.repeat(64);
  const vault = path.join(brainDir, 'memory-vault');
  expect((await writeNodeValidatedAsync({ slug: 'draft-rule', category: 'invariants', status: 'draft', body: 'Draft.' }, vault)).success).toBe(true);
  draftReceipt(id, { brainDir, slug: 'draft-rule' });
  expect(lessonOperatorQuestions(brainDir)).toHaveLength(1);
  expect(() => settleLessonPlacement(brainDir, id, { decision: 'reject' })).toThrow(/reason and evidence/);
  const settled = settleLessonPlacement(brainDir, id, { decision: 'reject', reason: 'Already covered by never-use-github-actions.' });
  expect(settled).toMatchObject({ status: 'rejected', settled: { decision: 'reject',
    reason: 'Already covered by never-use-github-actions.', sourceRef: 'session/turns/1-5', decidedBy: 'operator' } });
  expect(readLessonPlacement(brainDir, id)).toEqual(settled);
  expect(lessonPlacementCounts(brainDir)).toEqual({ rejected: 1 });
  expect(lessonOperatorQuestions(brainDir)).toEqual([]);
  // The same decision is idempotent, and a different one cannot overwrite a settled receipt.
  expect(settleLessonPlacement(brainDir, id, { decision: 'reject', reason: 'Again.' })).toEqual(settled);
  expect(() => settleLessonPlacement(brainDir, id, { decision: 'apply' })).toThrow(/already settled as reject/);
});

it('records a supersede with its successor and keeps a settled receipt final on replay', async () => {
  const directive = 'Keep the approved section.';
  const sourceRef = 'session/turns/1-5';
  const id = createHash('sha256').update(JSON.stringify([sourceRef, directive])).digest('hex');
  draftReceipt(id);
  expect(() => settleLessonPlacement(brainDir, id, { decision: 'supersede' })).toThrow(/successor or its reason/);
  const settled = settleLessonPlacement(brainDir, id, { decision: 'supersede', supersededBy: 'invariants-ba849978' });
  expect(settled).toMatchObject({ status: 'superseded', settled: { decision: 'supersede', supersededBy: 'invariants-ba849978' } });
  expect(lessonPlacementCounts(brainDir)).toEqual({ superseded: 1 });
  const load = vi.fn();
  expect(await saveLessonPlacement({ title: 'Operator question', description: directive,
    provenance: { evidence: { sourceRef, entry: 2 } }, placement: { kind: 'general', reason: 'Cross-cutting' } },
  { brainDir, sharedBrain: brainDir, skillOwner: { load } })).toEqual(settled);
  expect(load).not.toHaveBeenCalled();
});

it('applies a general placement only once its rule is active, and a skill placement only with owner evidence', async () => {
  const generalId = 'e'.repeat(64);
  const vault = path.join(brainDir, 'memory-vault');
  placeReceipt({ id: generalId, status: 'conflict', directive: 'Keep the rule in force.',
    placement: { kind: 'general', reason: 'Cross-cutting' }, target: { brainDir, slug: 'live-rule' }, evidence: { sourceRef: 'session/turns/1-5' } });
  expect(() => settleLessonPlacement(brainDir, generalId, { decision: 'apply' })).toThrow(/not in the brain vault/);
  expect((await writeNodeValidatedAsync({ slug: 'live-rule', category: 'invariants', status: 'draft', body: 'Keep the rule in force.' }, vault)).success).toBe(true);
  expect(() => settleLessonPlacement(brainDir, generalId, { decision: 'apply' })).toThrow(/is draft, not active/);
  expect((await writeNodeValidatedAsync({ slug: 'live-rule', category: 'invariants', status: 'active', body: 'Keep the rule in force.' }, vault)).success).toBe(true);
  expect(settleLessonPlacement(brainDir, generalId, { decision: 'apply' })).toMatchObject({ status: 'applied',
    settled: { decision: 'apply', verification: { ruleStatus: 'active', targetSlug: 'live-rule' } } });

  const skillId = 'f'.repeat(64);
  placeReceipt({ id: skillId, status: 'submitted', directive: 'Rewrite the guide section.',
    placement: { kind: 'skill', reason: 'Guides the review', skillId: 'guide', scope: 'global' }, ownerReceipt: skillId,
    target: { skillId: 'guide', scope: 'global', revision }, evidence: { sourceRef: 'session/turns/1-5', entry: 2 } });
  expect(() => settleLessonPlacement(brainDir, skillId, { decision: 'apply' })).toThrow(/owner receipt/);
  expect(settleLessonPlacement(brainDir, skillId, { decision: 'apply',
    provenance: { ownerReceipt: skillId, appliedRevision: 'b'.repeat(64) } })).toMatchObject({ status: 'applied',
    settled: { decision: 'apply', provenance: { ownerReceipt: skillId, appliedRevision: 'b'.repeat(64) } } });
  expect(lessonPlacementCounts(brainDir)).toEqual({ applied: 2 });
  expect(() => settleLessonPlacement(brainDir, 'not-an-id', { decision: 'reject', reason: 'x' })).toThrow(/receipt ID/);
  expect(() => settleLessonPlacement(brainDir, 'a'.repeat(64), { decision: 'reject', reason: 'x' })).toThrow(/not found/);
});
