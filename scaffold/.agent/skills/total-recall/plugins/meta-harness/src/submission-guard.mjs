/**
 * The Metaharness orchestrator is the only entry point for job submissions.
 *
 * `route --execute`, `coordinate --execute`, `dispatch`, `resume`, `fork` and `usage-retry` drive workers
 * directly. They may run only from inside an orchestration, which holds an explicit non-spoofable marker.
 * A module-private symbol is that marker: it cannot be produced from JSON, argv, environment variables or a
 * stdin request, so a caller cannot forge in-process orchestrator context. Read-only status and control
 * commands stay available to the operator, and `orchestrate` is always the sanctioned submission command.
 *
 * A run covered by the marker may live in another async context (usage-drain replay, remote forwarding,
 * closeout dispatch, continuation), so a run-wide counter carries the marker. Only the marked call tree
 * increments it; no caller input can.
 *
 * Three authorizations cross a process boundary, and all three are explicit, named and recorded:
 *
 * - `--orchestrator-issued` (or `TR_META_HARNESS_ORCHESTRATOR_ISSUED=1`) is issued by the orchestrator to a
 *   child process it spawns or a mesh peer it drives. Only code that already holds the private marker can
 *   issue it. A child that uses it is recorded in its job receipt as `submission: "orchestrator-issued"`,
 *   so a forged claim is always visible in the receipt, never silent.
 * - `--operator-direct` and `TR_METAHARNESS_OPERATOR_DIRECT=1` are retired and refused. The orchestrator is
 *   the single entry point (Greg, 2026-12-08): no operator, agent or calling harness submits a job outside
 *   it. A command that still passes either spelling is refuted with SUBMISSION_BYPASS and launches nothing.
 * - `TR_METAHARNESS_MIGRATION_PENDING=<producer>` is the temporary channel for a producer that the release
 *   gate still lists as migration-pending. It admits the call only when `<producer>` appears in the
 *   reviewed `MIGRATION_PENDING_PRODUCERS` table and this invocation is that producer's own arm. The job
 *   receipt records `submission: "migration-pending"` with the producer id, and the admission is announced
 *   on stderr. No other caller and no other arm is admitted by it.
 *
 * A managed worker may not use any of these channels: `TR_META_HARNESS_RUN` stays an absolute refusal.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

// Private to this module: the value never crosses a JSON, argv or environment boundary, so it cannot be spoofed.
const OPERATOR_OWNED = Symbol('meta-harness.operator-submission');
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

/** The context the orchestrator issues to an orchestrator-owned child process or mesh peer. */
export const ORCHESTRATOR_ISSUED_FLAG = '--orchestrator-issued';
export const ORCHESTRATOR_ISSUED_ENV = 'TR_META_HARNESS_ORCHESTRATOR_ISSUED';

/**
 * The temporary channel for producers the release gate still lists as migration-pending. The producer
 * declares itself by name; the guard admits only a name in this reviewed table, and only for that
 * producer's own arm. Delete a row once its owner has migrated to `orchestrate` and its own suite plus one
 * real path pass. Source of record: docs/ORCHESTRATOR_MIGRATION_INVENTORY_2026-12.md.
 */
export const MIGRATION_PENDING_ENV = 'TR_METAHARNESS_MIGRATION_PENDING';
export const MIGRATION_PENDING_PRODUCERS = Object.freeze({
  'skill-manager-gap-fix': Object.freeze({
    arm: 'dispatch',
    owner: 'tr-plugin-skill-manager',
    blocker: 'Needs a synchronous structured answer with internalReasoning: true and maxTurns 1; orchestrate cannot express internalReasoning and is async.',
  }),
});

/** How an admitted submission was authorized. Only the in-process orchestrator stays out of the receipt. */
export const SUBMISSION = { ORCHESTRATOR: 'orchestrator', ORCHESTRATOR_ISSUED: 'orchestrator-issued', MIGRATION_PENDING: 'migration-pending' };

let activeRuns = 0;

/**
 * Run `fn` as orchestrator-owned internal work. Every submission performed inside the callback is allowed.
 * The marker is the module-private symbol; nothing supplied by a caller can set it.
 */
export function runInOrchestratorContext(fn) {
  activeRuns += 1;
  let released = false;
  const release = () => {
    if (!released) {
      released = true;
      activeRuns -= 1;
    }
  };
  let outcome;
  try {
    outcome = store.run({ marker: OPERATOR_OWNED }, fn);
  } catch (error) {
    release();
    throw error;
  }
  if (outcome && typeof outcome.then === 'function') return Promise.resolve(outcome).finally(release);
  release();
  return outcome;
}

/** True inside an orchestration or an internal run it owns, including across asynchronous continuations. */
export function isOrchestratorContext() {
  return store.getStore()?.marker === OPERATOR_OWNED || activeRuns > 0;
}

/**
 * The explicit marker handed to dispatchWithReceipt and the internal launch pipeline. It is derived only
 * from the private symbol and the call tree, never from caller input.
 */
export function orchestratorMarker() {
  return isOrchestratorContext() ? OPERATOR_OWNED : null;
}

/**
 * dispatchWithReceipt calls this before it launches anything. The marker is either the explicit private symbol
 * threaded through the launch pipeline or an active orchestrator run on this call tree. A caller cannot supply
 * either one; anything else is a bypass and fails with SUBMISSION_BYPASS.
 */
export function requireDispatchAdmission(marker) {
  return marker === OPERATOR_OWNED || activeRuns > 0;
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
  if (isOrchestratorContext()) return SUBMISSION.ORCHESTRATOR;
  if (flagPresent(args, ORCHESTRATOR_ISSUED_FLAG) || envOn(env, ORCHESTRATOR_ISSUED_ENV)) return SUBMISSION.ORCHESTRATOR_ISSUED;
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

/** The environment an orchestrator-owned parent hands to a child process it spawns. */
export function submissionEnvironment(provenance, env = process.env) {
  return provenance === SUBMISSION.ORCHESTRATOR_ISSUED ? { ...env, [ORCHESTRATOR_ISSUED_ENV]: '1' } : env;
}

/** Append the orchestrator-issued flag to a child or peer command only while the private marker is held. */
export function issueOrchestratorContext(args = []) {
  return isOrchestratorContext() && !args.includes(ORCHESTRATOR_ISSUED_FLAG) ? [...args, ORCHESTRATOR_ISSUED_FLAG] : args;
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
