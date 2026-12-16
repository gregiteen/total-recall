import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { defaultCliHistoryDir, prepareCliHistoryDir, readableCliHistoryDir, handleCliMutation, syncCliChangesToMesh } from './cli-change-sync.mjs';
import { readCliChangeHistory, recordCliChange, snapshotCommandFiles } from './cli-change-history.mjs';
import { compileSurface } from './surface.mjs';
import { queryCliSemanticIndex } from './cli-semantic-index.mjs';

describe('cli-change-sync', () => {
  let root;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-cli-sync-'));
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('keeps history outside project checkouts and separates project identities', () => {
    const home = path.join(root, 'home');
    const a = path.join(root, 'a'), b = path.join(root, 'b');
    fs.mkdirSync(a); fs.mkdirSync(b);
    const env = { HOME: home, AGENT_DIR: path.join(home, '.agent'), TR_RUNTIME_PLUGINS_DIR: path.join(root, 'stage') };
    const first = defaultCliHistoryDir({ projectRoot: a, env });
    const second = defaultCliHistoryDir({ projectRoot: b, env });
    expect(first).not.toBe(second);
    expect(first.startsWith(env.AGENT_DIR + path.sep)).toBe(true);
    expect(second.startsWith(env.AGENT_DIR + path.sep)).toBe(true);
    expect(defaultCliHistoryDir({ projectRoot: a, isGlobal: true, env })).toBe(path.join(env.AGENT_DIR, 'skills', 'total-recall', 'cli-history'));
    const alias = path.join(root, 'alias'); fs.symlinkSync(a, alias);
    expect(defaultCliHistoryDir({ projectRoot: alias, env })).toBe(first);
    expect(fs.readdirSync(a)).toEqual([]);
  });

  it('preserves legacy history during copy-first migration and continues its versions', () => {
    const projectRoot = path.join(root, 'repo');
    const legacy = path.join(projectRoot, '.agent', 'skills', 'total-recall', 'cli-history');
    const env = { AGENT_DIR: path.join(root, 'home', '.agent') };
    const options = { projectRoot, env };
    const name = 'existing-command';
    const entry = JSON.stringify({ version: 1, name, action: 'create' }) + '\n';
    fs.mkdirSync(legacy, { recursive: true });
    fs.writeFileSync(path.join(legacy, `${name}.jsonl`), entry);
    expect(readableCliHistoryDir(options)).toBe(path.join(fs.realpathSync(projectRoot), '.agent', 'skills', 'total-recall', 'cli-history'));
    expect(fs.existsSync(defaultCliHistoryDir(options))).toBe(false);
    const target = prepareCliHistoryDir(options);
    expect(fs.readFileSync(path.join(target, `${name}.jsonl`), 'utf8')).toBe(entry);
    expect(fs.readFileSync(path.join(legacy, `${name}.jsonl`), 'utf8')).toBe(entry);
    expect(fs.statSync(path.join(target, `${name}.jsonl`)).mode & 0o777).toBe(0o600);
    expect(readableCliHistoryDir(options)).toBe(target);
    expect(prepareCliHistoryDir(options)).toBe(target);
    expect(recordCliChange({ historyDir: target, name, action: 'update', before: 'old', after: 'new' }).version).toBe(2);
    expect(fs.readFileSync(path.join(legacy, `${name}.jsonl`), 'utf8')).toBe(entry);
  });

  it('syncs and reloads CLI commands across all reachable mesh nodes while skipping offline and non-runtime peers', async () => {
    const exec = vi.fn(async (ip) => {
      if (ip === '100.64.0.9') return { success: false, exitCode: 1, stderr: 'ssh timeout' };
      return { success: true, exitCode: 0, stdout: '{"ok":true}' };
    });
    const listNodes = vi.fn(async () => [
      { self: true, ip: '100.64.0.2', hostname: 'local-mini', online: true, os: 'macos', access: { ssh_user: 'dev' } },
      { self: false, ip: '100.64.0.1', hostname: 'cloud', online: true, os: 'linux', access: { ssh_user: 'root' } },
      { self: false, ip: '100.64.0.6', hostname: 'laptop', online: false, os: 'macos', access: { ssh_user: 'dev' } },
      { self: false, ip: '100.64.0.7', hostname: 'phone', online: true, os: 'ios', access: { ssh_user: 'dev' } },
      { self: false, ip: '100.64.0.8', hostname: 'no-ssh', online: true, os: 'linux', access: {} },
      { self: false, ip: '100.64.0.9', hostname: 'flaky', online: true, os: 'linux', access: { ssh_user: 'root' } },
      { self: false, ip: '100.64.0.10', hostname: 'stale-vault', online: true, vault_only: true, os: 'linux', access: { ssh_user: 'root' } },
    ]);

    const result = await syncCliChangesToMesh({
      projectRoot: root,
      isGlobal: true,
      action: 'update',
      commandName: 'my-tool',
      bundlePath: '/tmp/commands.bundle.json',
      bundleSha256: 'a'.repeat(64),
      listNodes,
      exec,
    });

    expect(result.ok).toBe(false);
    expect(result.attempted).toBe(2);
    expect(result.synced).toBe(1);
    expect(result.failed).toBe(1);
    expect(result.skipped).toBe(4);
    expect(exec).toHaveBeenCalledTimes(2);
    expect(exec.mock.calls[0][0]).toBe('100.64.0.1');
    expect(exec.mock.calls[0][1]).toContain("total-recall composable-cli sync '/tmp/commands.bundle.json'");
    expect(exec.mock.calls[0][1]).toContain('total-recall plugin refresh --global');
    expect(result.results.find((r) => r.node === '100.64.0.9')).toMatchObject({ status: 'failed', error: 'ssh timeout' });
  });

  it('records diffs, immediately updates the preflight CLI index, and triggers mesh reload on mutation', async () => {
    const agentDir = path.join(root, '.agent');
    const skillsDir = path.join(agentDir, 'skills');
    const brainDir = path.join(skillsDir, 'total-recall');
    const vaultDir = path.join(brainDir, 'memory-vault');
    const derivedDir = path.join(brainDir, 'memory-derived');
    const commandsDir = path.join(agentDir, 'commands');
    const instructionsFile = path.join(root, 'INSTRUCTIONS.md');
    const historyDir = path.join(brainDir, 'cli-history');
    fs.mkdirSync(vaultDir, { recursive: true });
    fs.mkdirSync(derivedDir, { recursive: true });
    fs.mkdirSync(commandsDir, { recursive: true });
    fs.writeFileSync(path.join(brainDir, 'SKILL.md'), '# Test brain\n');

    const beforeSnapshot = snapshotCommandFiles([{ scope: 'project', dir: commandsDir }]);
    const cmdFile = path.join(commandsDir, 'widget-sync.mjs');
    fs.writeFileSync(cmdFile, '// @description Synchronize widget inventory across nodes\nexport async function run() {}\n');
    const afterSnapshot = snapshotCommandFiles([{ scope: 'project', dir: commandsDir }]);

    const meshSpy = vi.fn(async () => ({ ok: true, attempted: 1, synced: 1, failed: 0, skipped: 0, results: [{ node: '100.64.0.1', status: 'synced' }] }));
    const recompileSpy = vi.fn(async () => {
      await compileSurface({
        vaultDir,
        skillsDir,
        derivedDir,
        instructionsFile,
        force: true,
        semantic: false,
      });
      return { ok: true, inventoryUpdated: true };
    });

    const outcome = await handleCliMutation({
      projectRoot: root,
      isGlobal: false,
      action: 'create',
      commandName: 'widget-sync',
      beforeSnapshot,
      afterSnapshot,
      historyDir,
      recompile: recompileSpy,
      syncMesh: meshSpy,
    });

    expect(outcome.ok).toBe(true);
    expect(outcome.recorded).toHaveLength(1);
    expect(outcome.recorded[0].diff).toContain('+export async function run() {}');
    expect(recompileSpy).toHaveBeenCalledOnce();
    expect(meshSpy).toHaveBeenCalledOnce();

    // Immediately discoverable in the preflight CLI semantic index
    const indexed = JSON.parse(fs.readFileSync(path.join(derivedDir, 'cli-semantic-index.json'), 'utf8'));
    expect(indexed.verbs.some((v) => v.verb === 'total-recall widget-sync')).toBe(true);
    const hits = await queryCliSemanticIndex('widget-sync', {
      derivedDir,
      projectRoot: root,
      limit: 5,
      minScore: 0.1,
      harvest: () => indexed.verbs,
    });
    expect(hits.some((h) => h.verb === 'total-recall widget-sync')).toBe(true);

    // History persisted on disk
    const history = readCliChangeHistory({ historyDir, name: 'widget-sync' });
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({ version: 1, action: 'create', name: 'widget-sync' });
  });

  it('records git-like diff history and updates cli-library/cli-semantic-index through the real CLI', () => {
    const agentDir = path.join(root, '.agent');
    const brainDir = path.join(agentDir, 'skills', 'total-recall');
    const vaultDir = path.join(brainDir, 'memory-vault');
    fs.mkdirSync(vaultDir, { recursive: true });
    fs.writeFileSync(path.join(brainDir, 'SKILL.md'), '# Test brain\n');

    const cli = path.resolve('bin/total-recall.mjs');
    const env = {
      ...process.env,
      HOME: root,
      AGENT_DIR: agentDir,
      TR_CLI_MESH_SYNC: '0',
      TR_OLLAMA_URL: '',
      TR_OLLAMA_EMBED_MODEL: '',
      OPENROUTER_API_KEY: '',
      GOOGLE_API_KEY: '',
      OPENAI_API_KEY: '',
    };

    const created = spawnSync(
      process.execPath,
      [cli, 'command', 'create', 'audit-ping', 'console.log("pong-v1")', '--description', 'Ping audit target'],
      { cwd: root, encoding: 'utf8', env },
    );
    expect(created.status, created.stderr).toBe(0);

    const updated = spawnSync(
      process.execPath,
      [cli, 'command', 'update', 'audit-ping', 'console.log("pong-v2")'],
      { cwd: root, encoding: 'utf8', env },
    );
    expect(updated.status, updated.stderr).toBe(0);

    const historyDir = defaultCliHistoryDir({ projectRoot: root, env });
    expect(historyDir).toContain(path.join(brainDir, 'config', 'cli-history', 'projects'));
    expect(fs.existsSync(path.join(brainDir, 'cli-history'))).toBe(false);
    const entries = readCliChangeHistory({ historyDir, name: 'audit-ping' });
    expect(entries.length).toBeGreaterThanOrEqual(2);
    expect(entries[0].action).toBe('create');
    expect(entries[0].diff).toContain('pong-v1');
    expect(entries[1].action).toBe('update');
    expect(entries[1].diff).toMatch(/^-\s*console\.log\("pong-v1"\)/m);
    expect(entries[1].diff).toMatch(/^\+\s*console\.log\("pong-v2"\)/m);

    const derivedDir = path.join(brainDir, 'memory-derived');
    const library = JSON.parse(fs.readFileSync(path.join(derivedDir, 'cli-library.json'), 'utf8'));
    expect(library.composedCommands.some((c) => c.name === 'audit-ping')).toBe(true);
    const index = JSON.parse(fs.readFileSync(path.join(derivedDir, 'cli-semantic-index.json'), 'utf8'));
    expect(index.verbs.some((v) => v.verb === 'total-recall audit-ping')).toBe(true);
  }, 60_000);
});
