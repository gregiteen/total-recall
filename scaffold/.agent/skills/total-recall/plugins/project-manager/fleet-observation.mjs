import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const nodeKey = n => String(n.id ?? n.hostname);

async function meshJson(args, timeout = 45000) {
  try {
    const { stdout } = await exec('total-recall', ['mesh', ...args], {
      encoding: 'utf8', timeout, maxBuffer: 32 * 1024 * 1024,
    });
    return JSON.parse(stdout);
  } catch (error) {
    // Mesh exec returns a valid JSON envelope even when the remote command
    // exits nonzero. Preserve the peer's result rather than the wrapper logs.
    if (args[0] === 'exec' && typeof error.stdout === 'string') {
      try {
        const reply = JSON.parse(error.stdout);
        if (typeof reply.exitCode === 'number' && reply.exitCode !== 0 && reply.success === false) return reply;
      } catch { /* malformed transport output is not evidence */ }
    }
    throw new Error(args[0] === 'exec' ? 'Mesh execution failed or returned no valid receipt.' : 'Mesh inventory is unavailable.');
  }
}

export async function meshInventory() {
  const result = await meshJson(['nodes', '--json']);
  if (!Array.isArray(result.nodes)) throw new Error('Mesh inventory has no node records.');
  return result.nodes;
}

export async function remoteObservation(node) {
  const reply = await meshJson(['exec', node.hostname, '--timeout', '35',
    'total-recall project-manager observe --snapshot --json', '--json']);
  if (reply.success !== true || reply.exitCode !== 0 || typeof reply.stdout !== 'string') {
    if (/Unknown command: project-manager|Unknown Project Manager command observe/i.test(reply.stderr ?? ''))
      throw new Error('Project Manager observation is not installed on this peer.');
    throw new Error('Peer observation command failed.');
  }
  const result = JSON.parse(reply.stdout);
  if (result.ok !== true || result.status !== 'observed') throw new Error('Peer observation failed.');
  return result.snapshot;
}

function validSnapshot(snapshot, node) {
  return snapshot?.schemaVersion === 1 && snapshot.node === node.hostname &&
    Number.isFinite(Date.parse(snapshot.observedAt)) && Array.isArray(snapshot.rows) &&
    snapshot.rows.every(row => typeof row?.key === 'string' &&
      typeof row.name === 'string' && Array.isArray(row.projects) &&
      row.projects.every(p => typeof p?.key === 'string'));
}

function issuesFor(nodes) {
  const repositories = new Map();
  const issues = [];
  for (const node of nodes) {
    if (!node.snapshot || !['observed', 'partial'].includes(node.status)) continue;
    for (const repo of node.snapshot.rows) {
      if (repo.availability !== 'observed') issues.push({ kind: 'repository-unavailable', node: node.node, repository: repo.name });
      if (repo.git?.state === 'conflicted') issues.push({ kind: 'unmerged-paths', node: node.node, repository: repo.name, count: repo.git.unmerged });
      if (repo.git?.state === 'unavailable') issues.push({ kind: 'git-unavailable', node: node.node, repository: repo.name });
      for (const project of repo.projects) {
        if (['duplicate', 'invalid-folder'].includes(project.issue)) issues.push({ kind: project.issue, node: node.node, repository: repo.name, project: project.name });
      }
      if (repo.availability !== 'observed' || !uuid.test(repo.repositoryId ?? '')) continue;
      const key = repo.repositoryId.toLowerCase();
      const rows = repositories.get(key) ?? [];
      rows.push({ node: node.node, repo });
      repositories.set(key, rows);
    }
  }
  for (const [repositoryId, rows] of repositories) {
    const byNode = new Map();
    for (const row of rows) {
      const group = byNode.get(row.node) ?? [];
      group.push(row.repo);
      byNode.set(row.node, group);
    }
    if ([...byNode.values()].some(group => group.length !== 1)) {
      issues.push({ kind: 'ambiguous-repository-identity', repositoryId, nodes: [...byNode.keys()] });
      continue;
    }
    if (rows.length < 2) continue;
    const heads = rows.filter(({ repo }) => /^[0-9a-f]{40,64}$/i.test(repo.git?.head ?? ''))
      .map(({ node, repo }) => ({ node, head: repo.git.head }));
    if (new Set(heads.map(x => x.head)).size > 1)
      issues.push({ kind: 'revision-divergence', repositoryId, observations: heads });
    const projects = new Map();
    for (const { node, repo } of rows) for (const p of repo.projects) {
      const group = projects.get(p.key) ?? [];
      group.push({ node, digest: p.digest });
      projects.set(p.key, group);
    }
    for (const [project, observations] of projects) {
      const known = observations.filter(x => typeof x.digest === 'string' && x.digest.length);
      if (new Set(known.map(x => x.digest)).size > 1)
        issues.push({ kind: 'document-divergence', repositoryId, project, observations: known });
      const seen = new Set(observations.map(x => x.node));
      const missing = rows.filter(x => !seen.has(x.node)).map(x => x.node);
      if (missing.length) issues.push({ kind: 'project-presence-difference', repositoryId, project, observedOn: [...seen], notObservedOn: missing });
    }
  }
  return issues;
}

