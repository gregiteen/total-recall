/**
 * The closure contract for one Project Manager submission.
 *
 * A submission is complete only when every item below is true:
 *   1. the orchestrator's terminal result is ok and executed;
 *   2. the configured full gate passed, with its evidence recorded;
 *   3. review completed and the landing is authorized and completed;
 *   4. the owning project's five documents, including the tracker Action Log,
 *      were updated after submission and record a verified outcome;
 *   5. for deployment work, deployment evidence or an explicit authorized hold.
 *
 * Anything short of that is reported as a specific, non-terminal state with a
 * reason. Nothing here may return `complete` on partial evidence.
 */

export const closureStates = Object.freeze({
  complete: 'complete',
  awaitingOrchestration: 'awaiting-orchestration',
  gatePending: 'gate-pending',
  awaitingLanding: 'awaiting-landing',
  heldForAuthorization: 'held-for-authorization',
  docsPending: 'docs-pending',
  awaitingDeploy: 'awaiting-deploy',
  lost: 'lost',
  failed: 'failed',
  cancelled: 'cancelled',
});

/** Only these states end the tracking of a submission. */
export const terminalClosureStates = Object.freeze([
  closureStates.complete, closureStates.failed, closureStates.cancelled,
]);

/** The five closure items, in reporting order. */
export const closureItems = Object.freeze([
  { id: 'orchestrator', label: 'Orchestrator terminal result is ok and executed' },
  { id: 'gate', label: 'Full gate passed with evidence' },
  { id: 'landing', label: 'Review completed and landing authorized and completed' },
  { id: 'docs', label: 'Project documents updated to shipped reality' },
  { id: 'deploy', label: 'Deployment evidence or an explicit authorized hold' },
]);

export const closureLabels = Object.freeze({
  [closureStates.complete]: 'Complete',
  [closureStates.awaitingOrchestration]: 'Awaiting orchestrator',
  [closureStates.gatePending]: 'Gate pending',
  [closureStates.awaitingLanding]: 'Awaiting landing',
  [closureStates.heldForAuthorization]: 'Held for authorization',
  [closureStates.docsPending]: 'Docs pending',
  [closureStates.awaitingDeploy]: 'Awaiting deploy',
  [closureStates.lost]: 'Lost orchestration job',
  [closureStates.failed]: 'Failed',
  [closureStates.cancelled]: 'Canceled',
});

/** A job whose receipt vanished and whose durable record no longer exists. */
export const LOST_GRACE_MS = 5 * 60 * 1000;

function item(id, status, detail) {
  return { id, label: closureItems.find(entry => entry.id === id).label, status, detail: detail ?? null,
    ok: status === 'passed' || status === 'not-required' };
}

function outcome(state, reason, checks, now) {
  return { state, terminal: terminalClosureStates.includes(state), reason: reason ?? null,
    checks, checkedAt: new Date(now).toISOString() };
}

function pick(value, fields) {
  const out = {};
  for (const field of fields) if (value?.[field] !== undefined) out[field] = value[field];
  return out;
}

const LANDS = ['verified', 'commit', 'remote', 'branch', 'noChanges', 'alreadyLanded'];

/**
 * Keep only what the checklist reads, so a ledger attempt can carry its evidence
 * and the closure can be re-evaluated later against current project documents.
 */
export function compactEvidence(evidence) {
  const root = evidence && typeof evidence === 'object' ? evidence : {};
  const entry = value => ({
    ...pick(value, ['ok', 'executed', 'error', 'failureKind', 'publication']),
    ...(value?.gate ? { gate: pick(value.gate, ['passed', 'tier', 'summary']) } : {}),
    ...(value?.review ? { review: { ...pick(value.review, ['ok', 'error']),
      ...(value.review.review ? { review: pick(value.review.review, ['verdict', 'summary']) } : {}) } } : {}),
    ...(value?.landing ? { landing: pick(value.landing, LANDS) } : {}),
    ...(value?.deployment ? { deployment: pick(value.deployment, ['ok', 'url', 'target', 'environment', 'error']) } : {}),
    ...(value?.release ? { release: pick(value.release, ['verified', 'package', 'version', 'commit']) } : {}),
  });
  return { ...entry(root), subtasks: (Array.isArray(root.subtasks) ? root.subtasks : []).map(entry) };
}

