/**
 * The Metaharness orchestrator is the only entry point for job submissions.
 *
 * `route --execute`, `coordinate --execute`, `dispatch`, `resume`, `fork` and `usage-retry` drive workers
 * directly. They may run only from inside an orchestration, which holds an explicit non-spoofable marker.
 * A unique execution-scoped symbol is that marker: it cannot be produced from JSON, argv, environment
 * variables or a stdin request, so a caller cannot forge in-process orchestrator context. Read-only status and control
 * commands stay available to the operator, and `orchestrate` is always the sanctioned submission command.
 *
 * AsyncLocalStorage carries ownership only along the issuing execution tree. A settled execution revokes
 * its marker, including callbacks that outlive it; concurrent unrelated requests never inherit authority.
 *
 * A verified detached handoff or signed Mesh request enters a fresh owner scope and records
 * `submission: "orchestrator-issued"`. The old bare flag/environment declaration grants no authority.
 *
 * - `--operator-direct` and `TR_METAHARNESS_OPERATOR_DIRECT=1` are retired and refused. The orchestrator is
 *   the single entry point (Greg, 2026-12-08): no operator, agent or calling harness submits a job outside
 *   it. A command that still passes either spelling is refuted with SUBMISSION_BYPASS and launches nothing.
 * - Producer names in the retired migration environment variable are not credentials.
 *   The Skill Manager now uses a bounded native research owner entry.
 *
 * A managed worker may not use any of these channels: `TR_META_HARNESS_RUN` stays an absolute refusal.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

// The execution-scoped marker never crosses a JSON, argv or environment boundary.
const store = new AsyncLocalStorage();

/** The failureKind a bypassing invocation reports at the tool layer. */
export const SUBMISSION_BYPASS = 'submission-bypass';

/** The owning command an operator or calling harness must use instead of a direct job submission. */
export const ORCHESTRATION_COMMAND = 'total-recall meta-harness orchestrate "<task>" --execute --json';

/**
 * The retired operator escape hatch. Both spellings stay recognised only so a caller that still passes one
 * receives the single-entry-point refusal naming it; neither admits a submission any more.
 */
export const OPERATOR_DIRECT_FLAG = '--operator-direct';
export const OPERATOR_DIRECT_ENV = 'TR_METAHARNESS_OPERATOR_DIRECT';

/** Legacy spellings, retained solely for refusal/compatibility recognition. */
export const ORCHESTRATOR_ISSUED_FLAG = '--orchestrator-issued';
export const ORCHESTRATOR_ISSUED_ENV = 'TR_META_HARNESS_ORCHESTRATOR_ISSUED';

// Historical receipt vocabulary remains readable. No caller-declared producer is admitted.
export const MIGRATION_PENDING_ENV = 'TR_METAHARNESS_MIGRATION_PENDING';
export const MIGRATION_PENDING_PRODUCERS = Object.freeze({});

/** How an admitted submission was authorized. Only the in-process orchestrator stays out of the receipt. */
export const SUBMISSION = { ORCHESTRATOR: 'orchestrator', ORCHESTRATOR_ISSUED: 'orchestrator-issued', MIGRATION_PENDING: 'migration-pending' };

/** Run an internal operation within its owning execution. Nested calls reuse the active owner. */
export function runInOrchestratorContext(fn, provenance = SUBMISSION.ORCHESTRATOR) {
  if (isOrchestratorContext()) return fn();
  const scope = { marker: Symbol('meta-harness.operator-submission'), active: true, provenance };
  const release = () => { scope.active = false; };
  let outcome;
  try {
    outcome = store.run(scope, fn);
    if (outcome && typeof outcome.then === 'function') return Promise.resolve(outcome).finally(release);
  } catch (error) {
    release();
    throw error;
  }
  release();
  return outcome;
}

/** True only in the active owning asynchronous execution. */
export function isOrchestratorContext() {
  return store.getStore()?.active === true;
}

/** The unique, revocable marker for the current execution. */
export function orchestratorMarker() {
  return isOrchestratorContext() ? store.getStore().marker : null;
}

/** A marker is not transferable authority: the caller must still belong to its active owning scope. */
export function requireDispatchAdmission(marker) {
  const current = orchestratorMarker();
  return current !== null && (marker === undefined || marker === current);
}

function flagPresent(args, flag) {
  return Array.isArray(args) && args.includes(flag);
}

function envOn(env, name) {
  const value = env?.[name];
  return value !== undefined && value !== '' && value !== '0' && value !== 'false';
}

