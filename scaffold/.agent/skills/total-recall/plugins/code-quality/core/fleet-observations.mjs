import { createHash } from 'node:crypto';
import { fleetStatus } from './fleet-status.mjs';
import { trJson } from './fleet-io.mjs';

const AGE_LIMIT = 5 * 60_000;
const PROBE_INTERVAL = 15 * 60_000;
const EXPECTED_HOST = /^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?$/i;
const PLUGIN_ID = /^[a-z][a-z0-9-]{0,63}$/;
const VERSION = /^[0-9]+\.[0-9]+\.[0-9]+(?:[-+][a-z0-9.-]+)?$/i;
const HEALTH = new Set(['healthy', 'degraded', 'unobserved']);
const PLUGIN_RUNTIME = new Set(['responded', 'failed', 'unobserved']);
const PROBE_REASON = new Set(['timeout', 'nonzero', 'unavailable', 'negative-result', 'unstructured']);
const COUNT_KEYS = ['registered', 'active', 'affected', 'missingPaths'];
const FINDING_KEYS = ['gates-uncovered', 'report-missing', 'report-unverified', 'report-stale', 'report-partial', 'gate-failure'];
const SAMPLE_SCHEMA = 'code-quality.node-sample/v1';

function counts(source, keys) {
  const values = keys.map(key => source?.[key]);
  if (values.some(value => !Number.isSafeInteger(value) || value < 0)) throw new Error('Invalid status counts.');
  return Object.fromEntries(keys.map((key, i) => [key, values[i]]));
}

function pluginRows(entries) {
  if (!Array.isArray(entries) || entries.length > 500) throw new Error('Invalid plugin inventory.');
  const rows = [];
  const ids = new Set();
  for (const entry of entries) {
    if (typeof entry?.id !== 'string' || !PLUGIN_ID.test(entry.id) || ids.has(entry.id) ||
        !['installed', 'invalid'].includes(entry.presence) || typeof entry.statusDeclared !== 'boolean') {
      throw new Error('Invalid plugin inventory entry.');
    }
    ids.add(entry.id);
    rows.push({
      id: entry.id,
      version: typeof entry.version === 'string' && VERSION.test(entry.version) ? entry.version : null,
      presence: entry.presence,
      statusDeclared: entry.statusDeclared,
      runtime: PLUGIN_RUNTIME.has(entry.runtime) ? entry.runtime : 'unobserved',
      runtimeReason: PROBE_REASON.has(entry.runtimeReason) ? entry.runtimeReason : null,
      runtimeObservedAt: null,
    });
  }
  return rows.sort((a, b) => a.id.localeCompare(b.id));
}

export async function sampleNode({ probe = false, run = trJson } = {}) {
  const [quality, inventory] = await Promise.all([fleetStatus(), run(['plugin-manager', 'list', '--json'])]);
  if (inventory.exitCode || !Array.isArray(inventory.data)) throw new Error('Plugin Manager inventory unavailable.');
  const operationsToProbe = new Map();
  const entries = inventory.data.map(row => {
    const manifest = row.manifest || row.declaration || {};
    const operations = manifest.cli?.subcommands || [];
    const operation = [manifest.status?.command, 'status', 'health', 'gate-status'].find(name =>
      typeof name === 'string' && PLUGIN_ID.test(name) && operations.some(op => op.name === name && op.effect === 'read'));
    if (probe && row.id !== 'code-quality' && row.valid && row.enabled !== false && operation && PLUGIN_ID.test(manifest.cli?.command || '')) {
      operationsToProbe.set(row.id, [manifest.cli.command, operation, '--json']);
    }
    return {
      id: row.id, version: row.version, presence: row.valid ? 'installed' : 'invalid',
      statusDeclared: Boolean(operation),
    };
  });
  const plugins = pluginRows(entries);
  for (let i = 0; i < plugins.length && probe; i += 6) {
    await Promise.all(plugins.slice(i, i + 6).map(async plugin => {
      const args = operationsToProbe.get(plugin.id);
      if (!args) return;
      const result = await run(args, { timeout: 3500 });
      if (result.exitCode || result.data?.ok === false) {
        plugin.runtime = 'failed';
        plugin.runtimeReason = result.failure || 'negative-result';
      } else if (result.data && typeof result.data === 'object') plugin.runtime = 'responded';
      else plugin.runtimeReason = 'unstructured';
    }));
  }
  return { schema: SAMPLE_SCHEMA, quality, plugins, probed: probe };
}

