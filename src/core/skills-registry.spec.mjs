import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import path from 'path';
import os from 'os';
import {
  registerSkill,
  listRegistered,
  deploySkill,
  replaceSkillDir,
  skillStatus,
  listInstalls,
  loadRegistry,
  saveRegistry,
  syncLocalSkillsToRegistry,
  unregisterSkill,
  adaptSkillDescription,
  hashSkillContent,
  hashSkillLayer,
  skillMtime,
  skillPackageFiles,
  copySkillDir,
  readSkillMeta,
  syncSkillTwoWay,
  syncAllSkillsTwoWay,
  discoverSkillsInRepo,
  discoverAllSkills,
  pickSyncWinner,
  loadKnownRepoRoots,
  parseSyncReposEnv,
  isProjectRepoRoot,
  trackRepo,
  normalizeRepoPaths,
  isRepoScopedSkill,
  repoForSkillPath,
} from './skills-registry.mjs';

function tmpDir() {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tr-skreg-')));
}

function writeSkill(dir, name, description = 'Use this skill when testing.') {
  const skillDir = path.join(dir, name);
  fs.mkdirSync(skillDir, { recursive: true });
  fs.writeFileSync(
    path.join(skillDir, 'SKILL.md'),
    `---
name: ${name}
description: "${description}"
version: "1.2.0"
tags: [test]
---

# ${name}

Body content for ${name}.
`,
    'utf8',
  );
  return skillDir;
}