/** The terminal evidence, plus every recorded subtask result. */
function evidenceEntries(evidence) {
  const root = evidence && typeof evidence === 'object' ? evidence : {};
  const subtasks = Array.isArray(root.subtasks) ? root.subtasks : [];
  return [root, ...subtasks.filter(entry => entry && typeof entry === 'object')];
}

const collect = (entries, field) => entries.map(entry => entry[field]).filter(value => value && typeof value === 'object');

function orchestratorCheck(entries) {
  const [root] = entries;
  if (root.ok === false || root.executed === false) {
    return item('orchestrator', 'failed', root.error
      || 'The orchestrator did not report ok and executed.');
  }
  if (root.ok === true) {
    return item('orchestrator', 'passed', root.executed === true
      ? 'The orchestrator reported ok and executed.'
      : 'The orchestrator reported a successful executed run.');
  }
  // A durable parent reaches `finished` only through its own terminal record, but a
  // read model without a result body proves nothing beyond that. Every remaining
  // item stays unproven, so the closure can still never be complete.
  return item('orchestrator', 'passed', 'The orchestrator recorded terminal success for this submission.');
}

function gateCheck(entries) {
  const gates = collect(entries, 'gate');
  const passed = gates.filter(gate => gate.passed === true);
  if (passed.length) {
    const tier = passed.find(gate => gate.tier)?.tier ?? 'full';
    return item('gate', 'passed', `The ${tier} gate passed.`);
  }
  if (gates.length) {
    return item('gate', 'pending', gates.find(gate => gate.passed !== true)?.summary
      || 'The recorded gate did not pass.');
  }
  const landings = collect(entries, 'landing');
  if (landings.some(landing => landing.noChanges === true || landing.alreadyLanded === true)) {
    return item('gate', 'not-required', 'Nothing needed landing, so the orchestrator ran no gate for this job.');
  }
  return item('gate', 'pending', 'The orchestrator recorded no --gate --tier full evidence for this job.');
}

function landingCheck(entries) {
  const landings = collect(entries, 'landing');
  const verified = landings.filter(landing => landing.verified === true);
  if (verified.length) {
    const commits = verified.map(landing => landing.commit).filter(Boolean);
    return item('landing', 'passed', commits.length
      ? `Landed and verified at ${commits.join(', ')}.` : 'The landing is verified on the default branch.');
  }
  if (landings.some(landing => landing.noChanges === true)) {
    return item('landing', 'not-required', 'The job produced no change to land.');
  }
  const rejected = collect(entries, 'review')
    .find(entry => entry.review?.verdict && entry.review.verdict !== 'APPROVE');
  if (rejected) {
    return item('landing', 'pending', rejected.review.summary
      || 'The reviewer did not approve the change.');
  }
  if (entries.some(entry => entry.publication === 'awaiting-authorization')) {
    return item('landing', 'held', 'Review completed; the landing is awaiting operator authorization.');
  }
  return item('landing', 'pending', 'The orchestrator recorded no verified landing on the default branch.');
}

/**
 * Documents close only when every required file is present, the documents changed
 * after this submission was claimed, and the tracker Action Log records a verified
 * outcome. A stale or untouched document set is never completion.
 */
export function docsCheck(project, attempt = {}) {
  if (!project) {
    return item('docs', 'pending', 'The owning project documents are no longer discoverable.');
  }
  const missing = project.missing ?? [];
  if (missing.length) {
    return item('docs', 'pending', `Required project documents are missing: ${missing.join(', ')}.`);
  }
  const current = project.documentDigest ?? project.revision;
  const changed = attempt.documentRevision === undefined
    ? project.state === 'complete'
    : current !== attempt.documentRevision;
  if (!changed) {
    return item('docs', 'pending', 'The project documents did not change after this submission was claimed.');
  }
  if (project.evidence !== true) {
    return item('docs', 'pending', 'The tracker Action Log records no verified result for the shipped work.');
  }
  const { done = 0, total = 0 } = project.tasks ?? {};
  return item('docs', 'passed', `Documents updated after the claim; the Action Log records a verified result (${done}/${total} tasks done).`);
}

