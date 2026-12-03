import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { readOwnerSkill, resolveTaskSkills, taskSkillBindings } from './task-skills.mjs';
import { capsuleResponse, compileContext } from './context-compiler.mjs';

const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const example = content => {
  const files = [{ path: 'SKILL.md', mode: 0o644, sha256: digest(content) }];
  return { status: 'exported', skillId: 'guide', scope: 'global', content,
    source: { path: '/fixture/guide', revision: digest(JSON.stringify(files)), files } };
};
const projectRoot = process.cwd();
const plugin = { id: 'skill-manager', valid: true, manifest: { cli: { subcommands: [{ name: 'export', effect: 'read' }] } } };
const runtimePlugin = { ...plugin, manifest: { ...plugin.manifest, runtime: { modules: { 'task-skills': 'task-skills.mjs' } } } };
const request = { query: 'Use the guide', actions: ['read'], projectRoot };

it('verifies both owner layers and renders and binds their exact revisions in order', async () => {
  const shared = example('Shared instructions');
  const local = example('Repository instructions');
  const result = { status: 'ready', skills: [{ skillId: 'guide', layers: [
    { scope: 'global', source: shared.source, content: shared.content },
    { scope: 'repository', source: { ...local.source, path: '/fixture/repo/guide', view: 'repository-layer' }, content: local.content },
  ] }] };
  const owner = vi.fn().mockResolvedValue(result);
  const selection = await resolveTaskSkills(request, { discover: () => [runtimePlugin], load: async () => ({ resolveTaskSkills: owner }) });
  expect(owner).toHaveBeenCalledWith(request);
  expect(selection.status, selection.detail).toBe('ready');
  const held = { slug: 'guide-rule', body: 'Preserve the guide rule.', status: 'active', category: 'invariants', routes_to_skills: ['guide'] };
  const unrelated = { ...held, slug: 'other-rule', body: 'Other skill rule.', routes_to_skills: ['other'] };
  const capsule = capsuleResponse(await compileContext({ nodes: [held, unrelated], includeKnowledge: false, skillSelection: selection, projectRoot }));
  expect(capsule.context).toContain('Preserve the guide rule.');
  expect(capsule.context).not.toContain('Other skill rule.');
  expect(capsule.context.indexOf(shared.content)).toBeLessThan(capsule.context.indexOf(local.content));
  expect(capsule.stats.task_skills.skills.map(row => row.revision)).toEqual([shared.source.revision, local.source.revision]);
  expect(taskSkillBindings(selection.skills)).toEqual([
    { skillId: 'guide', scope: 'global', path: shared.source.path, revision: shared.source.revision },
    { skillId: 'guide', scope: 'repository', path: '/fixture/repo/guide', revision: local.source.revision, view: 'repository-layer' },
  ]);
  result.skills[0].layers[1].content = 'Changed after the owner computed the digest';
  await expect(resolveTaskSkills(request, { discover: () => [runtimePlugin], load: async () => ({ resolveTaskSkills: owner }) }))
    .resolves.toMatchObject({ status: 'unavailable', skills: [], detail: expect.stringContaining('did not match its source revision') });
});

it('honors an empty ready owner selection without consulting the advisory router', async () => {
  const resolveRoute = vi.fn();
  const selection = await resolveTaskSkills(request, {
    discover: () => [runtimePlugin], load: async () => ({ resolveTaskSkills: async () => ({ status: 'ready', skills: [] }) }), resolveRoute,
  });
  expect(selection).toEqual({ status: 'ready', skills: [] });
  expect(resolveRoute).not.toHaveBeenCalled();
});

