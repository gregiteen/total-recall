import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadHarnessProviders, clearHarnessProviderCache } from './harness-providers.mjs';
import { loadGateAdapters } from './harness-hooks.mjs';
import { resolveClients } from '../cli/connect.mjs';

let tmpRoot;
let pluginsDir;
let origPluginsDir;

beforeEach(() => {
  clearHarnessProviderCache();
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-harness-prov-'));
  pluginsDir = path.join(tmpRoot, 'plugins');
  fs.mkdirSync(pluginsDir, { recursive: true });
  origPluginsDir = process.env.TR_PLUGINS_DIR;
  process.env.TR_PLUGINS_DIR = pluginsDir;
});

afterEach(() => {
  if (origPluginsDir === undefined) delete process.env.TR_PLUGINS_DIR;
  else process.env.TR_PLUGINS_DIR = origPluginsDir;
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

function writeHarnessPlugin(dirName, manifest, providerSource) {
  const dir = path.join(pluginsDir, dirName);
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'plugin.json'), JSON.stringify(manifest, null, 2), 'utf8');
  fs.writeFileSync(path.join(dir, 'src', 'harness-provider.mjs'), providerSource, 'utf8');
  return dir;
}

describe('harness-providers dynamic discovery & override', () => {
  it('discovers and validates a per-harness plugin declaring manifest.harness.provider', async () => {
    writeHarnessPlugin(
      'tr-plugin-custom',
      {
        id: 'tr-plugin-custom',
        name: 'Custom Harness Plugin',
        version: '1.2.3',
        harness: {
          id: 'custom-harness',
          provider: './src/harness-provider.mjs',
          aliases: ['custom'],
        },
      },
      `export const harnessProvider = {
        id: 'custom-harness',
        name: 'Custom Harness',
        aliases: ['custom'],
        connectSurface: {
          mode: 'file',
          target: '.custom/rules.md',
          enforcement: 'enforced',
          enforcementReason: 'Custom hook',
          render: (s) => s,
        },
        gateAdapter: {
          parse: () => ({}),
          emit: () => ({}),
          install: ({ remove } = {}) => ({ status: remove ? 'removed' : 'installed' }),
          verify: () => ({ ok: true }),
        },
        executionAdapter: {
          binary: 'custom-cli',
          args: ['--headless'],
        },
        docSource: { repo: 'example/custom' },
        preferencesSchema: { type: 'object' },
      };`
    );

    const { providers, errors } = await loadHarnessProviders({ pluginDirs: [pluginsDir] });
    expect(errors).toEqual([]);
    expect(providers).toHaveLength(1);
    expect(providers[0].id).toBe('custom-harness');
    expect(providers[0].connectSurface.target).toBe('.custom/rules.md');
    expect(providers[0].executionAdapter.binary).toBe('custom-cli');
    expect(providers[0].docSource.repo).toBe('example/custom');
  });

  it('connect.resolveClients overrides built-in CLIENTS with plugin connectSurface without losing fallbacks', async () => {
    writeHarnessPlugin(
      'tr-plugin-cursor',
      {
        id: 'tr-plugin-cursor',
        name: 'Cursor Plugin',
        version: '2.0.0',
        harness: {
          id: 'cursor',
          provider: './src/harness-provider.mjs',
        },
      },
      `export default {
        id: 'cursor',
        name: 'Cursor (Plugin)',
        connectSurface: {
          mode: 'file',
          target: '.cursor/rules/plugin-override.mdc',
          enforcement: 'enforced',
          enforcementReason: 'Plugin-owned Cursor hook',
          render: (s) => s,
        },
      };`
    );

    const clients = await resolveClients({ projectRoot: tmpRoot });
    expect(clients.cursor.target).toBe('.cursor/rules/plugin-override.mdc');
    expect(clients.cursor.fromPlugin).toBe(true);
    // Built-in fallbacks remain available
    expect(clients.codex).toBeDefined();
    expect(clients.codex.mode).toBe('symlink');
  });

  it('loadGateAdapters gives plugin gateAdapter precedence without duplicating harness definitions', async () => {
    writeHarnessPlugin(
      'tr-plugin-codex',
      {
        id: 'tr-plugin-codex',
        name: 'Codex Plugin',
        version: '1.0.0',
        harness: {
          id: 'codex',
          provider: './src/harness-provider.mjs',
        },
      },
      `export const harnessProvider = {
        id: 'codex',
        gateAdapter: {
          parse: () => ({}),
          emit: () => ({}),
          install: ({ remove } = {}) => ({ status: remove ? 'removed' : 'installed', source: 'plugin-codex' }),
          verify: () => ({ ok: true }),
        },
      };`
    );

    const { adapters } = await loadGateAdapters(tmpRoot);
    expect(adapters).not.toBeNull();
    const codexEntries = adapters.list().filter((a) => a.id === 'codex');
    expect(codexEntries).toHaveLength(1);
    expect(codexEntries[0].fromPlugin).toBe(true);

    const installRes = await adapters.install('codex', {});
    expect(installRes.source).toBe('plugin-codex');
    expect(installRes.status).toBe('installed');

    const batchRes = await adapters.installAll({});
    const codexRows = batchRes.rows.filter((r) => r.harness === 'codex');
    expect(codexRows).toHaveLength(1);
    expect(codexRows[0].source).toBe('plugin-codex');
  });
});
