/** Receive one scoped, destination-local Metaharness operation over Mesh HTTP. */
import path from 'node:path';
import { FLEET_ROUTE, MAX_DELIVERY_MS, localMaintenanceCommand, readLocalMaintenanceResult } from './harness-fleet.mjs';
import { configDir } from './paths.mjs';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const CLOCK_MARGIN_MS = 5_000;
const DELIVERY_MARGIN_MS = 5_000;

async function claimDelivery({ runId, deadlineAt }, now) {
  const { PluginStateStore } = await import('./ssss-store.mjs');
  const store = new PluginStateStore(path.join(configDir(), 'harness-deliveries.json'), 'meta-harness');
  const current = store.read(null);
  if (current?.expiresAt > now || current?.runId === runId) return false;
  // A write claim is durable before launch. A crash or a lost response never
  // reruns the same request, and a later daily slot can recover on its own.
  store.write({ runId, expiresAt: deadlineAt + CLOCK_MARGIN_MS });
  return true;
}

export function createHarnessMaintenanceRouter({ Router, meshAuth, loadMesh, dispatchLocal, claim = claimDelivery, now = Date.now }) {
  const router = Router();
  router.post(FLEET_ROUTE, meshAuth.requireMeshSyncAuth, async (req, res) => {
    let mesh;
    try { mesh = await loadMesh(); }
    catch { return res.status(503).json({ error: 'Live Mesh node status unavailable' }); }
    const ip = meshAuth.normalizeRemoteAddress(req.socket.remoteAddress);
    if (!mesh.getMeshPeers().some(peer => peer.ip === ip)) return res.status(403).json({ error: 'Recorded Mesh peer required' });
    const self = mesh.getMeshSelf();
    if (!self?.ip) return res.status(503).json({ error: 'Local Mesh identity unavailable' });
    const request = req.body;
    const { runId, dryRun, deadlineAt } = request || {};
    const started = now();
    if (!request || Object.keys(request).length !== 3 || typeof runId !== 'string' || !UUID.test(runId) ||
        typeof dryRun !== 'boolean' || !Number.isSafeInteger(deadlineAt) || deadlineAt - started > MAX_DELIVERY_MS + CLOCK_MARGIN_MS) {
      return res.status(400).json({ error: 'Invalid maintenance request' });
    }
    if (deadlineAt - started <= DELIVERY_MARGIN_MS) return res.status(504).json({ error: 'Maintenance deadline expired' });
    try {
      if (!dryRun && !await claim({ runId, deadlineAt }, started)) {
        return res.status(409).json({ error: 'Maintenance was already accepted or is in progress' });
      }
      const timeoutMs = Math.min(MAX_DELIVERY_MS, deadlineAt - now() - DELIVERY_MARGIN_MS);
      if (timeoutMs < 1) return res.status(504).json({ error: 'Maintenance deadline expired' });
      const run = await dispatchLocal(localMaintenanceCommand(dryRun, timeoutMs));
      if (run.timedOut) return res.status(504).json({ error: 'Local maintenance timed out' });
      const result = readLocalMaintenanceResult(run, dryRun);
      if (!result) {
        return res.status(502).json({ error: 'Local maintenance did not return a valid receipt' });
      }
      return res.json({ runId, dryRun, nodeIp: self.ip, ok: result.ok, rows: result.rows });
    } catch {
      return res.status(503).json({ error: 'Local maintenance could not be dispatched or claimed' });
    }
  });
  return router;
}