it('requests JSON and preserves the structured failure code from the owner', async () => {
  const run = vi.fn().mockResolvedValue({ ok: false, stdout: JSON.stringify({ ok: false, code: 'UNAUTHORIZED_SCOPE', error: 'Outside authorized roots' }) });
  await expect(readOwnerSkill('guide', 'repository', projectRoot, { discover: () => [plugin], run }))
    .rejects.toMatchObject({ code: 'UNAUTHORIZED_SCOPE', message: 'Outside authorized roots' });
  expect(run.mock.calls[0][1].args).toEqual(['guide', '--scope', 'repository', '--repo', projectRoot, '--json']);
});

it('rejects instruction text that differs from its revision proof', async () => {
  const run = vi.fn().mockResolvedValue({ ok: true, stdout: JSON.stringify({ ...example('Canonical'), content: 'Different text' }) });
  await expect(readOwnerSkill('guide', 'global', projectRoot, { discover: () => [plugin], run })).rejects.toThrow('did not match its source revision');
});

it.runIf(process.env.TR_RRB10_VERIFY_OWNER === '1')('verifies real CLI skill delivery and abstention', () => {
  const bin = path.join(projectRoot, 'bin', 'total-recall.mjs');
  const env = { ...process.env };
  // This opt-in check uses the machine's existing owner auth in real CLI processes.
  delete env._TR_TEST_AGENT_DIR;
  delete env.TR_SECRETS_NO_KEYCHAIN;
  const context = (cwd, query) => {
    const command = spawnSync(process.execPath, [bin, 'context', query, '--project', '--action', 'read', '--rules-only', '--format', 'json'],
      { cwd, env, encoding: 'utf8' });
    expect(command.status, command.stderr).toBe(0);
    const capsule = JSON.parse(command.stdout);
    const selection = capsule.stats.task_skills;
    expect(selection.status, capsule.context.split('\n').find(line => line.startsWith('Skill Manager could'))).toBe('ready');
    return capsule;
  };
  const selected = context(projectRoot, 'Use skill-manager to export a canonical skill and preview a revision-checked update');
  expect(selected.stats.task_skills).toMatchObject({ status: 'ready', skills: [
    { skillId: 'skill-manager', scope: 'global', revision: expect.stringMatching(/^[a-f0-9]{64}$/) },
  ] });
  expect(selected.context).toContain('## Skill: skill-manager');
  const unrelated = context(projectRoot, 'Calculate the sum of 17 and 24');
  expect(unrelated.stats.task_skills).toEqual({ status: 'ready', skills: [] });
  expect(unrelated.context).not.toContain('## Skill:');
  if (process.env.TR_RRB10_PLUGIN_PROJECT) {
    const repository = context(process.env.TR_RRB10_PLUGIN_PROJECT, 'Use plugin-manager to inspect plugin inventory and manage plugin lifecycle');
    expect(repository.stats.task_skills).toMatchObject({ status: 'ready', skills: [
      { skillId: 'plugin-manager', scope: 'repository', revision: expect.stringMatching(/^[a-f0-9]{64}$/) },
    ] });
    expect(repository.context).toContain('## Skill: plugin-manager');
  }
  const layeredSkill = process.env.TR_RRB10_LAYERED_SKILL;
  if (layeredSkill) {
    const layered = context(process.env.TR_RRB10_LAYERED_PROJECT || projectRoot, `Use the ${layeredSkill} skill`);
    const bindings = layered.stats.task_skills.skills;
    expect(bindings.map(({ skillId, scope }) => [skillId, scope])).toEqual([[layeredSkill, 'global'], [layeredSkill, 'repository']]);
    expect(bindings[0].revision).toMatch(/^[a-f0-9]{64}$/);
    expect(bindings[1].revision).toMatch(/^[a-f0-9]{64}$/);
    expect(bindings[0].revision).not.toBe(bindings[1].revision);
    const headings = bindings.map(({ scope, revision }) => `## Skill: ${layeredSkill} (${scope}, revision ${revision})`);
    expect(layered.context).toContain(headings[0]);
    expect(layered.context).toContain(headings[1]);
    expect(layered.context.indexOf(headings[0])).toBeLessThan(layered.context.indexOf(headings[1]));
  }
});
