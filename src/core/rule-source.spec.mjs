import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { currentRuleRevision } from './rule-source.mjs';
import { checkReceipt, markSessionAck, sessionHasStanding, skillHashes, SKILLS } from './preflight-receipt.mjs';

// Real source revision and standing logic; exclusively synthetic local brains.
describe('source-bound revision activation', () => {
  let root, home, repo, global, project, other, toggle, receipt, now;
  function file(brain, slug, text, { status = 'active', category = 'invariants', tags = [], routes = [] } = {}) {
    const dest = path.join(brain, 'memory-vault', category, slug + '.md');
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, `---\ntype: memory\nslug: ${slug}\ncategory: ${category}\nstatus: ${status}\ntitle: ${slug}\ntags: ${JSON.stringify(tags)}\nroutes_to_skills: ${JSON.stringify(routes)}\n---\n${text}\n`);
    return dest;
  }
  function writeToggles(data) { fs.writeFileSync(toggle, JSON.stringify(data)); }
  function standing() { return sessionHasStanding(repo, 'synthetic-c3-session', { home, now }); }
  function check() { return checkReceipt(repo, { home, receipt, now }); }
  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tr-rule-revision-')));
    home = path.join(root, 'home'); repo = path.join(root, 'repo');
    global = path.join(home, '.agent/skills/total-recall');
    project = path.join(repo, '.agent/skills/total-recall');
    other = path.join(root, 'other/.agent/skills/total-recall');
    vi.stubEnv('HOME', home); vi.stubEnv('AGENT_DIR', undefined); vi.stubEnv('_TR_TEST_AGENT_DIR', undefined);
    for (const brain of [global, project, other]) fs.mkdirSync(path.join(brain, 'memory-vault'), { recursive: true });
    for (const rel of SKILLS) { const f = path.join(repo, rel); fs.mkdirSync(path.dirname(f), {recursive:true}); fs.writeFileSync(f, 'fixture skill'); }
    toggle = path.join(global, 'config/brain-toggles.json'); fs.mkdirSync(path.dirname(toggle), {recursive:true});
    file(project, 'local', 'Keep local invariant.');
    file(global, 'shared', 'Keep shared invariant.', {tags:['context:universal']});
    file(global, 'held', 'Keep skill rule.', {routes:['fixture']});
    now = Date.now(); const revision = currentRuleRevision(repo); expect(revision).toMatch(/^[0-9a-f]{64}$/);
    receipt = {at:new Date(now).toISOString(), ready:true, skills:skillHashes(repo, home).hashes, source_revision:revision};
    markSessionAck(repo, 'synthetic-c3-session', {home, now, sourceRevision:revision});
    expect(check().ok).toBe(true); expect(standing()).toBe(true);
  });
  afterEach(() => { vi.unstubAllEnvs(); if (root) fs.rmSync(root,{recursive:true,force:true}); });
  it('invalidates on selected local content change and restoration by a new write', () => {
    file(project,'local','Revised local invariant.'); expect(check().ok).toBe(false); expect(standing()).toBe(false);
    file(project,'local','Keep local invariant.'); expect(check().ok).toBe(false); expect(standing()).toBe(false);
  });
  it('invalidates on routed skill rule revocation', () => {
    file(global,'held','Keep skill rule.',{status:'archived',routes:['fixture']}); expect(check().ok).toBe(false); expect(standing()).toBe(false);
  });
  it('keeps unrelated project content and non-rule knowledge out of standing', () => {
    file(other,'outside','Unrelated invariant.'); file(project,'fact','Unrelated knowledge.',{category:'facts'});
    expect(check().ok).toBe(true); expect(standing()).toBe(true);
  });
  it('invalidates when a selected brain is switched off', () => {
    writeToggles({[project]:false}); expect(check().ok).toBe(false); expect(standing()).toBe(false);
    writeToggles({[project]:false,[global]:false}); expect(currentRuleRevision(repo)).toBeNull();
  });
  it.each(['{','null','[]','{"bad":"false"}'])('fails closed on malformed toggle state %s', invalid => {
    fs.writeFileSync(toggle,invalid); expect(currentRuleRevision(repo)).toBeNull(); expect(check().ok).toBe(false); expect(standing()).toBe(false);
  });
});
