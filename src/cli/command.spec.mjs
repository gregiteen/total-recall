import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as localConfig from '../core/local-config.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import commandCmd, { generatePluginCommand, resolveTargetDir, syncPluginCommands } from './command.mjs';
import { describeCommandFile } from '../core/command-surface.mjs';

describe('plugin command generation', () => {
  let root;
  let plugin;
  let commands;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-command-spec-'));
    plugin = path.join(root, 'plugin');
    commands = path.join(root, 'commands');
    fs.mkdirSync(plugin);
    fs.writeFileSync(path.join(plugin, 'plugin.json'), JSON.stringify({
      id: 'sample-plugin', name: 'Sample Plugin', version: '1.0.0',
      description: 'A sample plugin command.',
      commands: [{ name: 'sample-run', handler: './handler.mjs', description: 'Run the sample.', background: true }],
      ui: { home: 'home', design_tokens: 'DESIGN.md', elements: [{ id: 'home', kind: 'panel', tag: 'tr-fixture-home', module: 'ui/home.js' }] },
    }));
    fs.writeFileSync(path.join(plugin, 'handler.mjs'),
      'export function run(argv) { return { data: { args: argv.slice(3) } }; }\n');
  });

  afterEach(() => {
    // The fixture command runs in the background, so its child can still be
    // writing into root when cleanup starts (ENOTEMPTY); retry briefly.
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  it.each(['read', 'write', 'destructive', undefined])('projects effect %s without guessing', effect => {
    const file = path.join(plugin, 'plugin.json');
    const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
    Object.assign(manifest.commands[0], { effect, background: effect === 'write' });
    fs.writeFileSync(file, JSON.stringify(manifest));
    const wrapper = generatePluginCommand(plugin, 'sample-run', commands);
    expect(describeCommandFile(fs.readFileSync(wrapper, 'utf8'), 'sample-run').risk).toBe(effect ?? null);
  });

  it.each(['read', 'unknown', 'write\n// @risk read'])('rejects invalid background effect %s', effect => {
    const file = path.join(plugin, 'plugin.json');
    const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
    manifest.commands[0].effect = effect;
    fs.writeFileSync(file, JSON.stringify(manifest));
    expect(() => generatePluginCommand(plugin, 'sample-run', commands)).toThrow(/effect/);
  });

  it.each(['effect', 'handler'])('keeps the installed wrapper on invalid refresh: %s', problem => {
    const layer = vi.spyOn(localConfig, 'resolveBrainLayer').mockReturnValue({ agentDir: root });
    try {
      expect(resolveTargetDir(true)).toBe(commands);
      const wrapper = generatePluginCommand(plugin, 'sample-run', commands);
      const before = fs.readFileSync(wrapper, 'utf8');
      const file = path.join(plugin, 'plugin.json');
      const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (problem === 'effect') manifest.commands[0].effect = 'read';
      else {
        manifest.commands[0].effect = 'write';
        manifest.commands.push({ name: 'second', handler: './missing.mjs' });
      }
      fs.writeFileSync(file, JSON.stringify(manifest));
      expect(() => syncPluginCommands(plugin, { global: true })).toThrow(problem === 'effect' ? /effect/ : /missing/);
      expect(fs.readFileSync(wrapper, 'utf8')).toBe(before);
    } finally {
      layer.mockRestore();
    }
  });

  it('generates a runnable command with help and structured JSON output', () => {
    const file = generatePluginCommand(plugin, 'sample-run', commands);
    const help = spawnSync(process.execPath, [file, '--help'], { encoding: 'utf8' });
    expect(help.status).toBe(0);
    expect(help.stdout).toContain('Run the sample.');

    const result = spawnSync(process.execPath, [file, 'hello', '--json'], { encoding: 'utf8' });
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      ok: true, exit_code: 0, result: { args: ['hello'] }
    });
  });

  it('creates and dispatches through the real CLI while preserving handler exit codes', () => {
    const brain = path.join(root, '.agent', 'skills', 'total-recall');
    fs.mkdirSync(brain, { recursive: true });
    fs.writeFileSync(path.join(brain, 'SKILL.md'), '# Test brain\n');
    fs.writeFileSync(path.join(plugin, 'handler.mjs'),
      'export function run(argv) { return { exitCode: 7, data: { args: argv.slice(3) } }; }\n');
    const cli = path.resolve('bin/total-recall.mjs');
    const created = spawnSync(process.execPath,
      [cli, 'command', 'create', 'sample-run', '--from-plugin', plugin],
      { cwd: root, encoding: 'utf8', env: { ...process.env, AGENT_DIR: path.join(root, '.agent') } });
    expect(created.status, created.stderr).toBe(0);
    // Registered commands live in the composable-cli store under the global brain, never in <repo>/.agent/commands.
    const store = path.join(root, '.agent', 'skills', 'total-recall', 'plugin-state', 'composable-cli', 'commands');
    const buckets = fs.existsSync(store) ? fs.readdirSync(store) : [];
    expect(buckets.some(bucket => fs.existsSync(path.join(store, bucket, 'sample-run.mjs')))).toBe(true);
    expect(fs.existsSync(path.join(root, '.agent', 'commands'))).toBe(false);
    const ran = spawnSync(process.execPath,
      [cli, 'sample-run', 'hello', '--json'],
      { cwd: root, encoding: 'utf8', env: { ...process.env, AGENT_DIR: path.join(root, '.agent') } });
    expect(ran.status, ran.stderr).toBe(7);
    expect(JSON.parse(ran.stdout)).toEqual({ ok: false, exit_code: 7, result: { args: ['hello'] } });
  });

  it('plugin install registers its commands and remove unregisters them', () => {
    const brain = path.join(root, '.agent', 'skills', 'total-recall');
    fs.mkdirSync(brain, { recursive: true });
    fs.writeFileSync(path.join(brain, 'SKILL.md'), '# Test brain\n');
    const cli = path.resolve('bin/total-recall.mjs');
    // R-37: no embedding kill switch. The install compiles with embeddings ON,
    // so remove every provider to keep this spawned CLI strictly offline.
    const env = { ...process.env, AGENT_DIR: path.join(root, '.agent'), TR_COMMAND_NO_COMPILE: '1',
      TR_OLLAMA_URL: '', TR_OLLAMA_EMBED_MODEL: '',
      OPENROUTER_API_KEY: '', GOOGLE_API_KEY: '', OPENAI_API_KEY: '' };
    const installed = spawnSync(process.execPath, [cli, 'plugin', 'install', plugin], { cwd: root, encoding: 'utf8', env });
    expect(installed.status, installed.stderr).toBe(0);
    expect(installed.stdout).toContain('Commands: total-recall sample-run');
    const file = path.join(root, '.agent', 'commands', 'sample-run.mjs');
    expect(fs.existsSync(file)).toBe(true);

    // A real reinstall must publish the new effect to static discovery.
    const manifestPath = path.join(plugin, 'plugin.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    manifest.commands[0].effect = 'write';
    fs.writeFileSync(manifestPath, JSON.stringify(manifest));
    fs.rmSync(path.join(brain, 'plugins'), { recursive: true, force: true });
    const refreshed = spawnSync(process.execPath, [cli, 'plugin', 'install', plugin], { cwd: root, encoding: 'utf8', env });
    expect(refreshed.status, refreshed.stderr).toBe(0);
    expect(describeCommandFile(fs.readFileSync(file, 'utf8'), 'sample-run').risk).toBe('write');

    // a hand-written command with the same name is never overwritten
    fs.writeFileSync(file, '// mine\n');
    fs.rmSync(path.join(root, '.agent', 'skills', 'total-recall', 'plugins'), { recursive: true, force: true });
    const again = spawnSync(process.execPath, [cli, 'plugin', 'install', plugin], { cwd: root, encoding: 'utf8', env });
    expect(again.stdout).toContain("Skipped command 'sample-run'");
    expect(fs.readFileSync(file, 'utf8')).toBe('// mine\n');
    fs.rmSync(file);

    fs.rmSync(path.join(root, '.agent', 'skills', 'total-recall', 'plugins'), { recursive: true, force: true });
    spawnSync(process.execPath, [cli, 'plugin', 'install', plugin], { cwd: root, encoding: 'utf8', env });
    expect(fs.existsSync(file)).toBe(true);
    const removed = spawnSync(process.execPath, [cli, 'plugin', 'remove', 'sample-plugin'], { cwd: root, encoding: 'utf8', env });
    expect(removed.status).toBe(0);
    expect(fs.existsSync(file)).toBe(false);
  }, 60_000);

  it('runs an allowed long command in the background with a private report', async () => {
    const file = generatePluginCommand(plugin, 'sample-run', commands);
    const result = spawnSync(process.execPath, [file, '--background', '--json'], { encoding: 'utf8' });
    expect(result.status).toBe(0);
    const started = JSON.parse(result.stdout);
    expect(started.ok).toBe(true);
    expect(started.pid).toBeGreaterThan(0);
    for (let i = 0; i < 40 && (!fs.existsSync(started.report) || fs.statSync(started.report).size === 0); i++) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(JSON.parse(fs.readFileSync(started.report, 'utf8')).ok).toBe(true);
    expect(fs.statSync(started.report).mode & 0o777).toBe(0o600);
  });

  it('rejects traversal, linked handlers, and duplicate command installs', () => {
    expect(() => generatePluginCommand(plugin, '../escape', commands)).toThrow(/name/);
    const external = path.join(root, 'external.mjs');
    fs.writeFileSync(external, 'export default () => 1;\n');
    fs.unlinkSync(path.join(plugin, 'handler.mjs'));
    fs.symlinkSync(external, path.join(plugin, 'handler.mjs'));
    expect(() => generatePluginCommand(plugin, 'sample-run', commands)).toThrow(/inside the plugin/);
    fs.unlinkSync(path.join(plugin, 'handler.mjs'));
    fs.writeFileSync(path.join(plugin, 'handler.mjs'), 'export default () => 1;\n');
    generatePluginCommand(plugin, 'sample-run', commands);
    expect(() => generatePluginCommand(plugin, 'sample-run', commands)).toThrow(/already exists/);
  });

  it('rejects unsafe legacy command names before creating a file', async () => {
    const originalCode = process.exitCode;
    try {
      await commandCmd(['create', '../escape', 'console.log(1)']);
      expect(process.exitCode).toBe(2);
    } finally {
      process.exitCode = originalCode;
    }
  });
});

