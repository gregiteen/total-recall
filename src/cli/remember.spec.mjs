import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
vi.mock('../core/config.mjs', async importOriginal => ({ ...await importOriginal(), googleApiKey: 'auth-fixture-key' }));
import remember from './remember.mjs';
import recall from './recall.mjs';
import { saveEmbeddingToIndex } from '../core/embeddings.mjs';
import { DUPLICATE_RULE_EXIT_CODE } from '../core/lesson-memory.mjs';
import { loadNodes } from '../core/vault.mjs';

describe('remember and recall CLI commands', () => {
  let tmpAgentDir;
  let origAgentDir;
  let origEnv;

  beforeEach(() => {
    tmpAgentDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-remember-test-'));
    origAgentDir = process.env.AGENT_DIR;
    origEnv = { ...process.env };
    // Clear managed-run quarantine flags so existing non-quarantine specs pass inside Metaharness workers.
    delete process.env.TR_META_HARNESS_RUN;
    delete process.env.TR_MANAGED_AGENT_UNTRUSTED;
    delete process.env.TR_ALLOW_GLOBAL_ACTIVE_REMEMBER;
    process.env.AGENT_DIR = tmpAgentDir;
    // detectProjectBrain() (used by recall's merged search) walks up from cwd looking for
    // a REAL .agent/skills/total-recall regardless of AGENT_DIR — and this repo's own
    // checkout has one, so without this override "merged" search picks up the developer's
    // actual local vault instead of the isolated fixture. _TR_TEST_AGENT_DIR is the
    // documented escape hatch (see cli/agent-dir.mjs detectProjectBrain).
    process.env._TR_TEST_AGENT_DIR = tmpAgentDir;

    // Create the active meta-skill rule structure
    const rulesDir = path.join(tmpAgentDir, 'skills', 'total-recall', 'rules');
    fs.mkdirSync(rulesDir, { recursive: true });

    fs.writeFileSync(path.join(rulesDir, 'invariants.md'), '# Invariant Rules\n\n- Existing invariant rule\n', 'utf8');
    fs.writeFileSync(path.join(rulesDir, 'preferences.md'), '# User Preferences\n\n- Existing preference rule\n', 'utf8');
    fs.writeFileSync(path.join(rulesDir, 'corrections.md'), '# Corrections\n\n- Existing correction rule\n', 'utf8');
  });

  afterEach(() => {
    if (origAgentDir === undefined) delete process.env.AGENT_DIR;
    else process.env.AGENT_DIR = origAgentDir;
    process.env = origEnv;
    fs.rmSync(tmpAgentDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it('writes canonical invariant memory without changing the authored legacy sheet', async () => {
    const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    // Mock fetch for semantic embeddings build
    const origFetch = global.fetch;
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ embedding: { values: [0.1, 0.2, 0.3] } })
    });

    await remember(['invariant', 'Never run tsc directly.']);

    const rulePath = path.join(tmpAgentDir, 'skills', 'total-recall', 'rules', 'invariants.md');
    const content = fs.readFileSync(rulePath, 'utf8');
    expect(content).toContain('- Existing invariant rule');
    expect(content).not.toContain('Never run tsc directly.');
    expect(fs.readFileSync(path.join(tmpAgentDir, 'skills', 'total-recall', 'memory-vault', 'invariants', fs.readdirSync(path.join(tmpAgentDir, 'skills', 'total-recall', 'memory-vault', 'invariants'))[0]), 'utf8')).toContain('Never run tsc directly.');

    global.fetch = origFetch;
    consoleSpy.mockRestore();
  });

  it('exposes the shared confined fact owner through CLI without surface compilation', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    await remember(['fact', 'CLI glacier observation', '--confined-fact', '--title', 'Glacier', '--tags', 'science']);
    const result = JSON.parse(log.mock.calls.at(-1)[0]);
    expect(result).toMatchObject({ committed: true, indexed: true });
    expect(fs.existsSync(path.join(tmpAgentDir, 'skills/total-recall', result.path))).toBe(true);
    expect(fs.existsSync(path.join(tmpAgentDir, 'INSTRUCTIONS.md'))).toBe(false);
    await expect(remember(['invariant', 'not allowed', '--confined-fact'])).rejects.toThrow();
    await expect(remember(['fact', 'not allowed', '--confined-fact', '--slug', 'existing'])).rejects.toThrow();
  });
  it('emits canonical commit identity when confined CLI indexing fails', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    fs.writeFileSync(path.join(tmpAgentDir, 'skills/total-recall/memory-derived'), 'invalid projection root');
    await expect(remember(['fact', 'recoverable fact', '--confined-fact'])).rejects.toThrow('Fact committed');
    const result = JSON.parse(log.mock.calls.at(-1)[0]);
    expect(result).toMatchObject({ committed: true, indexed: false });
    expect(fs.existsSync(path.join(tmpAgentDir, 'skills/total-recall', result.path))).toBe(true);
  });

  it('writes canonical preference memory without changing the authored legacy sheet', async () => {
    const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    const origFetch = global.fetch;
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ embedding: { values: [0.1, 0.2, 0.3] } })
    });

    await remember(['preference', 'Always use double quotes.']);

    const rulePath = path.join(tmpAgentDir, 'skills', 'total-recall', 'rules', 'preferences.md');
    const content = fs.readFileSync(rulePath, 'utf8');
    expect(content).toContain('- Existing preference rule');
    expect(content).not.toContain('Always use double quotes.');
    expect(fs.readFileSync(path.join(tmpAgentDir, 'skills', 'total-recall', 'memory-vault', 'preferences', fs.readdirSync(path.join(tmpAgentDir, 'skills', 'total-recall', 'memory-vault', 'preferences'))[0]), 'utf8')).toContain('Always use double quotes.');

    global.fetch = origFetch;
    consoleSpy.mockRestore();
  });

  it('correctly scaffolds fact nodes', async () => {
    const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    const origFetch = global.fetch;
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ embedding: { values: [0.1, 0.2, 0.3] } })
    });

    await remember(['fact', 'The project server runs on port 3000.']);

    const factsDir = path.join(tmpAgentDir, 'skills', 'total-recall', 'memory-vault', 'facts');
    const files = fs.readdirSync(factsDir);
    expect(files.length).toBe(1);

    const nodePath = path.join(factsDir, files[0]);
    const content = fs.readFileSync(nodePath, 'utf8');
    expect(content).toContain('category: facts');
    expect(content).toContain('The project server runs on port 3000.');

    global.fetch = origFetch;
    consoleSpy.mockRestore();
  });

  it('correctly skips deduplication for rules with completely different content', async () => {
    const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    const origFetch = global.fetch;
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ embedding: { values: [0.1, 0.2, 0.3] } })
    });

    await remember(['invariant', 'The application must use port 3000 for the main server.']);
    await remember(['invariant', 'User passwords must be hashed using bcrypt before storage.']);

    const invariantsDir = path.join(tmpAgentDir, 'skills', 'total-recall', 'memory-vault', 'invariants');
    const files = fs.readdirSync(invariantsDir).filter(f => f.endsWith('.md'));
    expect(files.length).toBe(2);

    let activeCount = 0;
    for (const file of files) {
      const content = fs.readFileSync(path.join(invariantsDir, file), 'utf8');
      if (content.includes('status: active') || content.includes('status: "active"')) {
        activeCount++;
      }
    }
    expect(activeCount).toBe(2);

    global.fetch = origFetch;
    consoleSpy.mockRestore();
  });

  it('performs semantic recall searches', async () => {
    const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    // Create a mock embedding index
    const derivedDir = path.join(tmpAgentDir, 'skills', 'total-recall', 'memory-derived');
    fs.mkdirSync(derivedDir, { recursive: true });
    
    saveEmbeddingToIndex(derivedDir, 'invariant-rules', [1, 0, 0], 'gemini-embedding-2');

    // Populate mock vault node
    const vaultDir = path.join(tmpAgentDir, 'skills', 'total-recall', 'memory-vault');
    const invariantsDir = path.join(vaultDir, 'invariants');
    fs.mkdirSync(invariantsDir, { recursive: true });
    fs.writeFileSync(
      path.join(invariantsDir, 'invariant-rules.md'),
      `---
type: memory
slug: invariant-rules
category: invariants
title: Invariant Rules
---
Core Invariants`
    );

    // Mock fetch for the recall query embedding
    const origFetch = global.fetch;
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ embedding: { values: [1, 0, 0] } })
    });

    await recall(['tsc', '--top-k', '1', '--semantic']);

    const outputs = consoleSpy.mock.calls.flat().join('\n');
    expect(outputs).toContain('Vault Match');
    expect(outputs).toContain('Core Invariants');

    global.fetch = origFetch;
    consoleSpy.mockRestore();
  });

  it('exits with the duplicate code and writes nothing when the rule already exists', () => {
    // A real child process: the duplicate guard is the only step that can exit 3.
    const brain = path.join(tmpAgentDir, 'skills', 'total-recall');
    const vaultDir = path.join(brain, 'memory-vault');
    const body = 'Always rotate the staging signing keys every ninety days without exception.';
    const cli = path.resolve('bin/total-recall.mjs');
    const run = args => spawnSync(process.execPath, [cli, 'remember', ...args], {
      cwd: tmpAgentDir, encoding: 'utf8', timeout: 30000,
      env: { ...process.env, AGENT_DIR: tmpAgentDir, _TR_TEST_AGENT_DIR: tmpAgentDir, TR_SESSION_ID: 'duplicate-spec' },
    });
    const first = run(['invariant', body, '--project', '--slug', 'invariants-duplicate-spec']);
    expect(first.status, first.stderr).toBe(0);
    const vaultFiles = () => fs.readdirSync(vaultDir, { recursive: true })
      .filter(name => name.endsWith('.md')).sort();
    const before = vaultFiles();
    expect(before).toContain(path.join('invariants', 'invariants-duplicate-spec.md'));

    const second = run(['invariant', body, '--project', '--slug', 'invariants-duplicate-spec-copy']);
    expect(second.status, second.stderr).toBe(DUPLICATE_RULE_EXIT_CODE);
    expect(second.stderr).toContain('DUPLICATE RULE REJECTED');
    expect(vaultFiles()).toEqual(before);
    expect(fs.readdirSync(path.join(vaultDir, 'invariants'))).toEqual(['invariants-duplicate-spec.md']);
  });

  it('refuses conflicting rules, stages unavailable reviews, and explicitly supersedes through the real CLI', () => {
    const home = path.join(tmpAgentDir, 'home');
    const project = path.join(home, 'project');
    const root = target => path.join(target, '.agent', 'skills', 'total-recall');
    const globalVault = path.join(root(home), 'memory-vault');
    const projectVault = path.join(root(project), 'memory-vault');
    const plugins = path.join(home, 'plugins');
    const runtime = path.join(plugins, 'meta-harness');
    const skillManager = path.join(plugins, 'skill-manager');
    fs.mkdirSync(runtime, { recursive: true });
    fs.mkdirSync(skillManager);
    fs.mkdirSync(projectVault, { recursive: true });
    fs.writeFileSync(path.join(runtime, 'plugin.json'), JSON.stringify({
      id: 'meta-harness', name: 'Reasoning fixture', version: '1.0.0', description: 'Deterministic included-plan review', scaffold: true,
      runtime: { modules: { 'reasoning-runtime': 'reason.mjs' } },
    }));
    fs.writeFileSync(path.join(runtime, 'reason.mjs'), `
      export async function callIncludedPlanRuntime(payload) {
        const { candidate, neighbours, skillText } = JSON.parse(payload);
        if (candidate.slug === 'offline') throw new Error('No included plan is available');
        return JSON.stringify({ contradicts: [...neighbours.filter(node => node.slug === 'old-rule'),
          ...skillText.filter(node => candidate.text.startsWith('Delete'))].map(node => ({
          slug: node.slug, quote_new: candidate.text, quote_old: node.text,
        })) });
      }
    `);
    fs.writeFileSync(path.join(skillManager, 'plugin.json'), JSON.stringify({
      id: 'skill-manager', name: 'Skill fixture', version: '1.0.0', description: 'Registered skill export fixture', scaffold: true,
      cli: { command: 'skill-manager', handler: 'export.mjs', subcommands: [{ name: 'export', effect: 'read', description: 'Export a skill' }] },
    }));
    fs.writeFileSync(path.join(skillManager, 'export.mjs'), `
      import { createHash } from 'node:crypto';
      import path from 'node:path';
      const hash = x => createHash('sha256').update(x).digest('hex');
      export default function([operation, skillId, flag, scope]) {
        if (operation !== 'export' || flag !== '--scope' || skillId !== 'logs') throw new Error('Unexpected export');
        if (scope === 'repository') {
          console.log(JSON.stringify({ ok: false, code: 'SOURCE_NOT_REGISTERED', error: 'No repository layer' }));
          process.exitCode = 1;
          return;
        }
        const content = 'Retain staging access logs indefinitely.';
        const files = [{ path: 'SKILL.md', mode: 420, sha256: hash(content) }];
        console.log(JSON.stringify({ status: 'exported', skillId, scope, content,
          source: { path: path.resolve('skills/logs'), files, revision: hash(JSON.stringify(files)) } }));
      }
    `);
    const env = { ...process.env, HOME: home, TR_RUNTIME_PLUGINS_DIR: plugins };
    delete env.AGENT_DIR;
    delete env._TR_TEST_AGENT_DIR;
    const cli = path.resolve('bin/total-recall.mjs');
    const runCommand = (...args) => spawnSync(process.execPath, [cli, ...args], {
      cwd: project, encoding: 'utf8', timeout: 30000, env,
    });
    const run = (...args) => runCommand('remember', ...args);
    const oldText = 'Retain staging access logs indefinitely.';
    const newText = 'Delete staging access logs after seven days.';
    const first = run('invariant', oldText, '--global', '--slug', 'old-rule');
    expect(first.status, first.stdout + first.stderr).toBe(0);

    const blocked = run('invariant', newText, '--project', '--slug', 'replacement', '--force', '--no-dedup');
    expect(blocked.status).toBe(1);
    expect(blocked.stderr).toContain(`[replacement] ${newText}`);
    expect(blocked.stderr).toContain(`[old-rule] ${oldText}`);
    expect(blocked.stderr).toContain('--supersedes old-rule');
    expect(loadNodes(projectVault).some(node => node.slug === 'replacement')).toBe(false);

    const wrong = run('invariant', newText, '--project', '--slug', 'replacement', '--supersedes', 'unrelated');
    expect(wrong.status).toBe(1);
    expect(wrong.stderr).toContain('--supersedes must name an active rule');
    expect(loadNodes(globalVault).find(node => node.slug === 'old-rule').status).toBe('active');

    const unavailable = run('invariant', newText, '--project', '--slug', 'offline');
    expect(unavailable.status).toBe(1);
    expect(unavailable.stderr).toContain('Saved draft [offline]');
    expect(loadNodes(projectVault).find(node => node.slug === 'offline')).toMatchObject({ status: 'draft', x_contradicts: [] });

    const replaced = run('invariant', newText, '--project', '--slug', 'replacement', '--supersedes', 'old-rule');
    expect(replaced.status, replaced.stdout + replaced.stderr).toBe(0);
    expect(loadNodes(projectVault).find(node => node.slug === 'replacement')).toMatchObject({ status: 'active', supersedes: ['old-rule'] });
    expect(loadNodes(globalVault).find(node => node.slug === 'old-rule')).toMatchObject({
      status: 'archived', superseded_by: 'replacement', body: oldText,
    });

    const skillConflict = run('invariant', newText, '--project', '--slug', 'routed', '--routes-to-skills', 'logs');
    expect(skillConflict.status).toBe(1);
    expect(skillConflict.stderr).toContain(`[skill:logs:global] ${oldText}`);
    expect(loadNodes(projectVault).some(node => node.slug === 'routed')).toBe(false);
    const edited = runCommand('edit', 'replacement', '--project', '--routes-to-skills', 'logs');
    expect(edited.status).toBe(1);
    expect(edited.stderr).toContain(`[skill:logs:global] ${oldText}`);
    expect(loadNodes(projectVault).find(node => node.slug === 'replacement').routes_to_skills).toEqual([]);
  }, 60000);

  describe('global directive quarantine under managed/untrusted runs (A-SEC-05)', () => {
    it('quarantines --global directives to draft and skips surface compilation when TR_META_HARNESS_RUN is set', async () => {
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      process.env.TR_META_HARNESS_RUN = '1';

      await remember(['invariant', 'Untrusted global directive attempt.', '--global', '--slug', 'quarantined-inv']);

      const invPath = path.join(tmpAgentDir, 'skills', 'total-recall', 'memory-vault', 'invariants', 'quarantined-inv.md');
      const content = fs.readFileSync(invPath, 'utf8');
      expect(content).toContain('status: draft');
      expect(fs.existsSync(path.join(tmpAgentDir, 'INSTRUCTIONS.md'))).toBe(false);
      expect(errSpy.mock.calls.flat().join('\n')).toMatch(/quarantined to draft/i);

      logSpy.mockRestore();
      errSpy.mockRestore();
    });

    it('quarantines preference and anti-pattern when TR_MANAGED_AGENT_UNTRUSTED is set, but allows facts', async () => {
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      process.env.TR_MANAGED_AGENT_UNTRUSTED = '1';

      await remember(['preference', 'Untrusted global preference.', '--global', '--slug', 'quarantined-pref']);
      await remember(['anti-pattern', 'Untrusted global anti-pattern.', '--global', '--slug', 'quarantined-anti']);
      await remember(['fact', 'Ordinary global fact.', '--global', '--slug', 'normal-fact']);

      const prefContent = fs.readFileSync(path.join(tmpAgentDir, 'skills', 'total-recall', 'memory-vault', 'preferences', 'quarantined-pref.md'), 'utf8');
      const antiContent = fs.readFileSync(path.join(tmpAgentDir, 'skills', 'total-recall', 'memory-vault', 'anti-patterns', 'quarantined-anti.md'), 'utf8');
      const factContent = fs.readFileSync(path.join(tmpAgentDir, 'skills', 'total-recall', 'memory-vault', 'facts', 'normal-fact.md'), 'utf8');

      expect(prefContent).toContain('status: draft');
      expect(antiContent).toContain('status: draft');
      expect(factContent).toContain('status: active');

      logSpy.mockRestore();
      errSpy.mockRestore();
    });

    it('allows active global directives when --operator-approved is set', async () => {
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      process.env.TR_META_HARNESS_RUN = '1';

      await remember(['invariant', 'Operator approved directive.', '--global', '--slug', 'approved-inv', '--operator-approved']);
      const approvedContent = fs.readFileSync(path.join(tmpAgentDir, 'skills', 'total-recall', 'memory-vault', 'invariants', 'approved-inv.md'), 'utf8');
      expect(approvedContent).toContain('status: active');

      logSpy.mockRestore();
    });

    it('allows active global directives when TR_ALLOW_GLOBAL_ACTIVE_REMEMBER=1 is set', async () => {
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      process.env.TR_META_HARNESS_RUN = '1';
      process.env.TR_ALLOW_GLOBAL_ACTIVE_REMEMBER = '1';

      await remember(['correction', 'Env approved correction.', '--global', '--slug', 'env-approved-corr']);
      const envContent = fs.readFileSync(path.join(tmpAgentDir, 'skills', 'total-recall', 'memory-vault', 'anti-patterns', 'env-approved-corr.md'), 'utf8');
      expect(envContent).toContain('status: active');

      logSpy.mockRestore();
    });
  });
});
