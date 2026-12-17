import { randomUUID } from 'node:crypto';

const equal = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const observed = row => row?.availability === 'observed';
const repoFacts = row => row ? {
  availability: row.availability, git: row.git,
} : null;
const projectFacts = p => p ? {
  key: p.key, name: p.name, lane: p.lane, status: p.status,
  digest: p.digest, issue: p.issue, missing: p.missing,
} : null;

// Compact invalidation facts, not source prose, instructions, or merge decisions.
export function compactChanges(changes) {
  return changes.map(change => {
    const before = change.before, after = change.after;
    const source = after ?? before;
    const row = { key: change.key, repositoryId: source.repositoryId ?? null,
      repository: source.name, kind: change.kind,
      before: repoFacts(before), after: repoFacts(after), projects: [] };
    if (observed(before) && observed(after)) {
      if (before.git?.state === 'conflicted' && ['clean', 'dirty'].includes(after.git?.state))
        row.recovered = ['unmerged-paths'];
      const old = new Map(before.projects.map(p => [p.key, p]));
      const next = new Map(after.projects.map(p => [p.key, p]));
      const keys = [...new Set([...old.keys(), ...next.keys()])].sort();
      for (const key of keys) {
        const a = projectFacts(old.get(key)), b = projectFacts(next.get(key));
        if (!equal(a, b)) row.projects.push({ key,
          kind: !a ? 'project-observed' : !b ? 'project-not-observed' : 'project-changed',
          before: a, after: b });
      }
    } else {
      // Partial inventory is not evidence of removals or recovered conflicts.
      row.refreshRequired = true;
    }
    return row;
  });
}

// This is a disposable replay projection in the SAME atomic SSSS snapshot.
// The native SSSS event chain remains the authority. Eviction forces resync.
export function advanceFeed(previous, changes, observedAt,
  { maxBatches = 128, maxBytes = 512 * 1024, makeEpoch = randomUUID } = {}) {
  if (!previous) return { epoch: makeEpoch(), sequence: 0, floor: 0, batches: [] };
  if (!changes.length) return previous;
  const sequence = previous.sequence + 1;
  const batches = [...previous.batches, { sequence, observedAt, changes: compactChanges(changes) }];
  while (batches.length && (batches.length > maxBatches ||
    Buffer.byteLength(JSON.stringify(batches), 'utf8') > maxBytes)) batches.shift();
  return { epoch: previous.epoch, sequence, floor: batches.length ? batches[0].sequence - 1 : sequence, batches };
}

export function readChangeFeed(snapshot, { epoch, after } = {}) {
  if (!snapshot?.feed) return { ok: false, status: 'unavailable', reason: 'No cursor-enabled observation; run observe first.' };
  const feed = snapshot.feed;
  const cursor = { epoch: feed.epoch, after: feed.sequence };
  const base = { node: snapshot.node, observedAt: snapshot.observedAt, cursor };
  const resync = reason => ({ ...base, ok: true, status: 'resync-required', reason, rows: snapshot.rows });
  if (epoch === undefined && after === undefined) return resync('initial-baseline');
  if (typeof epoch !== 'string' || !epoch || !Number.isSafeInteger(after) || after < 0)
    throw new Error('Supply a nonnegative integer --after and its matching --epoch together.');
  if (epoch !== feed.epoch) return resync('epoch-changed');
  if (after < feed.floor) return resync('cursor-expired');
  if (after > feed.sequence) return resync('cursor-ahead');
  return { ...base, ok: true, status: 'changes', batches: feed.batches.filter(batch => batch.sequence > after) };
}
