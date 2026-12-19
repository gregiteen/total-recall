import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { CAPSULE_REFRESH_MS, SAME_TASK_MS, SKILLS, markSkillLoaded, readSkillRuleIndex, recordSkillRuleDelivery, skillRuleState, writeSkillRuleIndex, acknowledge, checkAgentReceipt, checkAnyReceipt, checkReceipt, consultPath, findRoot, forgetCapsuleDeliveries, lastArrivalMs, lastCapsuleDelivery, lastSessionAck, markArrival, markSessionAck, markSessionAckPending, completeSessionAcknowledgment, markPrompt, voidSessionAck, lastConsultMs, noteCaller, readReceipt, recordCapsuleDelivery, takeCaller, receiptPath, skillHashes, touchConsult, recordDecision, readDecisions, decisionsLogPath } from './preflight-receipt.mjs';

let root;
let home;
const write = (rel, body) => { const f = path.join(root, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, body); };
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-pf-root-'));
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-pf-home-'));
  for (const rel of SKILLS) write(rel, `skill ${rel}`);
});
afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); fs.rmSync(home, { recursive: true, force: true }); });

const ready = { ok: true, out: 'ready:true tokens:12 version:abc123def\nrules', err: '', code: 0 };
const run = (overrides = {}) => (args) => (args[0] === 'context' ? (overrides.context || ready) : (overrides.rules || { ok: true, out: 'ok', err: '', code: 0 }));

describe('findRoot', () => {
  it('finds the nearest ancestor with .agent, else the directory itself', () => {
    const deep = path.join(root, 'a', 'b'); fs.mkdirSync(deep, { recursive: true });
    expect(findRoot(deep)).toBe(fs.realpathSync(root));
    const bare = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-pf-bare-'));
    try { expect(findRoot(bare)).toBe(fs.realpathSync(bare)); } finally { fs.rmSync(bare, { recursive: true, force: true }); }
  });
  it('gives a symlinked path and its real path the same root, so they find the same receipt', () => {
    const link = path.join(os.tmpdir(), `tr-pf-link-${process.pid}`);
    fs.symlinkSync(root, link);
    try { expect(findRoot(link)).toBe(findRoot(root)); } finally { fs.unlinkSync(link); }
  });
  it('keeps home and an uninitialized Git worktree in separate receipt scopes', () => {
    const worktree = path.join(root, 'worktree');
    const deep = path.join(worktree, 'src');
    fs.mkdirSync(deep, { recursive: true });
    fs.writeFileSync(path.join(worktree, '.git'), 'gitdir: elsewhere');
    expect(findRoot(deep)).toBe(fs.realpathSync(worktree));
    expect(checkReceipt(findRoot(deep), { home }).problems).toContain(`missing mandatory skill: ${SKILLS[0]}`);
  });
  it('uses home for relocated shared skill files even below a workspace', () => {
    const shared = path.join(root, '.shared', 'skills');
    const homedir = vi.spyOn(os, 'homedir').mockReturnValue(home);
    try {
      fs.mkdirSync(shared, { recursive: true });
      fs.mkdirSync(path.join(home, '.agent'));
      fs.symlinkSync(shared, path.join(home, '.agent', 'skills'));
      expect(findRoot(shared)).toBe(fs.realpathSync(home));
    } finally { homedir.mockRestore(); }
  });
});

