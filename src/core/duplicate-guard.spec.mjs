import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { checkDuplicateRule, assertNoDuplicateRule, tokenize, jaccard } from './duplicate-guard.mjs';
import { saveEmbeddingToIndex } from './embeddings.mjs';
import { DUPLICATE_SIMILARITY } from './context-compactor.mjs';

describe('duplicate-guard (Hermes Fail-Closed Memory Gatekeeper)', () => {
  let tmpDir;
  let vaultDir;
  let derivedDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-dup-guard-'));
    vaultDir = path.join(tmpDir, 'memory-vault');
    derivedDir = path.join(tmpDir, 'memory-derived');

    fs.mkdirSync(path.join(vaultDir, 'invariants'), { recursive: true });
    fs.mkdirSync(derivedDir, { recursive: true });

    // Seed existing invariant
    const existingInvariant = [
      '---',
      'type: memory',
      'slug: invariants-530a41b1',
      'category: invariants',
      'title: Model APIs Documentation Search',
      'status: active',
      'priority: absolute',
      'immutable: true',
      'created: 2026-05-01T00:00:00.000Z',
      'updated: 2026-05-01T00:00:00.000Z',
      'schema_version: 2',
      '---',
      'Search current official documentation before using APIs, especially model APIs. Never hardcode model names.',
    ].join('\n');

    fs.writeFileSync(
      path.join(vaultDir, 'invariants', 'invariants-530a41b1.md'),
      existingInvariant,
      'utf8'
    );
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('correctly tokenizes text into lowercase word tokens', () => {
    const tokens = tokenize('Search current official documentation before using APIs!');
    expect(tokens.has('search')).toBe(true);
    expect(tokens.has('doc')).toBe(true);
    expect(tokens.has('api')).toBe(true);
    expect(tokens.has('!')).toBe(false);
  });

  it('computes accurate Jaccard similarity', () => {
    const setA = new Set(['model', 'search', 'docs']);
    const setB = new Set(['model', 'search', 'docs', 'pricing']);
    const sim = jaccard(setA, setB);
    expect(sim).toBe(0.75);
  });

  it('detects exact duplicate rule and flags collision', () => {
    const candidate = {
      category: 'invariants',
      slug: 'invariants-test-exact',
      title: 'Model APIs Documentation Search',
      body: 'Search current official documentation before using APIs, especially model APIs. Never hardcode model names.',
    };

    const res = checkDuplicateRule(candidate, { vaultDir, derivedDir, projectRoot: tmpDir });
    expect(res.isDuplicate).toBe(true);
    expect(res.matchedNode.slug).toBe('invariants-530a41b1');
    expect(res.similarity).toBe(1.0);
  });

  it('detects high-similarity paraphrased duplicate rule', () => {
    const candidate = {
      category: 'invariants',
      slug: 'invariants-test-paraphrase',
      title: 'Search documentation for model APIs',
      body: 'Search current official documentation before using model APIs. Never hardcode model names.',
    };

    const res = checkDuplicateRule(candidate, { vaultDir, derivedDir, projectRoot: tmpDir });
    expect(res.isDuplicate).toBe(true);
    expect(res.matchedNode.slug).toBe('invariants-530a41b1');
    expect(res.similarity).toBeGreaterThanOrEqual(0.7);
  });

  it('allows unique, non-overlapping rules', () => {
    const candidate = {
      category: 'invariants',
      slug: 'invariants-git-push',
      title: 'Never push without user request',
      body: 'Never push git commits unless Alex explicitly gives the instruction to push.',
    };

    const res = checkDuplicateRule(candidate, { vaultDir, derivedDir, projectRoot: tmpDir });
    expect(res.isDuplicate).toBe(false);
  });

  it('searches only the vaults it is given, never one found through HOME', () => {
    const home = path.join(tmpDir, 'home');
    const homeVault = path.join(home, '.agent', 'skills', 'total-recall', 'memory-vault');
    fs.mkdirSync(path.join(homeVault, 'invariants'), { recursive: true });
    const body = 'Rotate the staging signing keys every ninety days without exception.';
    fs.writeFileSync(path.join(homeVault, 'invariants', 'home-rule.md'), `---\nslug: home-rule\ncategory: invariants\nstatus: active\n---\n\n${body}\n`);
    const candidate = { slug: 'new-rule', category: 'invariants', body };
    const originalHome = process.env.HOME;
    process.env.HOME = home;
    try {
      expect(checkDuplicateRule(candidate, { vaultDir, projectRoot: tmpDir }).isDuplicate).toBe(false);
    } finally {
      process.env.HOME = originalHome;
    }
  });

  it('assertNoDuplicateRule throws ERR_DUPLICATE_RULE and writes to incidents.jsonl on collision', () => {
    const candidate = {
      category: 'invariants',
      slug: 'invariants-test-fail-closed',
      title: 'Model APIs Documentation Search',
      body: 'Search current official documentation before using APIs, especially model APIs. Never hardcode model names.',
    };

    expect(() => {
      assertNoDuplicateRule(candidate, { vaultDir, derivedDir, projectRoot: tmpDir });
    }).toThrowError(/Rule already exists: \[invariants-530a41b1\]/);

    const logPath = path.join(derivedDir, 'incidents.jsonl');
    expect(fs.existsSync(logPath)).toBe(true);

    const lines = fs.readFileSync(logPath, 'utf8').trim().split('\n');
    expect(lines.length).toBe(1);

    const incident = JSON.parse(lines[0]);
    expect(incident.event).toBe('rule_write_rejected');
    expect(incident.existing.slug).toBe('invariants-530a41b1');
    expect(incident.attempted.body).toContain('Search current official documentation');
  });

  describe('what counts as saying the same thing', () => {
    const write = (slug, body, extra = '') => fs.writeFileSync(path.join(vaultDir, 'invariants', `${slug}.md`),
      `---\ntype: memory\nslug: ${slug}\ncategory: invariants\nstatus: active\nsubject: system\npredicate: remembers_fact\nobject: brain\n${extra}---\n${body}\n`);
    const check = (body, extra = {}) => checkDuplicateRule({ category: 'invariants', slug: 'new-rule', body, subject: 'system', predicate: 'remembers_fact', object: 'brain', ...extra }, { vaultDir, derivedDir, projectRoot: tmpDir });

    it('does not count the generated subject, predicate and object as shared words', () => {
      write('short-rule', 'Indent with tabs.');
      expect(check('Deploy with scripts.').isDuplicate).toBe(false);
      expect(check('Indent with spaces.').isDuplicate).toBe(false);
    });

    it('says whether the match is identical text or only shared wording', () => {
      expect(check('Search current official documentation before using APIs, especially model  APIs. never hardcode model names.')).toMatchObject({ isDuplicate: true, identical: true });
      expect(check('Search current official documentation before using model APIs. Never hardcode model names.')).toMatchObject({ isDuplicate: true, identical: false });
    });

    it('finds the identical rule even when an earlier rule shares wording', () => {
      write('a-worded', 'Rotate staging signing keys every ninety days after release.');
      write('z-identical', 'Rotate staging signing keys every ninety days.');
      expect(check('Rotate staging signing keys every ninety days.')).toMatchObject({ identical: true, matchedNode: { slug: 'z-identical' } });
    });

    it('allows a rule that contains an existing one and adds to it', () => {
      write('short-rule', 'Keep one backup.');
      expect(check('Keep one backup. Encrypt it with the host key, store it outside the checkout, verify a restore monthly and alert the operator when verification fails.').isDuplicate).toBe(false);
    });

    it('ignores rules that are superseded or expired', () => {
      write('old-rule', 'Publish releases on Fridays only.', 'superseded_by: newer-rule\n');
      write('gone-rule', 'Freeze merges during the migration.', 'expires_at: 2026-01-01T00:00:00.000Z\n');
      expect(check('Publish releases on Fridays only.').isDuplicate).toBe(false);
      expect(check('Freeze merges during the migration.').isDuplicate).toBe(false);
    });
  });

  it('ignores non-rule categories (facts, lore, concepts)', () => {
    const candidateFact = {
      category: 'facts',
      slug: 'facts-model-apis',
      title: 'Model APIs Documentation Search',
      body: 'Search current official documentation before using APIs, especially model APIs. Never hardcode model names.',
    };

    const res = checkDuplicateRule(candidateFact, { vaultDir, derivedDir, projectRoot: tmpDir });
    expect(res.isDuplicate).toBe(false);
  });

  // Launch plan R-22 and R-24: a rule that is not saved yet has no vector in the index, so the
  // caller embeds it first. A close vector is reported and never refused.
  describe('meaning check for a rule that is not saved yet', () => {
    const NEAR = [0.95, Math.sqrt(1 - 0.95 ** 2), 0];
    const BELOW = [0.9, Math.sqrt(1 - 0.9 ** 2), 0];
    const reworded = { category: 'invariants', slug: 'lesson-rule-0123456789abcdef', body: 'Read the vendor manual first; avoid fixed identifiers.' };

    it('points out a reworded rule through the vector the caller made, and does not refuse it', () => {
      saveEmbeddingToIndex(derivedDir, 'invariants-530a41b1', [1, 0, 0], 'embed-a');
      expect(checkDuplicateRule(reworded, { vaultDir, derivedDir, projectRoot: tmpDir })).toEqual({ isDuplicate: false });
      const res = checkDuplicateRule(reworded, { vaultDir, derivedDir, projectRoot: tmpDir, candidateVector: NEAR, candidateModel: 'embed-a' });
      expect(res).toMatchObject({ isDuplicate: false, similar: { similarity: 0.95 } });
      expect(res.similar.node.slug).toBe('invariants-530a41b1');
      expect(() => assertNoDuplicateRule(reworded, { vaultDir, derivedDir, projectRoot: tmpDir, candidateVector: NEAR, candidateModel: 'embed-a' })).not.toThrow();
    });

    it('uses the capsule threshold, so a pair the capsule would keep apart is allowed', () => {
      expect(DUPLICATE_SIMILARITY).toBe(0.92);
      saveEmbeddingToIndex(derivedDir, 'invariants-530a41b1', [1, 0, 0], 'embed-a');
      expect(checkDuplicateRule(reworded, { vaultDir, derivedDir, projectRoot: tmpDir, candidateVector: BELOW, candidateModel: 'embed-a' })).toEqual({ isDuplicate: false });
    });

    it('never compares vectors made by different models', () => {
      saveEmbeddingToIndex(derivedDir, 'invariants-530a41b1', [1, 0, 0], 'embed-a');
      expect(checkDuplicateRule(reworded, { vaultDir, derivedDir, projectRoot: tmpDir, candidateVector: NEAR, candidateModel: 'embed-b' })).toEqual({ isDuplicate: false });
    });

    it('compares a project rule with a global rule whose vector is in the global index', () => {
      const projectVault = path.join(tmpDir, 'project', 'memory-vault');
      const projectDerived = path.join(tmpDir, 'project', 'memory-derived');
      fs.mkdirSync(path.join(projectVault, 'invariants'), { recursive: true });
      fs.mkdirSync(projectDerived, { recursive: true });
      saveEmbeddingToIndex(derivedDir, 'invariants-530a41b1', [1, 0, 0], 'embed-a');
      const options = { vaultDir: projectVault, globalVaultDir: vaultDir, projectRoot: tmpDir, candidateVector: NEAR, candidateModel: 'embed-a' };
      expect(checkDuplicateRule(reworded, { ...options, derivedDir: projectDerived })).toEqual({ isDuplicate: false });
      const res = checkDuplicateRule(reworded, { ...options, derivedDir: projectDerived, derivedDirs: [projectDerived, derivedDir] });
      expect(res.isDuplicate).toBe(false);
      expect(res.similar.node.slug).toBe('invariants-530a41b1');
    });

    it('falls back to shared words when the caller has no vector', () => {
      saveEmbeddingToIndex(derivedDir, 'invariants-530a41b1', [1, 0, 0], 'embed-a');
      const paraphrase = { category: 'invariants', slug: 'new-rule', body: 'Search current official documentation before using model APIs. Never hardcode model names.' };
      expect(checkDuplicateRule(paraphrase, { vaultDir, derivedDir, projectRoot: tmpDir }).isDuplicate).toBe(true);
    });
  });
});
