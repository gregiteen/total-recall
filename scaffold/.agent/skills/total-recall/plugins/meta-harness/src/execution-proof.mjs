/** The ledger is the source of truth for native execution, not aggregate job outcomes. */
export function liveReceipts(rows) {
  if (!Array.isArray(rows)) throw new Error('Invalid run receipt ledger');
  const voided = new Set(rows.flatMap(row => Array.isArray(row?.voids) ? row.voids : []));
  return rows.filter(row => row && !row.voids && !voided.has(row.id));
}

const nonExecution = new Set(['gate', 'orchestrator', 'planner', 'planning', 'route']);
export function nativeCompletion(row) {
  return row?.node === 'local' && typeof row.harness === 'string' && Boolean(row.harness) &&
    typeof row.id === 'string' && Boolean(row.id) && Number.isFinite(Date.parse(row.timestamp)) &&
    row.success === true && row.exitCode === 0 && !row.failureKind && !row.launchPrevented && !row.cancelled &&
    !nonExecution.has(String(row.role || '').toLowerCase());
}

export function latestNativeCompletions(rows) {
  const result = new Map();
  for (const row of liveReceipts(rows)) {
    if (nativeCompletion(row) && (!result.has(row.harness) ||
        Date.parse(row.timestamp) >= Date.parse(result.get(row.harness).timestamp))) result.set(row.harness, row);
  }
  return result;
}

export function completionIdentity(row) {
  return { receiptId: row.id, node: row.node, at: row.timestamp, ...(row.sessionId ? { sessionId: row.sessionId } : {}),
    ...(row.jobId ? { jobId: row.jobId } : {}) };
}
