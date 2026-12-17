import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { autoCompileSurfaces } from './auto-compile.mjs';

/**
 * `autoCompileSurfaces` runs on every rule edit, plugin install and plugin
 * removal, so it is the highest-traffic surface writer. It previously built
 * `instructionsFile` from `resolveAgentDir()`, which is the brain's directory
 * (`<repo>/.agent`) rather than the workspace root, so a project's rules were
 * written to `<repo>/.agent/INSTRUCTIONS.md` while harnesses read
 * `<repo>/INSTRUCTIONS.md`. The call still reported success.
 */
describe('autoCompileSurfaces writes the surface where the harness reads it', () => {
  let root, previous, previousAgent, previousFanout;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-autocompile-'));
    previous = process.env._TR_TEST_AGENT_DIR;
    previousAgent = process.env.AGENT_DIR;
    previousFanout = process.env.TR_COMPILE_PROJECTS;
    delete process.env.TR_COMPILE_PROJECTS;
    delete process.env._TR_TEST_AGENT_DIR;
    delete process.env.AGENT_DIR;
    const brainDir = path.join(root, '.agent', 'skills', 'total-recall');
    fs.mkdirSync(path.join(brainDir, 'memory-vault', 'invariants'), { recursive: true });
    fs.mkdirSync(path.join(brainDir, 'memory-derived'), { recursive: true });
    fs.writeFileSync(path.join(brainDir, 'SKILL.md'), '# Project brain\n');
    fs.writeFileSync(
      path.join(brainDir, 'memory-vault', 'invariants', 'rule-a.md'),
      [
        '---',
        'type: memory',
        'slug: rule-a',
        'category: invariants',
        'title: Always do the thing',
        'project: auto-compile-fixture',
        'status: active',
        'confidence: 1',
        'importance: 5',
        'modality: must',
        'subject: system',
        'predicate: remembers_fact',
        'object: brain',
        'schema_version: 2',
        '---',
        'Always do the thing, without exception.',
        '',
      ].join('\n'),
    );
  });

  afterEach(() => {
    if (previous === undefined) delete process.env._TR_TEST_AGENT_DIR;
    else process.env._TR_TEST_AGENT_DIR = previous;
    if (previousAgent === undefined) delete process.env.AGENT_DIR;
    else process.env.AGENT_DIR = previousAgent;
    if (previousFanout === undefined) delete process.env.TR_COMPILE_PROJECTS;
    else process.env.TR_COMPILE_PROJECTS = previousFanout;
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('writes a project surface at the repo root, never inside .agent/', async () => {
    const cwd = process.cwd();
    process.chdir(root);
    try {
      const ok = await autoCompileSurfaces({ layer: 'project', semantic: false, force: true, silent: true });
      expect(ok).toBe(true);
    } finally {
      process.chdir(cwd);
    }

    // The contract this pins is PLACEMENT: the surface must be the file the
    // harness reads. What is rendered into it (rule selection, budget) is a
    // separate concern with its own tests.
    const atRoot = path.join(root, 'INSTRUCTIONS.md');
    expect(fs.existsSync(atRoot), 'project surface should be at the repo root').toBe(true);
    expect(fs.readFileSync(atRoot, 'utf8')).toContain('Total Recall: start here');

    // The bug wrote it here instead. It must never return.
    expect(
      fs.existsSync(path.join(root, '.agent', 'INSTRUCTIONS.md')),
      'surface must not be buried in .agent/',
    ).toBe(false);
  });

  it.each(['stale-surface-code', 'unknown-skip'])('does not report %s as a successful activation', async reason => {
    process.env.AGENT_DIR = path.join(root, '.agent');
    const compile = vi.fn().mockResolvedValue({ skipped: true, reason });
    const compileProjects = vi.fn();
    process.env.TR_COMPILE_PROJECTS = '1';
    expect(await autoCompileSurfaces({ layer: 'global', semantic: false, silent: true }, { compile, compileProjects })).toBe(false);
    expect(compileProjects).not.toHaveBeenCalled();
  });

  it('defaults to independent projection hashes without disabling semantic indexing', async () => {
    process.env.AGENT_DIR = path.join(root, '.agent');
    const compile = vi.fn().mockResolvedValue({ skipped: true, reason: 'vault-hash-unchanged' });
    expect(await autoCompileSurfaces({ layer: 'global', silent: true }, { compile })).toBe(true);
    expect(compile).toHaveBeenCalledWith(expect.objectContaining({ force: false, semantic: true, rebuildVectors: false }));
  });

  it('accepts a verified unchanged projection without project fanout', async () => {
    process.env.AGENT_DIR = path.join(root, '.agent');
    const compile = vi.fn().mockResolvedValue({ skipped: true, reason: 'vault-hash-unchanged' });
    const compileProjects = vi.fn();
    expect(await autoCompileSurfaces({ layer: 'global', semantic: false, force: false, silent: true }, { compile, compileProjects })).toBe(true);
    expect(compileProjects).not.toHaveBeenCalled();
  });

  it.each([[0, true], [1, false], [3, false]])('reports requested fanout result (%s failed)', async (failures, expected) => {
    process.env.AGENT_DIR = path.join(root, '.agent');
    process.env.TR_COMPILE_PROJECTS = '1';
    const compile = vi.fn().mockResolvedValue({ skipped: false });
    const compileProjects = vi.fn().mockResolvedValue(failures);
    expect(await autoCompileSurfaces({ layer: 'global', semantic: false, silent: true }, { compile, compileProjects })).toBe(expected);
    expect(compileProjects).toHaveBeenCalledOnce();
  });

});
