import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
vi.mock('./logger.mjs', () => ({ logger: { info() {}, warn() {}, error() {} } }));
vi.mock('./session-watcher.mjs', () => ({ scanAndIngest: vi.fn(() => ({ ingested: 0 })) }));
vi.mock('./surface.mjs', () => ({ compileSurface: vi.fn(async () => {}) }));
vi.mock('./optimizer.mjs', () => ({
  createProposal: vi.fn((category, summary, targetPath, rationale) => ({ type: 'proposal', proposal_id: 'prop_mock', slug: 'prop_mock', category, summary, target_path: targetPath, rationale, status: 'draft' })),
  generateMemoryCleanupProposals: vi.fn(async () => []),
  evaluateProposalGate: vi.fn(),
  dedupeProposals: vi.fn(p => ({ kept: p, suppressed: 0 })),
  runSmartDecay: vi.fn(async () => []),
  runRulePruning: vi.fn(async () => ({ expired: [], superseded: [], duplicates: [], policyDropped: 0 })),
  runRuleDecayLifecycle: vi.fn(async () => ({ proposals: [], flaggedForRenewal: [], stillPendingRenewal: [], readyForDecay: [] })),
  summarizeRuleDecayState: vi.fn(() => ({ pendingRenewal: [], dueForRenewal: [], decayed: [] })),
}));
vi.mock('./rule-concise.mjs', () => ({
  activeConciseRule: vi.fn(() => false),
  conciseCoverage: vi.fn(() => ({ total: 0, verified: 0, fallback: 0, rejected: 0, pending: 0 })),
  runConciseRules: vi.fn(async () => ({ total: 0, verified: 0, fallback: 0, rejected: 0, pending: 0, processed: 0, missing: 0 })),
}));
vi.mock('./rule-merge-review.mjs', () => ({
  pendingRuleMergePairs: vi.fn(() => []),
  reviewRuleMergeBatch: vi.fn(async () => ({ total: 0, reviewed: 0 })),
  ruleMergeReviewStatus: vi.fn(() => ({ candidate_pairs: 0, reviewed_pairs: 0, proposals: [] })),
  ruleVectors: vi.fn(() => () => null),
}));
vi.mock('./proposal-applier.mjs', () => ({ applyAcceptedProposals: vi.fn(async () => ({})) }));
vi.mock('./vault-cache.mjs', () => ({ getNodes: vi.fn(() => []) }));
vi.mock('./vault.mjs', async original => ({ ...await original(), writeNode: vi.fn(async () => {}) }));
import { runDreamCycle } from './dream.mjs';
import { scanAndIngest } from './session-watcher.mjs';
import { compileSurface } from './surface.mjs';
import { runSmartDecay, runRulePruning, runRuleDecayLifecycle, summarizeRuleDecayState } from './optimizer.mjs';
import { writeNode } from './vault.mjs';

describe('dream brain isolation and failures', () => {
  let tmp;
  beforeEach(() => { tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dream-cycle-'))); vi.clearAllMocks(); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });
  function options(name) {
    const brain = path.join(tmp, name);
    const opts = { vaultDir: path.join(brain, 'memory-vault'), derivedDir: path.join(brain, 'memory-derived'),
      conflictsDir: path.join(brain, 'memory-inbox/conflicts'), skillsDir: path.join(brain, 'skills'), instructionsFile: path.join(tmp, name, 'INSTRUCTIONS.md') };
    fs.mkdirSync(opts.vaultDir, { recursive: true });
    return opts;
  }
  it('binds sessions, REM candidates, decay, rule optimization and compilation to each supplied brain', async () => {
    for (const name of ['a', 'b']) {
      const opts = options(name);
      const inbox = path.join(tmp, name, 'memory-inbox/pending'); fs.mkdirSync(inbox, { recursive: true });
      fs.writeFileSync(path.join(inbox, 'candidate.md'), `---\nslug: candidate-${name}\nstatus: draft\nconfidence: 1\nimportance: 3\n---\nBrain ${name} fact\n`);
      expect(await runDreamCycle(opts)).toMatchObject({
        status: 'success',
        rule_decay: { pending_renewal: [], decayed: [] },
      });
      expect(scanAndIngest).toHaveBeenLastCalledWith(path.join(tmp, name, 'sessions'));
      expect(runRulePruning).toHaveBeenLastCalledWith(opts.vaultDir);
      expect(runRuleDecayLifecycle).toHaveBeenLastCalledWith(opts.vaultDir, { derivedDir: opts.derivedDir });
      expect(summarizeRuleDecayState).toHaveBeenLastCalledWith(opts.vaultDir, { derivedDir: opts.derivedDir });
      expect(runSmartDecay).toHaveBeenLastCalledWith(opts.vaultDir, undefined, undefined, { derivedDir: opts.derivedDir, includeRules: false });
      expect(compileSurface).toHaveBeenLastCalledWith({ vaultDir: opts.vaultDir, skillsDir: opts.skillsDir, derivedDir: opts.derivedDir, instructionsFile: opts.instructionsFile, semantic: true });
      expect(writeNode).toHaveBeenCalledWith(expect.objectContaining({ slug: `candidate-${name}` }), opts.vaultDir);
    }
  });
  it('keeps a scheduled cycle local: no session scan, no semantic indexing, decay on included-plan reasoning', async () => {
    const opts = options('scheduled');
    expect(await runDreamCycle({ ...opts, scheduled: true })).toMatchObject({ status: 'success' });
    expect(scanAndIngest).not.toHaveBeenCalled();
    expect(compileSurface).toHaveBeenLastCalledWith(expect.objectContaining({ vaultDir: opts.vaultDir, semantic: false }));
    expect(runSmartDecay).toHaveBeenLastCalledWith(opts.vaultDir, undefined, undefined, { derivedDir: opts.derivedDir, call: expect.any(Function), includeRules: false });
  });
  it('reports a phase failure instead of returning success', async () => {
    compileSurface.mockRejectedValueOnce(new Error('compile denied'));
    const result = await runDreamCycle(options('failed'));
    expect(result).toMatchObject({ status: 'failed', errors: ['Deep Sleep compile failed: compile denied'] });
    expect(runSmartDecay).toHaveBeenCalled();
  });
});
