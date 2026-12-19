import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { matchesTaskSkillQuery, readOwnerSkill, resolveTaskSkills, withStartupSkill, taskSkillBindings } from './task-skills.mjs';
import { capsuleResponse, compileContext } from './context-compiler.mjs';
import { ensureRequiredPlugins } from './required-plugins.mjs';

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

it('loads Total Recall once even for unrelated tasks and keeps specialist skills', async () => {
  const main = { ...example('Always use Total Recall'), skillId: 'total-recall' };
  const read = vi.fn().mockResolvedValue(main);
  const guide = example('Specialist');
  for (const skills of [[], [guide], [guide, main]]) {
    const result = await withStartupSkill({ status: 'ready', skills }, projectRoot, read);
    expect(result.skills).toEqual(skills.length ? [main, guide] : [main]);
  }
  expect(read).toHaveBeenCalledTimes(2);
  expect(read).toHaveBeenCalledWith('total-recall', 'global', projectRoot);
});

it('keeps installed startup instructions when routing is unavailable and budget is small', async () => {
  const skillSelection = { status: 'unavailable', detail: 'offline', skills: [], installedMain: 'Use the installed guide.' };
  const result = await compileContext({ query: 'Add two numbers', nodes: [], actions: ['read'],
    includeKnowledge: false, includeLocalAttention: false, budget: { total: 1 }, skillSelection });
  expect(result.context).toContain('## Skill: total-recall (installed)');
  expect(result.context).toContain('Use the installed guide.');
});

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