/** Deployment closes on recorded evidence, or on an authorized hold, or on a recorded "none". */
export function deployCheck(project, entries) {
  const deployments = collect(entries, 'deployment').filter(entry => entry.ok !== false);
  if (deployments.length) {
    const [first] = deployments;
    return item('deploy', 'passed', first.url || first.target || first.environment
      ? `Deployed to ${first.url || first.target || first.environment}.`
      : 'The orchestrator recorded deployment evidence.');
  }
  const releases = collect(entries, 'release').filter(entry => entry.verified === true);
  if (releases.length) {
    const [first] = releases;
    return item('deploy', 'passed', `Release ${[first.package, first.version].filter(Boolean).join('@') || 'artifact'} verified as published.`);
  }
  const decision = project?.deployment ?? null;
  const hold = decision?.hold
    ?? (project?.issue === 'on-hold' ? { reason: project.reason ?? 'The project documents mark this work on hold.' } : null);
  if (hold) {
    return item('deploy', 'held', `Authorized hold: ${hold.reason || 'the project documents hold this work'}`);
  }
  if (decision?.decision === 'none') {
    return item('deploy', 'not-required', 'The project documents record that no deployment is required.');
  }
  if (decision?.decision === 'required') {
    return item('deploy', 'pending', 'The project documents require a deployment and no deployment evidence is recorded.');
  }
  return item('deploy', 'pending',
    'The project documents do not record a deployment decision (Deploy: required, Deploy: none, or Deploy: authorized hold — reason).');
}

/**
 * Evaluate the full closure checklist for one observation.
 *
 * @param {object} input.project   the discovered project (documents, revision, deployment decision)
 * @param {object} input.observed  the orchestration observation: { state, reason, evidence }
 * @param {object} input.attempt   the ledger attempt: { documentRevision, startedAt }
 */
export function closureChecklist({ project = null, observed = {}, attempt = {}, now = Date.now() } = {}) {
  const entries = evidenceEntries(observed.evidence);
  const state = observed.state;
  if (state === 'lost') {
    return outcome(closureStates.lost, observed.reason
      ?? 'The orchestration job is no longer readable and has not been recovered by its tracking title.',
    [item('orchestrator', 'failed', 'The orchestration job is lost.')], now);
  }
  if (state === 'failed') {
    return outcome(closureStates.failed, observed.reason ?? 'The orchestration run failed.',
      [item('orchestrator', 'failed', observed.reason ?? 'The orchestration run failed.')], now);
  }
  if (state === 'cancelled') {
    return outcome(closureStates.cancelled, observed.reason ?? 'The orchestration run was cancelled.',
      [item('orchestrator', 'failed', observed.reason ?? 'The orchestration run was cancelled.')], now);
  }
  if (state !== 'finished') {
    return outcome(closureStates.awaitingOrchestration,
      observed.reason ?? 'The orchestrator has not reported a terminal result for this submission.',
      [item('orchestrator', 'pending', observed.reason ?? 'No terminal orchestrator result yet.')], now);
  }
  const orchestrator = orchestratorCheck(entries);
  if (!orchestrator.ok) {
    return outcome(closureStates.failed, orchestrator.detail, [orchestrator], now);
  }
  const gate = gateCheck(entries);
  const landing = landingCheck(entries);
  const docs = docsCheck(project, attempt);
  const deploy = deployCheck(project, entries);
  const checks = [orchestrator, gate, landing, docs, deploy];
  if (gate.status === 'pending') return outcome(closureStates.gatePending, gate.detail, checks, now);
  if (landing.status === 'held') return outcome(closureStates.heldForAuthorization, landing.detail, checks, now);
  if (landing.status === 'pending') return outcome(closureStates.awaitingLanding, landing.detail, checks, now);
  if (docs.status === 'pending') return outcome(closureStates.docsPending, docs.detail, checks, now);
  if (deploy.status === 'held') return outcome(closureStates.heldForAuthorization, deploy.detail, checks, now);
  if (deploy.status === 'pending') return outcome(closureStates.awaitingDeploy, deploy.detail, checks, now);
  return outcome(closureStates.complete, null, checks, now);
}
