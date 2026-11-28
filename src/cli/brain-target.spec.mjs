// @vitest-environment node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createBrains, snapshot } from '../../fixtures/brains/brains.mjs';
import { setBrainEnabled } from '../core/brain-registry.mjs';
import { resolveWriteBrains } from '../core/brain-selection.mjs';
import { takeBrainFlags } from './brain-target.mjs';

const bin = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../bin/total-recall.mjs');

describe('write targets named with --brain', () => {
  let root, fx, opts;
  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tr-write-brains-')));
    fx = createBrains(root, { projects: { alpha: [], beta: [] } });
    opts = { globalBrainDir: fx.globalBrainDir, project: { brainDir: fx.brains.alpha.brainDir, projectRoot: fx.brains.alpha.repo } };
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  it('splits --brain values from the other arguments', () => {
    expect(takeBrainFlags(['fact', 'text', '--brain', 'beta', '--tags', 'a', '--brain', 'global']))
      .toEqual({ named: ['beta', 'global'], rest: ['fact', 'text', '--tags', 'a'] });
    expect(() => takeBrainFlags(['fact', '--brain'])).toThrow('--brain needs');
    expect(() => takeBrainFlags(['fact', '--brain', '--global'])).toThrow('--brain needs');
  });

  it('resolves each brain to the layer and repository the write runs in', () => {
    const targets = resolveWriteBrains(['global', 'beta', fx.brains.alpha.repo, 'BETA'], opts);
    expect(targets.map((t) => [t.name, t.layer, t.cwd])).toEqual([
      ['global', 'global', null], ['beta', 'project', fx.brains.beta.repo], ['alpha', 'project', fx.brains.alpha.repo]]);
    const loose = path.join(root, 'loose');
    fs.mkdirSync(path.join(loose, '.agent', 'skills', 'total-recall', 'memory-vault'), { recursive: true });
    expect(resolveWriteBrains([loose], opts)[0]).toMatchObject({ name: 'loose', layer: 'project', cwd: loose });
  });

  it('refuses an unknown, switched-off or rootless brain before any write', () => {
    expect(() => resolveWriteBrains(['beta', 'missing'], opts)).toThrow('No single brain matches "missing"');
    setBrainEnabled(fx.brains.beta.brainDir, false, { globalBrainDir: fx.globalBrainDir });
    expect(() => resolveWriteBrains(['beta'], opts)).toThrow('switched off');
    const bare = path.join(root, 'bare-brain');
    fs.mkdirSync(path.join(bare, 'memory-vault'), { recursive: true });
    expect(() => resolveWriteBrains([bare], opts)).toThrow('no repository folder');
  });
});

describe('remember, edit and forget in a named brain (real CLI, disposable home)', () => {
  let root, fx, home;
  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tr-write-cli-')));
    home = path.join(root, 'home');
    fs.mkdirSync(home);
    // The global brain of a default install lives at <home>/.agent.
    fx = createBrains(root, { projects: { alpha: [['alpha-note', 'Alpha note', 'Alpha keeps its own notes.']], beta: [] } });
    fs.renameSync(fx.agentDir, path.join(home, '.agent'));
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  const run = (args, { fails = false } = {}) => {
    const env = { ...process.env, HOME: home, USERPROFILE: home };
    for (const key of ['AGENT_DIR', '_TR_TEST_AGENT_DIR', 'TR_SECRETS_BRAIN', 'TR_SESSION_ID']) delete env[key];
    try {
      const out = execFileSync(process.execPath, [bin, ...args], { cwd: fx.brains.alpha.repo, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 60000 });
      if (fails) throw new Error(`expected failure, got: ${out}`);
      return out;
    } catch (err) {
      if (!fails || err.status === undefined) throw err;
      return `${err.stdout}${err.stderr}`;
    }
  };
  const betaFile = () => path.join(fx.brains.beta.vaultDir, 'facts', 'billing-moved.md');

  it('writes to, edits in and deletes from another repository brain without touching its own', () => {
    const own = snapshot(fx.brains.alpha.vaultDir);

    const saved = run(['remember', 'fact', 'Billing moved to the new ledger service.', '--slug', 'billing-moved', '--brain', 'beta']);
    expect(saved).toContain('beta brain');
    expect(fs.readFileSync(betaFile(), 'utf8')).toContain('Billing moved to the new ledger service.');
    expect(fs.readFileSync(betaFile(), 'utf8')).toContain('project: beta');

    const found = JSON.parse(run(['recall', 'billing-moved', '--fast', '--brain', 'beta', '--format', 'json']));
    expect(found.map((r) => [r.slug, r.brain])).toEqual([['billing-moved', 'beta']]);
    expect(JSON.parse(run(['recall', 'billing-moved', '--fast', '--format', 'json']))).toEqual([]);

    run(['edit', 'billing-moved', 'Billing moved to the ledger service in March.', '--brain', 'beta']);
    expect(fs.readFileSync(betaFile(), 'utf8')).toContain('in March');

    expect(run(['forget', 'billing-moved', '--brain', 'beta'])).toContain('Deleted memory node "billing-moved"');
    expect(fs.existsSync(betaFile())).toBe(false);
    expect(snapshot(fx.brains.alpha.vaultDir)).toEqual(own);
  }, 120000);

  it('refuses a bad target before writing anywhere', () => {
    const before = snapshot(fx.brains.beta.vaultDir);
    expect(run(['remember', 'fact', 'Nowhere.', '--slug', 'nowhere', '--brain', 'beta', '--brain', 'missing'], { fails: true }))
      .toContain('No single brain matches "missing"');
    expect(run(['remember', 'fact', 'Nowhere.', '--slug', 'nowhere', '--brain', 'beta', '--global'], { fails: true }))
      .toContain('Use --brain on its own');
    expect(run(['forget', 'not-there', '--brain', 'beta'], { fails: true })).toContain('not found');
    expect(snapshot(fx.brains.beta.vaultDir)).toEqual(before);
  }, 120000);
});
