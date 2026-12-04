/** Local admission owned by Metaharness and measured by System Monitor. */
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { activeManagedJobIds } from './jobs.mjs';
import { configDir } from './paths.mjs';

function ownerAlive({ pid }) {
  try { process.kill(pid, 0); return true; }
  catch (error) { return error.code !== 'ESRCH'; }
}

function nodeConfigDir() {
  return configDir({ ...process.env, TR_SECRETS_BRAIN: process.env.TR_GLOBAL_BRAIN_DIR });
}

async function reservationStore() {
  const { PluginStateStore } = await import('./ssss-store.mjs');
  return new PluginStateStore(path.join(nodeConfigDir(), 'host-admission.json'), 'meta-harness');
}

function readReservations(store) {
  const rows = store.read([]);
  if (!Array.isArray(rows) || rows.some(row => !row?.id || !row.token || !Number.isSafeInteger(row.pid) || row.pid < 2)) {
    throw new Error('Invalid host admission reservations.');
  }
  return rows;
}

function currentIds(reservations, options) {
  const dirs = new Set([path.join(nodeConfigDir(), 'jobs'), options?.directory || path.join(configDir(), 'jobs')]);
  return new Set([
    ...[...dirs].flatMap(directory => activeManagedJobIds({ ...options, directory })),
    ...reservations.filter(ownerAlive).map(row => row.id),
  ]);
}

/** Diagnostic packet consumed by System Monitor without loading System Monitor back. */
export async function readManagedJobCount(options) {
  const runningManagedJobs = currentIds(readReservations(await reservationStore()), options).size;
  return { ok: true, schemaVersion: 1, observedAt: new Date().toISOString(), runningManagedJobs };
}

async function admissionSource() {
  const { hostModule } = await import('./executor.mjs');
  let configuration = {};
  if (process.env.TR_PLUGIN_CONFIG && (process.env.TR_PLUGIN_ID === 'meta-harness' || !process.env.TR_PLUGIN_ID)) {
    configuration = JSON.parse(process.env.TR_PLUGIN_CONFIG);
  } else {
    try {
      const [{ getPlugin }, { readPluginRecord }] = await Promise.all([hostModule('plugin-loader'), hostModule('plugin-store')]);
      const self = getPlugin('meta-harness');
      if (self) configuration = readPluginRecord(self)?.configuration ?? {};
    } catch { /* Uninstalled source tests use the declared defaults. */ }
  }
  const { maxLoadPerCore = 0.85, maxManagedJobs = 4 } = configuration;
  const limits = { maxLoadPerCore, maxManagedJobs };
  if (!Number.isFinite(maxLoadPerCore) || maxLoadPerCore <= 0 || !Number.isSafeInteger(maxManagedJobs) || maxManagedJobs <= 0) {
    throw new Error('Host admission requires a positive load threshold and a positive managed-job limit.');
  }
  let read;
  try {
    const { loadPluginModule } = await hostModule('plugin-runtime');
    ({ readAdmissionCapacity: read } = await loadPluginModule('system-monitor', 'capacity', { activeRequired: true }));
  } catch { /* Missing capacity evidence holds a new launch. */ }
  return runningManagedJobs => {
    if (typeof read === 'function') return read({ runningManagedJobs, limits });
    return {
      ok: true, schemaVersion: 1, observedAt: new Date().toISOString(),
      loadObservedAt: null, loadPerCore: null, saturated: null, runningManagedJobs, limits,
      verdict: 'hold', reasons: ['capacity-source-unavailable'],
    };
  };
}

export async function readCapacityStatus() {
  const measure = await admissionSource();
  return measure((await readManagedJobCount()).runningManagedJobs);
}

export async function readFleetCapacity() {
  const { hostModule, readPeerMetaHarness } = await import('./executor.mjs');
  const local = await readCapacityStatus();
  let mesh, targets;
  try {
    mesh = await hostModule('mesh');
    targets = mesh.listEnrichedMeshNodes();
  } catch (error) {
    return { ok: false, nodes: [{ node: 'local', self: true, capacity: local }], error: error.message };
  }
  const nodes = await Promise.all(targets.map(async target => {
    const node = target.hostname;
    if (target.self) return { node, self: true, capacity: local };
    if (!target.online || !target.ip || !target.access?.ssh_user) {
      return { node, status: target.online ? 'access-unavailable' : 'offline' };
    }
    try {
      const capacity = await readPeerMetaHarness(target, ['capacity-status'], { mesh });
      if (capacity.ok !== true || !['admit', 'hold'].includes(capacity.verdict)) {
        throw new Error(capacity.error || 'Invalid capacity result.');
      }
      return { node, capacity };
    } catch (error) {
      return { node, status: 'unavailable', error: error.message };
    }
  }));
  if (!targets.some(target => target.self)) nodes.unshift({ node: 'local', self: true, capacity: local });
  return { ok: true, observedAt: new Date().toISOString(), nodes };
}

async function mutateReservations(change) {
  for (;;) {
    const store = await reservationStore();
    const reservations = readReservations(store).filter(ownerAlive);
    const result = change(reservations);
    if (!result.write) return result.value;
    try { store.write(reservations); return result.value; }
    catch (error) { if (!error.message.includes('version conflict')) throw error; }
  }
}

export async function reserveCapacity(id) {
  const measure = await admissionSource();
  const token = randomUUID();
  return mutateReservations(reservations => {
    const ids = currentIds(reservations);
    const capacity = measure(ids.size);
    if (capacity.verdict !== 'admit') return { value: { capacity } };
    if (ids.has(id)) throw new Error('The job already has a live owner.');
    reservations.push({ id, token, pid: process.pid });
    return {
      write: true,
      value: { capacity, release: () => mutateReservations(rows => {
        const index = rows.findIndex(row => row.token === token);
        if (index < 0) return { write: false };
        rows.splice(index, 1);
        return { write: true };
      }) },
    };
  });
}

/**
 * Count heavy work that Metaharness does not launch, such as a Code Quality gate, as a managed job for its whole run.
 * It is recorded without an admission check: the work runs, and the drain admits fewer jobs while it does.
 */
export async function registerExternalLoad(id, { pid = process.pid } = {}) {
  if (typeof id !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,159}$/.test(id)) throw new Error('External load needs a stable ID.');
  if (!Number.isSafeInteger(pid) || pid < 2) throw new Error('External load needs the owning process ID.');
  const token = randomUUID();
  await mutateReservations(reservations => {
    reservations.push({ id, token, pid, external: true });
    return { write: true };
  });
  return { token, release: () => mutateReservations(rows => {
    const index = rows.findIndex(row => row.token === token);
    if (index < 0) return { write: false };
    rows.splice(index, 1);
    return { write: true };
  }) };
}

export function heldForCapacity(id, capacity) {
  const reason = capacity.reasons.join(', ');
  const message = `Job ${id} is held for host capacity (${reason}). It will retry automatically when capacity is available.`;
  return { ok: false, held: true, status: 'held', queued: true, queueId: id,
    failureKind: 'host-capacity', launchPrevented: true, error: message, message, capacity };
}
