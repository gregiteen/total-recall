// @vitest-environment node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createBrains, snapshot } from '../../fixtures/brains/brains.mjs';
import { setBrainEnabled } from '../core/brain-registry.mjs';
import { readAccess } from '../core/access-ledger.mjs';

const state = vi.hoisted(() => ({ project: null }));
vi.mock('./agent-dir.mjs', async (original) => {
  const real = await original();
  return { ...real, getBothBrains: (...args) => ({ ...real.getBothBrains(...args), project: state.project }) };
});
vi.mock('../core/logger.mjs', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

const { default: recall } = await import('./recall.mjs');
const { default: brain } = await import('./brain.mjs');

describe('recall reads the selected brains', () => {
  let root, fx, log, error;
  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tr-recall-brains-')));
    fx = createBrains(root, {
      global: [['shared-style', 'Shared style', 'Write short sentences about billing.']],
      projects: {
        alpha: [['alpha-note', 'Alpha note', 'Alpha keeps its own billing notes.']],
        beta: [['billing-cutover', 'Billing cutover', 'The old billing service was decommissioned.']],
      },
    });
    vi.stubEnv('AGENT_DIR', fx.agentDir);
    state.project = { brainDir: fx.brains.alpha.brainDir, projectRoot: fx.brains.alpha.repo,
      agentDir: path.dirname(path.dirname(fx.brains.alpha.brainDir)) };
    log = vi.spyOn(console, 'log').mockImplementation(() => {});
    error = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(process, 'exit').mockImplementation((code) => { throw new Error(`exit ${code}`); });
  });
  afterEach(() => {
    state.project = null;
    vi.restoreAllMocks(); vi.unstubAllEnvs();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const json = () => JSON.parse(log.mock.calls.at(-1)[0]);
  const text = () => log.mock.calls.flat().join('\n');

  it('does not read another registered brain by default', async () => {
    await recall(['billing-cutover', '--fast', '--format', 'json']);
    expect(json()).toEqual([]);
  });

  it('returns a memory held in another project brain, named with that brain, and leaves that brain untouched', async () => {
    const before = snapshot(fx.brains.beta.brainDir);
    await recall(['billing-cutover', '--fast', '--brain', 'beta', '--format', 'json']);
    expect(json()).toHaveLength(1);
    expect(json()[0]).toMatchObject({ slug: 'billing-cutover', brain: 'beta', brain_path: fx.brains.beta.brainDir, _layer: 'beta' });

    log.mockClear();
    await recall(['billing-cutover', '--fast', '--brain', fx.brains.beta.repo]);
    expect(text()).toContain('(beta)');
    expect(text()).toContain('Vault Match (100%) [beta]');
    expect(snapshot(fx.brains.beta.brainDir)).toEqual(before);
  });

  it('searches several brains, names each result, and records access only in its own brains', async () => {
    const before = snapshot(fx.brains.beta.brainDir);
    await recall(['billing', '--global', '--brain', 'beta', '--brain', 'alpha', '--format', 'json']);
    expect(json().map((r) => [r.slug, r.brain]).sort()).toEqual(
      [['alpha-note', 'alpha'], ['billing-cutover', 'beta'], ['shared-style', 'global']]);
    expect(readAccess(path.join(fx.globalBrainDir, 'memory-derived'))['shared-style'].count).toBe(1);
    expect(readAccess(fx.brains.alpha.derivedDir)['alpha-note'].count).toBe(1);
    expect(snapshot(fx.brains.beta.brainDir)).toEqual(before);

    log.mockClear();
    await recall(['billing', '--all-brains']);
    expect(text()).toContain('(global, alpha, beta)');
    for (const name of ['global', 'alpha', 'beta']) expect(text()).toContain(`[${name}]`);
  });

  it('honors a saved selection until a call names other brains', async () => {
    await brain(['select', 'beta']);
    await recall(['billing', '--format', 'json']);
    expect(json().map((r) => r.brain)).toEqual(['beta']);
    await recall(['billing', '--brain', 'alpha', '--format', 'json']);
    expect(json().map((r) => r.brain)).toEqual(['alpha']);
    await brain(['select', '--clear']);
    await recall(['billing', '--format', 'json']);
    expect(json().map((r) => r.brain).sort()).toEqual(['alpha', 'global']);
  });

  it('matches another word ending in a selected brain', async () => {
    await recall(['billing decommission', '--local', '--brain', 'beta', '--format', 'json']);
    expect(json().map((r) => [r.slug, r.brain])).toEqual([['billing-cutover', 'beta']]);
    await recall(['billing decommission', '--fast', '--brain', 'beta', '--format', 'json']);
    expect(json()).toEqual([]);
  });

  it('fails on an unknown brain instead of searching another one', async () => {
    await expect(recall(['billing', '--brain', 'missing'])).rejects.toThrow('exit 1');
    expect(error.mock.calls.flat().join('\n')).toContain('No single brain matches "missing"');
    await expect(recall(['billing', '--brain'])).rejects.toThrow('exit 1');
    await expect(recall(['--brain', 'beta', 'billing'])).rejects.toThrow('exit 1');
    expect(log).not.toHaveBeenCalled();
  });

  it('never reads a brain that is switched off', async () => {
    setBrainEnabled(fx.brains.beta.brainDir, false, { globalBrainDir: fx.globalBrainDir });
    await expect(recall(['billing-cutover', '--brain', 'beta'])).rejects.toThrow('exit 1');
    expect(error.mock.calls.flat().join('\n')).toContain('switched off');
    await recall(['billing', '--all-brains', '--format', 'json']);
    expect(json().map((r) => r.brain).sort()).toEqual(['alpha', 'global']);
  });

  it('refuses a field operation on a brain this directory does not own', async () => {
    const before = snapshot(fx.brains.beta.brainDir);
    await expect(recall(['--compile-field', '--brain', 'beta'])).rejects.toThrow('exit 1');
    expect(snapshot(fx.brains.beta.brainDir)).toEqual(before);
  });
});

describe('brain list and select', () => {
  let root, fx, log;
  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tr-brain-select-')));
    fx = createBrains(root, { projects: { alpha: [['a', 'A', 'a']], beta: [['b', 'B', 'b']] } });
    vi.stubEnv('AGENT_DIR', fx.agentDir);
    state.project = { brainDir: fx.brains.alpha.brainDir, projectRoot: fx.brains.alpha.repo };
    log = vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(process, 'exit').mockImplementation((code) => { throw new Error(`exit ${code}`); });
  });
  afterEach(() => {
    state.project = null;
    vi.restoreAllMocks(); vi.unstubAllEnvs();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const json = () => JSON.parse(log.mock.calls.at(-1)[0]);

  it('lists every brain as JSON with name, paths, state and what recall reads', async () => {
    setBrainEnabled(fx.brains.beta.brainDir, false, { globalBrainDir: fx.globalBrainDir });
    await brain(['list', '--json']);
    expect(json().map((b) => [b.name, b.kind, b.path, b.brain_path, b.state, b.recall_reads, b.nodes])).toEqual([
      ['global', 'global', null, fx.globalBrainDir, 'on', true, 0],
      ['alpha', 'project', fx.brains.alpha.repo, fx.brains.alpha.brainDir, 'on', true, 1],
      ['beta', 'project', fx.brains.beta.repo, fx.brains.beta.brainDir, 'off', false, 1],
    ]);
    log.mockClear();
    await brain(['list']);
    expect(log.mock.calls.flat().join('\n')).toContain('Recall reads from here (default: global and this directory): global, alpha');
  });

  it('selects one, several or all brains, shows the selection and clears it', async () => {
    await brain(['select', 'beta', '--json']);
    expect(json()).toMatchObject({ scope: fx.brains.alpha.brainDir, source: 'selection' });
    expect(json().brains.map((b) => b.name)).toEqual(['beta']);
    await brain(['select', 'global', fx.brains.beta.repo]);
    await brain(['select', '--json']);
    expect(json().brains.map((b) => b.name)).toEqual(['global', 'beta']);
    await brain(['select', '--all', '--json']);
    expect(json().brains.map((b) => b.name)).toEqual(['global', 'alpha', 'beta']);
    await brain(['select', '--clear', '--json']);
    expect(json()).toMatchObject({ source: 'default' });
    expect(json().brains.map((b) => b.name)).toEqual(['global', 'alpha']);
  });

  it('keeps a selection to the project it was made in', async () => {
    await brain(['select', 'beta']);
    state.project = { brainDir: fx.brains.beta.brainDir, projectRoot: fx.brains.beta.repo };
    await brain(['select', '--json']);
    expect(json()).toMatchObject({ scope: fx.brains.beta.brainDir, source: 'default' });
  });

  it('rejects an unknown brain and leaves the selection as it was', async () => {
    await brain(['select', 'beta']);
    await expect(brain(['select', 'missing'])).rejects.toThrow('exit 1');
    await expect(brain(['select', 'beta', '--all'])).rejects.toThrow('exit 1');
    await brain(['select', '--json']);
    expect(json().brains.map((b) => b.name)).toEqual(['beta']);
  });
});
