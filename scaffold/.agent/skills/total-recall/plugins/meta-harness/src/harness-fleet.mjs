/** Coordinate the existing Automations task over the authenticated Mesh. */
import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { hostModule } from './executor.mjs';
import { HARNESS_UPDATERS, UPDATE_BUDGET_MS, updateHarnesses } from './harness-updates.mjs';
import { configDir } from './paths.mjs';

export const FLEET_ROUTE = '/api/mesh/meta-harness/maintenance';
export const MAX_RECEIPT_BYTES = 64 * 1024;
const RUNNER_LIMIT_MS = 600_000;
const RECEIPT_RESERVE_MS = 35_000;
export const MAX_DELIVERY_MS = RUNNER_LIMIT_MS - RECEIPT_RESERVE_MS;

const isDeferred = status => ['offline', 'unsupported-platform'].includes(status);
const HARNESS_IDS = Object.keys(HARNESS_UPDATERS);
const HARNESS_STATUSES = new Set(['busy', 'current', 'failed', 'managed', 'not-present', 'not-run', 'unsupported', 'updated', 'would-run', 'would-update']);

async function fleetLedger() {
  const { PluginStateStore } = await import('./ssss-store.mjs');
  return new PluginStateStore(path.join(configDir(), 'harness-fleet.jsonl'), 'meta-harness');
}

export async function latestHarnessFleetReceipt() {
  return (await fleetLedger()).readTail(1)[0] ?? null;
}

export function localMaintenanceBudget(env = process.env) {
  const hostBudget = Number(env.TR_PLUGIN_TIMEOUT_MS);
  return Number.isFinite(hostBudget) && hostBudget > 0
    ? Math.max(0, Math.min(UPDATE_BUDGET_MS, hostBudget - 5_000)) : UPDATE_BUDGET_MS;
}

export function localMaintenanceCommand(dryRun, timeoutMs) {
  const args = ['--harnesses', '--local-only', '--json'];
  if (dryRun) args.push('--dry-run');
  return { subcommand: 'maintenance', args, timeoutMs, maxOutputBytes: MAX_RECEIPT_BYTES };
}

export async function dispatchLocalMaintenance(options, expectedOwner) {
  const [plugins, runner] = await Promise.all([hostModule('plugin-loader'), hostModule('plugin-runner')]);
  const cwd = os.homedir();
  const owner = plugins.getPluginById('meta-harness', cwd);
  if (!owner?.valid || (expectedOwner && realpathSync(owner.dir) !== realpathSync(expectedOwner))) {
    throw new Error('Installed Metaharness owner unavailable');
  }
  return runner.runPluginCommand(owner, { ...options, cwd });
}

export function readLocalMaintenanceResult(run, dryRun) {
  if (run.truncated) return null;
  let result;
  try { result = JSON.parse(run.stdout); } catch { return null; }
  return validMaintenanceResult(result, dryRun) && run.exitCode === (result.ok ? 0 : 1) ? result : null;
}

async function updateLocal({ dryRun, budgetMs }) {
  const owner = process.env.TR_PLUGIN_DIR;
  if (!owner) return updateHarnesses({ dryRun, budgetMs });
  // The native child deadline includes overruns in post-update gate activation.
  const run = await dispatchLocalMaintenance(localMaintenanceCommand(dryRun, budgetMs + 5_000), owner);
  return run.timedOut ? { timedOut: true } : readLocalMaintenanceResult(run, dryRun);
}

export function validMaintenanceResult(result, dryRun) {
  if (typeof result?.ok !== 'boolean' || !Array.isArray(result.rows)) return false;
  // Permit additional supported adapters on newer destinations while requiring
  // every currently supported adapter to have exactly one outcome.
  const seen = new Set();
  for (const row of result.rows) {
    if (typeof row?.harness !== 'string' || !row.harness || seen.has(row.harness) || !HARNESS_STATUSES.has(row.status)) return false;
    if (dryRun ? row.status === 'updated' : row.status.startsWith('would-')) return false;
    seen.add(row.harness);
  }
  return HARNESS_IDS.every(id => seen.has(id)) && result.ok === !result.rows.some(row => ['failed', 'not-run'].includes(row.status));
}

async function readReceipt(response) {
  if (!response.headers.get('content-type')?.includes('application/json') || !response.body) return null;
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_RECEIPT_BYTES) return null;
      chunks.push(value);
    }
    try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
    catch { return null; }
  } finally { void reader.cancel().catch(() => {}); }
}

async function withinDeadline(deadlineAt, run) {
  const remaining = deadlineAt - Date.now();
  if (remaining <= 0) throw new DOMException('Deadline expired', 'TimeoutError');
  const controller = new AbortController();
  let timer;
  try {
    return await Promise.race([
      new Promise((_, reject) => {
        timer = setTimeout(() => { controller.abort(); reject(new DOMException('Deadline expired', 'TimeoutError')); }, remaining);
      }),
      run(controller.signal),
    ]);
  } finally { clearTimeout(timer); controller.abort(); }
}

function nodeReceipt(node, status, fields = {}) {
  return { node: node.hostname || node.ip, local: Boolean(node.self), status, rows: [], ...fields };
}