export function softwareFleetObservation(report, filterSnapshot) {
  if (!report) return report;
  const nodes = report.nodes.map(node => ({
    ...node,
    snapshot: filterSnapshot(node.snapshot),
    staleSnapshot: filterSnapshot(node.staleSnapshot),
  }));
  return { ...report, nodes, issues: issuesFor(nodes) };
}

export async function observeFleet({ store, inventory = meshInventory, localObservation, remote = remoteObservation, filterSnapshot = value => value, now = () => new Date().toISOString() }) {
  const previous = store.read(null);
  const registered = await inventory();
  const active = registered.filter(n => n.id != null && !n.vault_only);
  if (!active.length || active.filter(n => n.self).length !== 1 ||
      active.some(n => typeof n.hostname !== 'string' || !n.hostname) ||
      new Set(active.map(nodeKey)).size !== active.length ||
      new Set(active.map(n => n.hostname)).size !== active.length)
    throw new Error('Mesh inventory does not identify one local node and unique enrolled peers.');
  const prior = new Map((previous?.nodes ?? []).map(n => [n.id, n]));
  const nodes = [];
  // Bound transport concurrency; offline and unconfigured nodes remain in coverage.
  for (let i = 0; i < active.length; i += 3) {
    const batch = await Promise.all(active.slice(i, i + 3).map(async node => {
      const id = nodeKey(node);
      const base = { id, node: node.hostname, observedAt: now() };
      const old = prior.get(id);
      const staleSnapshot = old?.node === node.hostname ? filterSnapshot(old.snapshot ?? old.staleSnapshot ?? null) : null;
      const unavailable = (status, reason) => ({ ...base, status, reason, snapshot: null, staleSnapshot });
      if (!node.self && (node.online === false || node.network_state === 'offline')) return unavailable('offline', 'Mesh node is offline.');
      if (!node.self && node.access_state === 'not-configured') return unavailable('access-unavailable', 'Mesh execution access is not configured.');
      try {
        const rawSnapshot = await (node.self ? localObservation(node) : remote(node));
        if (!validSnapshot(rawSnapshot, node)) throw new Error('Invalid or mismatched node observation.');
        const snapshot = filterSnapshot(rawSnapshot);
        const partial = snapshot.rows.some(row => row.availability !== 'observed' || row.git?.state === 'unavailable');
        return { ...base, status: partial ? 'partial' : 'observed', snapshot, staleSnapshot: null };
      } catch (error) {
        return unavailable('failed', String(error?.message ?? error).slice(0, 300));
      }
    }));
    nodes.push(...batch);
  }
  const issues = issuesFor(nodes);
  const report = { schemaVersion: 1, observedAt: now(), nodes,
    unregistered: registered.filter(n => n.id == null || n.vault_only).map(n => ({ node: n.hostname ?? null, status: 'not-enrolled' })),
    issues };
  store.write(report);
  return { ok: nodes.every(n => n.status === 'observed'), status: 'fleet-observed',
    observedAt: report.observedAt, coverage: nodes.map(n => ({ node: n.node, status: n.status,
      repositories: n.snapshot?.rows.length ?? null, projects: n.snapshot?.rows.reduce((count, row) => count + row.projects.length, 0) ?? null,
      lastSuccessfulAt: (n.snapshot ?? n.staleSnapshot)?.observedAt ?? null, ...(n.reason ? { reason: n.reason } : {}) })),
    unregistered: report.unregistered, issues };
}