describe('checkReceipt', () => {
  it('reports each failure: missing skills, no receipt', () => {
    fs.rmSync(path.join(root, SKILLS[1]));
    expect(checkReceipt(root, { home })).toMatchObject({ ok: false, problems: [`missing mandatory skill: ${SKILLS[1]}`] });
    write(SKILLS[1], 'x');
    expect(checkReceipt(root, { home })).toMatchObject({ ok: false, problems: ['no preflight receipt for this repository'] });
  });
  it('accepts a fresh receipt written by acknowledge', () => {
    expect(acknowledge({ root, task: 'EN-02', run: run(), home }).ok).toBe(true);
    const result = checkReceipt(root, { home });
    expect(result.ok).toBe(true);
    expect(result.receipt.task).toBe('EN-02');
    expect(result.receipt.capsule_version).toBe('abc123def');
  });
  it('binds selected skill revisions and held-rule delivery without changing the same-task shortcut', () => {
    const paths = { global: 'shared-skill', repository: 'repo-skill' };
    for (const [scope, dir] of Object.entries(paths)) write(`${dir}/SKILL.md`, `Original ${scope} instructions`);
    write('repo-skill/core/SKILL.md', 'Installed shared projection');
    const digest = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
    const prepare = () => {
      const taskSkills = Object.entries(paths).map(([scope, dir]) => {
        const file = path.join(root, dir, 'SKILL.md');
        const revision = digest(JSON.stringify([{ path: 'SKILL.md', mode: fs.statSync(file).mode & 0o777, sha256: digest(fs.readFileSync(file)) }]));
        return { skillId: 'guide', scope, path: path.dirname(file), revision, ...(scope === 'repository' && { view: 'repository-layer' }) };
      });
      const bindings = { taskSkills, heldSkills: { guide: 'abcd' } };
      const marker = Buffer.from(JSON.stringify(bindings)).toString('base64url');
      return run({ context: { ...ready, out: `ready:true tokens:12 version:abc123def rules_hash:a1\nTASK-SKILL-RECEIPT: ${marker}\nrules\n` } });
    };
    const config = { root, task: 'edit guide', session: 'test', home };
    const first = acknowledge({ ...config, run: prepare() });
    expect(first.ok).toBe(true);
    expect(first.capsule).not.toContain('TASK-SKILL-RECEIPT');
    expect(skillRuleState(root, 'test', { home }).delivered.guide.hash).toBe('abcd');
    expect(acknowledge({ ...config, run: prepare() }).unchanged).toBeTruthy();
    expect(first.receipt.task_skills.map(({ scope }) => scope)).toEqual(['global', 'repository']);
    write('repo-skill/core/SKILL.md', 'Refreshed shared projection');
    expect(checkReceipt(root, { home }).ok).toBe(true);
    for (const [scope, dir] of Object.entries(paths)) {
      write(`${dir}/SKILL.md`, `Revised ${scope} instructions`);
      expect(checkReceipt(root, { home }).problems).toEqual([`Skill guide (${scope}) changed since the receipt; re-read and re-run --ack`]);
      expect(acknowledge({ ...config, run: prepare() }).unchanged).toBeNull();
      expect(checkReceipt(root, { home }).ok).toBe(true);
    }
  });
  it('rejects a stale receipt, a changed skill and a receipt that is not ready', () => {
    const now = Date.now();
    acknowledge({ root, run: run(), home, now });
    expect(checkReceipt(root, { home, now: now + 121 * 60000 }).problems).toContain('preflight receipt is stale; re-run --ack');
    expect(checkReceipt(root, { home, now: now + 119 * 60000 }).ok).toBe(true);
    write(SKILLS[0], 'edited skill');
    expect(checkReceipt(root, { home, now }).problems[0]).toContain('changed since the receipt');
    write(SKILLS[0], `skill ${SKILLS[0]}`);
    const file = receiptPath(root, home);
    fs.writeFileSync(file, JSON.stringify({ ...readReceipt(root, home), ready: false }));
    expect(checkReceipt(root, { home, now }).problems).toContain('receipt does not record ready:true');
  });
  it('honors an explicit maximum age over the receipt and the default', () => {
    const now = Date.now();
    acknowledge({ root, run: run(), home, now });
    expect(checkReceipt(root, { home, now: now + 5 * 60000, maxAgeMs: 4 * 60000 }).ok).toBe(false);
    expect(checkReceipt(root, { home, now: now + 40 * 60000, maxAgeMs: 60 * 60000 }).ok).toBe(true);
  });
  it('carries the window it was written with, so the hot path needs no configuration', () => {
    const now = Date.now();
    acknowledge({ root, run: run(), home, now, maxAgeMs: 5 * 60000 });
    expect(readReceipt(root, home).max_age_ms).toBe(300000);
    expect(checkReceipt(root, { home, now: now + 4 * 60000 }).ok).toBe(true);
    expect(checkReceipt(root, { home, now: now + 6 * 60000 }).ok).toBe(false);
    acknowledge({ root, run: run(), home, now });
    expect(readReceipt(root, home).max_age_ms).toBeUndefined();
    expect(checkReceipt(root, { home, now: now + 29 * 60000 }).ok).toBe(true);
  });
  it('still accepts a receipt in the format the original tr-preflight command wrote', () => {
    const { hashes } = skillHashes(root);
    const file = receiptPath(root, home); fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ at: new Date().toISOString(), repo: root, task: 't', actions: 'read', ready: true, skills: hashes, rules_verify: 'ok' }));
    expect(checkReceipt(root, { home }).ok).toBe(true);
    expect(file).toContain(crypto.createHash('sha256').update(root).digest('hex').slice(0, 16));
  });
});