async function sendToPeer(node, request, dependencies, authorization) {
  if (!node.online) return nodeReceipt(node, 'offline');
  if (['ios', 'android', 'tvos'].includes(String(node.os).toLowerCase())) return nodeReceipt(node, 'unsupported-platform');
  if (!node.ip) return nodeReceipt(node, 'unsupported', { detail: 'No Mesh address is recorded.' });
  try {
    return await withinDeadline(request.deadlineAt, async signal => {
      const credential = await authorization();
      if (!credential) return nodeReceipt(node, 'unauthorized', { detail: 'Mesh authorization is unavailable on the runner.' });
      if (signal.aborted) return nodeReceipt(node, 'timed-out');
      const { peerUrl, fetchPeer } = await dependencies();
      signal.throwIfAborted();
      const port = node.brain_port == null ? undefined : Number(node.brain_port);
      const response = await fetchPeer(peerUrl(node.ip, FLEET_ROUTE, port), {
        method: 'POST', headers: { Authorization: credential, 'Content-Type': 'application/json' },
        body: JSON.stringify(request), redirect: 'error', signal,
      }, request.deadlineAt - Date.now());
      const httpStatus = response.status;
      if ([401, 403].includes(httpStatus)) return nodeReceipt(node, 'unauthorized', { httpStatus });
      if ([404, 405].includes(httpStatus)) return nodeReceipt(node, 'unsupported', { httpStatus });
      if (httpStatus === 409) return nodeReceipt(node, 'already-accepted', { httpStatus });
      if (httpStatus === 504) return nodeReceipt(node, 'timed-out', { httpStatus });
      if (!response.ok) return nodeReceipt(node, 'failed', { httpStatus });
      const receipt = await readReceipt(response);
      if (receipt?.runId !== request.runId || receipt?.dryRun !== request.dryRun || receipt?.nodeIp !== node.ip || !validMaintenanceResult(receipt, request.dryRun)) {
        return nodeReceipt(node, 'invalid-receipt', { httpStatus });
      }
      return nodeReceipt(node, receipt.ok ? 'ok' : 'partial', { httpStatus, rows: receipt.rows });
    });
  } catch (error) {
    const timedOut = Date.now() >= request.deadlineAt || ['AbortError', 'TimeoutError'].includes(error.name);
    return nodeReceipt(node, timedOut ? 'timed-out' : 'unreachable');
  }
}

async function loadTransport() {
  const [auth, peers, net] = await Promise.all([hostModule('mesh-auth'), hostModule('plugin-peers'), hostModule('throttled-fetch')]);
  return { authorize: auth.getMeshSyncAuthorization, peerUrl: peers.meshPeerUrl, fetchPeer: net.throttledFetch };
}

export async function maintainHarnessFleet({ dryRun = false, update = updateLocal, mesh, transport = loadTransport,
  persist = async receipt => (await fleetLedger()).appendAsync(receipt), runId = randomUUID(),
  runnerTimeoutMs = Number(process.env.TR_PLUGIN_TIMEOUT_MS) || RUNNER_LIMIT_MS } = {}) {
  const started = Date.now();
  // Dry runs also reserve the existing updater's full set of version probes.
  const budget = Math.max(0, Math.min(MAX_DELIVERY_MS, runnerTimeoutMs - RECEIPT_RESERVE_MS));
  const request = { runId, dryRun, deadlineAt: started + budget };
  let self = { hostname: os.hostname(), self: true };
  const peers = new Map();
  const peerIds = new Set();
  let meshError;
  try {
    mesh ||= await hostModule('mesh');
    if (!mesh.isMeshAvailable()) throw new Error('Mesh membership is unavailable.');
    self = mesh.getMeshSelf() || self;
    for (const peer of mesh.listEnrichedMeshNodes()) {
      if (peer.vault_only || peer.self || (peer.ip && peer.ip === self.ip) || (peer.id && peer.id === self.id)) continue;
      const key = peer.ip || peer.hostname;
      if (!key || peers.has(key) || (peer.id && peerIds.has(peer.id))) continue;
      peers.set(key, peer);
      if (peer.id) peerIds.add(peer.id);
    }
  } catch (error) { meshError = error.message; }

  let loadedTransport;
  const getTransport = () => loadedTransport ??= Promise.resolve().then(transport);
  let credential;
  const authorization = () => credential ??= getTransport().then(value => value.authorize()).catch(() => null);
  const deliveries = [...peers.values()].map(peer => sendToPeer(peer, request, getTransport, authorization));
  const local = Promise.resolve().then(() => update({ dryRun, budgetMs: Math.min(UPDATE_BUDGET_MS, Math.max(0, request.deadlineAt - Date.now())) }))
    .then(result => {
      if (result?.timedOut) return nodeReceipt({ ...self, self: true }, 'timed-out');
      if (!validMaintenanceResult(result, dryRun)) throw new Error('Invalid local receipt');
      return nodeReceipt({ ...self, self: true }, result.ok ? 'ok' : 'partial', { rows: result.rows });
    })
    .catch(() => nodeReceipt({ ...self, self: true }, 'failed', { detail: 'Local maintenance did not return a result.' }));
  const nodes = await Promise.all([local, ...deliveries]);
  const receipt = { runId, dryRun, startedAt: new Date(started).toISOString(), finishedAt: new Date().toISOString(),
    ok: !meshError && nodes.every(node => node.status === 'ok' || isDeferred(node.status)),
    complete: !meshError && nodes.every(node => ['ok', 'unsupported-platform'].includes(node.status)),
    ...(meshError ? { meshError } : {}), nodes };
  if (!dryRun) {
    try { await persist(receipt); }
    catch (error) { return { ...receipt, ok: false, receiptError: error.message }; }
  }
  return receipt;
}
