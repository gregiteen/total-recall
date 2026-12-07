/**
 * Post-mutation coordinator for Composable CLI changes:
 *   1. Record git-like version/diff history in append-only JSONL logs.
 *   2. Immediately recompile instruction surfaces, plugin inventory, CLI library,
 *      and the preflight CLI semantic index (`cli-semantic-index.json`).
 *   3. Automatically sync/reload updated CLI commands across all reachable mesh nodes.
 */
import path from 'node:path';
import { globalPluginsDir, projectPluginsDir } from './plugin-loader.mjs';
import { recompileAfterPluginMutation } from './plugin-store.mjs';
import { diffCommandSnapshots, recordCliChange } from './cli-change-history.mjs';

export const CLI_MUTATION_ACTIONS = Object.freeze(new Set(['create', 'update', 'remove', 'rollback', 'promote']));

// Mesh clients on these systems cannot run Total Recall, so they have no CLI to reload.
const NO_RUNTIME_OS = new Set(['ios', 'android', 'tvos']);

function shellSingleQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

/**
 * Resolve the durable CLI change-history directory for a brain layer.
 * Lives inside `<brainDir>/cli-history` (never inside `<repo>/.agent/commands`
 * and outside disposable `memory-derived/`).
 */
export function defaultCliHistoryDir({ projectRoot = process.cwd(), isGlobal = false } = {}) {
  const pluginsDir = isGlobal ? globalPluginsDir() : projectPluginsDir(projectRoot);
  const brainDir = path.dirname(pluginsDir);
  return path.join(brainDir, 'cli-history');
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
  const resolvedHistoryDir = historyDir || defaultCliHistoryDir({ projectRoot, isGlobal });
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
    compilation = await runRecompile(projectRoot, isGlobal);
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
