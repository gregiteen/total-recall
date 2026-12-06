import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// R-37: activation recompiles with embeddings ON. This spec asserts the
// activation lifecycle, not embeddings, so it injects deterministic offline
// builders rather than reaching a network provider. Dependency injection only.
vi.mock('./embeddings.mjs', async importOriginal => ({
  ...await importOriginal(),
  buildEmbeddingsIndex: vi.fn(async (nodes, derivedDir) => ({ built: 0, skipped: nodes.length, failed: 0, derivedDir })),
}));
vi.mock('./cli-semantic-index.mjs', async importOriginal => ({
  ...await importOriginal(),
  buildCliSemanticIndex: vi.fn(async () => ({ total: 0, built: 0, skipped: 0, failed: 0 })),
}));

import { installPlugin } from './plugin-store.mjs';
import { getPlugin as discoverPlugin } from './plugin-loader.mjs';
import { setPluginActive, pluginActivation } from './plugin-activation.mjs';
import { runPluginCommand } from './plugin-runner.mjs';
import { loadPluginModule } from './plugin-runtime.mjs';

describe('plugin host activation lifecycle', () => {
  let root, previous;
  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-activation-'));
    previous = process.env._TR_TEST_AGENT_DIR;
    process.env._TR_TEST_AGENT_DIR = path.join(root, 'global');
    const source = path.join(root, 'source'); fs.mkdirSync(source);
    fs.writeFileSync(path.join(source, 'cli.mjs'), 'export async function run(){ console.log("executed"); }');
    fs.writeFileSync(path.join(source, 'plugin.json'), JSON.stringify({ id: 'activation-demo', name: 'Activation Demo', version: '1.0.0', description: 'Activation fixture', ui: { home: 'home', design_tokens: 'DESIGN.md', elements: [{ id: 'home', kind: 'panel', tag: 'tr-fixture-home', module: 'ui/home.js' }] },
      cli: { command: 'activation-demo', handler: 'cli.mjs', subcommands: [{ name: 'tick', effect: 'read', output: 'text', args: [] }] },
      runtime: { modules: { example: 'cli.mjs' } }, tasks: [{ intent: 'Tick', schedule: '* * * * *', command: 'tick' }] }));
    const config = path.join(root, '.agent/skills/total-recall/config'); fs.mkdirSync(config, { recursive: true });
    fs.writeFileSync(path.join(config, 'clients.json'), '["codex"]');
    await installPlugin(source, { projectRoot: root });
  });
  afterEach(() => { if (previous === undefined) delete process.env._TR_TEST_AGENT_DIR; else process.env._TR_TEST_AGENT_DIR = previous; fs.rmSync(root, { recursive: true, force: true }); });

  it('off gates execution and daemon services; on restores it and both rebuild catalogs and surfaces', async () => {
    const plugin = discoverPlugin('activation-demo', root);
    const off = await setPluginActive(plugin.id, false, { projectRoot: root });
    expect(off.compilation.ok).toBe(true); expect(pluginActivation(plugin, { projectRoot: root }).state).toBe('inactive');
    const library = () => JSON.parse(fs.readFileSync(path.join(root, '.agent/skills/total-recall/memory-derived/cli-library.json')));
    expect(library().plugins.find(p => p.id === plugin.id).activation.state).toBe('inactive');
    // ODC-R4: activation state lives in the library above, not in an entry file.
    expect(fs.readFileSync(path.join(root, 'AGENTS.md'), 'utf8')).not.toContain('activation-demo');
    await expect(runPluginCommand(plugin, { subcommand: 'tick', cwd: root })).rejects.toThrow(/inactive/);
    // The runtime boundary denies execution before importing owner code.
    await expect(loadPluginModule(plugin.id, 'example', { projectRoot: root, activeRequired: true })).rejects.toMatchObject({
      code: 'PLUGIN_INACTIVE', message: 'Plugin activation-demo is inactive',
    });
    const on = await runPluginCommand(plugin, { subcommand: 'on', cwd: root });
    expect(on.ok).toBe(true); expect(library().plugins.find(p => p.id === plugin.id).activation.state).toBe('active');
  });

  it('keeps changed state and reports actual compilation failures', async () => {
    fs.rmSync(path.join(root, 'INSTRUCTIONS.md')); fs.mkdirSync(path.join(root, 'INSTRUCTIONS.md'));
    const result = await setPluginActive('activation-demo', false, { projectRoot: root });
    expect(result.activation.state).toBe('inactive'); expect(result.compilation.ok).toBe(false);
    await expect(setPluginActive('activation-demo', 'false', { projectRoot: root })).rejects.toThrow(/boolean/);
  });
});
