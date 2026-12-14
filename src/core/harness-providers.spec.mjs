/**
 * Focused unit tests for MH-HARNESS-02:
 * - Dynamic discovery of installed per-harness plugins (`manifest.harness.provider`)
 * - Full provider contract validation (connectSurface, gateAdapter, executionAdapter, docSource, preferencesSchema)
 * - Plugin override precedence over built-in connect presets and gate adapters
 * - Built-in fallback behavior when no matching plugin is installed
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

vi.mock('./plugin-runtime.mjs', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    loadPluginModule: vi.fn((...args) => actual.loadPluginModule(...args)),
  };
});

import { loadPluginModule } from './plugin-runtime.mjs';
import {
  discoverHarnessProviderManifests,
  loadHarnessProviders,
  validateHarnessProvider,
  clearHarnessProviderCache,
} from './harness-providers.mjs';
import {
  loadGateAdapters,
  installHarnessHooks,
  removeHarnessHooks,
} from './harness-hooks.mjs';
import connect, { CLIENTS, resolveConnectClients } from '../cli/connect.mjs';

let tmpRoot;
let tmpPluginsDir;
let tmpProject;
let tmpAgentDir;
let tmpHome;
let tmpBinDir;
let origCwd;
let origAgentDir;
let origHome;
let origPluginsDir;
let origPath;

function writeHarnessPlugin(pluginsDir, dirName, manifest, providerSource) {
  const pluginDir = path.join(pluginsDir, dirName);
  fs.mkdirSync(path.join(pluginDir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(pluginDir, 'plugin.json'), JSON.stringify(manifest, null, 2), 'utf8');
  if (providerSource !== null) {
    fs.writeFileSync(path.join(pluginDir, 'src', 'harness-provider.mjs'), providerSource, 'utf8');
  }
  return pluginDir;
}

function createFakeBinary(binDir, name) {
  const binPath = path.join(binDir, name);
  fs.writeFileSync(binPath, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  return binPath;
}

beforeEach(() => {
  clearHarnessProviderCache();
  vi.clearAllMocks();

  origCwd = process.cwd();
  tmpRoot = fs.mkdtempSync(path.join(origCwd, '.tmp-mh-harness-02-'));
  tmpPluginsDir = path.join(tmpRoot, 'plugins');
  tmpProject = path.join(tmpRoot, 'project');
  tmpAgentDir = path.join(tmpRoot, 'agent');
  tmpHome = path.join(tmpRoot, 'home');
  tmpBinDir = path.join(tmpRoot, 'bin');

  for (const dir of [tmpPluginsDir, tmpProject, tmpAgentDir, tmpHome, tmpBinDir]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  fs.writeFileSync(path.join(tmpProject, 'INSTRUCTIONS.md'), '# Total Recall\n\nMH_HARNESS_02_FIXTURE\n', 'utf8');

  origAgentDir = process.env.AGENT_DIR;
  origHome = process.env.HOME;
  origPluginsDir = process.env.TR_PLUGINS_DIR;
  origPath = process.env.PATH;

  process.chdir(tmpProject);
  process.env.AGENT_DIR = tmpAgentDir;
  process.env.HOME = tmpHome;
  process.env.TR_PLUGINS_DIR = tmpPluginsDir;
});

afterEach(() => {
  process.chdir(origCwd);
  if (origAgentDir === undefined) delete process.env.AGENT_DIR;
  else process.env.AGENT_DIR = origAgentDir;
  if (origHome === undefined) delete process.env.HOME;
  else process.env.HOME = origHome;
  if (origPluginsDir === undefined) delete process.env.TR_PLUGINS_DIR;
  else process.env.TR_PLUGINS_DIR = origPluginsDir;
  if (origPath === undefined) delete process.env.PATH;
  else process.env.PATH = origPath;

  clearHarnessProviderCache();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe('harness-providers — dynamic discovery & contract validation', () => {
  it('discovers installed plugins declaring manifest.harness.provider and validates all 5 contract surfaces', async () => {
    writeHarnessPlugin(
      tmpPluginsDir,
      'tr-plugin-acme',
      {
        id: 'acme-harness',
        name: 'Acme Harness',
        version: '1.2.3',
        harness: {
          id: 'acme',
          name: 'Acme Code',
          aliases: ['acme-cli'],
          provider: './src/harness-provider.mjs',
          capabilities: { hooks: true, connect: true },
        },
      },
      `export const harnessProvider = {
        id: 'acme',
        name: 'Acme Code',
        aliases: ['acme-cli'],
        connectSurface: {
          label: 'Acme Code',
          mode: 'file',
          enforcement: 'enforced',
          enforcementReason: 'Acme preTool hook enforces receipts',
          target: '.acme/rules.md',
          render: (text) => '<!-- acme -->\\n' + text,
        },
        gateAdapter: {
          id: 'acme',
          parse: (payload) => ({ tool: 'shell', command: payload?.cmd || '' }),
          emit: (decision) => ({ stdout: JSON.stringify(decision), exitCode: decision.decision === 'allow' ? 0 : 2 }),
          install: () => ({ settings: '/tmp/acme.json', added: ['PreToolUse'] }),
          verify: () => ({ installed: true, exercised: true }),
        },
        executionAdapter: {
          binary: 'acme',
          args: ['run', '--headless'],
        },
        docSource: {
          url: 'https://docs.acme.example/cli',
        },
        preferencesSchema: {
          type: 'object',
          properties: { theme: { type: 'string' } },
        },
      };`,
    );

    const manifests = discoverHarnessProviderManifests({ pluginDirs: [tmpPluginsDir] });
    expect(manifests).toHaveLength(1);
    expect(manifests[0]).toMatchObject({
      id: 'acme',
      pluginId: 'acme-harness',
      name: 'Acme Code',
      version: '1.2.3',
      aliases: ['acme-cli'],
    });

    const { providers, errors } = await loadHarnessProviders({ pluginDirs: [tmpPluginsDir], bustCache: true });
    expect(errors).toEqual([]);
    expect(providers).toHaveLength(1);
    expect(providers[0]).toMatchObject({
      id: 'acme',
      pluginId: 'acme-harness',
      aliases: ['acme-cli'],
      connectSurface: { mode: 'file', target: '.acme/rules.md' },
      executionAdapter: { id: 'acme', binary: 'acme', args: ['run', '--headless'], fromPlugin: true },
      docSource: { id: 'acme', url: 'https://docs.acme.example/cli' },
      preferencesSchema: { type: 'object' },
    });
    expect(typeof providers[0].gateAdapter.parse).toBe('function');
    expect(typeof providers[0].gateAdapter.verify).toBe('function');
  });

  it('rejects provider paths that escape the plugin directory and isolates broken plugins', async () => {
    const outsideFile = path.join(tmpRoot, 'escape.mjs');
    fs.writeFileSync(outsideFile, 'export default { id: "escape" };', 'utf8');

    writeHarnessPlugin(
      tmpPluginsDir,
      'tr-plugin-escape',
      {
        id: 'escape',
        harness: { id: 'escape', provider: '../../escape.mjs' },
      },
      null,
    );

    writeHarnessPlugin(
      tmpPluginsDir,
      'tr-plugin-broken',
      {
        id: 'broken',
        harness: { id: 'broken', provider: './src/harness-provider.mjs' },
      },
      `export default { id: 'broken', gateAdapter: { parse() {} } };`,
    );

    writeHarnessPlugin(
      tmpPluginsDir,
      'tr-plugin-healthy',
      {
        id: 'healthy',
        harness: { id: 'healthy', provider: './src/harness-provider.mjs' },
      },
      `export default { id: 'healthy', connectSurface: { mode: 'symlink', target: 'HEALTHY.md' } };`,
    );

    const { providers, errors } = await loadHarnessProviders({ pluginDirs: [tmpPluginsDir], bustCache: true });
    expect(providers.map((p) => p.id)).toEqual(['healthy']);
    expect(errors).toHaveLength(1);
    expect(errors[0].id).toBe('broken');
    expect(errors[0].error).toContain('missing required function');
  });

  it('validates executionAdapter and connectSurface required fields', () => {
    expect(() => validateHarnessProvider({ id: 'bad', executionAdapter: { binary: '', args: [] } })).toThrow(/binary/);
    expect(() => validateHarnessProvider({ id: 'bad', executionAdapter: { binary: 'x', args: 'not-array' } })).toThrow(/args/);
    expect(() => validateHarnessProvider({ id: 'bad', connectSurface: { mode: '' } })).toThrow(/mode/);
  });
});

describe('connect — dynamic connectSurface discovery, plugin precedence, and built-in fallback', () => {
  it('discovers a new plugin-provided connectSurface and connects via id and alias', async () => {
    writeHarnessPlugin(
      tmpPluginsDir,
      'tr-plugin-zephyr',
      {
        id: 'zephyr-harness',
        name: 'Zephyr Agent',
        version: '0.1.0',
        harness: {
          id: 'zephyr',
          aliases: ['zeph'],
          provider: './src/harness-provider.mjs',
        },
      },
      `export default {
        id: 'zephyr',
        name: 'Zephyr Agent',
        aliases: ['zeph'],
        connectSurface: {
          label: 'Zephyr Agent',
          mode: 'file',
          enforcement: 'enforced',
          enforcementReason: 'Zephyr PreToolUse hook',
          target: '.zephyr/instructions.md',
          render: (instructions) => '<!-- ZEPHYR_PLUGIN -->\\n' + instructions,
        },
      };`,
    );

    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await connect(['zeph']);
    } finally {
      log.mockRestore();
    }

    const projected = path.join(tmpProject, '.zephyr', 'instructions.md');
    expect(fs.existsSync(projected)).toBe(true);
    const content = fs.readFileSync(projected, 'utf8');
    expect(content).toContain('<!-- ZEPHYR_PLUGIN -->');
    expect(content).toContain('MH_HARNESS_02_FIXTURE');

    const registry = JSON.parse(
      fs.readFileSync(path.join(tmpAgentDir, 'skills', 'total-recall', 'config', 'clients.json'), 'utf8'),
    );
    expect(registry.clients.zeph).toMatchObject({
      label: 'Zephyr Agent',
      mode: 'file',
      enforcement: 'enforced',
    });
  });

  it('gives plugin-provided connectSurface precedence over built-in CLIENTS', async () => {
    writeHarnessPlugin(
      tmpPluginsDir,
      'tr-plugin-codex',
      {
        id: 'codex-plugin',
        name: 'Codex Plugin',
        version: '2.0.0',
        harness: {
          id: 'codex',
          provider: './src/harness-provider.mjs',
        },
      },
      `export default {
        id: 'codex',
        name: 'Codex (Plugin-Owned)',
        connectSurface: {
          label: 'Codex (Plugin-Owned)',
          mode: 'file',
          enforcement: 'enforced',
          enforcementReason: 'Plugin-provided Codex gate',
          target: '.codex/plugin-instructions.md',
          render: (instructions) => '<!-- PLUGIN_OVERRIDE -->\\n' + instructions,
        },
      };`,
    );

    const { clients } = await resolveConnectClients({ pluginDirs: [tmpPluginsDir], bustCache: true });
    expect(clients.codex.fromPlugin).toBe(true);
    expect(clients.codex.label).toBe('Codex (Plugin-Owned)');
    // Built-in fallback for unrelated client remains untouched
    expect(clients.cursor.fromPlugin).toBeUndefined();
    expect(clients.cursor.target).toBe(CLIENTS.cursor.target);

    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await connect(['codex']);
    } finally {
      log.mockRestore();
    }

    expect(fs.existsSync(path.join(tmpProject, '.codex', 'plugin-instructions.md'))).toBe(true);
    expect(fs.readFileSync(path.join(tmpProject, '.codex', 'plugin-instructions.md'), 'utf8')).toContain('<!-- PLUGIN_OVERRIDE -->');
    // Built-in symlink target AGENTS.md was NOT written because plugin overrode codex
    expect(fs.existsSync(path.join(tmpProject, 'AGENTS.md'))).toBe(false);
  });

  it('preserves built-in fallback behavior when no matching plugin is installed', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await connect(['codex']);
    } finally {
      log.mockRestore();
    }

    const agentsPath = path.join(tmpProject, 'AGENTS.md');
    expect(fs.lstatSync(agentsPath).isSymbolicLink()).toBe(true);
    expect(fs.readlinkSync(agentsPath)).toBe('INSTRUCTIONS.md');
  });
});

describe('harness-hooks — dynamic gateAdapter discovery, plugin precedence, and built-in fallback', () => {
  function createBuiltInAdapters(settingsDir) {
    const codexSettings = path.join(settingsDir, 'builtin-codex.json');
    const claudeSettings = path.join(settingsDir, 'builtin-claude.json');
    fs.writeFileSync(codexSettings, '{}', 'utf8');
    fs.writeFileSync(claudeSettings, '{}', 'utf8');

    const codexBuiltin = {
      id: 'codex',
      source: 'builtin',
      parse: vi.fn(() => ({ tool: 'shell', command: 'builtin' })),
      emit: vi.fn(() => ({ stdout: 'builtin', exitCode: 0 })),
      install: vi.fn(({ remove = false } = {}) => ({
        settings: codexSettings,
        ...(remove ? { removed: ['builtin-codex'] } : { added: ['builtin-codex'] }),
      })),
      verify: vi.fn(() => ({ installed: true, exercised: true, source: 'builtin' })),
    };
    const claudeBuiltin = {
      id: 'claude',
      source: 'builtin',
      parse: vi.fn(() => ({ tool: 'shell', command: 'builtin-claude' })),
      emit: vi.fn(() => ({ stdout: 'builtin-claude', exitCode: 0 })),
      install: vi.fn(({ remove = false } = {}) => ({
        settings: claudeSettings,
        ...(remove ? { removed: ['builtin-claude'] } : { added: ['builtin-claude'] }),
      })),
      verify: vi.fn(() => ({ installed: true, exercised: true, source: 'builtin' })),
    };

    const map = new Map([
      ['codex', codexBuiltin],
      ['claude', claudeBuiltin],
      ['claude-code', claudeBuiltin],
    ]);

    return {
      codexBuiltin,
      claudeBuiltin,
      registry: {
        get: (id) => map.get(String(id || '').toLowerCase()) || null,
        list: () => [codexBuiltin, claudeBuiltin],
        install: (id, opts) => map.get(String(id).toLowerCase()).install(opts),
        verify: (id, opts) => map.get(String(id).toLowerCase()).verify(opts),
        installAll: vi.fn(async () => ({
          ok: true,
          rows: [
            { harness: 'codex', status: 'installed', settings: codexSettings },
            { harness: 'claude', status: 'installed', settings: claudeSettings },
          ],
        })),
        removeAll: vi.fn(async () => ({
          ok: true,
          rows: [
            { harness: 'codex', status: 'removed', removed: ['builtin-codex'] },
            { harness: 'claude', status: 'removed', removed: ['builtin-claude'] },
          ],
        })),
        adapters: { codex: codexBuiltin, claude: claudeBuiltin },
      },
    };
  }

  it('gives plugin-provided gateAdapter precedence over built-in while keeping built-in fallback for others', async () => {
    const { codexBuiltin, claudeBuiltin, registry } = createBuiltInAdapters(tmpRoot);
    loadPluginModule.mockResolvedValue(registry);

    const pluginCodexSettings = path.join(tmpRoot, 'plugin-codex.json');
    fs.writeFileSync(pluginCodexSettings, '{}', 'utf8');

    writeHarnessPlugin(
      tmpPluginsDir,
      'tr-plugin-codex',
      {
        id: 'tr-codex',
        harness: { id: 'codex', aliases: ['codex-cli'], provider: './src/harness-provider.mjs' },
      },
      `export default {
        id: 'codex',
        aliases: ['codex-cli'],
        executionAdapter: { binary: 'codex', args: ['exec'] },
        gateAdapter: {
          id: 'codex',
          source: 'plugin',
          parse: () => ({ tool: 'shell', command: 'from-plugin' }),
          emit: () => ({ stdout: 'from-plugin', exitCode: 0 }),
          install: ({ remove = false } = {}) => ({
            settings: ${JSON.stringify(pluginCodexSettings)},
            ...(remove ? { removed: ['plugin-codex'] } : { added: ['plugin-codex'] }),
          }),
          verify: () => ({ installed: true, exercised: true, source: 'plugin' }),
        },
      };`,
    );

    const { adapters, failures } = await loadGateAdapters(tmpProject, { pluginDirs: [tmpPluginsDir], bustCache: true });
    expect(failures).toEqual([]);

    // Plugin overrides built-in codex (by id and alias)
    expect(adapters.get('codex').source).toBe('plugin');
    expect(adapters.get('codex-cli').source).toBe('plugin');
    expect(adapters.verify('codex')).toMatchObject({ source: 'plugin' });
    expect(codexBuiltin.verify).not.toHaveBeenCalled();

    // Unmatched built-in claude still falls back to built-in
    expect(adapters.get('claude').source).toBe('builtin');
    expect(adapters.verify('claude')).toMatchObject({ source: 'builtin' });
    expect(claudeBuiltin.verify).toHaveBeenCalledTimes(1);

    // list() contains overridden codex once plus built-in claude
    const listed = adapters.list();
    expect(listed.map((a) => `${a.id}:${a.source}`)).toEqual(['codex:plugin', 'claude:builtin']);

    // installHarnessHooks & removeHarnessHooks use plugin codex and built-in claude without calling built-in codex
    createFakeBinary(tmpBinDir, 'codex');
    createFakeBinary(tmpBinDir, 'claude');
    const env = { ...process.env, PATH: tmpBinDir };

    const installRes = await installHarnessHooks({
      projectRoot: tmpProject,
      home: tmpHome,
      pluginDirs: [tmpPluginsDir],
      env,
      bustCache: true,
      log() {},
    });
    expect(installRes.ok).toBe(true);
    expect(codexBuiltin.install).not.toHaveBeenCalled();
    expect(claudeBuiltin.install).toHaveBeenCalledTimes(1);
    expect(installRes.rows.find((r) => r.harness === 'codex')?.settings).toBe(pluginCodexSettings);

    const removeRes = await removeHarnessHooks({
      projectRoot: tmpProject,
      pluginDirs: [tmpPluginsDir],
      env,
      bustCache: true,
      log() {},
    });
    expect(removeRes.ok).toBe(true);
    expect(codexBuiltin.install).not.toHaveBeenCalled();
    expect(removeRes.rows.find((r) => r.harness === 'codex')?.status).toBe('removed');
  });

  it('discovers plugin-only gateAdapters even when meta-harness is unavailable', async () => {
    loadPluginModule.mockRejectedValue(new Error('Required plugin meta-harness is missing or invalid'));

    const acmeSettings = path.join(tmpRoot, 'acme-hooks.json');
    fs.writeFileSync(acmeSettings, '{}', 'utf8');

    writeHarnessPlugin(
      tmpPluginsDir,
      'tr-plugin-acme',
      {
        id: 'acme-plugin',
        harness: { id: 'acme', aliases: ['acme-agent'], provider: './src/harness-provider.mjs' },
      },
      `export default {
        id: 'acme',
        aliases: ['acme-agent'],
        executionAdapter: { binary: 'acme-bin', args: ['--print'] },
        gateAdapter: {
          id: 'acme',
          parse: () => ({ tool: 'read', path: 'README.md' }),
          emit: () => ({ stdout: '{}', exitCode: 0 }),
          install: ({ remove = false } = {}) => ({
            settings: ${JSON.stringify(acmeSettings)},
            ...(remove ? { removed: ['acme-hook'] } : { added: ['acme-hook'] }),
          }),
          verify: () => ({ installed: true, exercised: true }),
        },
      };`,
    );

    const { adapters } = await loadGateAdapters(tmpProject, { pluginDirs: [tmpPluginsDir], bustCache: true });
    expect(adapters).not.toBeNull();
    expect(adapters.get('acme')?.id).toBe('acme');
    expect(adapters.get('acme-agent')?.id).toBe('acme');
    expect(adapters.verify('acme')).toEqual({ installed: true, exercised: true });

    createFakeBinary(tmpBinDir, 'acme-bin');
    const env = { ...process.env, PATH: tmpBinDir };
    const installed = await adapters.installAll({ home: tmpHome, env });
    expect(installed.ok).toBe(true);
    expect(installed.rows).toEqual([
      { harness: 'acme', status: 'installed', settings: acmeSettings },
    ]);
  });

  it('falls back directly to built-in meta-harness adapters when no per-harness plugins are installed', async () => {
    const { registry } = createBuiltInAdapters(tmpRoot);
    loadPluginModule.mockResolvedValue(registry);

    const { adapters, failures } = await loadGateAdapters(tmpProject, { pluginDirs: [tmpPluginsDir], bustCache: true });
    expect(failures).toEqual([]);
    expect(adapters).toBe(registry);
  });
});
