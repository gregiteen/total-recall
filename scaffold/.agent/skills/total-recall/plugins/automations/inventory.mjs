import os from 'node:os';
import { collectLocalAutomations, coreModule, inventorySources, managedJobRecord, recordId, SOURCES, scheduledTasks } from './adapters.mjs';
export { scheduledTasks } from './adapters.mjs';

const MAX_PEER_BYTES = 4 * 1024 * 1024;
const hostKey = name => String(name || '').split('.')[0].toLowerCase().replace(/[^a-z0-9]/g, '');
const nodeKey = node => node.ip || node.hostname;
const matchesNode = (node, selector) => [nodeKey(node), node.id, node.hostname, ...(node.aliases || [])].includes(selector);
export function parseInventoryOutput(output, matches = value => value?.schema_version === 1 && Array.isArray(value.nodes)) {
  if (typeof output !== 'string' || Buffer.byteLength(output) > MAX_PEER_BYTES) throw new Error('Invalid inventory output');
  try { return JSON.parse(output); } catch {
    // Host logs may surround command output. Accept one versioned inventory,
    // never guess between multiple command results or parse a logger payload.
    const values = output.trim().split('\n').flatMap(line => { try { const value = JSON.parse(line); return matches(value) ? [value] : []; } catch { return []; } });
    if (values.length !== 1) throw new Error('Expected one versioned inventory result');
    return values[0];
  }
}
function verifyLocalResult(value) {
  if (!value || !Array.isArray(value.automations) || !Array.isArray(value.coverage)) throw new Error('Invalid local inventory');
  if (value.automations.length > 10000 * SOURCES.length) throw new Error('Peer inventory exceeds record limit');
  const statuses = new Set(['ok', 'partial', 'unsupported', 'disabled', 'error', 'unauthorized', 'offline']);
  for (const coverage of value.coverage) if (!SOURCES.includes(coverage.source) || !statuses.has(coverage.status)) throw new Error('Invalid peer coverage');
  for (const record of value.automations) if (typeof record.id !== 'string' || !SOURCES.includes(record.source) || typeof record.name !== 'string') throw new Error('Invalid peer automation');
  return value;
}
function nodeResult(base, value, sources) {
  const found = value.coverage.filter(item => sources.includes(item.source));
  const missing = sources.filter(source => !found.some(item => item.source === source));
  const coverage = [...found, ...missing.map(source => ({ source, status: 'unsupported', checked_at: base.checked_at, error: 'Peer did not report this source' }))];
  // Remote mutation is never advertised through a local-only control.
  const automations = value.automations.filter(record => sources.includes(record.source))
    .map(record => ({ ...record, node_id: base.node_id, actions: base.self ? record.actions || [] : [],
      ...(!base.self ? { owner_control: undefined } : {}) }));
  return { ...base, status: coverage.every(source => ['ok', 'disabled'].includes(source.status)) ? 'ok' : 'partial', automations, coverage };
}

