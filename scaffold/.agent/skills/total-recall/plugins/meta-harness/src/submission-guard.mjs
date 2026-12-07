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
 * Two authorizations cross a process boundary, and both are explicit, named and recorded:
 *
 * - `--orchestrator-issued` (or `TR_META_HARNESS_ORCHESTRATOR_ISSUED=1`) is issued by the orchestrator to a
 *   child process it spawns or a mesh peer it drives. Only code that already holds the private marker can
 *   issue it. A child that uses it is recorded in its job receipt as `submission: "orchestrator-issued"`,
 *   so a forged claim is always visible in the receipt, never silent.
 * - `--operator-direct` (or `TR_METAHARNESS_OPERATOR_DIRECT=1`) is the operator's explicit escape hatch for
 *   deliberate work outside the orchestrator. It is recorded in the job receipt as
 *   `submission: "operator-direct"` and announced on stderr.
 *
 * A managed worker may not use either channel: `TR_META_HARNESS_RUN` stays an absolute refusal.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

// Private to this module: the value never crosses a JSON, argv or environment boundary, so it cannot be spoofed.
const OPERATOR_OWNED = Symbol('meta-harness.operator-submission');
const store = new AsyncLocalStorage();

/** The failureKind a bypassing invocation reports at the tool layer. */
export const SUBMISSION_BYPASS = 'submission-bypass';

/** The owning command an operator or calling harness must use instead of a direct job submission. */
export const ORCHESTRATION_COMMAND = 'total-recall meta-harness orchestrate "<task>" --execute --json';

/** The explicit operator escape hatch. Named in the refusal so the remedy is discoverable. */
export const OPERATOR_DIRECT_FLAG = '--operator-direct';
export const OPERATOR_DIRECT_ENV = 'TR_METAHARNESS_OPERATOR_DIRECT';

/** The context the orchestrator issues to an orchestrator-owned child process or mesh peer. */
export const ORCHESTRATOR_ISSUED_FLAG = '--orchestrator-issued';
export const ORCHESTRATOR_ISSUED_ENV = 'TR_META_HARNESS_ORCHESTRATOR_ISSUED';

/** How an admitted submission was authorized. Only the first value stays out of the receipt. */
export const SUBMISSION = { ORCHESTRATOR: 'orchestrator', ORCHESTRATOR_ISSUED: 'orchestrator-issued', OPERATOR_DIRECT: 'operator-direct' };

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

/** The submission authorization of this invocation, or null when nothing authorizes a direct submission. */
export function submissionProvenance({ args = [], env = process.env } = {}) {
  if (isOrchestratorContext()) return SUBMISSION.ORCHESTRATOR;
  if (flagPresent(args, ORCHESTRATOR_ISSUED_FLAG) || envOn(env, ORCHESTRATOR_ISSUED_ENV)) return SUBMISSION.ORCHESTRATOR_ISSUED;
  if (flagPresent(args, OPERATOR_DIRECT_FLAG) || envOn(env, OPERATOR_DIRECT_ENV)) return SUBMISSION.OPERATOR_DIRECT;
  return null;
}

/**
 * The receipt field for an admitted submission. The in-process orchestrator is the normal path and adds
 * nothing; every cross-process or operator authorization is recorded so it stays attributable.
 */
export function submissionRecord(provenance) {
  return provenance === SUBMISSION.ORCHESTRATOR_ISSUED || provenance === SUBMISSION.OPERATOR_DIRECT
    ? { submission: provenance } : {};
}

/** The environment an orchestrator-owned parent hands to a child process it spawns. */
export function submissionEnvironment(provenance, env = process.env) {
  return provenance === SUBMISSION.ORCHESTRATOR_ISSUED ? { ...env, [ORCHESTRATOR_ISSUED_ENV]: '1' }
    : provenance === SUBMISSION.OPERATOR_DIRECT ? { ...env, [OPERATOR_DIRECT_ENV]: '1' } : env;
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
export function requireOrchestratorSubmission({ operation, surface, args = [], env = process.env } = {}) {
  if (submissionProvenance({ args, env })) return true;
  const verb = typeof operation === 'string' && operation.trim() ? operation.trim() : 'submission';
  const where = typeof surface === 'string' && surface.trim() ? surface.trim() : `meta-harness ${verb}`;
  return {
    ok: false,
    failureKind: SUBMISSION_BYPASS,
    launchPrevented: true,
    operatorAction: ORCHESTRATION_COMMAND,
    error: `${where} may not submit a job directly. Metaharness orchestrates every job; submit it with \`${ORCHESTRATION_COMMAND}\`. The Metaharness orchestrator owns harness and model selection, retries, review and landing, while this CLI stays a user-facing surface for status and control. An operator who must submit outside the orchestrator repeats the command with \`${OPERATOR_DIRECT_FLAG}\` (or ${OPERATOR_DIRECT_ENV}=1); the job receipt records that choice.`,
  };
}
