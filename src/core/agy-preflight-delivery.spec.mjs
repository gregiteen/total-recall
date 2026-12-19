// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SKILLS, checkReceipt, lastCapsuleDelivery, lastSessionAck, markPrompt, sessionHasStanding, skillHashes } from './preflight-receipt.mjs';
import { AGY_MAX_CHUNK_BYTES, clearAgyDelivery, deliverAgyPart, readAgyPending, splitAgyBody, stageAgyAcknowledgment } from './agy-preflight-delivery.mjs';
import { currentRuleRevision } from './rule-source.mjs';

describe('Antigravity fail-closed paged preflight delivery', () => {
  let tmp, home, root, opts;
  const session = 'agy-conv-fixture-01';

  beforeEach(() => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tr-agy-ack-')));
    home = path.join(tmp, 'home');
    root = path.join(tmp, 'repo');
    fs.mkdirSync(home);
    for (const rel of SKILLS) {
      const file = path.join(root, rel);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, `fixture skill ${rel}`);
    }
    opts = { home };
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const makeResult = (sourceRevision) => {
    const skills = skillHashes(root, home).hashes;
    return {
      ok: true,
      receipt: {
        at: new Date().toISOString(),
        repo: root,
        task: 'Verify paged delivery',
        actions: 'read,edit,test',
        ready: true,
        skills,
        rules_hash: 'deadbeef12345678',
        attention_hash: 'a'.repeat(64),
        ...(sourceRevision && { source_revision: sourceRevision }),
      },
      heldSkills: {},
    };
  };

  it('splits large multi-byte UTF-8 bodies into parts strictly under 10KB without corrupting characters', () => {
    const body = Array.from({ length: 400 }, (_, i) => `Rule ${i + 1}: café naïve résumé — preserve every byte safely.\n`).join('');
    expect(Buffer.byteLength(body, 'utf8')).toBeGreaterThan(15000);
    const chunks = splitAgyBody(body, AGY_MAX_CHUNK_BYTES);
    expect(chunks.length).toBeGreaterThanOrEqual(3);
    for (const chunk of chunks) {
      expect(Buffer.byteLength(chunk, 'utf8')).toBeLessThanOrEqual(AGY_MAX_CHUNK_BYTES);
      expect(chunk).not.toContain('\ufffd');
    }
    expect(chunks.join('')).toBe(body);
  });

  it('fits 15KB of plain text in two framed parts without crossing the transport limit', () => {
    const body = 'x'.repeat(15000);
    const staged = stageAgyAcknowledgment({ root, session, body, result: makeResult(), ...opts });
    expect(staged.totalParts).toBe(2);
    expect(Buffer.byteLength(staged.text)).toBeLessThan(9000);
  });

  it('withholds receipt and standing until all parts are read in order, and refuses skipping', () => {
    const body = Array.from({ length: 300 }, (_, i) => `Rule line ${i + 1}: ${'x'.repeat(55)}\n`).join('');
    const staged = stageAgyAcknowledgment({ root, session, body, result: makeResult(), ...opts });
    expect(staged.ok).toBe(true);
    expect(staged.part).toBe(1);
    expect(staged.totalParts).toBeGreaterThanOrEqual(3);
    expect(Buffer.byteLength(staged.text, 'utf8')).toBeLessThan(9000);
    expect(staged.text).toContain('total-recall tr-preflight --ack --part 2');

    // Fail-closed: no receipt and no session standing while parts are unread.
    expect(checkReceipt(root, opts).ok).toBe(false);
    expect(sessionHasStanding(root, session, opts)).toBe(false);
    expect(readAgyPending(session, opts)).toMatchObject({ nextPart: 2, totalParts: staged.totalParts });

    expect(lastCapsuleDelivery(root, session, opts)).toBeNull();

    // Skipping part 2 is refused.
    const skipped = deliverAgyPart({ root, session, requestedPart: 3, ...opts });
    expect(skipped.ok).toBe(false);
    expect(skipped.problems[0]).toContain('cannot skip to part 3');
    expect(skipped.problems[0]).toContain('--part 2');
    expect(sessionHasStanding(root, session, opts)).toBe(false);

    // Invalid part is refused.
    expect(deliverAgyPart({ root, session, requestedPart: 0, ...opts }).ok).toBe(false);
    expect(deliverAgyPart({ root, session, requestedPart: 99, ...opts }).ok).toBe(false);

    // Deliver all remaining parts sequentially.
    for (let part = 2; part <= staged.totalParts; part++) {
      const res = deliverAgyPart({ root, session, requestedPart: part, ...opts });
      expect(res.ok, res.problems?.join('; ')).toBe(true);
      expect(res.part).toBe(part);
      expect(Buffer.byteLength(res.text, 'utf8')).toBeLessThan(9000);
      if (part < staged.totalParts) {
        expect(res.complete).toBe(false);
        expect(checkReceipt(root, opts).ok).toBe(false);
        expect(sessionHasStanding(root, session, opts)).toBe(false);
      } else {
        expect(res.complete).toBe(true);
        expect(checkReceipt(root, opts).ok).toBe(true);
        expect(sessionHasStanding(root, session, opts)).toBe(true);
        expect(lastSessionAck(session, opts)).toMatchObject({ root });
        expect(lastCapsuleDelivery(root, session, opts).attention_hash).toBe('a'.repeat(64));
        expect(readAgyPending(session, opts)).toBeNull();
      }
    }

    // Re-running --part after completion fails cleanly.
    expect(deliverAgyPart({ root, session, requestedPart: 2, ...opts }).ok).toBe(false);
  });

  it('supports --continue as an alias for the next sequential part', () => {
    const body = 'A'.repeat(AGY_MAX_CHUNK_BYTES * 2 + 1);
    const staged = stageAgyAcknowledgment({ root, session, body, result: makeResult(), ...opts });
    expect(staged.totalParts).toBe(3);
    const p2 = deliverAgyPart({ root, session, continueNext: true, ...opts });
    expect(p2).toMatchObject({ ok: true, complete: false, part: 2, nextPart: 3 });
    const p3 = deliverAgyPart({ root, session, continueNext: true, ...opts });
    expect(p3).toMatchObject({ ok: true, complete: true, part: 3, nextPart: null });
    expect(sessionHasStanding(root, session, opts)).toBe(true);
  });

  it('budgets escaped JSON and preserves spaces, quotes and Unicode across boundaries', () => {
    const body = ' "🌈\t\\\n'.repeat(1700);
    const chunks = splitAgyBody(body, 6000, true);
    expect(chunks.join('')).toBe(body);
    for (const chunk of chunks) expect(Buffer.byteLength(JSON.stringify(chunk)) - 2).toBeLessThanOrEqual(6000);
  });

  it.each(['prompt', 'rule change', 'skill change'])('invalidates pending delivery on %s', reason => {
    vi.stubEnv('AGENT_DIR', path.join(root, '.agent'));
    const rules = path.join(root, '.agent/skills/total-recall/rules');
    fs.mkdirSync(rules, { recursive: true });
    const ruleFile = path.join(rules, 'invariants.md');
    fs.writeFileSync(ruleFile, 'Original rule');
    const revision = currentRuleRevision(root);

    const staged = stageAgyAcknowledgment({ root, session, body: 'B'.repeat(16000), result: makeResult(revision), ...opts });
    expect(staged.ok).toBe(true);

    if (reason === 'prompt') markPrompt(session, { ...opts, now: Date.now() + 500 });
    if (reason === 'rule change') fs.writeFileSync(ruleFile, 'Updated rule');
    if (reason === 'skill change') fs.writeFileSync(path.join(root, SKILLS[0]), 'changed skill');

    const res = deliverAgyPart({ root, session, requestedPart: 2, ...opts });
    expect(res.ok).toBe(false);
    expect(readAgyPending(session, opts)).toBeNull();
    expect(sessionHasStanding(root, session, opts)).toBe(false);
  });

  it('clears pending state explicitly via clearAgyDelivery', () => {
    stageAgyAcknowledgment({ root, session, body: 'C'.repeat(16000), result: makeResult(), ...opts });
    expect(readAgyPending(session, opts)).not.toBeNull();
    clearAgyDelivery(session, opts);
    expect(readAgyPending(session, opts)).toBeNull();
  });
});
