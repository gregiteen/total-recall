/** Forward a complete owning-plugin job through the existing verified mesh executor. */
import path from 'node:path';
import { executeOnNode } from './executor.mjs';
import { isLocalExecutionNode } from './pool.mjs';
import { observeRemoteJob, remoteExchangeReply, remoteJobKey, REMOTE_EXCHANGE_MS } from './remote-job.mjs';
import { ORCHESTRATOR_ISSUED_FLAG, isOrchestratorContext } from './submission-guard.mjs';

const BOOLEAN_FLAGS = {
  execute: '--execute', gate: '--gate', jev: '--jev', preferLocal: '--prefer-local', preferFrontier: '--prefer-frontier',
  autoReview: '--auto-review', allowSameFamily: '--allow-same-family', allowUnknownAuth: '--allow-unknown-auth', staged: '--staged',
};
const VALUE_FLAGS = {
  mode: '--mode', orchestrator: '--orchestrator', explorer: '--explorer', architect: '--architect', implementer: '--implementer',
  goal: '--goal', maxTurns: '--max-turns', maxBudgetUsd: '--max-budget-usd', maxTokens: '--max-tokens', questionTimeoutMs: '--question-timeout-ms', resultSchema: '--result-schema',
  verifier: '--verifier', reviewer: '--reviewer', author: '--author', threadId: '--thread', branch: '--branch', model: '--model', agent: '--agent',
  role: '--role', excludeHarnesses: '--exclude-harnesses',
};
const OPERATION_KEYS = {
  route: ['execute', 'gate', 'jev', 'preferLocal', 'preferFrontier', 'allowUnknownAuth', 'model', 'agent', 'role', 'excludeHarnesses'],
  coordinate: ['execute', 'gate', 'autoReview', 'allowSameFamily', 'allowUnknownAuth', 'mode', 'orchestrator', 'explorer', 'architect', 'implementer', 'verifier', 'reviewer', 'branch', 'model'],
  review: ['staged', 'allowUnknownAuth', 'allowSameFamily', 'reviewer', 'author', 'threadId'],
};

