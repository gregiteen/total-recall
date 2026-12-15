// @vitest-environment node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { manageBinding } from '../../scaffold/.agent/skills/total-recall/plugins/automations/bindings.mjs';
import { buildCliSemanticIndex, queryCliSemanticIndex } from './cli-semantic-index.mjs';
import { listSurfaceCommands } from './command-surface.mjs';
import { composedCommandDirectoriesWithProviders, resolveComposedCommand } from './composed-command-resolution.mjs';
import { buildPluginCatalogWithProviders } from './plugin-catalog.mjs';
import { PACKAGE_ROOT } from './plugin-loader.mjs';
import { buildRulesBlock } from './surface.mjs';

let root, project, pluginsDir;
function write(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return file;
}

function provider(id, moduleSource, { declaration = 'provider.mjs#provide', version = '1.0.0' } = {}) {
  const dir = path.join(pluginsDir, id);
  write(path.join(dir, 'plugin.json'), JSON.stringify({
    id, name: id, version, description: 'Composed directory fixture', scaffold: true,
    cli: { command_directories: declaration },
  }));
  if (moduleSource) write(path.join(dir, 'provider.mjs'), moduleSource);
  return dir;
}

function snapshot(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)).map(entry => {
    const file = path.join(dir, entry.name);
    const contents = entry.isDirectory() ? snapshot(file) : entry.isSymbolicLink() ? fs.readlinkSync(file) : fs.readFileSync(file);
    return [entry.name, fs.lstatSync(file).mode, contents];
  });
}

function cli(...args) {
  return spawnSync(process.execPath, [path.join(PACKAGE_ROOT, 'bin/total-recall.mjs'), ...args], {
    cwd: project, env: { ...process.env, AGENT_DIR: path.join(root, 'shared-agent') }, encoding: 'utf8', timeout: 30000, maxBuffer: 16 * 1024 * 1024,
  });
}

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tr-command-providers-')));
  project = path.join(root, 'workspace');
  pluginsDir = path.join(root, 'shared-agent/skills/total-recall/plugins');
  fs.mkdirSync(project);
  vi.stubEnv('TR_RUNTIME_PLUGINS_DIR', pluginsDir);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true });
});