/** The reviewed migration-pending producer this invocation declares, when it is that producer's own arm. */
export function migrationPendingProducer({ operation, env = process.env } = {}) {
  const declared = typeof env?.[MIGRATION_PENDING_ENV] === 'string' ? env[MIGRATION_PENDING_ENV].trim() : '';
  const entry = declared ? MIGRATION_PENDING_PRODUCERS[declared] : null;
  if (!entry) return null;
  return operation === undefined || entry.arm === operation ? { id: declared, ...entry } : null;
}

/** The submission authorization of this invocation, or null when nothing authorizes a direct submission. */
export function submissionProvenance({ args = [], env = process.env, operation } = {}) {
  if (isOrchestratorContext()) return store.getStore().provenance;
  // Legacy claims are not authorization. A verified handoff enters an explicit owner scope.
  // The retired operator hatch deliberately falls through to the refusal below: naming it no longer admits.
  if (migrationPendingProducer({ operation, env })) return SUBMISSION.MIGRATION_PENDING;
  return null;
}

/**
 * The receipt fields for an admitted submission. The in-process orchestrator is the normal path and adds
 * nothing; every cross-process, operator or migration-pending authorization is recorded so it stays
 * attributable, and a migration-pending row also names the producer that still has to migrate.
 */
export function submissionRecord(provenance, { producer } = {}) {
  if (provenance === SUBMISSION.MIGRATION_PENDING) {
    return { submission: provenance, ...(producer ? { migrationPending: producer } : {}) };
  }
  return provenance === SUBMISSION.ORCHESTRATOR_ISSUED ? { submission: provenance } : {};
}

/** The receipt fields for this invocation, resolving the producer a migration-pending row must name. */
export function submissionDetail({ args = [], env = process.env, operation } = {}) {
  const provenance = submissionProvenance({ args, env, operation });
  const producer = provenance === SUBMISSION.MIGRATION_PENDING ? migrationPendingProducer({ operation, env })?.id : null;
  return submissionRecord(provenance, { producer });
}

/** Remove the legacy environment declaration rather than forwarding it. */
export function submissionEnvironment(provenance, env = process.env) {
  const clean = { ...env }; delete clean[ORCHESTRATOR_ISSUED_ENV]; return clean;
}

/** Remove the retired unauthenticated flag from a child command. */
export function issueOrchestratorContext(args = []) {
  return args.filter(arg => arg !== ORCHESTRATOR_ISSUED_FLAG);
}

/**
 * A shared guard every direct submission arm calls before it launches work: route --execute, coordinate
 * --execute, dispatch, resume, fork and usage-retry. The refusal names the owning command and the explicit
 * operator remedy. `operation` is the CLI verb being attempted; `surface` names the calling surface.
 */
/**
 * Announce an admitted migration-pending submission. The receipt records it durably; stderr makes the
 * still-unmigrated producer visible at the moment it submits, so nobody mistakes it for a migrated path.
 */
export function announceMigrationPending({ operation, env = process.env } = {}) {
  const producer = migrationPendingProducer({ operation, env });
  if (!producer) return null;
  const announcement = { warning: 'migration-pending-submission', producer: producer.id, owner: producer.owner,
    operation, message: `Producer ${producer.id} still calls \`meta-harness ${operation}\` directly. Its migration to \`${ORCHESTRATION_COMMAND}\` is pending, so this submission is admitted and recorded as migration-pending.` };
  process.stderr.write(`${JSON.stringify(announcement)}\n`);
  return announcement;
}

export function requireOrchestratorSubmission({ operation, surface, args = [], env = process.env } = {}) {
  const provenance = submissionProvenance({ args, env, operation });
  if (provenance === SUBMISSION.MIGRATION_PENDING) announceMigrationPending({ operation, env });
  if (provenance) return true;
  const verb = typeof operation === 'string' && operation.trim() ? operation.trim() : 'submission';
  const where = typeof surface === 'string' && surface.trim() ? surface.trim() : `meta-harness ${verb}`;
  return {
    ok: false,
    failureKind: SUBMISSION_BYPASS,
    launchPrevented: true,
    operatorAction: ORCHESTRATION_COMMAND,
    error: `${where} may not submit a job directly. The Metaharness orchestrator is the single entry point for every job; submit it with \`${ORCHESTRATION_COMMAND}\`. The orchestrator is an AI agent that gathers missing context, prioritizes the queue, follows each job to a verified terminal state and reports the status it can establish back to the submitting agent. It owns harness and model selection, retries, review and landing, while this CLI stays a user-facing surface for status and control. \`${OPERATOR_DIRECT_FLAG}\` and ${OPERATOR_DIRECT_ENV}=1 are retired and no longer admit a submission.`,
  };
}