describe('background surface recompile', () => {
  it('records a failed compile and reports it on the next command call', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-compile-record-'));
    const fakeCli = path.join(root, 'fake-cli.mjs');
    fs.writeFileSync(fakeCli, "console.error('compile broke: ' + process.argv.slice(2).join(' ')); process.exit(3);\n");
    const script = `
      import { recompileSurfaces, compileRecordPaths, reportFailedCompile } from ${JSON.stringify(path.resolve('src/cli/command.mjs'))};
      import fs from 'node:fs';
      process.argv[1] = ${JSON.stringify(fakeCli)};
      recompileSurfaces(true);
      const { status } = compileRecordPaths(true);
      for (let i = 0; i < 100 && !fs.existsSync(status); i++) await new Promise(r => setTimeout(r, 50));
      const lines = [];
      const record = reportFailedCompile(true, line => lines.push(line));
      console.log(JSON.stringify({ record, lines, log: fs.readFileSync(record.log, 'utf8') }));
    `;
    const env = { ...process.env, HOME: root, AGENT_DIR: path.join(root, '.agent') };
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], { cwd: root, encoding: 'utf8', env });
    expect(result.status, result.stderr).toBe(0);
    const out = JSON.parse(result.stdout.trim().split('\n').pop());
    expect(out.record).toMatchObject({ ok: false, code: 3, layer: '--global' });
    expect(out.log).toContain('compile broke: compile --global');
    expect(out.lines[0]).toContain('failed with exit 3');
    fs.rmSync(root, { recursive: true, force: true });
  });
});