describe('repo-owned SKILL.md enforcement', () => {
  it('discovers and hashes repo-owned SKILL.md files and rejects when one changes after ack', () => {
    const repoName = path.basename(root);
    const rootSkill = 'SKILL.md';
    const subSkill = 'skills/my-plugin/SKILL.md';
    const agentSkill = `.agent/skills/${repoName}/SKILL.md`;
    write(rootSkill, '# Root skill v1');
    write(subSkill, '# Sub skill v1');
    write('skills/my-plugin/nested/SKILL.md', '# Too deep to discover');
    write('skills/README.md', '# Not a skill directory');
    write(agentSkill, '# Repo agent skill v1');

    const { hashes, missing, files } = skillHashes(root, home);
    expect(missing).toEqual([]);
    expect(Object.keys(hashes)).toEqual([
      ...SKILLS,
      rootSkill,
      subSkill,
      agentSkill,
    ]);
    expect(hashes['skills/my-plugin/nested/SKILL.md']).toBeUndefined();
    expect(files).toContain(path.join(root, rootSkill));
    expect(files).toContain(path.join(root, subSkill));
    expect(files).toContain(path.join(root, agentSkill));

    const ack = acknowledge({ root, task: 'repo-skill-test', run: run(), home });
    expect(ack.ok).toBe(true);
    expect(ack.skillFiles).toEqual(files);
    expect(ack.receipt.skills).toEqual(hashes);
    expect(checkReceipt(root, { home }).ok).toBe(true);

    write(subSkill, '# Sub skill v2');
    const afterSubEdit = checkReceipt(root, { home });
    expect(afterSubEdit.ok).toBe(false);
    expect(afterSubEdit.problems).toContain(`${subSkill} changed since the receipt; re-read and re-run --ack`);

    write(subSkill, '# Sub skill v1');
    write(rootSkill, '# Root skill v2');
    const afterRootEdit = checkReceipt(root, { home });
    expect(afterRootEdit.ok).toBe(false);
    expect(afterRootEdit.problems).toContain(`${rootSkill} changed since the receipt; re-read and re-run --ack`);

    write(rootSkill, '# Root skill v1');
    write(agentSkill, '# Repo agent skill v2');
    const afterAgentEdit = checkReceipt(root, { home });
    expect(afterAgentEdit.ok).toBe(false);
    expect(afterAgentEdit.problems).toContain(`${agentSkill} changed since the receipt; re-read and re-run --ack`);
  });

  it('does not duplicate mandatory skills when the repository basename is total-recall or ssss', () => {
    for (const name of ['total-recall', 'ssss']) {
      const namedRoot = path.join(root, name);
      for (const rel of SKILLS) {
        const f = path.join(namedRoot, rel);
        fs.mkdirSync(path.dirname(f), { recursive: true });
        fs.writeFileSync(f, `mandatory ${rel}`);
      }
      const { hashes, files } = skillHashes(namedRoot, home);
      expect(Object.keys(hashes)).toEqual(SKILLS);
      expect(files).toEqual(SKILLS.map((rel) => path.join(namedRoot, rel)));
    }
  });
});

describe('acknowledge', () => {
  it('refuses without a successful ready capsule', () => {
    const r = acknowledge({ root, run: run({ context: { ok: false, out: 'ready:false reason:budget-overflow', err: '', code: 2 } }), home });
    expect(r.ok).toBe(false);
    expect(r.problems.join(' ')).toContain('context exit=2');
    expect(readReceipt(root, home)).toBeNull();
  });
  it('acknowledges through a stale curation, because the rule already falls back to its full text', () => {
    const rules = { ok: false, out: '✖ stale curation: global:some-rule (rule edited; full text in use)\n', err: '', code: 1 };
    const r = acknowledge({ root, run: run({ rules }), home });
    expect(r.ok).toBe(true);
    // R-RB6: nothing to act on, so no note.
    expect(r.notes ?? []).toEqual([]);
  });
  it('prints no note for the out-of-date summary line the current CLI writes (R-RB6)', () => {
    const rules = { ok: true, out: 'ℹ 9 short rule version(s) are out of date and ignored; the full rule is served. Drop them with: total-recall rules prune --apply\n✔ policy ok; every action capsule within 7000 tokens\n', err: '', code: 0 };
    const r = acknowledge({ root, run: run({ rules }), home });
    expect(r.ok).toBe(true);
    expect(r.notes ?? []).toEqual([]);
  });
  it('acknowledges a capsule that grows past its budget and carries the growth as a note (R-RB1)', () => {
    const rules = { ok: true, out: '⚠ capsule for edit,publish grows to 7050 tokens (budget 7000); context serves it with every rule, so shorten the largest rules (rules audit)\n✔ policy ok; every action capsule served (1 grow past 7000 tokens)\n', err: '', code: 0 };
    const r = acknowledge({ root, run: run({ rules }), home });
    expect(r.ok).toBe(true);
    expect(r.notes).toEqual(['capsule for edit,publish grows to 7050 tokens (budget 7000); context serves it with every rule, so shorten the largest rules (rules audit)']);
  });
  it('keeps the growth note and drops the stale-curation one', () => {
    const rules = { ok: false, out: '⚠ capsule for edit grows to 7100 tokens (budget 7000); context serves it\n✖ stale curation: global:some-rule (rule edited; full text in use)\n', err: '', code: 1 };
    const r = acknowledge({ root, run: run({ rules }), home });
    expect(r.ok).toBe(true);
    expect(r.notes).toEqual(['capsule for edit grows to 7100 tokens (budget 7000); context serves it']);
  });
  it('still refuses when a stale curation comes with a real rules problem', () => {
    const rules = { ok: false, out: '✖ stale curation: global:some-rule (rule edited; full text in use)\n✖ policy is malformed; curation is ignored\n', err: '', code: 1 };
    expect(acknowledge({ root, run: run({ rules }), home }).ok).toBe(false);
    const orphan = { ok: false, out: '✖ stale curation: global:some-rule (rule edited; full text in use)\n✖ orphan curation: gone (rule no longer exists)\n', err: '', code: 1 };
    expect(acknowledge({ root, run: run({ rules: orphan }), home }).ok).toBe(true);
  });
  it('refuses when rules do not verify and writes nothing', () => {
    const r = acknowledge({ root, run: run({ rules: { ok: false, out: 'rule too long', err: '', code: 1 } }), home });
    expect(r.ok).toBe(false);
    expect(r.problems[0]).toBe('total-recall rules verify failed');
    expect(readReceipt(root, home)).toBeNull();
  });
  it('refuses when a mandatory skill is missing', () => {
    fs.rmSync(path.join(root, SKILLS[0]));
    expect(acknowledge({ root, run: run(), home }).ok).toBe(false);
  });
  it('writes the receipt owner-only', () => {
    const r = acknowledge({ root, run: run(), home });
    expect(fs.statSync(r.file).mode & 0o777).toBe(0o600);
    expect(fs.statSync(path.dirname(r.file)).mode & 0o777).toBe(0o700);
  });
});

