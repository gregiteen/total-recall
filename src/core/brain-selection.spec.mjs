// @vitest-environment node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createBrains } from '../../fixtures/brains/brains.mjs';
import { setBrainEnabled } from './brain-registry.mjs';
import { readBrainSelection, writeBrainSelection, resolveRecallBrains, selectionScope, findBrain } from './brain-selection.mjs';

describe('brain selection', () => {
  let root, fx, opts;
  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tr-brain-selection-')));
    fx = createBrains(root, { projects: { alpha: [], beta: [], gamma: [] } });
    opts = { globalBrainDir: fx.globalBrainDir };
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));
  const names = (resolved) => resolved.targets.map((t) => t.name);
  const project = (name) => ({ brainDir: fx.brains[name].brainDir, projectRoot: fx.brains[name].repo });

  it('defaults to the global brain and the working project, and nothing else', () => {
    const resolved = resolveRecallBrains({ ...opts, project: project('alpha') });
    expect(resolved.source).toBe('default');
    expect(resolved.targets.map((t) => [t.name, t.label, t.home])).toEqual([['global', 'global', true], ['alpha', 'project', true]]);
    expect(names(resolveRecallBrains(opts))).toEqual(['global']);
  });

  it('reads exactly the brains named on the call, by name, repository path or brain path', () => {
    const resolved = resolveRecallBrains({ ...opts, project: project('alpha'),
      named: ['BETA', fx.brains.gamma.repo, fx.brains.gamma.brainDir] });
    expect(resolved.source).toBe('call');
    expect(resolved.targets.map((t) => [t.name, t.label, t.home])).toEqual([['beta', 'beta', false], ['gamma', 'gamma', false]]);
    expect(names(resolveRecallBrains({ ...opts, project: project('alpha'), layer: 'global', named: ['beta'] }))).toEqual(['global', 'beta']);
    expect(names(resolveRecallBrains({ ...opts, project: project('alpha'), layer: 'project' }))).toEqual(['alpha']);
    expect(names(resolveRecallBrains({ ...opts, all: true }))).toEqual(['global', 'alpha', 'beta', 'gamma']);
  });

  it('reports an unknown name and never substitutes another brain', () => {
    const resolved = resolveRecallBrains({ ...opts, project: project('alpha'), named: ['missing', 'beta'] });
    expect(resolved.unknown).toEqual(['missing']);
    expect(names(resolved)).toEqual(['beta']);
  });

  it('accepts an unregistered path that holds a brain', () => {
    const repo = path.join(root, 'loose');
    fs.mkdirSync(path.join(repo, '.agent', 'skills', 'total-recall', 'memory-vault'), { recursive: true });
    const brain = findBrain(resolveRecallBrains(opts).brains, repo);
    expect(brain).toMatchObject({ name: 'loose', brainDir: path.join(repo, '.agent', 'skills', 'total-recall'), registered: false });
    expect(findBrain([], path.join(root, 'nothing-here'))).toBeNull();
  });

  it('saves a selection for one scope only, and a call overrides it', () => {
    const scope = selectionScope({ ...opts, project: project('alpha') });
    writeBrainSelection(scope, { brains: [fx.brains.beta.brainDir, fx.brains.beta.brainDir] }, opts);
    expect(readBrainSelection(scope, opts)).toEqual({ all: false, brains: [fx.brains.beta.brainDir] });

    const inAlpha = resolveRecallBrains({ ...opts, project: project('alpha') });
    expect([inAlpha.source, names(inAlpha)]).toEqual(['selection', ['beta']]);
    expect(names(resolveRecallBrains({ ...opts, project: project('gamma') }))).toEqual(['global', 'gamma']);
    expect(names(resolveRecallBrains(opts))).toEqual(['global']);
    expect(names(resolveRecallBrains({ ...opts, project: project('alpha'), named: ['gamma'] }))).toEqual(['gamma']);

    writeBrainSelection(scope, { all: true }, opts);
    expect(names(resolveRecallBrains({ ...opts, project: project('alpha') }))).toEqual(['global', 'alpha', 'beta', 'gamma']);
    expect(writeBrainSelection(scope, null, opts)).toBeNull();
    expect(resolveRecallBrains({ ...opts, project: project('alpha') }).source).toBe('default');
    expect(JSON.parse(fs.readFileSync(path.join(fx.globalBrainDir, 'config', 'brain-selection.json'), 'utf8'))).toEqual({});
  });

  it('never reads a brain that is switched off, selected or not', () => {
    setBrainEnabled(fx.brains.beta.brainDir, false, opts);
    const resolved = resolveRecallBrains({ ...opts, named: ['beta', 'gamma'] });
    expect(names(resolved)).toEqual(['gamma']);
    expect(resolved.skipped.map((t) => t.name)).toEqual(['beta']);
    expect(names(resolveRecallBrains({ ...opts, all: true }))).toEqual(['global', 'alpha', 'gamma']);
  });

  it('reports a saved brain that no longer exists', () => {
    const scope = selectionScope(opts);
    writeBrainSelection(scope, { brains: [fx.brains.beta.brainDir, path.join(root, 'gone')] }, opts);
    const resolved = resolveRecallBrains(opts);
    expect(names(resolved)).toEqual(['beta']);
    expect(resolved.unknown).toEqual([path.join(root, 'gone')]);
  });

  it('ignores a corrupt selection file', () => {
    fs.writeFileSync(path.join(fx.globalBrainDir, 'config', 'brain-selection.json'), '{broken');
    expect(resolveRecallBrains(opts).source).toBe('default');
  });
});
