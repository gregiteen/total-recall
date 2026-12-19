import { attachPortfolioTelemetry } from './telemetry.mjs';
import { advanceFeed } from './change-feed.mjs';
import { isExcludedWorkspace } from './coordinator.mjs';

// Filter historical observation projections without altering the authoritative ledger or cursor.
export function softwareObservation(snapshot, state) {
  if (!snapshot) return snapshot;
  const keep = row => !isExcludedWorkspace(row.key, state);
  const filter = rows => (rows ?? []).filter(keep);
  return {
    ...snapshot, rows: filter(snapshot.rows), changes: filter(snapshot.changes),
    lastChanges: filter(snapshot.lastChanges),
    ...(snapshot.feed ? { feed: { ...snapshot.feed, batches: snapshot.feed.batches.map(batch => ({ ...batch, changes: filter(batch.changes) })) } } : {}),
  };
}

const ordered = rows => rows.sort((a, b) => a.key.localeCompare(b.key));
const equal = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// Only compact observations, never tracker prose, are persisted.
export function observationRows(report, identify = id => id) {
  return ordered(report.repositories.map(repo => {
    const git = repo.telemetry;
    const projects = ordered(repo.projects.map(p => ({
      key: JSON.stringify([p.lane, p.name]),
      name: p.name, lane: p.lane, status: p.status ?? p.state,
      digest: p.documentDigest ?? null,
      issue: p.issue ?? null,
      missing: [...(p.missing ?? [])].sort(),
    })));
    const [identity] = JSON.parse(identify(JSON.stringify([repo.path, ''])));
    return {
      key: repo.path, name: repo.name,
      repositoryId: /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(identity) ? identity.toLowerCase() : null,
      availability: repo.error ? 'unavailable' : 'observed',
      git: !git || git.statusAvailable !== true
        ? { state: git?.isGit === false ? 'non-git' : 'unavailable' }
        : { state: git.unmerged ? 'conflicted' : git.dirty ? 'dirty' : 'clean',
            branch: git.branch, upstream: git.upstream, ahead: git.ahead,
            behind: git.behind, modified: git.modified, untracked: git.untracked,
            unmerged: git.unmerged, head: git.latestCommits?.[0]?.sha ?? null },
      projects,
    };
  }));
}

export function observationDelta(before, after) {
  const prior = new Map(before.map(row => [row.key, row]));
  const current = new Map(after.map(row => [row.key, row]));
  const changes = [];
  for (const row of after) {
    const old = prior.get(row.key);
    if (!old) changes.push({ key: row.key, kind: 'repository-observed', after: row });
    else if (!equal(old, row)) {
      changes.push({ key: row.key, kind: row.availability === 'unavailable' ? 'repository-unavailable' : 'repository-changed', before: old, after: row });
    }
  }
  for (const row of before) {
    if (!current.has(row.key)) changes.push({ key: row.key, kind: 'repository-not-observed', before: row });
  }
  return changes;
}

// The state store's read/write version check prevents a slow scan replacing
// a newer committed observation. A failed scan must never advance the baseline.
export async function observePortfolio({ store, discover, projectReport, telemetry = attachPortfolioTelemetry, node, identify, now = () => new Date().toISOString() }) {
  if (!node) throw new Error('Observation requires a known node identity.');
  const previous = store.read(null);
  if (previous && previous.node !== node) throw new Error('Observation store belongs to a different node.');
  const report = await telemetry(projectReport(await discover()));
  const rows = observationRows(report, identify);
  const changes = observationDelta(previous?.rows ?? [], rows);
  const observedAt = now();
  const next = {
    schemaVersion: 1, node, observedAt, baseline: !previous,
    feed: advanceFeed(previous?.feed, changes, observedAt),
    rows, changes,
    sequence: (previous?.sequence ?? 0) + (changes.length ? 1 : 0),
    lastChanges: changes.length ? changes : previous?.lastChanges ?? previous?.changes ?? [],
    lastChangedAt: changes.length ? now() : previous?.lastChangedAt ?? null,
  };
  store.write(next);
  return { ok: true, status: 'observed', node, observedAt: next.observedAt,
    baseline: next.baseline, repositories: rows.length,
    projects: rows.reduce((n, row) => n + row.projects.length, 0),
    unavailable: rows.filter(row => row.availability === 'unavailable').length,
    gitUnavailable: rows.filter(row => row.git.state === 'unavailable').length,
    conflicted: rows.filter(row => row.git.state === 'conflicted').length,
    changed: changes.length, changes };
}