describe('consult stamp', () => {
  it('records and reads the last consult', () => {
    expect(lastConsultMs(root, { home })).toBe(0);
    touchConsult(root, { now: 1234567, home });
    expect(lastConsultMs(root, { home })).toBe(1234567);
    expect(consultPath(root, home)).toContain('consult-');
  });
});

describe('gate decisions log (ENFORCE-R5)', () => {
  it('appends and reads back real decisions per session without fabricated rates', () => {
    expect(readDecisions({ home })).toEqual([]);
    const d1 = recordDecision({ harness: 'claude', decision: 'allow', rule: 'shell:satisfying-command' }, { home, now: 1000000 });
    const d2 = recordDecision({ harness: 'claude', decision: 'deny', rule: 'receipt', reason: 'receipt missing' }, { home, now: 1000005 });

    const read = readDecisions({ home });
    expect(read).toHaveLength(2);
    expect(read[0]).toMatchObject({ at: new Date(1000000).toISOString(), harness: 'claude', decision: 'allow' });
    expect(read[1]).toMatchObject({ at: new Date(1000005).toISOString(), harness: 'claude', decision: 'deny', rule: 'receipt' });
    expect(decisionsLogPath(home)).toContain('decisions.jsonl');
  });
});

describe('bookkeeping writes never throw', () => {
  let home;
  let tmp;
  let saved;
  const state = () => path.join(home, '.agent', 'tr-preflight');
  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-book-home-'));
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-book-tmp-'));
    fs.mkdirSync(state(), { recursive: true });
    saved = process.env.TMPDIR;
    process.env.TMPDIR = tmp;
  });
  afterEach(() => {
    if (saved === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = saved;
    fs.chmodSync(state(), 0o700);
    fs.chmodSync(tmp, 0o700);
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('keeps stamps and decisions in the temp folder when the state folder refuses writes', () => {
    fs.chmodSync(state(), 0o500);
    touchConsult('/r', { home, now: 333 });
    expect(lastConsultMs('/r', { home })).toBe(333);
    expect(recordDecision({ harness: 'x', decision: 'allow' }, { home, now: 1000 })).toMatchObject({ harness: 'x' });
    expect(readDecisions({ home }).map((row) => row.harness)).toEqual(['x']);
  });
  it('reads decisions from both places, oldest first', () => {
    recordDecision({ harness: 'second' }, { home, now: 2000 });
    fs.chmodSync(state(), 0o500);
    fs.chmodSync(decisionsLogPath(home), 0o400);
    recordDecision({ harness: 'first' }, { home, now: 1000 });
    expect(readDecisions({ home }).map((row) => row.harness)).toEqual(['first', 'second']);
  });
  it('returns quietly with nowhere to write', () => {
    fs.chmodSync(state(), 0o500);
    fs.chmodSync(tmp, 0o500);
    expect(() => { touchConsult('/r', { home }); }).not.toThrow();
    expect(recordDecision({ harness: 'x' }, { home })).toBeNull();
    expect(lastConsultMs('/r', { home })).toBe(0);
  });
});

describe('acknowledge hands over the capsule', () => {
  const capsule = (hash = 'aaaa1111aaaa1111') => ({ ok: true, out: `ready:true tokens:12 version:abc123 rules_hash:${hash}\nPREFLIGHT: read this, then run the ack\nthe rules\n`, err: '', code: 0 });
  const ack = ({ hash, ...options } = {}) => acknowledge({ root, task: 'first task', home, session: 's1', run: run({ context: capsule(hash) }), ...options });

  it.each(['prompt', 'compaction', 'another acknowledgment'])('rejects prepared delivery superseded by %s', reason => {
    const start = Date.now(), caller = { session: 's1', at: start };
    markSessionAckPending(root, 's1', { home, now: start });
    const result = ack({ now: start, deferSessionDelivery: true });
    expect(result.ok).toBe(true);
    expect(lastCapsuleDelivery(root, 's1', { home })).toBeNull();
    if (reason === 'prompt') markPrompt('s1', { home, now: start + 1 });
    else if (reason === 'compaction') voidSessionAck('s1', 'compact', { home, now: start + 1 });
    else markSessionAckPending(root, 's1', { home, now: start + 1 });
    expect(completeSessionAcknowledgment(root, caller, result, { home, now: start + 2 })).toBe(false);
    expect(lastCapsuleDelivery(root, 's1', { home })).toBeNull();
  });
  it('returns the capsule without the notice that sends the reader to the command just run', () => {
    const result = ack();
    expect(result.capsule).toBe('ready:true tokens:12 version:abc123 rules_hash:aaaa1111aaaa1111\nthe rules');
    expect(result.unchanged).toBeNull();
    expect(result.receipt).toMatchObject({ capsule: 'printed', rules_hash: 'aaaa1111aaaa1111', capsule_version: 'abc123' });
  });
  it('skips it only when the same task is acknowledged again shortly after', () => {
    const start = Date.now();
    ack({ now: start });
    const again = ack({ task: '  First Task ', now: start + 5 * 60000 });
    expect(again.ok).toBe(true);
    expect(again.capsule).toBeNull();
    expect(again.unchanged.ageMs).toBe(5 * 60000);
    expect(again.receipt.capsule).toBe('unchanged');
    // The receipt is still renewed, or the gate would deny the next call.
    expect(checkReceipt(root, { home, now: start + 6 * 60000 }).ok).toBe(true);
  });
  it('prints the rules for a new task, with the same session and rules', () => {
    const start = Date.now();
    ack({ now: start });
    const next = ack({ task: 'a different task', now: start + 60000 });
    expect(next.capsule).toContain('the rules');
    expect(next.unchanged).toBeNull();
    expect(next.receipt.capsule).toBe('printed');
  });
  it('still returns it when the session cannot be named, every time', () => {
    expect(ack({ session: null }).capsule).toContain('the rules');
    expect(ack({ session: null }).capsule).toContain('the rules');
  });
  it('returns it to a session that has not received it, whoever acknowledged first', () => {
    ack();
    expect(ack({ session: 's2' }).capsule).toContain('the rules');
  });
  it('returns it when a rule changes', () => {
    ack();
    expect(ack({ hash: 'bbbb2222bbbb2222' }).capsule).toContain('the rules');
  });
  it('redelivers changed and cleared attention on the same task, without a rule change', () => {
    const start = Date.now();
    const withAttention = (revision, text, now) => ack({ now, run: run({ context: {
      ...capsule(), out: capsule().out.replace('\n', '\nTASK-SKILL-RECEIPT: ' +
        Buffer.from(JSON.stringify({taskSkills:[], heldSkills:{}, attentionHash:revision})).toString('base64url') + '\n') + text + '\n'
    }}) });
    ack({now:start}); // legacy delivery stamp without a revision
    const first = withAttention('a'.repeat(64),'Active alert',start+1000);
    expect(first.capsule).toContain('Active alert');
    expect(first.receipt.rules_hash).toBe('aaaa1111aaaa1111');
    expect(lastCapsuleDelivery(root,'s1',{home}).attention_hash).toBe('a'.repeat(64));
    expect(withAttention('a'.repeat(64),'Active alert',start+2000).capsule).toBeNull();
    expect(withAttention('b'.repeat(64),'Changed alert',start+3000).capsule).toContain('Changed alert');
    expect(withAttention('c'.repeat(64),'No active alerts',start+4000).capsule).toContain('No active alerts');
    expect(withAttention('c'.repeat(64),'No active alerts',start+5000).capsule).toBeNull();
    expect(withAttention('invalid','bad revision',start+6000).ok).toBe(false);
  });
  it('returns it when a mandatory skill changes', () => {
    ack();
    write(SKILLS[0], 'a rewritten skill');
    expect(ack().capsule).toContain('the rules');
  });
  it('returns it for the same task once the short window has passed, which a skipped print does not extend', () => {
    const start = Date.now();
    ack({ now: start });
    expect(SAME_TASK_MS).toBeLessThan(CAPSULE_REFRESH_MS);
    expect(ack({ now: start + SAME_TASK_MS - 1000 }).capsule).toBeNull();
    expect(ack({ now: start + SAME_TASK_MS }).capsule).toContain('the rules');
  });
  it('returns it once the session has forgotten it', () => {
    ack();
    forgetCapsuleDeliveries('s1', { home });
    expect(lastCapsuleDelivery(root, 's1', { home })).toBeNull();
    expect(ack().capsule).toContain('the rules');
  });
  it('never skips on a capsule that carries no rules hash', () => {
    recordCapsuleDelivery(root, 's1', { rulesHash: null, skills: skillHashes(root).hashes }, { home });
    expect(acknowledge({ root, home, session: 's1', run: run() }).capsule).toContain('rules');
  });
  it('counts a capsule the session received from context, so it is not printed twice', () => {
    recordCapsuleDelivery(root, 's1', { rulesHash: 'aaaa1111aaaa1111', skills: skillHashes(root).hashes, task: 'first task' }, { home });
    expect(ack().capsule).toBeNull();
  });
});

describe('acknowledge reports the capsule size once', () => {
  const big = (hash = 'aaaa1111aaaa1111') => ({ ok: true, out: `ready:true tokens:9000 budget:7000 rules:3 version:abc123 rules_hash:${hash}\nthe rules\n`, err: '', code: 0 });
  const perAction = { ok: true, out: '⚠ rules for read use 9000 tokens (target 7000); context serves every rule\n⚠ rules for edit use 9100 tokens (target 7000); context serves every rule\n⚠ something else\n', err: '', code: 0 };
  const ack = (options = {}) => acknowledge({ root, task: 't', home, run: run({ context: big(options.hash), rules: perAction }), ...options });

  it('gives one size note, for the acknowledged actions, and keeps other notes', () => {
    expect(ack().notes).toEqual(['something else', 'the capsule for read,edit,test uses 9000 tokens (target 7000); every applicable rule is still served']);
  });
  it('does not repeat the size note while the rules are the same', () => {
    ack();
    expect(ack().notes).toEqual(['something else']);
  });
  it('gives it again when the rules or the actions change', () => {
    ack();
    expect(ack({ hash: 'bbbb2222bbbb2222' }).notes).toHaveLength(2);
    expect(ack({ hash: 'bbbb2222bbbb2222', actions: 'read' }).notes[1]).toContain('the capsule for read uses');
  });
  it('gives none when the capsule is within its target', () => {
    const small = { ok: true, out: 'ready:true tokens:6000 budget:7000 version:abc rules_hash:aaaa1111aaaa1111\nrules', err: '', code: 0 };
    expect(acknowledge({ root, home, run: run({ context: small, rules: { ok: true, out: '⚠ rules for read use 9000 tokens (target 7000); context serves every rule\n', err: '', code: 0 } }) }).notes).toBeUndefined();
  });
});

describe('skill rules are tracked per session', () => {
  it('keeps the index of skills that hold rules, per brain', () => {
    expect(readSkillRuleIndex(root, { home })).toBeNull();
    writeSkillRuleIndex(root, { plugin: { count: 2, tokens: 40, hash: 'h1' } }, { home });
    expect(readSkillRuleIndex(root, { home })).toEqual({ plugin: { count: 2, tokens: 40, hash: 'h1' } });
  });
  it('records what a session was handed and which skills it loaded', () => {
    expect(skillRuleState(root, 's1', { home })).toEqual({ delivered: {}, loaded: {} });
    recordSkillRuleDelivery(root, 's1', { plugin: 'h1' }, { home, now: 10 });
    markSkillLoaded(root, 's1', 'security', { home, now: 20 });
    expect(skillRuleState(root, 's1', { home })).toEqual({ delivered: { plugin: { hash: 'h1', at: 10 } }, loaded: { security: 20 } });
    expect(skillRuleState(root, 's2', { home }).delivered).toEqual({});
    expect(skillRuleState(root, null, { home }).delivered).toEqual({});
  });
  it('forgets them when the session loses its context', () => {
    recordSkillRuleDelivery(root, 's1', { plugin: 'h1' }, { home });
    forgetCapsuleDeliveries('s1', { home });
    expect(skillRuleState(root, 's1', { home }).delivered).toEqual({});
  });
});

describe('the gate tells a capsule command who is running it', () => {
  const command = ['--task', 'ship it'];
  it('binds across presentation-only flags (--json, --part) so an ack variant still claims the note', () => {
    noteCaller(root, 's1', 'ack', ['--task', 'ship it', '--action', 'read', '--json'], { home });
    expect(takeCaller(root, 'ack', { args: ['--task', 'ship it', '--action', 'read'], home })).toBe('s1');
    noteCaller(root, 's2', 'ack', ['--task', 'ship it', '--json'], { home });
    expect(takeCaller(root, 'ack', { args: ['--task', 'ship it'], home })).toBe('s2');
  });
  it('answers once', () => {
    noteCaller(root, 's1', 'ack', command, { home });
    expect(takeCaller(root, 'ack', { args: command, home })).toBe('s1');
    expect(takeCaller(root, 'ack', { args: command, home })).toBeNull();
  });
  it('answers null once the note is old, so the capsule gets printed', () => {
    const now = Date.now();
    noteCaller(root, 's1', 'ack', command, { home, now });
    expect(takeCaller(root, 'ack', { args: command, home, now: now + 61000 })).toBeNull();
  });
  it('does not attribute identical overlapping invocations to either session', () => {
    const now = Date.now();
    noteCaller(root, 'first', 'ack', command, { home, now });
    noteCaller(root, 'second', 'ack', command, { home, now: now + 1 });
    expect(takeCaller(root, 'ack', { args: command, home, now: now + 2 })).toBeNull();
    expect(takeCaller(root, 'ack', { args: command, home, now: now + 3 })).toBeNull();
    noteCaller(root, 'retry', 'ack', command, { home, now: now + 61000 });
    expect(takeCaller(root, 'ack', { args: command, home, now: now + 61001 })).toBe('retry');
  });
  it('keeps distinct task arguments and action flags independent', () => {
    const edit = [...command, '--action', 'edit'];
    const read = [...command, '--action', 'read'];
    noteCaller(root, 'editor', 'ack', edit, { home });
    noteCaller(root, 'reader', 'ack', read, { home });
    expect(takeCaller(root, 'ack', { args: command, home })).toBeNull();
    expect(takeCaller(root, 'ack', { args: read, home })).toBe('reader');
    expect(takeCaller(root, 'ack', { args: edit, home })).toBe('editor');
  });
  it('leaves a note for another command alone', () => {
    noteCaller(root, 's1', 'ack', command, { home });
    expect(takeCaller(root, 'ack', { args: ['--task', 'some other task'], home })).toBeNull();
    expect(takeCaller(root, 'context', { args: command, home })).toBeNull();
    expect(takeCaller(root, 'ack', { args: command, home })).toBe('s1');
  });
});

describe('an agent is not bound to one repository', () => {
  let other;
  const acknowledged = (repo, options = {}) => acknowledge({ root: repo, task: 'x', home, run: run(), ...options });
  const shareSkills = () => {
    for (const rel of SKILLS) {
      const file = path.join(home, rel);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, `shared ${rel}`);
    }
  };
  const TWO_HOURS = 2 * 60 * 60 * 1000;
  beforeEach(() => {
    other = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-pf-other-'));
    fs.writeFileSync(path.join(other, '.git'), 'gitdir: elsewhere');
  });
  afterEach(() => fs.rmSync(other, { recursive: true, force: true }));

  it("lets a repository with no skills acknowledge with the machine's shared ones", () => {
    expect(acknowledged(other).ok).toBe(false);
    shareSkills();
    const result = acknowledged(other);
    expect(result.ok).toBe(true);
    expect(result.skillFiles).toEqual(SKILLS.map((rel) => path.join(home, rel)));
    expect(checkReceipt(other, { home }).ok).toBe(true);
  });
  it("uses its brain's skills for a nested checkout with none, before the shared ones", () => {
    shareSkills();
    const nested = path.join(root, 'nested');
    fs.mkdirSync(nested);
    fs.writeFileSync(path.join(nested, '.git'), 'gitdir: elsewhere');
    vi.stubEnv('_TR_TEST_AGENT_DIR', '');
    try {
      expect(skillHashes(nested, home).files).toEqual(SKILLS.map((rel) => path.join(root, rel)));
    } finally { vi.unstubAllEnvs(); }
  });
  it("prefers a repository's own skills", () => {
    shareSkills();
    expect(skillHashes(root, home).files).toEqual(SKILLS.map((rel) => path.join(root, rel)));
  });
  it('reads the receipt from where the session acknowledged, wherever it is now', () => {
    acknowledged(root);
    markSessionAck(root, 's1', { home });
    expect(lastSessionAck('s1', { home })).toMatchObject({ root });
    expect(checkReceipt(other, { home }).ok).toBe(false);
    expect(checkAgentReceipt(other, 's1', { home }).ok).toBe(true);
  });
  it('keeps the directory rule for a caller with no session, or one that never acknowledged', () => {
    acknowledged(root);
    expect(checkAgentReceipt(other, null, { home }).ok).toBe(false);
    expect(checkAgentReceipt(other, 'never', { home }).ok).toBe(false);
  });
  it('reports the receipt that lapsed, not the repository the session moved into', () => {
    acknowledged(root, { now: Date.now() - TWO_HOURS - 60_000 });
    markSessionAck(root, 's1', { home });
    expect(checkAgentReceipt(other, 's1', { home }).problems[0]).toContain('stale');
  });
  it('accepts a fresh receipt from anywhere for a caller nobody can name, and nothing else', () => {
    expect(checkAnyReceipt(other, { home }).ok).toBe(false);
    acknowledged(root, { now: Date.now() - TWO_HOURS - 60_000 });
    expect(checkAnyReceipt(other, { home }).ok).toBe(false);
    acknowledged(root);
    expect(checkAnyReceipt(other, { home })).toMatchObject({ ok: true, receipt: { repo: root } });
  });
  it("forgets every repository's capsule and arrival for a compacted session, and no other session's", () => {
    for (const repo of [root, other]) {
      recordCapsuleDelivery(repo, 's1', { rulesHash: 'a', skills: {} }, { home });
      markArrival(repo, 's1', { home });
    }
    recordCapsuleDelivery(root, 's2', { rulesHash: 'a', skills: {} }, { home });
    forgetCapsuleDeliveries('s1', { home });
    for (const repo of [root, other]) {
      expect(lastCapsuleDelivery(repo, 's1', { home })).toBeNull();
      expect(lastArrivalMs(repo, 's1', { home })).toBe(0);
    }
    expect(lastCapsuleDelivery(root, 's2', { home })).not.toBeNull();
  });
});