export function validateSample(sample, now) {
  const view = sample?.quality;
  const observed = Date.parse(view?.observedAt);
  if (sample?.schema !== SAMPLE_SCHEMA || view?.schema !== 'code-quality.fleet-status/v1' ||
      view.scope !== 'node-local' || view.plugin !== 'code-quality' || !HEALTH.has(view.status) ||
      !Number.isFinite(observed) || observed < now - AGE_LIMIT || observed > now + AGE_LIMIT) {
    throw new Error('Invalid or expired node sample.');
  }
  const totals = counts(view.counts, COUNT_KEYS);
  const anomalies = counts(view.anomalies, FINDING_KEYS);
  if (totals.affected > totals.active || totals.active > totals.registered || totals.missingPaths > totals.registered ||
      Object.values(anomalies).some(count => count > totals.affected)) throw new Error('Inconsistent status counts.');
  const plugins = pluginRows(sample.plugins);
  const reportedAt = new Date(observed).toISOString();
  for (const row of plugins) {
    if (row.id === 'code-quality' && row.presence === 'installed') row.runtime = view.status;
    else if (sample.probed !== true || !row.statusDeclared || row.presence !== 'installed') {
      row.runtime = 'unobserved';
      row.runtimeReason = null;
    }
    if (row.runtime !== 'unobserved') row.runtimeObservedAt = reportedAt;
  }
  return { reportedAt, status: view.status, counts: totals, anomalies, plugins };
}

export async function collectMesh({ sample = sampleNode, run = trJson, probe = false } = {}) {
  const discovery = await run(['mesh', 'nodes', '--json']);
  const raw = discovery.data?.nodes;
  if (discovery.exitCode || !Array.isArray(raw) || !raw.some(node => node?.self === true && node.online === true)) {
    throw new Error('Authenticated Mesh inventory is unavailable.');
  }
  const nodes = raw.filter(node => node.vault_only !== true && typeof node.hostname === 'string' && EXPECTED_HOST.test(node.hostname));
  const unique = new Set(nodes.map(node => node.hostname));
  if (unique.size !== nodes.length || nodes.length > 100 || !nodes.some(node => node.self)) throw new Error('Invalid Mesh inventory.');

  // Keep memory and parallel peer execution bounded on small nodes.
  const results = [];
  for (let i = 0; i < nodes.length; i += 6) {
    results.push(...await Promise.all(nodes.slice(i, i + 6).map(async node => {
      const name = node.hostname;
      if (!node.online) return { node: name, transport: 'offline' };
      if (!node.self && node.access_state !== 'configured') return { node: name, transport: 'no-access' };
      try {
        if (node.self) return { node: name, transport: 'observed', sample: validateSample(await sample({ probe }), Date.now()) };
        const response = await run(['mesh', 'exec', name, '--timeout', probe ? '50' : '16',
          'total-recall', 'code-quality', 'status', '--inventory', ...(probe ? ['--probe'] : []), '--json'],
        probe ? { timeout: 55_000 } : undefined);
        const peer = response.data;
        if (peer?.hostname !== name) return { node: name, transport: 'unreachable' };
        if (peer.exitCode === 2 && /Unknown subcommand 'status'/.test(peer.stderr || '')) {
          return { node: name, transport: 'unsupported' };
        }
        if (response.exitCode || peer.exitCode || peer.success !== true) return { node: name, transport: 'unreachable' };
        return { node: name, transport: 'observed', sample: validateSample(JSON.parse(peer.stdout), Date.now()) };
      } catch {
        return { node: name, transport: 'invalid-sample' };
      }
    })));
  }
  return results.sort((a, b) => a.node.localeCompare(b.node));
}

function signature(row) {
  const plugins = row.sample?.plugins.map(({ runtimeObservedAt, ...plugin }) => plugin);
  return JSON.stringify([row.transport, row.heartbeat, row.sample?.status, row.sample?.counts, row.sample?.anomalies, plugins]);
}

function carryProbes(sample, previous, now) {
  const oldPlugins = new Map((previous?.plugins || []).map(row => [row.id, row]));
  const plugins = sample.plugins.map(row => {
    const old = oldPlugins.get(row.id);
    if (row.runtime !== 'unobserved' || row.presence !== 'installed' || !row.statusDeclared ||
        !old?.runtimeObservedAt || old.version !== row.version) return row;
    const runtime = now - Date.parse(old.runtimeObservedAt) <= 2 * PROBE_INTERVAL ? old.runtime : 'stale';
    return { ...row, runtime, runtimeReason: old.runtimeReason ?? null, runtimeObservedAt: old.runtimeObservedAt };
  });
  return { ...sample, plugins };
}

