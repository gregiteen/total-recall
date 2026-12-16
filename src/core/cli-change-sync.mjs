/**
 * Post-mutation coordinator for Composable CLI changes:
 *   1. Record git-like version/diff history in append-only JSONL logs.
 *   2. Immediately recompile instruction surfaces, plugin inventory, CLI library,
 *      and the preflight CLI semantic index (`cli-semantic-index.json`).
 *   3. Automatically sync/reload updated CLI commands across all reachable mesh nodes.
 */
import path from 'node:path';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { globalBrainDirFor } from './brain-registry.mjs';
import { readProjectId } from './project-id.mjs';
import { recompileAfterPluginMutation } from './plugin-store.mjs';
import { diffCommandSnapshots, recordCliChange } from './cli-change-history.mjs';

export const CLI_MUTATION_ACTIONS = Object.freeze(new Set(['create', 'update', 'remove', 'rollback', 'promote']));

// Mesh clients on these systems cannot run Total Recall, so they have no CLI to reload.
const NO_RUNTIME_OS = new Set(['ios', 'android', 'tvos']);

function shellSingleQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

/**
 * Keep command history in machine-owned state, never a repository's .agent.
 * Separate project histories by registered identity (or physical checkout path
 * for an unregistered project). Runtime plugin staging must not move state.
 */
export function defaultCliHistoryDir({ projectRoot = process.cwd(), isGlobal = false, env = process.env } = {}) {
  const brainDir = globalBrainDirFor(env);
  if (isGlobal) return path.join(brainDir, 'cli-history');
  const root = fs.realpathSync(projectRoot);
  const id = readProjectId(path.join(root, '.agent', 'skills', 'total-recall'));
  const identity = typeof id === 'string' && id.trim() ? `project:${id}` : `path:${root}`;
  const bucket = createHash('sha256').update(identity).digest('hex');
  return path.join(brainDir, 'config', 'cli-history', 'projects', bucket);
}