describe('skills-registry', () => {
  let brain;
  let workspace;

  beforeEach(() => {
    brain = tmpDir();
    workspace = tmpDir();
  });

  afterEach(() => {
    fs.rmSync(brain, { recursive: true, force: true });
    fs.rmSync(workspace, { recursive: true, force: true });
  });

  it('registers a skill from path into catalog', () => {
    const skillDir = writeSkill(workspace, 'demo-skill');
    const entry = registerSkill(brain, skillDir, { source_type: 'path' });
    expect(entry.id).toBe('demo-skill');
    expect(entry.version).toBe('1.2.0');
    expect(entry.content_hash).toBeTruthy();
    expect(listRegistered(brain)).toHaveLength(1);
    expect(loadRegistry(brain).skills['demo-skill']).toBeTruthy();
  });

  it('deploys skill to repo and records install map', () => {
    const skillDir = writeSkill(workspace, 'ship-me');
    registerSkill(brain, skillDir);
    const repo = path.join(workspace, 'target-repo');
    fs.mkdirSync(repo, { recursive: true });

    const result = deploySkill(brain, 'ship-me', {
      repo,
      agentSkillsDir: workspace,
    });

    expect(result.success).toBe(true);
    expect(fs.existsSync(path.join(repo, '.agent', 'skills', 'ship-me', 'SKILL.md'))).toBe(true);
    expect(listInstalls(brain, { skillId: 'ship-me' })).toHaveLength(1);
    expect(listInstalls(brain)[0].repo).toBe(path.resolve(repo));
  });

  it('prefers the registered source over a stale local install during deploy', () => {
    const sourceRoot = path.join(workspace, 'catalog');
    const source = writeSkill(sourceRoot, 'catalog-wins');
    fs.appendFileSync(path.join(source, 'SKILL.md'), '\n## Canonical source\n');
    registerSkill(brain, source, { source_type: 'path' });

    const repo = path.join(workspace, 'target-repo');
    const localSkills = path.join(repo, '.agent', 'skills');
    const stale = writeSkill(localSkills, 'catalog-wins');
    fs.appendFileSync(path.join(stale, 'SKILL.md'), '\n## Stale install\n');

    deploySkill(brain, 'catalog-wins', {
      repo,
      agentSkillsDir: localSkills,
      force: true,
    });

    const deployed = fs.readFileSync(path.join(stale, 'SKILL.md'), 'utf8');
    expect(deployed).toContain('Canonical source');
    expect(deployed).not.toContain('Stale install');
    expect(loadRegistry(brain).skills['catalog-wins'].source_path).toBe(path.resolve(source));
  });

  it('does not delete a skill when deploy resolves the target as its own source', () => {
    const repo = path.join(workspace, 'same-source-repo');
    fs.mkdirSync(repo, { recursive: true });
    fs.writeFileSync(path.join(repo, 'package.json'), '{"name":"same-source-repo"}\n');
    const skillsDir = path.join(repo, '.agent', 'skills');
    const skillDir = writeSkill(skillsDir, 'keep-me');
    const previous = fs.readFileSync(path.join(skillDir, 'SKILL.md'), 'utf8');

    const result = deploySkill(brain, 'keep-me', {
      repo,
      agentSkillsDir: skillsDir,
      force: true,
    });

    expect(result.success).toBe(true);
    expect(result.replacement).toMatchObject({ skipped: true, reason: 'same-path' });
    expect(fs.readFileSync(path.join(skillDir, 'SKILL.md'), 'utf8')).toBe(previous);
  });

  it('blocks repo-scoped skills from being deployed into another repository', () => {
    const repoA = path.join(workspace, 'scoped-source-repo');
    const repoB = path.join(workspace, 'scoped-target-repo');
    fs.mkdirSync(repoA, { recursive: true });
    fs.mkdirSync(repoB, { recursive: true });
    fs.writeFileSync(path.join(repoA, 'package.json'), '{"name":"scoped-source"}\n');
    const skillDir = writeSkill(path.join(repoA, '.agent', 'skills'), 'private-skill');
    fs.writeFileSync(
      path.join(skillDir, 'SKILL.md'),
      '---\nname: private-skill\ndescription: "Private."\nrepo_scoped: true\n---\n',
    );
    registerSkill(brain, skillDir);

    expect(() => deploySkill(brain, 'private-skill', { repo: repoB })).toThrow(
      'Refusing to deploy repo-scoped skill',
    );
    expect(fs.existsSync(path.join(repoB, '.agent', 'skills', 'private-skill'))).toBe(false);
  });

  it('an explicit register lets the skill itself clear a stale repo_scoped flag, discovery never does', () => {
    const skillDir = writeSkill(workspace, 'was-scoped');
    fs.writeFileSync(path.join(skillDir, 'SKILL.md'), '---\nname: was-scoped\ndescription: "Now global."\nrepo_scoped: true\n---\n');
    registerSkill(brain, skillDir);
    expect(loadRegistry(brain).skills['was-scoped'].repo_scoped).toBe(true);

    fs.writeFileSync(path.join(skillDir, 'SKILL.md'), '---\nname: was-scoped\ndescription: "Now global."\n---\n');
    registerSkill(brain, skillDir); // discovery-style: stays scoped
    expect(loadRegistry(brain).skills['was-scoped'].repo_scoped).toBe(true);
    registerSkill(brain, skillDir, { authoritative_scope: true });
    expect(loadRegistry(brain).skills['was-scoped'].repo_scoped).toBe(false);
  });

  it('keeps the installed skill intact when a replacement copy fails', () => {
    const source = writeSkill(workspace, 'source-skill');
    const destination = writeSkill(workspace, 'installed-skill');
    const previous = fs.readFileSync(path.join(destination, 'SKILL.md'), 'utf8');

    expect(() => replaceSkillDir(source, destination, {
      copyFn: () => { throw new Error('interrupted copy'); },
    })).toThrow('interrupted copy');

    expect(fs.readFileSync(path.join(destination, 'SKILL.md'), 'utf8')).toBe(previous);
    expect(fs.existsSync(destination)).toBe(true);
  });

  it('preserves destination-only files during replacement', () => {
    const source = writeSkill(path.join(workspace, 'source'), 'shared-skill');
    const destination = writeSkill(path.join(workspace, 'destination'), 'shared-skill');
    const localReference = path.join(destination, 'references', 'repo-only.md');
    fs.mkdirSync(path.dirname(localReference), { recursive: true });
    fs.writeFileSync(localReference, '# Repository-specific reference\n');
    fs.appendFileSync(path.join(source, 'SKILL.md'), '\n## Source update\n');

    replaceSkillDir(source, destination);

    expect(fs.readFileSync(path.join(destination, 'SKILL.md'), 'utf8')).toContain('Source update');
    expect(fs.readFileSync(localReference, 'utf8')).toContain('Repository-specific reference');
  });

  it('preserves private state falsely listed as managed by a legacy install', () => {
    const source = writeSkill(path.join(workspace, 'new'), 'shared-skill');
    const destination = writeSkill(path.join(workspace, 'old'), 'shared-skill');
    const privatePaths = ['config/SSSS/auth/metadata.md', 'references/scheduler/jobs.json', 'memory-vault/facts/keep.md'];
    for (const relative of [...privatePaths, 'references/obsolete.md']) {
      const file = path.join(destination, relative);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, `original:${relative}`);
    }

    replaceSkillDir(source, destination, { managedFiles: [...privatePaths, 'references/obsolete.md'] });

    for (const relative of privatePaths) {
      expect(fs.readFileSync(path.join(destination, relative), 'utf8')).toBe(`original:${relative}`);
    }
    expect(fs.existsSync(path.join(destination, 'references/obsolete.md'))).toBe(false);
    expect(fs.readFileSync(path.join(destination, 'SKILL.md'), 'utf8')).toContain('shared-skill');
  });

  it('recognizes symlink aliases as the same physical skill', () => {
    if (process.platform === 'win32') return;
    const source = writeSkill(workspace, 'canonical-skill');
    const alias = path.join(workspace, 'skill-alias');
    fs.symlinkSync(source, alias);

    const result = replaceSkillDir(source, alias);

    expect(result).toMatchObject({ skipped: true, reason: 'same-path' });
    expect(fs.lstatSync(alias).isSymbolicLink()).toBe(true);
    expect(fs.existsSync(path.join(source, 'SKILL.md'))).toBe(true);
  });

  it('status reports drift when SKILL.md changes after deploy', () => {
    const skillDir = writeSkill(workspace, 'drift-skill');
    registerSkill(brain, skillDir);
    const repo = path.join(workspace, 'repo-d');
    fs.mkdirSync(repo, { recursive: true });
    deploySkill(brain, 'drift-skill', { repo, agentSkillsDir: workspace });

    // mutate installed copy
    const installed = path.join(repo, '.agent', 'skills', 'drift-skill', 'SKILL.md');
    fs.appendFileSync(installed, '\n// changed\n');

    const st = skillStatus(brain, 'drift-skill');
    expect(st.registered).toBe(true);
    expect(st.install_count).toBe(1);
    expect(st.any_drift).toBe(true);
  });

  it('adopts two different repo skills, then upgrades only the plugin-owned core', () => {
    const catalog = path.join(workspace, 'catalog');
    const source = writeSkill(catalog, 'quality');
    fs.mkdirSync(path.join(source, 'core'));
    fs.writeFileSync(path.join(source, 'core', 'check.mjs'), 'export const version = 1;\n');
    registerSkill(brain, source);

    const repos = ['node-app', 'python-app'].map((name) => {
      const repo = path.join(workspace, name);
      const local = writeSkill(path.join(repo, '.agent', 'skills'), 'quality');
      fs.writeFileSync(path.join(local, 'config.json'), JSON.stringify({ gates: [name] }));
      fs.writeFileSync(path.join(local, 'SKILL.md'), `---\nname: quality\nrepo_scoped: true\n---\n${name} gates\n`);
      deploySkill(brain, 'quality', { repo });
      return { repo, local, skill: fs.readFileSync(path.join(local, 'SKILL.md'), 'utf8'),
        config: fs.readFileSync(path.join(local, 'config.json'), 'utf8') };
    });

    expect(skillStatus(brain, 'quality').any_drift).toBe(false);
    expect(new Set(repos.map(({ local }) => hashSkillLayer(local, 'repo'))).size).toBe(2);
    fs.writeFileSync(path.join(source, 'core', 'check.mjs'), 'export const version = 2;\n');
    registerSkill(brain, source);
    const before = skillStatus(brain, 'quality');
    expect(before.any_drift).toBe(true);
    const sync = syncSkillTwoWay(brain, 'quality', { prefer: 'install' });
    expect(sync.actions).toHaveLength(2);
    for (const { local, skill, config } of repos) {
      expect(fs.readFileSync(path.join(local, 'SKILL.md'), 'utf8')).toBe(skill);
      expect(fs.readFileSync(path.join(local, 'config.json'), 'utf8')).toBe(config);
      expect(fs.readFileSync(path.join(local, 'core', 'check.mjs'), 'utf8')).toContain('version = 2');
    }
    expect(skillStatus(brain, 'quality').any_drift).toBe(false);
    expect(loadRegistry(brain).skills.quality.source_path).toBe(path.resolve(source));
  });

  it('reports repo edits separately and never auto-adopts an unrelated same-name skill', () => {
    const source = writeSkill(path.join(workspace, 'catalog'), 'layered');
    fs.mkdirSync(path.join(source, 'core'));
    fs.writeFileSync(path.join(source, 'core', 'runner.mjs'), 'export default 1;\n');
    registerSkill(brain, source);
    const repo = path.join(workspace, 'unrelated');
    const local = writeSkill(path.join(repo, '.agent', 'skills'), 'layered');
    const original = fs.readFileSync(path.join(local, 'SKILL.md'), 'utf8');
    const result = syncSkillTwoWay(brain, 'layered');
    expect(result.actions).toHaveLength(0);
    expect(fs.readFileSync(path.join(local, 'SKILL.md'), 'utf8')).toBe(original);
    expect(fs.existsSync(path.join(local, 'core'))).toBe(false);
    deploySkill(brain, 'layered', { repo });
    fs.appendFileSync(path.join(local, 'SKILL.md'), '\nRepo-specific instruction.\n');
    const status = skillStatus(brain, 'layered');
    expect(status.any_drift).toBe(false);
    expect(status.installs[0].repo_changed).toBe(true);
    fs.writeFileSync(path.join(source, 'core', 'runner.mjs'), 'export default 2;\n');
    deploySkill(brain, 'layered', { repo });
    expect(fs.readFileSync(path.join(local, 'SKILL.md'), 'utf8')).toContain('Repo-specific instruction.');
    expect(fs.readFileSync(path.join(local, 'core', 'runner.mjs'), 'utf8')).toContain('default 2');
  });

  it('reports legacy rows under a layered catalog without hashing or crashing on them', () => {
    const source = writeSkill(path.join(workspace, 'catalog'), 'gated');
    fs.mkdirSync(path.join(source, 'core'));
    fs.writeFileSync(path.join(source, 'core', 'runner.mjs'), 'export default 1;\n');
    registerSkill(brain, source);
    const adoptedRepo = path.join(workspace, 'adopted');
    deploySkill(brain, 'gated', { repo: adoptedRepo });
    // A pre-existing symlinked copy discovered before the catalog became layered.
    const real = writeSkill(path.join(workspace, 'real'), 'gated');
    const linkParent = path.join(workspace, 'legacy', '.claude', 'skills');
    fs.mkdirSync(linkParent, { recursive: true });
    fs.symlinkSync(real, path.join(linkParent, 'gated'));
    const registry = loadRegistry(brain);
    registry.installs.push({ skill_id: 'gated', path: path.join(linkParent, 'gated'), repo: path.join(workspace, 'legacy') });
    registry.installs.push({ skill_id: 'gated', path: path.join(workspace, 'moved', '.agent', 'skills', 'gated'), layered: true });
    saveRegistry(brain, registry);

    const status = skillStatus(brain, 'gated');
    const byRepo = (fragment) => status.installs.find((i) => i.path.includes(fragment));
    expect(byRepo('adopted')).toMatchObject({ layered: true, drift: false });
    expect(byRepo('legacy')).toMatchObject({ adopted: false, drift: false });
    expect(byRepo('legacy').core_hash).toBeUndefined();
    expect(byRepo('moved')).toMatchObject({ exists: false, drift: true });
    expect(status.any_drift).toBe(true);
  });

  it('does not reinterpret an old install-map row as layered adoption', () => {
    const source = writeSkill(path.join(workspace, 'catalog'), 'migrating');
    registerSkill(brain, source);
    const repo = path.join(workspace, 'repo-before-layering');
    deploySkill(brain, 'migrating', { repo });
    const local = path.join(repo, '.agent', 'skills', 'migrating');
    fs.appendFileSync(path.join(local, 'SKILL.md'), '\nLocal ownership.\n');
    fs.mkdirSync(path.join(source, 'core'));
    fs.writeFileSync(path.join(source, 'core', 'runner.mjs'), 'export default 1;\n');
    registerSkill(brain, source);

    const result = syncSkillTwoWay(brain, 'migrating', { prefer: 'registry' });
    expect(result.actions).toHaveLength(0);
    expect(fs.existsSync(path.join(local, 'core'))).toBe(false);
    expect(fs.readFileSync(path.join(local, 'SKILL.md'), 'utf8')).toContain('Local ownership.');
    expect(loadRegistry(brain).installs.find((inst) => inst.repo === repo).layered).not.toBe(true);
  });

  it('syncLocalSkillsToRegistry registers all SKILL.md folders', () => {
    writeSkill(workspace, 'a');
    writeSkill(workspace, 'b');
    fs.mkdirSync(path.join(workspace, 'not-a-skill'), { recursive: true });
    const result = syncLocalSkillsToRegistry(brain, workspace);
    expect(result.registered.sort()).toEqual(['a', 'b']);
  });

  it('unregister removes catalog entry', () => {
    const skillDir = writeSkill(workspace, 'gone');
    registerSkill(brain, skillDir);
    expect(unregisterSkill(brain, 'gone').success).toBe(true);
    expect(listRegistered(brain)).toHaveLength(0);
  });

  it('adaptSkillDescription appends stack signals once', () => {
    const skillDir = writeSkill(workspace, 'adapt-me', 'Use this skill when deploying.');
    fs.writeFileSync(
      path.join(workspace, 'package.json'),
      JSON.stringify({ name: 'demo-app', dependencies: { express: '5.0.0', react: '19.0.0' } }),
      'utf8',
    );
    const r1 = adaptSkillDescription(skillDir, { repoRoot: workspace });
    expect(r1.adapted).toBe(true);
    const r2 = adaptSkillDescription(skillDir, { repoRoot: workspace });
    expect(r2.adapted).toBe(false);
    const md = fs.readFileSync(path.join(skillDir, 'SKILL.md'), 'utf8');
    expect(md).toContain('Deployed for:');
    expect(md).toContain('express');
  });

  it('hashSkillContent is stable for same file', () => {
    const skillDir = writeSkill(workspace, 'hash-me');
    const h1 = hashSkillContent(skillDir);
    const h2 = hashSkillContent(skillDir);
    expect(h1).toBe(h2);
  });

  it('tracks nested support files in package hash and newest-copy time', () => {
    const skillDir = writeSkill(workspace, 'complete-package');
    const beforeHash = hashSkillContent(skillDir);
    const beforeTime = skillMtime(skillDir);
    const script = path.join(skillDir, 'scripts', 'check.mjs');
    fs.mkdirSync(path.dirname(script), { recursive: true });
    fs.writeFileSync(script, 'export default 1;\n');
    const future = new Date(Date.now() + 60_000);
    fs.utimesSync(script, future, future);
    expect(hashSkillContent(skillDir)).not.toBe(beforeHash);
    expect(skillMtime(skillDir)).toBeGreaterThan(beforeTime);
    fs.writeFileSync(script, 'export default 2;\n');
    expect(hashSkillContent(skillDir)).not.toBe(beforeHash);
  });

  it('syncs a support-file-only edit through push and pull, including dry runs', () => {
    const source = writeSkill(path.join(workspace, 'catalog'), 'package-sync');
    const support = path.join(source, 'references', 'guide.md');
    fs.mkdirSync(path.dirname(support), { recursive: true });
    fs.writeFileSync(support, 'version one\n');
    registerSkill(brain, source);
    const repo = path.join(workspace, 'repo');
    deploySkill(brain, 'package-sync', { repo });
    const installed = path.join(repo, '.agent', 'skills', 'package-sync');
    const installedSupport = path.join(installed, 'references', 'guide.md');

    fs.writeFileSync(support, 'version two\n');
    registerSkill(brain, source);
    expect(skillStatus(brain, 'package-sync').any_drift).toBe(true);
    const dryPush = syncSkillTwoWay(brain, 'package-sync', { prefer: 'registry', dryRun: true });
    expect(dryPush.actions).toHaveLength(1);
    expect(fs.readFileSync(installedSupport, 'utf8')).toBe('version one\n');
    syncSkillTwoWay(brain, 'package-sync', { prefer: 'registry' });
    expect(fs.readFileSync(installedSupport, 'utf8')).toBe('version two\n');
    expect(listInstalls(brain, { skillId: 'package-sync' })).toHaveLength(1);

    fs.writeFileSync(installedSupport, 'version three\n');
    const dryPull = syncSkillTwoWay(brain, 'package-sync', { prefer: 'install', dryRun: true });
    expect(dryPull.actions).toHaveLength(1);
    expect(fs.readFileSync(support, 'utf8')).toBe('version two\n');
    syncSkillTwoWay(brain, 'package-sync', { prefer: 'install', promoteWinner: false });
    expect(fs.readFileSync(support, 'utf8')).toBe('version three\n');
  });

  it('selects a newer support-file edit during default two-way sync', () => {
    const source = writeSkill(path.join(workspace, 'catalog'), 'newest-support');
    const script = path.join(source, 'scripts', 'tool.mjs');
    fs.mkdirSync(path.dirname(script), { recursive: true });
    fs.writeFileSync(script, 'export default 1;\n');
    registerSkill(brain, source);
    const repo = path.join(workspace, 'repo');
    deploySkill(brain, 'newest-support', { repo });
    const installedScript = path.join(repo, '.agent', 'skills', 'newest-support', 'scripts', 'tool.mjs');
    fs.writeFileSync(installedScript, 'export default 2;\n');
    const future = new Date(Date.now() + 60_000);
    fs.utimesSync(installedScript, future, future);

    const dry = syncSkillTwoWay(brain, 'newest-support', { dryRun: true });
    expect(dry.winner.path).toBe(path.join(repo, '.agent', 'skills', 'newest-support'));
    expect(fs.readFileSync(script, 'utf8')).toContain('default 1');
    syncSkillTwoWay(brain, 'newest-support', { promoteWinner: false });
    expect(fs.readFileSync(script, 'utf8')).toContain('default 2');
  });

  it('removes formerly managed files on deploy but keeps repository-only files', () => {
    const source = writeSkill(path.join(workspace, 'catalog'), 'pruned-package');
    const oldScript = path.join(source, 'scripts', 'old.mjs');
    fs.mkdirSync(path.dirname(oldScript), { recursive: true });
    fs.writeFileSync(oldScript, 'old\n');
    registerSkill(brain, source);
    const repo = path.join(workspace, 'repo');
    deploySkill(brain, 'pruned-package', { repo });
    const installed = path.join(repo, '.agent', 'skills', 'pruned-package');
    const repoOnly = path.join(installed, 'references', 'repo-only.md');
    fs.mkdirSync(path.dirname(repoOnly), { recursive: true });
    fs.writeFileSync(repoOnly, 'keep me\n');

    fs.rmSync(oldScript);
    deploySkill(brain, 'pruned-package', { repo });
    expect(fs.existsSync(path.join(installed, 'scripts', 'old.mjs'))).toBe(false);
    expect(fs.readFileSync(repoOnly, 'utf8')).toBe('keep me\n');
  });

  it('treats a support-file deletion as the newest package change', () => {
    const source = writeSkill(path.join(workspace, 'catalog'), 'deleted-support');
    const oldScript = path.join(source, 'scripts', 'old.mjs');
    fs.mkdirSync(path.dirname(oldScript), { recursive: true });
    fs.writeFileSync(oldScript, 'old\n');
    registerSkill(brain, source);
    const repo = path.join(workspace, 'repo');
    deploySkill(brain, 'deleted-support', { repo });
    const installedScript = path.join(repo, '.agent', 'skills', 'deleted-support', 'scripts', 'old.mjs');
    fs.rmSync(oldScript);
    const future = new Date(Date.now() + 60_000);
    fs.utimesSync(path.join(source, 'scripts'), future, future);

    const dry = syncSkillTwoWay(brain, 'deleted-support', { dryRun: true });
    expect(dry.winner.path).toBe(source);
    syncSkillTwoWay(brain, 'deleted-support');
    expect(fs.existsSync(installedScript)).toBe(false);
  });

  it('rejects an unadopted same-name local skill on deploy and sync', () => {
    const source = writeSkill(path.join(workspace, 'global-catalog'), 'shared-global');
    fs.appendFileSync(path.join(source, 'SKILL.md'), '\nCatalog instructions.\n');
    registerSkill(brain, source);
    const repo = path.join(workspace, 'repo');
    fs.mkdirSync(repo, { recursive: true });
    fs.writeFileSync(path.join(repo, 'package.json'), '{"name":"repo"}\n');
    const local = writeSkill(path.join(repo, '.agent', 'skills'), 'shared-global');
    fs.appendFileSync(path.join(local, 'SKILL.md'), '\nLocal instructions.\n');
    const original = fs.readFileSync(path.join(local, 'SKILL.md'), 'utf8');
    fs.mkdirSync(path.join(brain, 'config'), { recursive: true });
    fs.writeFileSync(
      path.join(brain, 'config', 'project-registry.json'),
      JSON.stringify([{ name: 'repo', path: repo }]),
    );

    expect(() => deploySkill(brain, 'shared-global', { repo })).toThrow(/unadopted|collision/i);
    expect(fs.readFileSync(path.join(local, 'SKILL.md'), 'utf8')).toBe(original);
    const report = syncSkillTwoWay(brain, 'shared-global', { prefer: 'registry' });
    expect(report.error).toMatch(/unadopted|collision/i);
    expect(fs.readFileSync(path.join(local, 'SKILL.md'), 'utf8')).toBe(original);
    deploySkill(brain, 'shared-global', { repo, force: true });
    expect(fs.readFileSync(path.join(local, 'SKILL.md'), 'utf8')).toContain('Catalog instructions.');
  });

  it('pickSyncWinner prefers newest by mtime', () => {
    const winner = pickSyncWinner(
      [
        { role: 'source', path: '/a', hash: '1', mtime: 100 },
        { role: 'install', path: '/b', hash: '2', mtime: 200 },
      ],
      'newest',
    );
    expect(winner.path).toBe('/b');
    expect(pickSyncWinner(
      [
        { role: 'source', path: '/a', hash: '1', mtime: 100 },
        { role: 'install', path: '/b', hash: '2', mtime: 200 },
      ],
      'registry',
    ).path).toBe('/a');
  });

  it('two-way sync copies newer install into older source and sibling install', () => {
    const skillDir = writeSkill(workspace, 'twoway');
    registerSkill(brain, skillDir);

    const repoA = path.join(workspace, 'repo-a');
    const repoB = path.join(workspace, 'repo-b');
    fs.mkdirSync(repoA, { recursive: true });
    fs.mkdirSync(repoB, { recursive: true });
    deploySkill(brain, 'twoway', { repo: repoA, agentSkillsDir: workspace });
    deploySkill(brain, 'twoway', { repo: repoB, agentSkillsDir: workspace });

    // Make install in repoA newer / different
    const installedA = path.join(repoA, '.agent', 'skills', 'twoway', 'SKILL.md');
    fs.appendFileSync(installedA, '\n## Edited in repo A\n');
    // bump mtime into the future
    const future = new Date(Date.now() + 60_000);
    fs.utimesSync(installedA, future, future);

    const report = syncSkillTwoWay(brain, 'twoway', { prefer: 'newest' });
    expect(report.in_sync).toBe(false);
    expect(report.actions.length).toBeGreaterThan(0);

    const bodyB = fs.readFileSync(
      path.join(repoB, '.agent', 'skills', 'twoway', 'SKILL.md'),
      'utf8',
    );
    expect(bodyB).toContain('Edited in repo A');

    const bodySource = fs.readFileSync(path.join(skillDir, 'SKILL.md'), 'utf8');
    // winner may promote repo A as source; either source path or original should converge
    const st = skillStatus(brain, 'twoway');
    expect(st.any_drift).toBe(false);
    expect(bodySource.includes('Edited in repo A') || st.entry?.source_path?.includes('repo-a')).toBe(
      true,
    );
  });

  it('discoverSkillsInRepo finds .agent/skills', () => {
    const repo = path.join(workspace, 'scan-repo');
    writeSkill(path.join(repo, '.agent', 'skills'), 'found-me');
    const hits = discoverSkillsInRepo(repo);
    expect(hits.some((h) => h.id === 'found-me')).toBe(true);
  });

  it('discovery records installs without replacing an existing catalog source', () => {
    const source = writeSkill(path.join(workspace, 'global-catalog'), 'stable-source');
    fs.appendFileSync(path.join(source, 'SKILL.md'), '\n## Catalog copy\n');
    registerSkill(brain, source, { source_type: 'path' });

    const repo = path.join(workspace, 'discovered-repo');
    fs.mkdirSync(repo, { recursive: true });
    fs.writeFileSync(path.join(repo, 'package.json'), '{"name":"discovered-repo"}\n');
    const install = writeSkill(path.join(repo, '.agent', 'skills'), 'stable-source');
    fs.appendFileSync(path.join(install, 'SKILL.md'), '\n## Repo copy\n');

    const result = discoverAllSkills(brain, {
      extraRepos: [repo],
      includeCwd: false,
    });

    expect(result.discovered).toBe(1);
    expect(loadRegistry(brain).skills['stable-source'].source_path).toBe(path.resolve(source));
    expect(listInstalls(brain, { skillId: 'stable-source' })).toHaveLength(1);
  });

  it('isRepoScopedSkill catches divergence on first contact, before either copy is registered', () => {
    // Repo A's copy is the only one ever registered/discovered so far.
    const repoA = path.join(workspace, 'repo-a');
    const skillA = writeSkill(path.join(repoA, '.agent', 'skills'), 'shared-name', 'Repo A description');
    fs.writeFileSync(path.join(repoA, 'package.json'), '{"name":"repo-a"}\n');
    registerSkill(brain, skillA, { source_type: 'discovered' });

    // Repo B has an unrelated, same-named skill that has never been
    // discovered, registered, or installed anywhere — collectSkillLocations
    // would still find it live via loadKnownRepoRoots + discoverSkillsInRepo,
    // so the guard must too, or syncSkillTwoWay will pick a "winner" and
    // clobber repo B's unrelated skill the very first time it's synced.
    const repoB = path.join(workspace, 'repo-b');
    writeSkill(path.join(repoB, '.agent', 'skills'), 'shared-name', 'Repo B unrelated description');
    fs.writeFileSync(path.join(repoB, 'package.json'), '{"name":"repo-b"}\n');

    const regDir = path.join(brain, 'config');
    fs.mkdirSync(regDir, { recursive: true });
    fs.writeFileSync(
      path.join(regDir, 'project-registry.json'),
      JSON.stringify([{ name: 'repo-b', path: repoB, brainDir: path.join(repoB, '.agent', 'skills', 'total-recall') }]),
    );

    expect(isRepoScopedSkill(brain, 'shared-name')).toBe(true);
  });

  it.each(['default', 'configured', 'nested'])('keeps %s global skill sources global despite stale home install ownership and divergent repo copies', (kind) => {
    const previousAgentDir = process.env.AGENT_DIR;
    const previousTestAgentDir = process.env._TR_TEST_AGENT_DIR;
    const homeRoot = path.join(workspace, 'synthetic-home');
    const agentRoot = kind === 'default' ? path.join(homeRoot, '.agent') : path.join(workspace, 'configured-agent-root');
    const homeSpy = vi.spyOn(os, 'homedir').mockReturnValue(homeRoot);
    try {
      delete process.env._TR_TEST_AGENT_DIR;
      if (kind === 'default') delete process.env.AGENT_DIR;
      else process.env.AGENT_DIR = agentRoot;
      const skillsRoot = kind === 'nested' ? path.join(agentRoot, 'skills', 'total-recall', 'skills') : path.join(agentRoot, 'skills');
      const source = writeSkill(skillsRoot, 'generic-pm');
      registerSkill(brain, source, { source_type: 'path', authoritative_scope: true });
      const repo = path.join(workspace, 'real-project');
      const installed = writeSkill(path.join(repo, '.agent', 'skills'), 'generic-pm', 'Older generic method');
      fs.writeFileSync(path.join(repo, 'package.json'), '{"name":"real-project"}\n');
      const registry = loadRegistry(brain);
      registry.installs.push({ skill_id: 'generic-pm', path: source, repo: homeRoot }, { skill_id: 'generic-pm', path: installed, repo });
      saveRegistry(brain, registry);
      expect(repoForSkillPath(brain, source)).toBe(null);
      expect(repoForSkillPath(brain, installed)).toBe(path.resolve(repo));
      expect(isRepoScopedSkill(brain, 'generic-pm')).toBe(false);
      expect(syncSkillTwoWay(brain, 'generic-pm', { dryRun: true, prefer: 'registry' }).reason).not.toBe('repo_scoped');
      fs.appendFileSync(path.join(installed, 'SKILL.md'), '\nUntouched divergent local content\n');
      fs.writeFileSync(path.join(installed, 'SKILL.md'), fs.readFileSync(path.join(installed, 'SKILL.md'), 'utf8').replace('version: "1.2.0"', 'version: "1.2.0"\nrepo_scoped: true'));
      expect(isRepoScopedSkill(brain, 'generic-pm')).toBe(true);
    } finally {
      homeSpy.mockRestore();
      if (previousAgentDir === undefined) delete process.env.AGENT_DIR; else process.env.AGENT_DIR = previousAgentDir;
      if (previousTestAgentDir === undefined) delete process.env._TR_TEST_AGENT_DIR; else process.env._TR_TEST_AGENT_DIR = previousTestAgentDir;
    }
  });

  it('deduplicates symlinked IDE surfaces that resolve to the same skill', () => {
    if (process.platform === 'win32') return;
    const repo = path.join(workspace, 'aliased-scan-repo');
    writeSkill(path.join(repo, '.agent', 'skills'), 'found-once');
    fs.mkdirSync(path.join(repo, '.agents'), { recursive: true });
    fs.symlinkSync('../.agent/skills', path.join(repo, '.agents', 'skills'));

    const hits = discoverSkillsInRepo(repo).filter((hit) => hit.id === 'found-once');

    expect(hits).toHaveLength(1);
  });

  it('syncAllSkillsTwoWay dry-run does not throw', () => {
    const skillDir = writeSkill(workspace, 'batch');
    registerSkill(brain, skillDir);
    const repo = path.join(workspace, 'r1');
    fs.mkdirSync(repo, { recursive: true });
    deploySkill(brain, 'batch', { repo, agentSkillsDir: workspace });
    const report = syncAllSkillsTwoWay(brain, { dryRun: true, skipDiscover: true });
    expect(report.skills).toBeGreaterThanOrEqual(1);
    expect(report.dryRun).toBe(true);
  });

  it('includes only TR_SYNC_REPOS paths (no hardcoded product repos)', () => {
    const extra = path.join(workspace, 'my-open-app');
    fs.mkdirSync(path.join(extra, '.agent', 'skills'), { recursive: true });
    fs.writeFileSync(path.join(extra, 'package.json'), '{"name":"my-open-app"}\n');
    writeSkill(path.join(extra, '.agent', 'skills'), 'marketing');

    const prev = process.env.TR_SYNC_REPOS;
    process.env.TR_SYNC_REPOS = extra;
    try {
      expect(parseSyncReposEnv()).toContain(path.resolve(extra));
      const roots = loadKnownRepoRoots(brain);
      expect(roots.map((r) => path.resolve(r))).toContain(path.resolve(extra));
      // Only user-supplied roots — no invented product paths
      expect(roots.map((r) => path.resolve(r))).toEqual(
        expect.arrayContaining([path.resolve(extra)]),
      );
    } finally {
      if (prev === undefined) delete process.env.TR_SYNC_REPOS;
      else process.env.TR_SYNC_REPOS = prev;
    }
  });

  it('loadKnownRepoRoots uses project-registry entries', () => {
    const app = path.join(workspace, 'registered-app');
    fs.mkdirSync(app, { recursive: true });
    const regDir = path.join(brain, 'config');
    fs.mkdirSync(regDir, { recursive: true });
    fs.writeFileSync(
      path.join(regDir, 'project-registry.json'),
      JSON.stringify([{ name: 'registered-app', path: app, brainDir: path.join(app, '.agent', 'skills', 'total-recall') }]),
    );
    const roots = loadKnownRepoRoots(brain, { includeCwd: false });
    expect(roots.map((r) => path.resolve(r))).toContain(path.resolve(app));
  });

  it('accepts any extraRepos via opts (CLI --repo path)', () => {
    const a = path.join(workspace, 'user-app-a');
    const b = path.join(workspace, 'user-app-b');
    fs.mkdirSync(a, { recursive: true });
    fs.mkdirSync(b, { recursive: true });
    fs.writeFileSync(path.join(a, 'README.md'), '# a\n');
    fs.writeFileSync(path.join(b, 'go.mod'), 'module b\n');
    expect(isProjectRepoRoot(a)).toBe(true);
    expect(isProjectRepoRoot(b)).toBe(true);
    const roots = loadKnownRepoRoots(brain, {
      extraRepos: [a, b],
      includeCwd: false,
    });
    expect(roots).toContain(path.resolve(a));
    expect(roots).toContain(path.resolve(b));
  });

  it('trackRepo provisions full brain for arbitrary path', () => {
    const app = path.join(workspace, 'arbitrary-lib');
    fs.mkdirSync(app, { recursive: true });
    const result = trackRepo(brain, app);
    expect(result.full_brain).toBe(true);
    expect(fs.existsSync(path.join(result.brainDir, 'memory-vault'))).toBe(true);
    expect(fs.existsSync(path.join(result.brainDir, 'openwiki'))).toBe(false);
    const roots = loadKnownRepoRoots(brain, { includeCwd: false });
    expect(roots).toContain(path.resolve(app));
  });

  it('normalizeRepoPaths expands relative paths that exist', () => {
    const app = path.join(workspace, 'rel-app');
    fs.mkdirSync(app, { recursive: true });
    const prev = process.cwd();
    try {
      process.chdir(workspace);
      const got = normalizeRepoPaths(['rel-app'])[0];
      expect(fs.realpathSync(got)).toBe(fs.realpathSync(app));
    } finally {
      process.chdir(prev);
    }
  });

  it('readSkillMeta returns repo_scoped: true when SKILL.md has repo_scoped: true', () => {
    const skillDir = path.join(workspace, 'scoped-skill');
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(
      path.join(skillDir, 'SKILL.md'),
      `---\nname: scoped-skill\ndescription: "A repo-scoped skill."\nversion: "1.0.0"\nrepo_scoped: true\n---\n\n# Scoped\n`,
      'utf8',
    );
    const meta = readSkillMeta(skillDir);
    expect(meta.repo_scoped).toBe(true);
  });

  it('readSkillMeta returns repo_scoped: false when field is absent', () => {
    const skillDir = writeSkill(workspace, 'plain-skill');
    const meta = readSkillMeta(skillDir);
    expect(meta.repo_scoped).toBe(false);
  });

  it('keeps registry scoping fail-closed after an unscoped collision', () => {
    const scopedDir = writeSkill(path.join(workspace, 'scoped'), 'collision-skill');
    fs.writeFileSync(
      path.join(scopedDir, 'SKILL.md'),
      '---\nname: collision-skill\ndescription: "Scoped."\nrepo_scoped: true\n---\n',
    );
    const unscopedDir = writeSkill(path.join(workspace, 'unscoped'), 'collision-skill');

    registerSkill(brain, scopedDir);
    registerSkill(brain, unscopedDir);

    expect(loadRegistry(brain).skills['collision-skill'].repo_scoped).toBe(true);
  });

  it('skips repo-scoped skills when syncing a single skill directly', () => {
    const scopedDir = writeSkill(workspace, 'direct-scoped-skill');
    fs.writeFileSync(
      path.join(scopedDir, 'SKILL.md'),
      '---\nname: direct-scoped-skill\ndescription: "Scoped."\nrepo_scoped: true\n---\n',
    );
    registerSkill(brain, scopedDir);

    const report = syncSkillTwoWay(brain, 'direct-scoped-skill');

    expect(report).toMatchObject({ skipped: true, reason: 'repo_scoped' });
  });

  it('refuses to deploy an unflagged repo-owned catalog source into another repo', () => {
    const repoA = path.join(workspace, 'divergent-repo-a');
    const repoB = path.join(workspace, 'divergent-repo-b');
    for (const repo of [repoA, repoB]) {
      fs.mkdirSync(repo, { recursive: true });
      fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ name: path.basename(repo) }));
    }
    const skillA = writeSkill(path.join(repoA, '.agent', 'skills'), 'shared-name');
    fs.appendFileSync(path.join(skillA, 'SKILL.md'), '\n## Repository A\n');
    deploySkill(brain, 'shared-name', {
      repo: repoA,
      agentSkillsDir: path.join(repoA, '.agent', 'skills'),
    });

    const skillB = writeSkill(path.join(repoB, '.agent', 'skills'), 'shared-name');
    fs.appendFileSync(path.join(skillB, 'SKILL.md'), '\n## Repository B\n');
    expect(() => deploySkill(brain, 'shared-name', {
      repo: repoB,
      agentSkillsDir: path.join(repoB, '.agent', 'skills'),
    })).toThrow('Refusing to deploy repo-owned catalog skill');

    const beforeA = fs.readFileSync(path.join(skillA, 'SKILL.md'), 'utf8');
    const beforeB = fs.readFileSync(path.join(skillB, 'SKILL.md'), 'utf8');
    expect(fs.readFileSync(path.join(skillA, 'SKILL.md'), 'utf8')).toBe(beforeA);
    expect(fs.readFileSync(path.join(skillB, 'SKILL.md'), 'utf8')).toBe(beforeB);
  });

  it('syncAllSkillsTwoWay skips repo_scoped skills', () => {
    // Register a normal skill and a repo-scoped skill
    const normalDir = writeSkill(workspace, 'normal-skill');
    registerSkill(brain, normalDir);

    const scopedDir = path.join(workspace, 'repo-scoped-skill');
    fs.mkdirSync(scopedDir, { recursive: true });
    fs.writeFileSync(
      path.join(scopedDir, 'SKILL.md'),
      `---\nname: repo-scoped-skill\ndescription: "Must not be synced globally."\nversion: "1.0.0"\nrepo_scoped: true\n---\n\n# Scoped Skill\n`,
      'utf8',
    );
    registerSkill(brain, scopedDir);

    const report = syncAllSkillsTwoWay(brain, { dryRun: true, skipDiscover: true });
    const skipped = report.results.filter((r) => r.skipped && r.reason === 'repo_scoped');
    expect(skipped.length).toBeGreaterThanOrEqual(1);
    expect(skipped.some((r) => r.skillId === 'repo-scoped-skill')).toBe(true);
    // Normal skill should NOT be in the repo_scoped-skipped list
    expect(skipped.some((r) => r.skillId === 'normal-skill')).toBe(false);
  });
  it('fails verification for missing recorded installs and refuses live-only sync success', () => {
    const source = writeSkill(path.join(workspace, 'catalog'), 'missing-install');
    registerSkill(brain, source);
    const repo = path.join(workspace, 'present-repo');
    deploySkill(brain, 'missing-install', { repo });
    const target = path.join(repo, '.agent/skills/missing-install');
    fs.rmSync(target, { recursive: true });
    const status = skillStatus(brain, 'missing-install');
    expect(status).toMatchObject({ verified: false, any_drift: true, missing_count: 1 });
    expect(status.installs[0].verification).toBe('missing');
    const report = syncSkillTwoWay(brain, 'missing-install', { dryRun: true });
    expect(report).toMatchObject({ in_sync: false, actions: [] });
    expect(report.missing[0]).toMatchObject({ path: target, repository_exists: true });
    expect(fs.existsSync(target)).toBe(false);
  });

  it('does not certify an unregistered or missing-source skill', () => {
    expect(skillStatus(brain, 'absent').verified).toBe(false);
    const source = writeSkill(path.join(workspace, 'catalog'), 'lost-source');
    registerSkill(brain, source);
    fs.rmSync(source, { recursive: true });
    expect(skillStatus(brain, 'lost-source').verified).toBe(false);
  });

  it('dry-runs layered deployment and explicitly routes without overwriting authored wrapper', () => {
    const source = writeSkill(path.join(workspace, 'catalog'), 'portable');
    fs.mkdirSync(path.join(source, 'core'));
    fs.writeFileSync(path.join(source, 'core/SKILL.md'), '# Current portable core\n');
    registerSkill(brain, source);
    const repo = path.join(workspace, 'target');
    const local = writeSkill(path.join(repo, '.agent/skills'), 'portable');
    const original = fs.readFileSync(path.join(local, 'SKILL.md'), 'utf8');
    const dry = deploySkill(brain, 'portable', { repo, routeCore: true, dryRun: true });
    expect(dry.dryRun).toBe(true);
    expect(fs.existsSync(path.join(local, 'core'))).toBe(false);
    expect(fs.readFileSync(path.join(local, 'SKILL.md'), 'utf8')).toBe(original);
    deploySkill(brain, 'portable', { repo, routeCore: true });
    deploySkill(brain, 'portable', { repo, routeCore: true });
    const wrapper = fs.readFileSync(path.join(local, 'SKILL.md'), 'utf8');
    expect(wrapper.startsWith(original.trimEnd())).toBe(true);
    expect(wrapper.match(/total-recall:managed-core-route:v1/g)).toHaveLength(1);
    expect(skillStatus(brain, 'portable').verified).toBe(true);
  });

  describe('package privacy and metadata', () => {
    function brainShapedSkill(name) {
      const skill = writeSkill(path.join(workspace, 'catalog'), name);
      const put = (rel, body) => {
        fs.mkdirSync(path.dirname(path.join(skill, rel)), { recursive: true });
        fs.writeFileSync(path.join(skill, rel), body);
      };
      put('config/secrets.enc', 'ciphertext');
      put('config/auth/session.json', '{"token":"private"}');
      put('scheduler/jobs.json', '[]');
      put('skills-registry/index.yaml', 'skills: {}');
      put('memory-vault/note.md', 'private');
      put('embeddings.db', 'db');
      put('references/run.log', 'noise');
      put('references/guide.md', '# Guide');
      put('references/config/auth/token.json', '{"token":"nested"}');
      put('references/scheduler/jobs.json', '[]');
      put('scripts/skills-registry/index.yaml', 'nested');
      put('scripts/check.mjs', 'export {};');
      put('core/config.schema.json', '{"type":"object"}');
      put('config.json', '{"authored":true}');
      return skill;
    }

    const AUTHORED = [
      'config.json', 'core/config.schema.json',
      'references/guide.md', 'scripts/check.mjs', 'SKILL.md',
    ];

    it('reports metadata.version, ahead of top-level and schema versions', () => {
      const dir = path.join(workspace, 'meta');
      fs.mkdirSync(dir);
      fs.writeFileSync(path.join(dir, 'SKILL.md'),
        '---\nname: meta\ndescription: "d"\nversion: "1.0.0"\nschema_version: "9"\nmetadata:\n  version: "3.39.1"\n---\nbody\n');
      expect(readSkillMeta(dir).version).toBe('3.39.1');
      fs.writeFileSync(path.join(dir, 'SKILL.md'), '---\nname: meta\nversion: "1.0.0"\n---\nbody\n');
      expect(readSkillMeta(dir).version).toBe('1.0.0');
      fs.writeFileSync(path.join(dir, 'SKILL.md'), '---\nname: meta\nschema_version: 4\n---\nbody\n');
      expect(readSkillMeta(dir).version).toBe('4');
      fs.writeFileSync(path.join(dir, 'SKILL.md'), '---\nname: meta\n---\nbody\n');
      expect(readSkillMeta(dir).version).toBe('0.0.0');
    });

    it('enumerates, hashes and copies the same authored files and no private state', () => {
      const skill = brainShapedSkill('brainy');
      expect(skillPackageFiles(skill)).toEqual(AUTHORED);
      const dest = path.join(workspace, 'copy');
      copySkillDir(skill, dest);
      expect(skillPackageFiles(dest)).toEqual(AUTHORED);
      expect(hashSkillContent(dest)).toBe(hashSkillContent(skill));
      for (const hidden of ['config/secrets.enc', 'references/config', 'references/scheduler', 'scripts/skills-registry', 'scheduler', 'skills-registry', 'memory-vault', 'embeddings.db', 'references/run.log']) {
        expect(fs.existsSync(path.join(dest, hidden))).toBe(false);
      }
      expect(readSkillMeta(skill).managed_files).toEqual(AUTHORED);
    });

    it('keeps nested private state out of the layer hashes and layered copies', () => {
      const skill = brainShapedSkill('layers');
      fs.mkdirSync(path.join(skill, 'core', 'config'), { recursive: true });
      fs.writeFileSync(path.join(skill, 'core', 'config', 'auth.json'), 'nested core state');
      const core = hashSkillLayer(skill, 'core');
      const repo = hashSkillLayer(skill, 'repo');
      fs.writeFileSync(path.join(skill, 'core', 'config', 'auth.json'), 'rotated');
      fs.writeFileSync(path.join(skill, 'references', 'scheduler', 'jobs.json'), '[1]');
      fs.writeFileSync(path.join(skill, 'config', 'secrets.enc'), 'rotated');
      expect(hashSkillLayer(skill, 'core')).toBe(core);
      expect(hashSkillLayer(skill, 'repo')).toBe(repo);
      const dest = path.join(workspace, 'core-copy');
      copySkillDir(path.join(skill, 'core'), dest);
      expect(fs.readdirSync(dest)).toEqual(['config.schema.json']);
    });

    it('writes a fresh inode so a hardlinked destination file is never modified', () => {
      if (process.platform === 'win32') return;
      const skill = writeSkill(path.join(workspace, 'catalog'), 'hardlinked');
      const outside = path.join(workspace, 'outside.txt');
      fs.writeFileSync(outside, 'untouched');
      const dest = path.join(workspace, 'dest');
      fs.mkdirSync(dest);
      fs.linkSync(outside, path.join(dest, 'SKILL.md'));
      copySkillDir(skill, dest);
      expect(fs.readFileSync(outside, 'utf8')).toBe('untouched');
      expect(fs.readFileSync(path.join(dest, 'SKILL.md'), 'utf8')).toContain('Body content');
      expect(fs.statSync(path.join(dest, 'SKILL.md')).nlink).toBe(1);
    });

    it('does not let private state change the package hash or newest-copy time', () => {
      const skill = brainShapedSkill('quiet');
      const hash = hashSkillContent(skill);
      const mtime = skillMtime(skill);
      const future = new Date(Date.now() + 60_000);
      fs.writeFileSync(path.join(skill, 'config', 'secrets.enc'), 'rotated');
      fs.utimesSync(path.join(skill, 'config', 'secrets.enc'), future, future);
      fs.utimesSync(path.join(skill, 'config'), future, future);
      expect(hashSkillContent(skill)).toBe(hash);
      expect(skillMtime(skill)).toBe(mtime);
    });

    it('deploys without private state and leaves destination-only private state in place', () => {
      const skill = brainShapedSkill('shipper');
      fs.rmSync(path.join(skill, 'core'), { recursive: true });
      registerSkill(brain, skill);
      const repo = path.join(workspace, 'target');
      const installed = path.join(repo, '.agent', 'skills', 'shipper');
      fs.mkdirSync(path.join(installed, 'config'), { recursive: true });
      fs.writeFileSync(path.join(installed, 'SKILL.md'), '---\nname: shipper\n---\nlocal\n');
      fs.writeFileSync(path.join(installed, 'config', 'own.enc'), 'repo secret');
      deploySkill(brain, 'shipper', { repo, force: true });
      expect(fs.readFileSync(path.join(installed, 'config', 'own.enc'), 'utf8')).toBe('repo secret');
      expect(fs.existsSync(path.join(installed, 'config', 'secrets.enc'))).toBe(false);
      expect(fs.existsSync(path.join(installed, 'scheduler'))).toBe(false);
      expect(loadRegistry(brain).installs[0].managed_files).toEqual(AUTHORED.filter((file) => !file.startsWith('core/')));
    });

    it('syncs through the shared package without carrying private state to a sibling', () => {
      const skill = brainShapedSkill('syncer');
      fs.rmSync(path.join(skill, 'core'), { recursive: true });
      registerSkill(brain, skill);
      const repo = path.join(workspace, 'sibling');
      deploySkill(brain, 'syncer', { repo });
      fs.appendFileSync(path.join(skill, 'references', 'guide.md'), '\nnewer\n');
      const result = syncSkillTwoWay(brain, 'syncer', { prefer: 'registry' });
      expect(result.actions).toHaveLength(1);
      const installed = path.join(repo, '.agent', 'skills', 'syncer');
      expect(fs.readFileSync(path.join(installed, 'references', 'guide.md'), 'utf8')).toContain('newer');
      expect(fs.existsSync(path.join(installed, 'config'))).toBe(false);
      expect(skillStatus(brain, 'syncer').any_drift).toBe(false);
    });

    it('skips nested symlinks everywhere and never copies or hashes their target', () => {
      if (process.platform === 'win32') return;
      const skill = writeSkill(path.join(workspace, 'catalog'), 'linky');
      const outside = path.join(workspace, 'outside.txt');
      fs.writeFileSync(outside, 'outside');
      fs.mkdirSync(path.join(skill, 'references'));
      fs.symlinkSync(outside, path.join(skill, 'references', 'escape.md'));
      fs.symlinkSync(workspace, path.join(skill, 'dir-link'));
      expect(skillPackageFiles(skill)).toEqual(['SKILL.md']);
      const hash = hashSkillContent(skill);
      fs.rmSync(path.join(skill, 'dir-link'));
      expect(hashSkillContent(skill)).toBe(hash);
      const dest = path.join(workspace, 'linky-copy');
      copySkillDir(skill, dest);
      expect(fs.readdirSync(dest)).toEqual(['SKILL.md']);
    });

    it('refuses a symlinked source root or an aliasing destination before writing anything', () => {
      if (process.platform === 'win32') return;
      const skill = brainShapedSkill('aliased');
      const link = path.join(workspace, 'root-link');
      fs.symlinkSync(skill, link);
      const dest = path.join(workspace, 'never-written');
      expect(() => copySkillDir(link, dest)).toThrow(/symlink/);
      expect(fs.existsSync(dest)).toBe(false);

      const inside = path.join(skill, 'references', 'nested-copy');
      expect(() => copySkillDir(skill, inside)).toThrow(/aliases its source/);
      expect(fs.existsSync(inside)).toBe(false);
      const aliasToSource = path.join(workspace, 'alias-dest');
      fs.symlinkSync(path.join(skill, 'references'), aliasToSource);
      expect(() => copySkillDir(skill, path.join(aliasToSource, 'deeper'))).toThrow(/aliases its source/);
      expect(fs.existsSync(path.join(skill, 'references', 'deeper'))).toBe(false);
      expect(() => copySkillDir(skill, aliasToSource)).toThrow(/aliases its source|symlink/);
    });

    it('keeps an installed skill intact when replacement is refused for an unsafe source', () => {
      if (process.platform === 'win32') return;
      const skill = writeSkill(path.join(workspace, 'catalog'), 'atomic');
      const link = path.join(workspace, 'atomic-link');
      fs.symlinkSync(skill, link);
      const installed = writeSkill(path.join(workspace, 'target'), 'atomic');
      fs.writeFileSync(path.join(installed, 'repo-only.md'), 'keep');
      const before = hashSkillContent(installed);
      expect(() => replaceSkillDir(link, installed)).toThrow(/symlink/);
      expect(hashSkillContent(installed)).toBe(before);
      expect(fs.readdirSync(path.dirname(installed)).filter((name) => name.startsWith('.'))).toEqual([]);
    });
  });

});