export function reconcileFleet(prior, observations, { expect, probed = false, now = Date.now() } = {}) {
  const at = new Date(now).toISOString();
  const known = new Map(prior.nodes.map(node => [node.node, node]));
  const seen = new Map(observations.map(node => [node.node, node]));
  const expected = expect ?? prior.expected;
  if (expected.some(id => !EXPECTED_HOST.test(id) || (!seen.has(id) && !prior.expected.includes(id)))) {
    throw new Error('Expected nodes must name registered Mesh hosts.');
  }
  for (const node of new Set([...expected, ...known.keys()])) {
    if (!seen.has(node)) seen.set(node, { node, transport: 'not-enrolled' });
  }
  const events = [...prior.pending];
  const nodes = [];
  for (const observation of seen.values()) {
    const old = known.get(observation.node);
    const required = expected.includes(observation.node);
    const firstExpectedAt = required ? old?.firstExpectedAt || at : null;
    const replayed = observation.transport === 'observed' &&
      Date.parse(observation.sample.reportedAt) <= Date.parse(old?.sample?.reportedAt);
    const observed = observation.transport === 'observed' && !replayed;
    const lastSeenAt = observed ? at : old?.lastSeenAt ?? null;
    const ageStart = Math.max(Date.parse(lastSeenAt || firstExpectedAt || at), Date.parse(firstExpectedAt || at));
    const missing = required && !observed && now - ageStart >= AGE_LIMIT;
    const heartbeat = observed ? 'current' : missing ? 'missing' : required ? 'waiting' : 'unobserved';
    const incidentAt = missing ? old?.incidentAt || at : null;
    const row = {
      node: observation.node, transport: replayed ? 'stale-sample' : observation.transport, heartbeat, firstExpectedAt, lastSeenAt, incidentAt,
      sample: observed ? (probed ? observation.sample : carryProbes(observation.sample, old?.sample, now)) : old?.sample ?? null,
    };
    nodes.push(row);
    const transition = missing && !old?.incidentAt ? 'missing' : observed && old?.incidentAt ? 'recovered' : null;
    if (!old || signature(old) !== signature(row) || transition) {
      const id = createHash('sha256').update(JSON.stringify([row.node, at, signature(row)])).digest('hex');
      events.push({ id, at, transition, node: row.node, transport: row.transport, heartbeat, status: row.sample?.status ?? null });
    }
  }
  return { schema: 'code-quality.mesh-fleet/v1', at, probedAt: probed ? at : prior.probedAt ?? null, expected, nodes, pending: events };
}

export function readFleet(stores) {
  return stores.current.read({ schema: 'code-quality.mesh-fleet/v1', at: null, expected: [], nodes: [], pending: [] });
}

export function currentFleet(stores, now = Date.now()) {
  const report = readFleet(stores);
  if (!report.at || now - Date.parse(report.at) < AGE_LIMIT) return report;
  return {
    ...report,
    nodes: report.nodes.map(node => node.heartbeat === 'current'
      ? { ...node, heartbeat: 'collector-stale' }
      : node),
  };
}

export async function watchFleet(stores, { expect, notify = false, dryRun = false } = {}) {
  const prior = readFleet(stores);
  const probe = !dryRun && (!prior.probedAt || Date.now() - Date.parse(prior.probedAt) >= PROBE_INTERVAL);
  const report = reconcileFleet(prior, await collectMesh({ probe }), { expect, probed: probe });
  if (dryRun) return report;
  stores.current.write(report);
  const outstanding = [];
  for (const event of report.pending) {
    stores.events.append(event, { idempotencyKey: event.id });
    if (!event.transition || !notify) {
      if (event.transition) outstanding.push(event);
      continue;
    }
    const result = await trJson(['alerts', 'send', '--title', `Code Quality heartbeat ${event.transition}`,
      '--message', `Mesh host ${event.node} heartbeat is ${event.heartbeat}. See the Code Quality fleet report.`,
      '--severity', event.transition === 'missing' ? 'high' : 'info', '--source', 'code-quality', '--event-id',
      `code-quality-heartbeat-${event.id}`, '--no-respond', '--json']);
    const rows = Array.isArray(result.data) ? result.data : result.data?.results;
    if (result.exitCode || !Array.isArray(rows) || !rows.some(row => ['accepted', 'duplicate'].includes(row.status))) outstanding.push(event);
  }
  if (outstanding.length !== report.pending.length) {
    report.pending = outstanding;
    stores.current.write(report);
  }
  return report;
}