function legacyProjectHistory({ projectRoot = process.cwd(), isGlobal = false, env = process.env } = {}) {
  if (isGlobal) return null;
  const legacy = path.join(fs.realpathSync(projectRoot), '.agent', 'skills', 'total-recall', 'cli-history');
  const stat = fs.lstatSync(legacy, { throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Unsafe legacy CLI history directory');
  const shared = defaultCliHistoryDir({ isGlobal: true, env });
  if (fs.existsSync(shared) && fs.realpathSync(legacy) === fs.realpathSync(shared)) return null;
  return legacy;
}

/** Read old history without changing it until the first successful migration. */
export function readableCliHistoryDir(options = {}) {
  const target = defaultCliHistoryDir(options);
  return fs.existsSync(target) ? target : legacyProjectHistory(options) || target;
}

/** Copy legacy history atomically before the first new record; never erase it. */
export function prepareCliHistoryDir(options = {}) {
  const target = defaultCliHistoryDir(options);
  if (fs.existsSync(target)) return target;
  const legacy = legacyProjectHistory(options);
  if (!legacy) return target;
  const files = fs.readdirSync(legacy, { withFileTypes: true });
  if (files.some(file => !file.isFile() || !/^[a-z0-9-]+\.jsonl$/.test(file.name))) throw new Error('Unexpected legacy CLI history entry');
  const parent = path.dirname(target);
  fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
  const stage = fs.mkdtempSync(path.join(parent, '.history-'));
  try {
    for (const file of files) {
      const source = path.join(legacy, file.name);
      const bytes = fs.readFileSync(source);
      for (const line of bytes.toString('utf8').split('\n').filter(Boolean)) JSON.parse(line);
      fs.writeFileSync(path.join(stage, file.name), bytes, { flag: 'wx', mode: 0o600 });
    }
    try { fs.renameSync(stage, target); }
    catch (error) { if (!['EEXIST', 'ENOTEMPTY'].includes(error.code) || !fs.statSync(target).isDirectory()) throw error; }
  } finally { fs.rmSync(stage, { recursive: true, force: true }); }
  return target;
}

/**
 * Propagate and reload updated CLI commands across all reachable online mesh nodes.
 * Uses the owning Mesh plugin facade (`src/core/mesh.mjs`) or injected test doubles.
 */
export async function syncCliChangesToMesh({
  projectRoot = process.cwd(),
  isGlobal = false,
  action = 'update',
  commandName = null,
  bundlePath = null,
  bundleSha256 = null,
  listNodes,
  exec,
  timeoutMs = 20_000,
} = {}) {
  if (!listNodes || !exec) {
    try {
      const mesh = await import('./mesh.mjs');
      listNodes ||= () => mesh.listEnrichedMeshNodes();
      exec ||= mesh.execMeshCommand;
    } catch (error) {
      return {
        ok: true,
        skippedReason: `mesh-unavailable: ${error.message}`,
        attempted: 0,
        synced: 0,
        failed: 0,
        skipped: 0,
        results: [],
      };
    }
  }

  let nodes;
  try {
    nodes = await listNodes();
  } catch (error) {
    return {
      ok: false,
      error: `Failed to list mesh nodes: ${error.message}`,
      attempted: 0,
      synced: 0,
      failed: 0,
      skipped: 0,
      results: [],
    };
  }

  if (!Array.isArray(nodes) || nodes.length === 0) {
    return { ok: true, attempted: 0, synced: 0, failed: 0, skipped: 0, results: [] };
  }

  const meshAnswered = nodes.some((node) => !node.vault_only);
  const results = [];
  let attempted = 0;
  let synced = 0;
  let failed = 0;
  let skipped = 0;

  const refreshCmd = 'total-recall plugin refresh --global';
  const syncPrefix = bundlePath
    ? `total-recall composable-cli sync ${shellSingleQuote(bundlePath)}${bundleSha256 ? ` --sha256 ${shellSingleQuote(bundleSha256)}` : ''} && `
    : '';
  const remoteCommand = `cd "$HOME" && ${syncPrefix}${refreshCmd}`;

  for (const node of nodes) {
    if (node.self) continue;
    const label = node.ip || node.hostname || 'unidentified-peer';
    if (node.vault_only && meshAnswered) {
      skipped++;
      results.push({ node: label, status: 'not-enrolled' });
      continue;
    }
    if (NO_RUNTIME_OS.has(String(node.os || '').toLowerCase())) {
      skipped++;
      results.push({ node: label, status: 'unsupported', os: node.os });
      continue;
    }
    if (!node.online) {
      skipped++;
      results.push({ node: label, status: 'offline' });
      continue;
    }
    if (!node.ip || !node.access?.ssh_user) {
      skipped++;
      results.push({ node: label, status: 'unconfigured' });
      continue;
    }

    attempted++;
    try {
      const outcome = await exec(node.ip, remoteCommand, { timeoutMs });
      if (outcome?.success || outcome?.exitCode === 0) {
        synced++;
        results.push({ node: label, status: 'synced', action, commandName });
      } else {
        failed++;
        results.push({
          node: label,
          status: 'failed',
          error: (outcome?.stderr || outcome?.error || 'remote CLI reload failed').trim(),
        });
      }
    } catch (error) {
      failed++;
      results.push({ node: label, status: 'failed', error: error.message });
    }
  }

  return {
    ok: failed === 0,
    action,
    commandName,
    projectRoot,
    isGlobal,
    attempted,
    synced,
    failed,
    skipped,
    results,
  };
}

/**
 * Orchestrate all post-mutation guarantees for a Composable CLI change:
 *   1. Record git-like version/diff history
 *   2. Immediately recompile instruction surfaces and preflight CLI indexes
 *   3. Sync and reload updated CLI commands across reachable mesh nodes
 */
export async function handleCliMutation({
  projectRoot = process.cwd(),
  isGlobal = false,
  action = 'update',
  commandName = null,
  beforeSnapshot = null,
  afterSnapshot = null,
  before = undefined,
  after = undefined,
  scope = null,
  historyDir = null,
  actor = null,
  targetPlugin = null,
  summary = null,
  bundlePath = null,
  bundleSha256 = null,
  recompile = null,
  syncMesh = null,
  skipRecompile = false,
  skipMesh = false,
} = {}) {
  const resolvedHistoryDir = historyDir || prepareCliHistoryDir({ projectRoot, isGlobal });
  const recorded = [];

  if (beforeSnapshot || afterSnapshot) {
    const changes = diffCommandSnapshots(beforeSnapshot, afterSnapshot, {
      action,
      commandName,
      targetPlugin,
    });
    for (const change of changes) {
      recorded.push(recordCliChange({
        historyDir: resolvedHistoryDir,
        name: change.name,
        action: change.action,
        scope: change.scope,
        before: change.before,
        after: change.after,
        actor: actor || undefined,
        targetPlugin: change.targetPlugin || targetPlugin,
        summary,
      }));
    }
  } else if (commandName && (before !== undefined || after !== undefined)) {
    recorded.push(recordCliChange({
      historyDir: resolvedHistoryDir,
      name: commandName,
      action,
      scope: scope || (isGlobal ? 'global' : 'project'),
      before: before ?? null,
      after: after ?? null,
      actor: actor || undefined,
      targetPlugin,
      summary,
    }));
  }

  let compilation = { ok: true, skipped: true };
  if (!skipRecompile && process.env.TR_COMMAND_NO_COMPILE !== '1') {
    const runRecompile = recompile || recompileAfterPluginMutation;
    // Composed command storage can be used in an uninitialized repository.
    // Refresh the machine catalog there, but never implicitly provision a brain.
    const projectBrain = path.join(projectRoot, '.agent', 'skills', 'total-recall');
    const initialized = fs.existsSync(path.join(projectBrain, 'SKILL.md')) || fs.existsSync(path.join(projectBrain, 'memory-vault'));
    compilation = initialized
      ? await runRecompile(projectRoot, isGlobal)
      : await runRecompile(null, true);
  }

  let mesh = { ok: true, skipped: true, attempted: 0, synced: 0, failed: 0, results: [] };
  if (!skipMesh && process.env.TR_CLI_MESH_SYNC !== '0' && process.env.TR_COMMAND_NO_COMPILE !== '1') {
    const runMesh = syncMesh || syncCliChangesToMesh;
    mesh = await runMesh({
      projectRoot,
      isGlobal,
      action,
      commandName: commandName || recorded[0]?.name || null,
      bundlePath,
      bundleSha256,
    });
  }

  return {
    ok: compilation?.ok !== false,
    historyDir: resolvedHistoryDir,
    recorded,
    compilation,
    mesh,
  };
}