export async function forwardRemoteOperation(operation, task, options = {}) {
  if (!options.node || isLocalExecutionNode(options.node)) return null;
  if (!Object.hasOwn(OPERATION_KEYS, operation)) throw new Error('Unsupported remote operation');
  if (typeof options.node !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,252}$/.test(options.node)) throw new Error('Explicit recorded mesh node required');
  if (typeof options.cwd !== 'string' || !path.isAbsolute(options.cwd) || options.cwd.includes('\0')) throw new Error('Remote execution requires an explicit absolute workspace (--cwd) on the selected node');
  // Explicit execution limits belong to the destination rather than the SSH observer.
  const { timeoutMs } = options;
  if (timeoutMs !== undefined && (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 3600000)) {
    throw new Error('Remote operation timeout must be between 1 ms and one hour');
  }

  const argv = ['total-recall', 'meta-harness', operation];
  if (operation === 'review') {
    if (options.target) argv.push(String(options.target));
  } else {
    if (typeof task !== 'string' || !task.trim()) throw new Error('Remote operation requires a task description');
    argv.push(task);
  }
  const controls = ['route', 'coordinate'].includes(operation) ? ['goal', 'maxTurns', 'maxBudgetUsd', 'maxTokens', 'questionTimeoutMs', 'resultSchema'] : [];
  for (const key of [...OPERATION_KEYS[operation], ...controls]) {
    if (BOOLEAN_FLAGS[key]) { if (options[key] === true) argv.push(BOOLEAN_FLAGS[key]); }
    else if (options[key] !== undefined && options[key] !== null) {
      if (key === 'excludeHarnesses') {
        if (!Array.isArray(options[key]) || options[key].some(id => typeof id !== 'string' || !/^[a-z][a-z0-9-]{0,63}$/.test(id))) {
          throw new Error('Invalid excluded harness IDs.');
        }
        if (options[key].length) argv.push(VALUE_FLAGS[key], options[key].join(','));
        continue;
      }
      if (['maxTurns', 'maxBudgetUsd', 'maxTokens', 'questionTimeoutMs'].includes(key)) { argv.push(VALUE_FLAGS[key], String(options[key])); continue; }
      if (key === 'resultSchema' && typeof options[key] !== 'string') { argv.push('--result-schema-json', JSON.stringify(options[key])); continue; }
      if (typeof options[key] !== 'string' || !options[key] || /\0/.test(options[key])) throw new Error(`Invalid remote ${key}`);
      argv.push(VALUE_FLAGS[key], options[key]);
    }
  }
  if (operation === 'coordinate' && options.subagents === false) argv.push('--no-subagents');
  if (['route', 'coordinate'].includes(operation) && options.gateOptions?.tier) argv.push('--tier', options.gateOptions.tier);
  const managed = operation === 'review' || options.execute === true;
  // A mesh peer runs a fresh process that cannot hold this process's in-process marker. An
  // orchestrator-owned forward carries the named context, so the peer and its detached child stay admitted.
  if (isOrchestratorContext()) argv.push(ORCHESTRATOR_ISSUED_FLAG);
  const key = managed ? remoteJobKey({ node: options.node, workspace: options.cwd, operation, identity: argv }) : null;
  if (managed) argv.push('--background', '--background-key', key);
  if (managed && timeoutMs !== undefined) argv.push('--timeout-ms', String(timeoutMs));
  // Force destination-local execution so a forwarded job cannot recursively forward itself.
  argv.push('--cwd', options.cwd, '--node', 'local', '--json');
  const execution = { node: options.node, workspace: options.cwd, remote: true, operation };
  const exchange = (args, deadline) => (options.executeOnNodeFn || executeOnNode)(options.node, {
    operation: 'direct', cwd: options.cwd, argv: args, timeoutMs: deadline,
    ...(managed && args === argv ? { requireRemoteJobReceipt: true } : {}),
  });
  if (managed) {
    const observed = await observeRemoteJob({
      ...execution, key, pause: options.pause,
      launch: async () => remoteExchangeReply(await exchange(argv, REMOTE_EXCHANGE_MS)),
      read: async job => remoteExchangeReply(await exchange(
        ['total-recall', 'meta-harness', 'watch', job, '--tail', '1', '--result', '--json'], REMOTE_EXCHANGE_MS)),
    });
    return describeResult({ ...observed, execution: { ...observed.execution, operation } }, options, observed);
  }
  let transport;
  try {
    transport = await exchange(argv, timeoutMs ?? REMOTE_EXCHANGE_MS);
  } catch (error) {
    return { ok: false, execution, failureKind: 'transport', error: `Remote ${operation} transport failed: ${error.message}. The job may still be running on ${options.node}; check its branches and threads before starting it again.` };
  }
  let payload;
  try {
    payload = JSON.parse(transport.output || '');
    if (!payload || typeof payload !== 'object' || Array.isArray(payload) || typeof payload.ok !== 'boolean' || payload.background === true) throw new Error('Missing operation outcome');
  } catch {
    return { ok: false, execution, failureKind: 'transport', transportExitCode: transport.exitCode ?? null,
      error: transport.error || 'Remote operation returned no valid structured result' };
  }
  const result = { ...payload, ok: transport.ok === true && payload.ok === true, execution, transportExitCode: transport.exitCode ?? null,
    ...(!transport.ok && !payload.failureKind ? { failureKind: 'transport' } : {}) };
  if (!result.ok && !result.error) result.error = transport.error || `Remote ${operation} failed`;
  return describeResult(result, options, payload);
}

function describeResult(result, options, payload) {
  if (result.ok && payload.branch) result.deliverable = { node: options.node, workspace: options.cwd, branch: payload.branch, commit: payload.commit ?? null };
  const threadId = payload.threadId || options.threadId;
  if (threadId) result.threadRef = { node: options.node, workspace: options.cwd, id: threadId };
  if (payload.review) result.review = { ...payload.review, node: options.node, workspace: options.cwd, ...(threadId ? { threadId } : {}) };
  return result;
}
