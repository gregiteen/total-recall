// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SKILLS, markPrompt, skillHashes, lastSessionAck, lastCapsuleDelivery, sessionReadProjectDocs } from './preflight-receipt.mjs';
import { startCodexDelivery, beginCodexAcknowledgment, stageCodexAcknowledgment, continueCodexAcknowledgment, confirmCodexAcknowledgment, checkCodexReceipt } from './codex-preflight-delivery.mjs';
import { planInstructionDelivery } from './context-compiler.mjs';
import { currentRuleRevision } from './rule-source.mjs';

describe('native Codex acknowledged delivery', () => {
  let tmp, home, root, opts;
  const session = 'codex-fixture';
  beforeEach(() => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tr-native-ack-')));
    home = path.join(tmp, 'home');
    root = path.join(tmp, 'repo');
    fs.mkdirSync(home);
    for (const rel of SKILLS) {
      const file = path.join(root, rel);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, 'fixture skill');
    }
    opts = { home };
    expect(startCodexDelivery(session, 'startup', opts)).toBe(true);
  });
  afterEach(() => { vi.unstubAllEnvs(); fs.rmSync(tmp, { recursive: true, force: true }); });
  const begin = (toolUseId, continuation = false) => beginCodexAcknowledgment(session, toolUseId, { ...opts, continuation });
  const stage = (call, text = 'Current rule', sourceRevision) => {
    const skills = skillHashes(root, home).hashes;
    const receipt = { at: new Date().toISOString(), repo: root, task: 'test', ready: true, skills, rules_hash: 'abc', attention_hash: 'b'.repeat(64), ...(sourceRevision && { source_revision: sourceRevision }) };
    const delivery = planInstructionDelivery({ scope: root, instructions: [{ id: 'rule', revision: 'v1', text }], supporting: call.brief || '', projectBriefDelivered: Boolean(call.brief) }, { session, generation: call.generation });
    return stageCodexAcknowledgment({ session, ...call, result: { receipt, delivery, heldSkills: {} } }, opts);
  };
  const confirm = (toolUseId, toolResponse) => confirmCodexAcknowledgment({ session, toolUseId, toolResponse, cwd: root }, opts);
  const check = () => checkCodexReceipt(root, session, opts);
  it('credits a verified project brief only after delivery', () => {
    const block = stage({ ...begin('docs'), brief: '## Project: fixture/PLAN — ready' });
    expect(sessionReadProjectDocs(root, session, opts)).toBe(false);
    expect(confirm('docs', block)).toBe(true);
    expect(sessionReadProjectDocs(root, session, opts)).toBe(true);
    expect(sessionReadProjectDocs(tmp, session, opts)).toBe(false);
  });
  it('does not credit a project heading in rule text', () => {
    expect(confirm('fake', stage(begin('fake'), '## Project: fixture/PLAN — ready'))).toBe(true);
    expect(sessionReadProjectDocs(root, session, opts)).toBe(false);
  });
  it('grants standing only after the exact final verified result', () => {
    const call = begin('first');
    const block = stage(call);
    expect(check().ok).toBe(false);
    expect(lastCapsuleDelivery(root, session, opts)).toBeNull();
    expect(confirm('wrong', block)).toBe(false);
    expect(confirm('first', block.replace('Current rule', 'changed rule'))).toBe(false);
    expect(check().ok).toBe(false);
    expect(confirm('first', JSON.stringify({ capsule: block }))).toBe(true);
    expect(check().ok).toBe(true);
    expect(lastSessionAck(session, opts)).toMatchObject({ root });
    expect(lastCapsuleDelivery(root, session, opts).attention_hash).toBe('b'.repeat(64));
    expect(confirm('first', block)).toBe(false);
  });
  it('does not grant standing while a multipart result is incomplete', () => {
    const call = begin('first');
    const block = stage(call, 'á'.repeat(8000));
    expect(block).toContain('part 1 of 3');
    expect(confirm('first', block)).toBe(true);
    expect(check().ok).toBe(false);
    const next = begin('second', true);
    const second = continueCodexAcknowledgment({ session, ...next }, opts);
    expect(confirm('second', second)).toBe(true);
    expect(check().ok).toBe(false);
    const last = begin('third', true);
    const third = continueCodexAcknowledgment({ session, ...last }, opts);
    expect(confirm('third', third)).toBe(true);
    expect(check().ok).toBe(true);
  });
  it('rejects pending and completed native acknowledgments when rule sources change', () => {
    vi.stubEnv('AGENT_DIR', path.join(root, '.agent'));
    const rules = path.join(root, '.agent/skills/total-recall/rules');
    fs.mkdirSync(rules, { recursive: true });
    const file = path.join(rules, 'invariants.md');
    fs.writeFileSync(file, 'Original rule');
    const revision = currentRuleRevision(root);
    expect(revision).toMatch(/^[a-f0-9]{64}$/);
    const first = stage(begin('first'), 'Original rule', revision);
    fs.writeFileSync(file, 'New rule');
    expect(confirm('first', first)).toBe(false);
    const second = stage(begin('second'), 'New rule', currentRuleRevision(root));
    expect(confirm('second', second)).toBe(true);
    expect(check().ok).toBe(true);
    fs.writeFileSync(file, 'Later rule');
    expect(check().ok).toBe(false);
  });
  it.each(['prompt', 'compact', 'new attempt', 'skill change'])('rejects an outstanding result after %s', reason => {
    const call = begin('first');
    const block = stage(call);
    if (reason === 'prompt') markPrompt(session, { ...opts, now: Date.now() + 100 });
    if (reason === 'compact') startCodexDelivery(session, 'compact', opts);
    if (reason === 'new attempt') begin('second');
    if (reason === 'skill change') fs.writeFileSync(path.join(root, SKILLS[0]), 'changed');
    expect(confirm('first', block)).toBe(false);
    expect(check().ok).toBe(false);
  });
});