describe('acknowledge on a busy machine', () => {
  const killed = { ok: false, out: '', err: '', code: null, timedOut: true };
  it('waits long enough for a slow context: over two minutes was measured at a load average of 73', async () => {
    const { SELF_RUN_TIMEOUT_MS } = await import('./preflight-receipt.mjs');
    expect(SELF_RUN_TIMEOUT_MS).toBeGreaterThanOrEqual(10 * 60 * 1000);
  });
  it('says that context timed out, and writes no receipt', () => {
    const result = acknowledge({ root, home, task: 't', run: run({ context: killed }) });
    expect(result.ok).toBe(false);
    expect(result.problems).toHaveLength(1);
    expect(result.problems[0]).toMatch(/context timed out after 10 minutes.*run the acknowledgement again/);
    expect(readReceipt(root, home)).toBeNull();
  });
  it('says that rules verify timed out', () => {
    const result = acknowledge({ root, home, task: 't', run: run({ rules: killed }) });
    expect(result.ok).toBe(false);
    expect(result.problems[0]).toMatch(/rules verify timed out/);
  });
  it('keeps the exit status in the message for a context that failed without timing out', () => {
    const result = acknowledge({ root, home, task: 't', run: run({ context: { ok: false, out: '', err: 'boom', code: 2 } }) });
    expect(result.problems).toEqual(['total-recall context did not return ready:true', 'context exit=2']);
  });
});

