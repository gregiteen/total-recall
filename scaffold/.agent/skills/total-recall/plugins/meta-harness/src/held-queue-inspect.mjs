/** Read-only CLI probe and shared native-store binding for held maintenance.
 * No plugin runtime, worker or dispatch is loaded.
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';

export function resolveHost() {
  const candidates = process.env.TR_PACKAGE_ROOT ? [process.env.TR_PACKAGE_ROOT] :
    (process.env.PATH || '').split(path.delimiter).filter(Boolean).flatMap(dir => {
      try {
        const executable = fs.realpathSync(path.join(dir, 'total-recall'));
        return [path.dirname(path.dirname(executable))];
      } catch { return []; }
    });
  for (const candidate of candidates) {
    const root = fs.realpathSync(candidate);
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
      if (pkg.name === 'total-recall-brain') return { root, version: pkg.version };
    } catch { /* not a verified host */ }
  }
  throw new Error('Verified native Total Recall host required.');
}

export async function openLegacyHeldQueue(ids = []) {
  if (process.env.TR_META_HARNESS_RUN || process.env.TR_MANAGED_AGENT_UNTRUSTED) throw new Error('Managed workers cannot inspect held maintenance records.');
  if (!Array.isArray(ids) || ids.some(id => typeof id !== 'string' || !/^[a-z0-9-]{1,120}$/.test(id))) throw new Error('Supply exact job IDs.');
  const {root, version} = resolveHost();
  const load = name => import(pathToFileURL(path.join(root, 'src/core', name + '.mjs')).href);
  const [{globalBrainDirFor}, {readActivationRecord}, {PluginStateStore}] = await Promise.all([
    load('brain-registry'), load('plugin-state'), load('plugin-state-store'),
  ]);
  const brain = globalBrainDirFor();
  const policy = path.join(brain, 'memory-vault/system/plugins/meta-harness.md');
  if (readActivationRecord(policy, 'meta-harness')?.runtime_enabled !== false) throw new Error('Confirmed shared disabled policy required.');
  const store = new PluginStateStore(path.join(brain, 'config/meta-harness/usage-queue.json'), 'meta-harness');
  const rows = store.read(null);
  if (!Array.isArray(rows) || rows.some(row => !row || typeof row.id !== 'string' || typeof row.task !== 'string' || !path.isAbsolute(row.workspace || '') || !['waiting','running','completed','cancelled','failed'].includes(row.status))) throw new Error('Native queue missing or invalid.');
  if (readActivationRecord(policy, 'meta-harness')?.runtime_enabled !== false) throw new Error('Shared disable policy changed during inspection.');
  return {store, rows, version, assertHeld() {
    if (readActivationRecord(policy, 'meta-harness')?.runtime_enabled !== false) throw new Error('Shared disable policy changed during maintenance.');
  }};
}

export async function inspectLegacyHeldQueue(ids = []) {
  const {rows, version} = await openLegacyHeldQueue(ids);
  const counts = Object.fromEntries(['waiting','running','completed','cancelled','failed'].map(status => [status,rows.filter(row => row.status === status).length]));
  const jobs = rows.filter(row => ids.length ? ids.includes(row.id) : ['waiting','running'].includes(row.status)).map(row => ({
    id: row.id, status: row.status, workspace: row.workspace, ownerPid: row.ownerPid ?? null,
    task: ids.includes(row.id) ? row.task : row.task.slice(0,160),
    queuedAt: row.queuedAt, finishedAt: row.finishedAt, reason: row.reason,
    checkpointPhase: row.replay?.checkpoint?.phase ?? null,
    inFlight: row.replay?.checkpoint?.inFlight ?? [],
    attemptJobId: row.attemptJobId ?? null,
    fingerprint: createHash('sha256').update(JSON.stringify(row)).digest('hex'),
  }));
  return {ok:true, hostVersion:version, sharedDisabled:true, counts, jobs, missingIds:ids.filter(id=>!rows.some(row=>row.id===id))};
}
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    const args = process.argv.slice(2);
    if (args.includes('--help') || args.includes('-h')) console.log('Usage: node held-queue-inspect.mjs [exact-job-id ...] (read only, shared hold required)');
    else console.log(JSON.stringify(await inspectLegacyHeldQueue(args),null,2));
  } catch (error) {
    console.error(JSON.stringify({ok:false,error:error.message}));
    process.exitCode = 1;
  }
}
