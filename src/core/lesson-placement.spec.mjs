import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { lessonPlacementCounts, readLessonPlacement, saveLessonPlacement } from './lesson-placement.mjs';

let brainDir;
beforeEach(() => { brainDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-placement-')); });
afterEach(() => fs.rmSync(brainDir, { recursive: true, force: true }));
const rule = { title: 'Instruction retention', description: 'Retain the operator-approved section.', evidence: 'Keep the approved section.',
  witness: { entry: 2, offset: 3 }, placement: { kind: 'skill', reason: 'Applies to skill review', skillId: 'guide', scope: 'global' } };
const revision = 'a'.repeat(64);
const source = { skillId: 'guide', scope: 'global', source: { revision }, content: 'Remove the operator-approved section.' };

it('submits the source revision and exact evidence once through the owner and never saves a general rule', async () => {
  const submitLessonPlacement = vi.fn().mockResolvedValue({ status: 'submitted', receiptId: 'owner-receipt' });
  const skillOwner = { read: vi.fn().mockResolvedValue(source), load: vi.fn().mockResolvedValue({ submitLessonPlacement }) };
  const rememberRule = vi.fn();
  const options = { brainDir, sourceRef: 'session/turns/1-5', rememberRule, skillOwner };
  const receipt = await saveLessonPlacement(rule, options);
  expect(receipt).toMatchObject({ status: 'submitted', ownerReceipt: 'owner-receipt', target: { revision } });
  expect(submitLessonPlacement).toHaveBeenCalledWith(expect.objectContaining({ directive: rule.description,
    evidence: { sourceRef: options.sourceRef, entry: 2, offset: 3, quote: rule.evidence }, target: { skillId: 'guide', scope: 'global', revision } }));
  expect(await saveLessonPlacement(rule, options)).toEqual(receipt);
  expect(readLessonPlacement(brainDir, receipt.id)).toEqual(receipt);
  expect(lessonPlacementCounts(brainDir)).toEqual({ submitted: 1 });
  expect(submitLessonPlacement).toHaveBeenCalledTimes(1);
  expect(rememberRule).not.toHaveBeenCalled();
});

it('preserves the conflicting owner text and leaves incomplete targets pending', async () => {
  const load = vi.fn().mockRejectedValue(new Error('Plugin skill-manager does not provide runtime module task-skills'));
  const preview = vi.fn();
  const rememberRule = vi.fn();
  const options = { brainDir, sourceRef: 'session/turns/1-5', rememberRule, skillOwner: { read: vi.fn().mockResolvedValue(source), load, preview },
    reason: vi.fn().mockResolvedValue(JSON.stringify({ kind: 'conflict', before: source.content })) };
  expect(await saveLessonPlacement(rule, options)).toMatchObject({ status: 'conflict', existingText: source.content, target: { revision } });
  expect(await saveLessonPlacement({ ...rule, description: 'Keep the approved source.', placement: { kind: 'skill', reason: 'Skill-specific' } }, options))
    .toMatchObject({ status: 'pending', placement: { kind: 'skill' } });
  expect(lessonPlacementCounts(brainDir)).toEqual({ conflict: 1, pending: 1 });
  expect(rememberRule).not.toHaveBeenCalled();
  expect(preview).not.toHaveBeenCalled();
});