/** The plugin owns composition; every source and peer failure remains visible. */
export async function meshAutomationInventory(packageRoot, options = {}) {
  const sources = inventorySources(options.source, options.activity);
  const command = `total-recall automations ${options.activity ? 'activity' : 'list'} --local --json` +
    (options.source ? ` --source ${options.source}` : '');
  const checked_at = new Date().toISOString();
  const mesh = options.mesh || await (await coreModule(packageRoot, 'plugin-runtime'))
    .loadPluginModule('mesh', 'mesh', { activeRequired: true });
  const localHostname = os.hostname();
  const observed = mesh.ensureMeshStatus ? Boolean(await mesh.ensureMeshStatus()) : Boolean(options.nodes);
  const rawSelf = options.self || mesh.getMeshSelf?.() || { hostname: localHostname, self: true };
  const roster = options.nodes || (options.localOnly ? [] : mesh.listEnrichedMeshNodes());
  const self = roster.find(node => node.self || (node.ip && node.ip === rawSelf.ip)) || rawSelf;
  const selfId = nodeKey(self);
  const canonical = new Map([[selfId, { ...self, self: true, aliases: [localHostname, rawSelf.hostname].filter(name => name && name !== self.hostname) }]]);
  if (!options.localOnly) for (const node of roster) {
    const legacySelf = node.vault_only && !node.ip && node.access?.source === 'self' &&
      hostKey(node.hostname) === hostKey(localHostname) &&
      (!self.access?.ssh_user || self.access.ssh_user === node.access.ssh_user);
    const key = node.self || legacySelf ? selfId : nodeKey(node);
    if (!key) continue;
    const prior = canonical.get(key);
    if (!prior) canonical.set(key, node);
    else if (prior.hostname !== node.hostname && node.hostname) {
      const preferred = prior.vault_only && !node.vault_only ? node : prior;
      canonical.set(key, { ...preferred, aliases: [...new Set([...(prior.aliases || []), prior.hostname, node.hostname])].filter(name => name !== preferred.hostname) });
    }
  }
  let nodes = [...canonical.values()];
  if (options.node) nodes = nodes.filter(node => matchesNode(node, options.node));
  if (options.node && !nodes.length) throw new Error('Unknown node');
  const execPeer = options.execPeer || mesh.execMeshCommand;
  let fallbackAuth;
  const records = await Promise.all(nodes.map(async node => {
    const node_id = node.ip || node.hostname;
    const base = { node_id, hostname: node.hostname, ip: node.ip, ...(node.id ? { mesh_id: node.id } : {}),
      ...(node.aliases?.length ? { aliases: node.aliases } : {}),
      self: Boolean(node.self || node_id === selfId), online: node.self ? true : observed && !node.vault_only ? Boolean(node.online) : null,
      checked_at, automations: [], coverage: [] };
    if (base.self) return base;
    const unavailable = (status, error) => ({ ...base, status, ...(error ? { error } : {}),
      coverage: sources.map(source => ({ source, status: ['unreachable', 'unobserved'].includes(status) ? 'error' : status, checked_at, ...(error ? { error } : {}) })) });
    if (base.online === null) return unavailable('unobserved', 'Mesh presence was not observed for this node');
    if (!base.online) return unavailable('offline');
    const port = node.brain_port || Number(process.env.TR_SERVER_PORT || process.env.PORT || 3000);
    try {
      if (execPeer) {
        // Leave time for the calling Home's 10-second owner request to start,
        // resolve Mesh identity and serialize the inventory.
        const peerDeadline = options.activity ? performance.now() + 6500 : null;
        const peerRead = async args => {
          const timeoutMs = peerDeadline ? Math.min(3500, Math.floor(peerDeadline - performance.now())) : 15000;
          if (timeoutMs < 1) throw new Error('Peer activity deadline elapsed');
          const result = await execPeer(node_id, args, { timeoutMs });
          if (!result.success || result.exitCode !== 0) throw new Error('Peer inventory did not complete');
          return result.stdout;
        };
        const peerInventory = async args => {
          const inventory = parseInventoryOutput(await peerRead(args));
          if (inventory.schema_version !== 1 || !Array.isArray(inventory.nodes) || inventory.nodes.length !== 1 || inventory.nodes[0].self !== true) throw new Error('Unsupported peer inventory');
          return verifyLocalResult(inventory.nodes[0]);
        };
        const readLifecycle = async () => {
          const isLifecycle = value => value?.ok === true && Array.isArray(value.sessions) && Array.isArray(value.recent);
          try {
            const value = parseInventoryOutput(await peerRead('total-recall meta-harness active-sessions --json'), isLifecycle);
            if (isLifecycle(value)) return value;
          } catch { /* The legacy peer may not expose the lifecycle CLI. */ }
          return null;
        };
        function withPeerLifecycle(legacy, lifecycle) {
          if (!lifecycle) return legacy;
          const source = 'agent-platforms';
          const rows = new Map();
          // Older peers cannot confirm a starting receipt against the terminal job.
          // Keep their owner-backed running and recent records with partial coverage.
          for (const row of [...lifecycle.sessions.filter(item => ['running', 'stalled'].includes(item.status)), ...lifecycle.recent]) {
            const record = managedJobRecord(base, row.job, row, { lifecycle: true });
            if (record) rows.set(row.job, record);
          }
          const replacements = new Set([...rows.keys()].map(job => recordId(legacy?.node_id, source, job)));
          return { automations: [...(legacy?.automations || []).filter(row => !replacements.has(row.id)), ...rows.values()],
            coverage: [...(legacy?.coverage || []).filter(item => item.source !== source), { source, status: 'partial', checked_at,
              error: 'This peer reports running and recent managed jobs. Verified starting jobs and retry parents need the updated owner projection.' }] };
        }
        try {
          // Mesh owns the authenticated transport. The command is fixed and read-only.
          // A mesh-sync token is not a PAT for the generic plugin-run HTTP route.
          let inventory = await peerInventory(command);
          const agents = inventory.coverage.find(item => item.source === 'agent-platforms');
          if (agents?.status === 'partial' && !agents.sources) inventory = withPeerLifecycle(inventory, await readLifecycle());
          return nodeResult(base, inventory, sources);
        } catch {
          if (options.activity) {
            // A peer may still have the previous Automations release. Read each
            // bounded owner source without fetching that peer's full history.
            const fallback = await Promise.allSettled(sources.map(async source => {
              if (!options.source && source === 'plugin-tasks') return { automations: [], coverage: [{
                source, status: 'partial', checked_at,
                error: 'Schedules load through the separate source-scoped read on this peer.',
              }] };
              const inventory = peerInventory(`total-recall automations list --local --json --source ${source}`);
              if (source !== 'agent-platforms') return inventory;
              const [legacy, lifecycle] = await Promise.all([inventory.catch(() => null), readLifecycle()]);
              const combined = withPeerLifecycle(legacy, lifecycle);
              if (!combined) throw new Error('Peer job sources did not complete');
              return combined;
            }));
            if (fallback.some(result => result.status === 'fulfilled')) {
              const automations = fallback.flatMap(result => result.value?.automations || []);
              const coverage = fallback.flatMap((result, index) => {
                if (result.value?.coverage) return result.value.coverage;
                const timeout = /timed out after (\d+)ms\b/.exec(result.reason?.message)?.[1];
                return [{ source: sources[index], status: 'error', checked_at,
                  error: timeout ? `Peer source timed out after ${timeout} ms` : 'Peer source did not complete' }];
              });
              return nodeResult(base, { automations, coverage }, sources);
            }
          }
        }
      }
      fallbackAuth ??= options.authorization !== undefined ? Promise.resolve(options.authorization)
        : coreModule(packageRoot, 'mesh-auth').then(module => module.getMeshSyncAuthorization()).catch(() => null);
      const authorization = await fallbackAuth;
      if (!authorization) return unavailable('unauthorized', 'Full peer inventory is unavailable; mesh metadata authorization is unavailable');
      const peerUrl = options.peerUrl || (await coreModule(packageRoot, 'plugin-peers')).meshPeerUrl;
      const fetchImpl = options.fetchImpl || (await coreModule(packageRoot, 'throttled-fetch')).throttledFetch;
      // Old or unreachable CLI hosts may still expose plugin declarations.
      const fallback = await fetchImpl(peerUrl(node.ip, '/api/mesh/plugins/installed', port), { headers: { Authorization: authorization } }, 5000);
      if (!fallback.ok) return unavailable(fallback.status === 404 ? 'unsupported' : [401, 403].includes(fallback.status) ? 'unauthorized' : 'error', `HTTP ${fallback.status}`);
      const data = await fallback.json();
      if (!Array.isArray(data.plugins)) throw new Error('Invalid legacy peer response');
      return nodeResult(base, { automations: scheduledTasks(data.plugins, { node_id }), coverage: sources.map(source => ({ source, status: source === 'plugin-tasks' ? 'partial' : 'unsupported', checked_at,
        error: source === 'plugin-tasks' ? 'Peer metadata reports declarations only; placement and outcome evidence may be missing' : 'Full peer inventory is unavailable' })) }, sources);
    } catch (error) { return unavailable('unreachable', error.name === 'SyntaxError' ? 'Invalid peer JSON' : error.message); }
  }));
  // A local VFS scan does synchronous I/O. Let peer SSH streams and their
  // deadlines settle before the local scan can hold up the event loop.
  for (const [index, node] of records.entries()) {
    if (!node.self) continue;
    const local = options.local || await collectLocalAutomations(packageRoot, { ...options, node_id: selfId });
    records[index] = nodeResult(node, verifyLocalResult(local), sources);
  }
  return { schema_version: 1, checked_at, complete: records.every(node => node.status === 'ok'), nodes: records };
}

export function filterInventory(inventory, filters = {}) {
  let nodes = inventory.nodes;
  if (filters.node) nodes = nodes.filter(node => [node.node_id, node.mesh_id].includes(filters.node) || matchesNode(node, filters.node));
  if (filters.node && !nodes.length) throw new Error('Unknown node');
  return { ...inventory, nodes: nodes.map(node => ({ ...node, automations: node.automations.filter(record => (!filters.source || record.source === filters.source) && (!filters.trigger || record.trigger?.kind === filters.trigger) && (!filters.state || record.state === filters.state)) })) };
}