it('does not match unrelated global skills like hermes on generic messaging words in other plugin repos', async () => {
  const makeSkill = (skillId, scope, description) => {
    const content = `---\nname: ${skillId}\ndescription: ${description}\n---\n# ${skillId}\nInstructions.\n`;
    const files = [{ path: 'SKILL.md', mode: 0o644, sha256: digest(content) }];
    return {
      skillId,
      scope,
      content,
      source: { path: `/fixture/${scope}/${skillId}`, revision: digest(JSON.stringify(files)), files },
    };
  };
  const hermes = makeSkill(
    'hermes',
    'global',
    'Operate Hermes agent messaging platform, gateway channels, sessions, notifications, and CLI configuration.',
  );
  const owner = vi.fn().mockResolvedValue({ status: 'ready', skills: [hermes] });

  // Generic messaging/session/plugin tasks in another plugin repo must NOT match global hermes.
  for (const query of [
    'Fix messaging delivery and session handling in notifications plugin',
    'Update plugin messaging gateway channels and webhook routing',
    'Debug agent messaging status and chat session config',
  ]) {
    const selection = await resolveTaskSkills(
      { query, actions: ['read', 'edit', 'test'], projectRoot: '/tmp/tr-plugin-notifications' },
      { discover: () => [runtimePlugin], load: async () => ({ resolveTaskSkills: owner }) },
    );
    expect(selection, query).toEqual({ status: 'ready', skills: [] });
  }

  // Explicitly naming hermes MUST still match.
  const explicit = await resolveTaskSkills(
    { query: 'Configure hermes gateway messaging', actions: ['read', 'edit'], projectRoot: '/tmp/tr-plugin-notifications' },
    { discover: () => [runtimePlugin], load: async () => ({ resolveTaskSkills: owner }) },
  );
  expect(explicit.status).toBe('ready');
  expect(explicit.skills.map(s => s.skillId)).toEqual(['hermes']);

  // Specific domain overlap (>=3 non-generic terms) still matches a global skill without naming it.
  const invoice = makeSkill(
    'ledger-bookkeeper',
    'global',
    'Reconcile quarterly invoices using double entry bookkeeping ledgers.',
  );
  expect(matchesTaskSkillQuery(invoice, 'Reconcile quarterly invoices using double entry')).toBe(true);
  expect(matchesTaskSkillQuery(invoice, 'Fix messaging delivery in plugin')).toBe(false);
  const remote = makeSkill('vibebrain-remote', 'global',
    '"Touch-first remote for a mesh node: prompt, upload, settings and every plugin Home."');
  expect(matchesTaskSkillQuery(remote, 'Improve the first capsule for every task and session')).toBe(false);
  expect(matchesTaskSkillQuery(remote, 'Inspect VibeBrain Remote')).toBe(true);
  expect(matchesTaskSkillQuery(remote, 'Touch upload on the mesh')).toBe(true);

  // Repository-scoped skill matches on >=2 specific domain terms, but not on generic words alone.
  const repoSkill = makeSkill(
    'payroll-sync',
    'repository',
    'Reconcile biweekly payroll deductions and tax withholdings.',
  );
  expect(matchesTaskSkillQuery(repoSkill, 'Reconcile biweekly payroll')).toBe(true);
  expect(matchesTaskSkillQuery(repoSkill, 'Fix plugin messaging sync config')).toBe(false);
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
    { skillId: 'total-recall', scope: 'global' },
    { skillId: 'skill-manager', scope: 'global', revision: expect.stringMatching(/^[a-f0-9]{64}$/) },
  ] });
  expect(selected.context).toContain('## Skill: skill-manager');
  const unrelated = context(projectRoot, 'Calculate the sum of 17 and 24');
  expect(unrelated.stats.task_skills.skills.map(s => s.skillId)).toEqual(['total-recall']);
  expect(unrelated.context.match(/## Skill: total-recall /g)).toHaveLength(1);
  if (process.env.TR_RRB10_PLUGIN_PROJECT) {
    const repository = context(process.env.TR_RRB10_PLUGIN_PROJECT, 'Use plugin-manager to inspect plugin inventory and manage plugin lifecycle');
    expect(repository.stats.task_skills).toMatchObject({ status: 'ready', skills: [
      { skillId: 'total-recall', scope: 'global' },
      { skillId: 'plugin-manager', scope: 'repository', revision: expect.stringMatching(/^[a-f0-9]{64}$/) },
    ] });
    expect(repository.context).toContain('## Skill: plugin-manager');
  }
  const layeredSkill = process.env.TR_RRB10_LAYERED_SKILL;
  if (layeredSkill) {
    const layered = context(process.env.TR_RRB10_LAYERED_PROJECT || projectRoot, `Use the ${layeredSkill} skill`);
    const bindings = layered.stats.task_skills.skills.filter(s => s.skillId === layeredSkill);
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

// Set the enrolled local mesh node to exercise owner writes in a disposable brain.
const fixtureNode = process.env.TR_RRB10_LAYERED_NODE;
it.runIf(Boolean(fixtureNode))('exercises bundled owner refresh and two authored repository layers through the CLI', () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tr-layered-owner-')));
  const home = path.join(root, 'home');
  const shared = path.join(home, '.agent', 'skills', 'total-recall');
  const canonical = path.join(home, '.agent', 'skills', 'invoice-workflow');
  const bin = path.join(projectRoot, 'bin', 'total-recall.mjs');
  const env = { ...process.env, HOME: home, TR_SECRETS_NO_KEYCHAIN: '1' };
  delete env.AGENT_DIR;
  delete env._TR_TEST_AGENT_DIR;
  const run = (cwd, ...args) => {
    const result = spawnSync(process.execPath, [bin, ...args], { cwd, env, encoding: 'utf8', timeout: 12_000 });
    expect(result.status, `${args.join(' ')}\n${result.stdout}\n${result.stderr}`).toBe(0);
    return result.stdout;
  };
  const write = (file, value) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, value);
  };
  const body = (text, scoped) => `---\nname: invoice-workflow\ndescription: Reconcile invoices using double entry.\nrepo_scoped: ${scoped}\n---\n${text}\n`;
  try {
    ensureRequiredPlugins(shared, { sharedBrainDir: shared });
    write(path.join(canonical, 'SKILL.md'), body('Read the shared invoice workflow.', false));
    write(path.join(canonical, 'core', 'SKILL.md'), '# Shared invoice process\n\nReconcile by invoice.\n');
    const config = path.join(root, 'config.json');
    write(config, JSON.stringify({ node: fixtureNode, autoApply: false, maxTokens: 2_000,
      roots: [{ scope: 'global', path: path.dirname(canonical) }] }));
    run(home, 'skill-manager', 'configure', config, '--json');
    // Use the native register and deploy operations that create adopted install receipts.
    run(home, 'skill', 'register', canonical, '--global');
    const repos = ['branch', 'region'].map(name => ({
      cwd: path.join(root, name),
      name,
      instruction: `Use the ${name} ledger.`,
    }));
    for (const repo of repos) {
      const localSkills = path.join(repo.cwd, '.agent', 'skills');
      fs.mkdirSync(path.join(localSkills, 'total-recall', 'memory-vault'), { recursive: true });
      write(path.join(localSkills, 'invoice-workflow', 'SKILL.md'), body(repo.instruction, true));
      run(home, 'skill', 'deploy', 'invoice-workflow', '--global', '--repo', repo.cwd, '--route-core');
    }
    const context = (repo, query = 'Use the invoice workflow') =>
      JSON.parse(run(repo.cwd, 'context', query, '--project', '--action', 'read', '--rules-only', '--format', 'json'));
    const assertLayers = (repo, other, sharedText, revision) => {
      const capsule = context(repo);
      const selection = capsule.stats.task_skills;
      expect(selection.status, capsule.context).toBe('ready');
      expect(selection.skills).toEqual([
        { skillId: 'invoice-workflow', scope: 'global', revision },
        { skillId: 'invoice-workflow', scope: 'repository', revision: expect.stringMatching(/^[a-f0-9]{64}$/) },
      ]);
      expect(capsule.context).not.toContain(other.instruction);
      expect(capsule.context).toContain(sharedText);
      expect(capsule.context).toContain(repo.instruction);
      expect(capsule.context.indexOf(sharedText)).toBeLessThan(capsule.context.indexOf(repo.instruction));
      return selection.skills[1].revision;
    };
    const before = JSON.parse(run(home, 'skill-manager', 'export', 'invoice-workflow', '--scope', 'global', '--json')).source.revision;
    const local = repos.map((repo, index) => assertLayers(repo, repos[1 - index], 'Reconcile by invoice.', before));
    expect(local[0]).not.toBe(local[1]);
    const patch = path.join(root, 'patch.json');
    write(patch, JSON.stringify({ expectedRevision: before, provenance: 'layered-cli-test',
      before: 'Reconcile by invoice.', after: 'Reconcile by invoice and receipt.' }));
    const update = JSON.parse(run(home, 'skill-manager', 'update-apply', 'invoice-workflow', '--scope', 'global', '--patch', patch, '--json'));
    expect(update.source.revision).not.toBe(before);
    expect(update.projections.map(row => [row.status, row.revision])).toEqual(
      repos.map(() => ['refreshed', update.source.revision]));
    expect(repos.map((repo, index) => assertLayers(repo, repos[1 - index],
      'Reconcile by invoice and receipt.', update.source.revision))).toEqual(local);
    expect(context(repos[0], 'Calculate the sum of 17 and 24').stats.task_skills).toEqual({ status: 'ready', skills: [] });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 60_000);