describe('plugin composed-command directories', () => {
  it('passes the target cwd and orders provider and legacy directories within each scope', async () => {
    const scopes = ['project', 'group', 'global'];
    const legacyDirs = scopes.map(scope => ({ scope, dir: path.join(root, `legacy-${scope}`) }));
    const provided = [...scopes].reverse().map(scope => ({ scope, dir: path.join(root, `provided-${scope}`) }));
    for (const { dir } of [...legacyDirs, ...provided]) write(path.join(dir, 'order-proof.mjs'), '// no execution');
    const nested = path.join(project, 'nested');
    provider('order-fixture', `export async function provide(cwd, options) {
      if (cwd !== ${JSON.stringify(nested)} || Object.keys(options).length) throw new Error('unexpected arguments');
      return ${JSON.stringify(provided)};
    }`);

    const dirs = await composedCommandDirectoriesWithProviders(nested, { legacyDirs });
    expect(dirs.map(({ dir }) => path.basename(dir))).toEqual([
      'provided-project', 'legacy-project', 'provided-group', 'legacy-group', 'provided-global', 'legacy-global',
    ]);
    expect(resolveComposedCommand('order-proof', dirs)).toBe(path.join(root, 'provided-project/order-proof.mjs'));
    fs.rmSync(path.join(root, 'provided-project/order-proof.mjs'));
    expect(resolveComposedCommand('order-proof', dirs)).toBe(path.join(root, 'legacy-project/order-proof.mjs'));
  });

  it('uses allowlists for resolution, directory deduplication and catalog provenance', async () => {
    const shared = path.join(root, 'one-directory');
    const fallback = path.join(root, 'fallback');
    const first = write(path.join(shared, 'first-command.mjs'), '// @description first');
    write(path.join(shared, 'second-command.mjs'), '// @description second');
    write(path.join(shared, 'fallback-command.mjs'), '// @description wrong source');
    write(path.join(shared, 'hidden-command.mjs'), 'throw new Error("discovery must not execute this");');
    const final = write(path.join(fallback, 'fallback-command.mjs'), '// @description allowed source');
    provider('allowlist-fixture', `export function provide() {
      const dir = ${JSON.stringify(shared)};
      return [{ scope: 'project', dir, names: [] }, { scope: 'project', dir, names: ['first-command'] },
        { scope: 'group', dir, names: new Set(['second-command']) }, { scope: 'global', dir, names: new Set(['first-command']) },
        { scope: 'global', dir: ${JSON.stringify(fallback)} }];
    }`);

    const dirs = await composedCommandDirectoriesWithProviders(project);
    expect(resolveComposedCommand('first-command', dirs)).toBe(first);
    expect(resolveComposedCommand('fallback-command', dirs)).toBe(final);
    expect(resolveComposedCommand('hidden-command', dirs)).toBeNull();
    expect(listSurfaceCommands(dirs).map(({ name, scope, shadows }) => [name, scope, shadows])).toEqual([
      ['first-command', 'project', []], ['second-command', 'group', []], ['fallback-command', 'global', []],
    ]);
    const catalog = await buildPluginCatalogWithProviders(project);
    expect(catalog.capabilities.find(row => row.id === 'composed:fallback-command')).toMatchObject({
      description: 'allowed source', provenance: { scope: 'global', source: final },
    });
    expect(catalog.capabilities.some(row => row.id === 'composed:hidden-command')).toBe(false);
  });

  it.each(['null', '{}', '[{ scope: "extra", dir: cwd }]', '[{ scope: "project", dir: "relative" }]',
    '[{ scope: "project", dir: cwd, names: "command" }]', '[{ scope: "project", dir: cwd, names: [null] }]'])('ignores invalid provider output %s and warns once', async output => {
    provider('invalid-output', `export function provide(cwd) { return ${output}; }`);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const legacyDirs = [{ scope: 'project', dir: project }];
    for (let attempt = 0; attempt < 2; attempt++) {
      expect(await composedCommandDirectoriesWithProviders(project, { legacyDirs })).toEqual(legacyDirs);
    }
    expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('invalid-output: provider returned invalid directories'));
  });

  it('ignores every row from a malformed provider and keeps other providers after a rejection', async () => {
    provider('mixed-output', 'export function provide(cwd) { return [{ scope: "group", dir: cwd }, null]; }');
    provider('throwing-fixture', 'export async function provide() { throw new Error("fixture failure"); }');
    provider('missing-export', 'export const other = true;');
    provider('good-fixture', 'export function provide(cwd) { return [{ scope: "project", dir: cwd }]; }');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    for (let attempt = 0; attempt < 2; attempt++) {
      expect(await composedCommandDirectoriesWithProviders(project, { legacyDirs: [] })).toEqual([{ scope: 'project', dir: project }]);
    }
    expect(warn.mock.calls.flat()).toEqual(expect.arrayContaining([
      expect.stringContaining('mixed-output: provider returned invalid directories'),
      expect.stringContaining('throwing-fixture: provider threw'),
      expect.stringContaining('missing-export: declared export is not a function'),
    ]));
    expect(warn).toHaveBeenCalledTimes(3);
  });

  it('never imports disabled or invalid plugin modules', async () => {
    const body = 'throw new Error("must not import");';
    provider('invalid-manifest', body, { version: 'invalid' });
    provider('disabled-fixture', body);
    write(path.join(project, '.agent/skills/total-recall/memory-vault/system/plugins/disabled-fixture.md'), [
      '---', 'type: plugin_record', 'plugin_id: disabled-fixture', 'title: Disabled fixture',
      'description: Disabled for this workspace', 'timestamp: "2026-01-01"', 'runtime_enabled: false', '---', '',
    ].join('\n'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(await composedCommandDirectoriesWithProviders(project, { legacyDirs: [] })).toEqual([]);
    expect(warn).not.toHaveBeenCalled();
  });

  it('refuses an absolute module, traversal and a symlink out of the plugin', async () => {
    const marker = path.join(root, 'outside-module-evaluated');
    const outside = write(path.join(pluginsDir, 'outside.mjs'), `import fs from 'node:fs';
      fs.writeFileSync(${JSON.stringify(marker)}, 'imported'); export const provide = () => [];`);
    provider('absolute-module', null, { declaration: `${outside}#provide` });
    provider('traversal-module', null, { declaration: '../outside.mjs#provide' });
    const linked = provider('symlinked-module');
    fs.symlinkSync(outside, path.join(linked, 'provider.mjs'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    expect(await composedCommandDirectoriesWithProviders(project, { legacyDirs: [] })).toEqual([]);
    expect(warn).toHaveBeenCalledTimes(3);
    expect(fs.existsSync(marker)).toBe(false);
  });

  it('projects and runs a provider-only command without changing any fixture .agent bytes', async () => {
    const agent = path.join(project, '.agent');
    write(path.join(agent, 'skills/total-recall/SKILL.md'), '# Existing project brain\n');
    write(path.join(agent, 'skills/total-recall/config/brain.json'), '{"project_id":"provider-fixture"}\n');
    const before = snapshot(agent);
    const commands = path.join(project, 'commands # store');
    write(path.join(commands, 'provided-command.mjs'), '// @description Provided by the fixture\nexport default args => console.log(args.join("|"));');
    write(path.join(commands, 'hidden-command.mjs'), 'throw new Error("not provided");');
    provider('projection-fixture', `import path from 'node:path';
      export const provide = cwd => [{ scope: 'project', dir: path.join(cwd, 'commands # store'), names: ['provided-command'] }];`);
    const skillsDir = path.join(agent, 'skills');
    const bootstrap = await buildRulesBlock(skillsDir, [], { projectRoot: project, bootstrap: true, total: 8000 });
    expect(bootstrap).not.toContain('npx total-recall provided-command');

    const block = await buildRulesBlock(skillsDir, [], { projectRoot: project, total: 8000 });
    expect(block).toContain('npx total-recall provided-command');
    expect(block).not.toContain('npx total-recall hidden-command');

    const derivedDir = path.join(root, 'derived');
    fs.mkdirSync(derivedDir);
    await buildCliSemanticIndex({ projectRoot: project, derivedDir, semantic: false });
    expect(await queryCliSemanticIndex('provided-command', { projectRoot: project, derivedDir, category: 'composed' })).toMatchObject([
      { id: 'composed:provided-command', provenance: { source: path.join(commands, 'provided-command.mjs') } },
    ]);
    const dispatch = cli('provided-command', 'a b', 'c');
    expect(dispatch.status, dispatch.stderr).toBe(0);
    expect(dispatch.stdout.trim()).toBe('a b|c');
    const library = cli('plugin', 'library', '--json');
    expect(library.status, library.stderr).toBe(0);
    expect(JSON.parse(library.stdout).composedCommands.map(({ name }) => name)).toContain('provided-command');
    expect(snapshot(agent)).toEqual(before);
  });

  it('schedules the provider-selected registered command and checks the approved bytes before running', async () => {
    vi.stubEnv('TR_PACKAGE_ROOT', PACKAGE_ROOT);
    const name = 'scheduled-fixture';
    const commands = path.join(project, 'shared-commands');
    const code = 'export default () => console.log("scheduled fixture");';
    const file = write(path.join(commands, `${name}.mjs`), code);
    const sha = createHash('sha256').update(code).digest('hex');
    write(path.join(commands, `${name}.md`), `---\ntype: cli_command\nname: ${name}\nscope: group\nrisk: read\ncode_sha256: ${sha}\n---\n`);
    provider('schedule-provider', `export const provide = () => [{ scope: 'group', dir: ${JSON.stringify(commands)} }];`);
    const options = { cwd: project, home: root };
    const created = await manageBinding(PACKAGE_ROOT, { command: 'schedule', name, schedule: '0 1 * * *' }, options);
    expect(created).toMatchObject({ ok: true, name });
    const run = { command: 'run', name: created.id };
    expect(await manageBinding(PACKAGE_ROOT, run, options)).toMatchObject({ ok: true, exit_code: 0 });
    fs.appendFileSync(file, '\n// changed');
    await expect(manageBinding(PACKAGE_ROOT, run, options)).rejects.toThrow('registered digest');
  });
});