describe('receipt permissions and optional workspace scoping (A-SEC-06)', () => {
  it('enforces 0o700 state directory and 0o600 receipt file permissions even when pre-existing', () => {
    const file = receiptPath(root, home);
    const dir = path.dirname(file);
    fs.mkdirSync(dir, { recursive: true, mode: 0o755 });
    fs.chmodSync(dir, 0o755);
    fs.writeFileSync(file, '{}', { mode: 0o644 });
    fs.chmodSync(file, 0o644);

    const res = acknowledge({ root, home, task: 'perm-check', run: run() });
    expect(res.ok).toBe(true);
    expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  });

  it('enforces optional cwd, projectRoot, and brainDir workspace scoping while preserving legacy receipts', () => {
    const other = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-pf-other-scope-'));
    try {
      for (const rel of SKILLS) {
        const f = path.join(other, rel);
        fs.mkdirSync(path.dirname(f), { recursive: true });
        fs.writeFileSync(f, `skill ${rel}`);
      }
      const brainA = path.join(root, '.agent', 'skills', 'total-recall');
      const brainB = path.join(other, '.agent', 'skills', 'total-recall');

      // Scoped receipt in root
      const scoped = acknowledge({
        root,
        home,
        task: 'scoped',
        run: run(),
        cwd: root,
        projectRoot: root,
        brainDir: brainA,
      });
      expect(scoped.ok).toBe(true);
      expect(scoped.receipt.projectRoot).toBe(fs.realpathSync(root));
      expect(scoped.receipt.brainDir).toBe(fs.realpathSync(brainA));

      // Matching workspace & subfolder pass
      expect(checkAnyReceipt(root, { home, cwd: path.join(root, 'sub'), projectRoot: root, brainDir: brainA }).ok).toBe(true);
      // Mismatched projectRoot, cwd, or brainDir are rejected
      expect(checkAnyReceipt(other, { home, projectRoot: other }).ok).toBe(false);
      expect(checkAnyReceipt(other, { home }).ok).toBe(false);
      expect(checkAnyReceipt(root, { home, brainDir: brainB }).ok).toBe(false);
      expect(checkAnyReceipt(root, { home, cwd: other }).ok).toBe(false);

      // Legacy metadata-free receipt remains compatible across repositories
      const legacy = acknowledge({ root, home, task: 'legacy', run: run() });
      expect(legacy.ok).toBe(true);
      expect(legacy.receipt.cwd).toBeUndefined();
      expect(legacy.receipt.projectRoot).toBeUndefined();
      expect(legacy.receipt.brainDir).toBeUndefined();
      expect(checkAnyReceipt(other, { home }).ok).toBe(true);
    } finally {
      fs.rmSync(other, { recursive: true, force: true });
    }
  });
});
