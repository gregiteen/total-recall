/** Local admission owned by Metaharness and measured by System Monitor. */
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { activeManagedJobIds, processOwnsReceipt } from './jobs.mjs';
import { configDir, resolveScratchDir } from './paths.mjs';
import { readMetaharnessConfiguration } from './configuration.mjs';

const ownerAlive = ({ pid, recordedAt }) => processOwnsReceipt(pid, recordedAt);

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

/** Disk evidence is a hard prerequisite, even for read-only or busy-node work. */
export function diskHoldReasons(capacity, now = Date.now()) {
  const reported = capacity?.reasons?.filter?.(reason => ['capacity-disk-unavailable', 'disk-free-limit'].includes(reason)) || [];
  if (reported.length) return [...new Set(reported)];
  const disk = capacity?.disk;
  const floor = capacity?.limits?.minDiskFreeBytes;
  const age = now - Date.parse(disk?.observedAt);
  const validBytes = bytes => Number.isSafeInteger(bytes) && bytes >= 0;
  if (disk?.version !== 1 || !Number.isSafeInteger(floor) || floor <= 0 ||
      !Number.isFinite(age) || age < -30_000 || age > 120_000 ||
      !validBytes(disk.workspaceFreeBytes) || !validBytes(disk.scratchFreeBytes)) {
    return ['capacity-disk-unavailable'];
  }
  return Math.min(disk.workspaceFreeBytes, disk.scratchFreeBytes) < floor ? ['disk-free-limit'] : [];
}

export function canReserveCapacity(capacity, { readOnly = false } = {}) {
  return diskHoldReasons(capacity).length === 0 && capacity?.ok === true &&
    (capacity.verdict === 'admit' || (readOnly && capacity.verdict === 'hold'));
}

async function admissionSource({ cwd = process.cwd(), scratch } = {}) {
  const { hostModule } = await import('./executor.mjs');
  const { maxLoadPerCore, maxManagedJobs, minDiskFreeBytes } = await readMetaharnessConfiguration();
  const resolvedScratch = scratch ?? resolveScratchDir({ minDiskFreeBytes });
  const limits = { maxLoadPerCore, maxManagedJobs, minDiskFreeBytes };
  if (!Number.isSafeInteger(minDiskFreeBytes) || minDiskFreeBytes <= 0) throw new Error('Disk admission requires a positive whole byte floor.');
  if (!Number.isFinite(maxLoadPerCore) || maxLoadPerCore < 0 || !Number.isSafeInteger(maxManagedJobs) || maxManagedJobs < 0) {
    throw new Error('Host admission requires a non-negative load threshold and a non-negative whole managed-job limit; zero removes that limit.');
  }
  let read;
  try {
    const { loadPluginModule } = await hostModule('plugin-runtime');
    ({ readAdmissionCapacity: read } = await loadPluginModule('system-monitor', 'capacity', { activeRequired: true }));
  } catch { /* Missing capacity evidence holds a new launch. */ }
  return runningManagedJobs => {
    if (typeof read === 'function') {
      const result = read({ runningManagedJobs, limits, diskPaths: { workspace: cwd, scratch: resolvedScratch } });
      const reasons = [...new Set([...(result.reasons || []), ...diskHoldReasons({ ...result, limits })])];
      return { ...result, limits, reasons, verdict: reasons.length ? 'hold' : result.verdict };
    }
    return {
      ok: true, schemaVersion: 1, observedAt: new Date().toISOString(),
      loadObservedAt: null, loadPerCore: null, saturated: null, runningManagedJobs, limits,
      verdict: 'hold', reasons: ['capacity-source-unavailable', 'capacity-disk-unavailable'],
    };
  };
}

/** Pre-staging check: no reservation or job state is needed to measure disk space. */
export async function readDiskAdmission(options) {
  const measure = await admissionSource(options);
  const capacity = measure(0);
  const reasons = diskHoldReasons(capacity);
  return { ok: capacity.ok === true && reasons.length === 0, reasons, disk: capacity.disk };
}

export async function readCapacityStatus(options) {
  const measure = await admissionSource(options);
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

export async function reserveCapacity(id, { readOnly = false, cwd, scratch } = {}) {
  const measure = await admissionSource({ cwd, scratch });
  const token = randomUUID();
  return mutateReservations(reservations => {
    const ids = currentIds(reservations);
    const capacity = measure(ids.size);
    if (!canReserveCapacity(capacity, { readOnly })) return { value: { capacity } };
    if (ids.has(id)) throw new Error('The job already has a live owner.');
    reservations.push({ id, token, pid: process.pid, recordedAt: Date.now() });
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
    reservations.push({ id, token, pid, recordedAt: Date.now(), external: true });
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
