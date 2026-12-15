/** Job lifecycle around a native session. All dependencies ship with the worker. */
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createClaudeDriver } from './claude.mjs';
import { createCodexDriver } from './codex.mjs';
import { createResumeDriver } from './resume.mjs';
import { GOAL_SCHEMA, readResult } from './result.mjs';
import { tailInbox, appendEvent, waitingRequests } from '../control.mjs';
import { mcpConfigFor, createMcpTools, NO_ANSWER, QUESTION_TIMEOUT_MS } from '../mcp-server.mjs';
import { captureCallerContext, readCallerContext } from '../caller-context.mjs';

// A routed attempt or coordination stage shares its CLI job's limits. Each
// driver reports its own usage; the job sums those reports without double count.
const budgets = new Map();

/** Opens every Total Recall reasoning brief, so persisted transcripts are never reviewed again. Core matches it. */
export const INTERNAL_JOB_MARKER = '[total-recall:internal-job]';

// Keep setup and discovery available with the worker's installed hooks.
export function lessonWorkerTools(agent) {
  if (agent !== 'claude') return {};
  return { allowedTools: [
    'Bash(total-recall tr-preflight --ack *)',
    'Bash(total-recall tr-preflight --check)',
    'Bash(total-recall tr-preflight --check *)',
    'Bash(total-recall context --skill *)',
    'Bash(total-recall --help)',
    'Bash(total-recall help *)',
    'Bash(total-recall recall *)',
    'Bash(total-recall plugin library)',
    'Bash(total-recall plugin library *)',
    'Bash(total-recall composable-cli --help)',
    'Bash(total-recall command --help)',
    'Bash(total-recall code-quality report)',
    'Bash(total-recall code-quality report *)',
    'Bash(total-recall code-quality gate-status)',
    'Bash(total-recall composable-cli library)',
    'Bash(total-recall composable-cli library *)',
    'Bash(total-recall composable-cli list)',
    'Bash(total-recall composable-cli list *)',
    'Bash(total-recall composable-cli show *)',
    'Bash(total-recall project-manager --help)',
    'Bash(total-recall project-manager status)',
    'Bash(total-recall project-manager status *)',
    'Bash(total-recall code-quality report *)',
    'Bash(total-recall lesson-receipt-verify --help)',
  ] };
}

export function sessionOptions(request) {
  const result = {};
  if (request.sessionId) result.resumeSession = true;
  for (const key of ['goal', 'maxTurns', 'maxTokens', 'maxBudgetUsd', 'resultSchema', 'questionTimeoutMs', 'sessionId', 'forkSession', 'atTurn', 'name', 'effort', 'fallbackModel', 'reviewTarget', 'internalReasoning', 'ephemeral']) {
    if (request[key] !== undefined) result[key] = request[key];
  }
  for (const key of ['maxTurns', 'maxTokens', 'questionTimeoutMs']) if (result[key] !== undefined && (!Number.isSafeInteger(result[key]) || result[key] < 1)) throw new Error(`${key} must be a positive integer.`);
  if (result.maxBudgetUsd !== undefined && (!Number.isFinite(result.maxBudgetUsd) || result.maxBudgetUsd < 0)) throw new Error('maxBudgetUsd must be nonnegative.');
  if (result.ephemeral !== undefined && typeof result.ephemeral !== 'boolean') throw new Error('ephemeral must be a boolean.');
  if (result.ephemeral) {
    if (request.agent && request.agent !== 'codex') throw new Error('Explicit ephemeral sessions require Codex.');
    if (request.permissions?.write || request.permissions?.send || request.permissions?.destructive) throw new Error('Explicit ephemeral sessions must be read-only.');
    if (result.sessionId || result.forkSession || result.reviewTarget) throw new Error('An ephemeral session cannot resume, fork or review.');
  }
  if (result.internalReasoning !== undefined && typeof result.internalReasoning !== 'boolean') throw new Error('internalReasoning must be a boolean.');
  if (result.internalReasoning) {
    // Internal reasoning is read-only, single-turn and token bounded, so no coding task can use it to skip its goal check.
    if (result.sessionId || result.forkSession || result.reviewTarget) throw new Error('Internal reasoning runs in a new ephemeral session.');
    if (request.permissions?.write === true) throw new Error('Internal reasoning is read-only.');
    if (result.maxTurns !== 1) throw new Error('Internal reasoning requires maxTurns 1.');
    if (result.maxTokens === undefined) throw new Error('Internal reasoning requires a token bound.');
  }
  if (result.goal !== undefined && (typeof result.goal !== 'string' || !result.goal.trim() || result.goal.length > 4000)) throw new Error('goal must have 1..4000 characters.');
  if (typeof result.resultSchema === 'string') result.resultSchema = JSON.parse(fs.readFileSync(path.resolve(request.cwd, result.resultSchema), 'utf8'));
  if (result.resultSchema !== undefined && typeof result.resultSchema !== 'boolean' && (!result.resultSchema || typeof result.resultSchema !== 'object' || Array.isArray(result.resultSchema))) throw new Error('resultSchema must be a JSON Schema.');
  return result;
}

/**
 * The goal-check prompt. When Metaharness owns the commit (an isolated job checkout), committing happens
 * after this check; counting it as remaining failed every finished writing job (route mx41fcky, 2026-12-01).
 *
 * The check is a separate turn that re-derives its own evidence. It must be told which checkout the work
 * lives in: the task brief names the owning repository, which is NOT where an isolated job's changes are,
 * and a check that tests for the files there reports them missing and fails finished work (route
 * mxdpixk1, 2026-12-07: the guard was committed on the job branch while the check read the owning repo at
 * its base commit and reported `src/submission-guard.mjs ... MISSING`). Name the checkout, and name the
 * owning repository as a place not to look.
 */
export function goalCheckPrompt(goal, request = {}) {
  const harnessCommits = request.isolated === true || (typeof request.contextCwd === 'string' && typeof request.cwd === 'string' &&
    path.resolve(request.contextCwd) !== path.resolve(request.cwd));
  const checkout = typeof request.cwd === 'string' && request.cwd.trim() ? path.resolve(request.cwd) : null;
  const owning = checkout && typeof request.contextCwd === 'string' && request.contextCwd.trim() &&
    path.resolve(request.contextCwd) !== checkout ? path.resolve(request.contextCwd) : null;
  const where = checkout
    ? `Your changes are in this checkout: ${checkout}. Verify your work there, with that directory as the working directory for every evidence command.`
      + (owning ? ` The task brief names ${owning}. That is the owning repository and it does NOT hold this job's changes, so never test for your files there and never treat their absence there as missing work.` : '')
    : '';
  return `Check the goal against what you did. Goal: ${goal}\n${where}\nReturn only JSON with schema ${JSON.stringify(GOAL_SCHEMA)}. List concrete evidence and, in remaining, only unfinished work of this goal. Put anything else, such as work outside this goal, in notes.${harnessCommits ? ' Metaharness commits your changes on the job branch after this check, so uncommitted changes are expected: never list committing, pushing or branch creation as remaining.' : ''}`;
}

export async function runSession({ request, adapter, binary, args, env, prompt, progress, register = () => () => {},
  driverFactory, controlToolsFactory = createMcpTools, onFrame = () => {}, runAs } = {}) {
  const options = sessionOptions(request);
  if (options.ephemeral && adapter.id !== 'codex') throw new Error('Explicit ephemeral sessions require Codex.');
  if (request.exactModel) options.exactModel = request.exactModel;
  options.captureExecution = adapter.id === 'openclaw';
  options.trackTurns = true;
  // Internal reasoning is one bounded, unsaved generation: no native goal and no goal-check turn.
  const internal = options.internalReasoning === true;
  if (internal) {
    // Reported input includes the mandatory capsule. Reserve room for that
    // startup text separately from the configured reasoning allowance.
    const bootstrapBytes = Math.max(0, Buffer.byteLength(prompt) - Buffer.byteLength(request.prompt));
    options.maxTokens = Math.min(Number.MAX_SAFE_INTEGER, options.maxTokens + Math.ceil(bootstrapBytes / 3));
  }
  let goal = options.goal || request.contextTask || request.prompt;
  if (internal) { delete options.goal; options.ephemeral = true; } else options.goal = goal.slice(0, 4000);
  const job = request.jobId || process.env.TR_METAHARNESS_JOB || `session-${randomUUID()}`;
  const callerJob = process.env.TR_METAHARNESS_CALLER_JOB || job;
  try { captureCallerContext(job, { cwd: request.contextCwd || request.cwd, parentJob: callerJob !== job ? callerJob : undefined }); } catch { /* best-effort */ }
  const budget = budgets.get(job) || new Map();
  budgets.set(job, budget);
  const runId = randomUUID();
  const config = mcpConfigFor(job, { ...options, callerJob });
  if (adapter.id === 'claude') options.mcpConfig = config.claude;
  if (adapter.id === 'codex') {
    // exec flags belong to the old one-shot surface, not app-server.
    const start = args.indexOf('exec');
    const prefix = start < 0 ? [] : args.slice(0, start);
    const model = args.lastIndexOf('--model');
    args = [...prefix, ...(model >= 0 ? ['-c', `model=${JSON.stringify(args[model + 1])}`] : []),
      ...(options.reviewTarget && options.exactModel ? ['-c', `review_model=${JSON.stringify(options.exactModel)}`] : []), ...config.codex];
  }
  let driver, tools, watcher, deferredWatcher, replyWaiter = null, timer, stopResult, stopTask, turns = 0;
  const deferredReplies = new Map();
  let resolveStop;
  const stopped = new Promise(resolve => { resolveStop = resolve; });
  const usage = { inputTokens: null, outputTokens: null, costUsd: null };
  const totals = () => [...budget.values()].reduce((sum, entry) => ({
    inputTokens: sum.inputTokens + (entry.usage.inputTokens || 0), outputTokens: sum.outputTokens + (entry.usage.outputTokens || 0),
    costUsd: sum.costUsd + (entry.usage.costUsd || 0), turns: sum.turns + entry.turns,
  }), { inputTokens: 0, outputTokens: 0, costUsd: 0, turns: 0 });
  const toolResults = [];
  const emit = event => progress ? progress.event(event) : appendEvent(job, event);
  const stop = (failureKind, error) => {
    if (stopResult) return;
    stopResult = { ok: false, failureKind, error };
    resolveStop(stopResult);
    stopTask = Promise.resolve(driver?.interrupt()).catch(() => {});
  };
  budget.set(runId, { usage, turns: 0, stop });
  const limit = error => { for (const entry of budget.values()) entry.stop?.('limit', error); };
  const onEvent = event => {
    if (event.kind !== 'usage') emit(['question', 'approval'].includes(event.kind) ? { ...event, kind: 'native-request' } : event);
    if (event.kind === 'usage') {
      for (const key of ['inputTokens', 'outputTokens', 'costUsd']) if (event[key] != null) {
        usage[key] = adapter.id === 'claude' ? (usage[key] || 0) + event[key] : event[key];
      }
      const used = totals();
      emit({ ...event, ...used, runUsage: { ...usage }, limits: { maxTurns: options.maxTurns, maxTokens: options.maxTokens, maxBudgetUsd: options.maxBudgetUsd } });
      if (options.maxTokens !== undefined && used.inputTokens + used.outputTokens >= options.maxTokens) limit('Job token limit reached.');
      if (options.maxBudgetUsd !== undefined && usage.costUsd !== null && used.costUsd >= options.maxBudgetUsd) limit('Job budget limit reached.');
      if (options.maxBudgetUsd !== undefined && usage.costUsd === null && adapter.id !== 'claude') stop('limit', 'The harness did not report cost, so the USD cap cannot be enforced.');
    }
    if (event.kind === 'finish' || event.kind === 'turn-finish') {
      turns += event.turns || 1;
      budget.get(runId).turns = turns;
      if (options.maxTurns !== undefined && totals().turns > options.maxTurns) limit('Job turn limit reached.');
    }
    const item = event.item;
    if (event.kind === 'step-end' && toolResults.length < 20 && (event.toolUseId || item?.type === 'commandExecution')) {
      toolResults.push({ tool: item ? 'shell' : 'tool', status: event.isError || item?.exitCode ? 'failed' : 'completed',
        ...(Number.isInteger(item?.exitCode) ? { exitCode: item.exitCode } : {}), output: String(item?.aggregatedOutput || event.text || '').slice(0, 4096) });
    }
    if (event.kind === 'question' || event.kind === 'approval') {
      // Native tool permissions resolve immediately. Information requests can wait for an answer.
      void Promise.resolve().then(async () => {
        if (!tools) return;
        const answer = await tools.call(event.kind === 'question' ? 'ask' : 'approve', event.kind === 'question'
          ? { questions: event.questions || event.request?.questions || [event.text || 'Reply to the agent.'] }
          : { tool_name: event.request?.tool_name || event.request?.command || event.method || 'tool', input: event.request || {} },
          // A native request pauses the harness itself with no model call, so it waits for the answer here.
          { defer: false });
        let value = answer.content[0].text;
        if (event.kind === 'approval') {
          const approval = JSON.parse(value);
          value = adapter.id === 'claude' ? approval : approval.behavior === 'allow' ? 'allow' : 'deny';
        }
        await driver.answer(event.requestId, value);
        emit({ kind: 'ack', requestId: event.requestId, ok: true, text: 'Native request answered.' });
      }).catch(error => emit({ kind: 'error', text: error.message }));
    }
  };
  const factory = driverFactory || (adapter.id === 'claude' ? createClaudeDriver : adapter.id === 'codex' ? createCodexDriver : createResumeDriver);
  const used = totals();
  const driverOptions = { ...options,
    ...(options.maxTurns !== undefined ? { maxTurns: Math.max(1, options.maxTurns - used.turns) } : {}),
    ...(options.maxBudgetUsd !== undefined ? { maxBudgetUsd: Math.max(0, options.maxBudgetUsd - used.costUsd) } : {}),
    ...(options.maxTokens !== undefined ? { maxTokens: Math.max(1, options.maxTokens - used.inputTokens - used.outputTokens) } : {}) };
  driver = factory({ harness: adapter, binary, args, cwd: request.cwd,
    env: { ...env, TR_METAHARNESS_JOB: job, TR_METAHARNESS_CALLER_JOB: callerJob }, job: { id: job }, options: driverOptions, onEvent, onFrame,
    ...(runAs ? { runAs } : {}) });
  tools = controlToolsFactory({ job, questionTimeoutMs: options.questionTimeoutMs });
  const unregister = register(() => { stop('cancelled', 'Job cancelled.'); void driver.close(); });
  const wait = promise => Promise.race([promise, stopped]);
  const capabilities = () => ({ ...driver.capabilities,
    goal: driver.capabilities.goal === 'native' ? 'native' : 'metaharness',
    schema: driver.capabilities.schema === 'native' ? 'native' : 'metaharness',
    limits: options.maxTokens !== undefined || adapter.id !== 'claude' ? 'metaharness' : driver.capabilities.limits });
  const next = async (text, schema) => {
    if (options.maxTurns !== undefined && totals().turns >= options.maxTurns) return { ok: false, failureKind: 'limit', error: 'Job turn limit reached.' };
    return wait(driver.next(text, { resultSchema: schema,
      ...(options.maxTurns !== undefined ? { maxTurns: options.maxTurns - totals().turns } : {}),
      ...(options.maxBudgetUsd !== undefined && usage.costUsd !== null ? { maxBudgetUsd: Math.max(0, options.maxBudgetUsd - totals().costUsd) } : {}) }));
  };
  try {
    if (request.timeoutMs > 0) timer = setTimeout(() => stop('process', 'Session timeout.'), request.timeoutMs);
    if (options.maxTurns !== undefined && used.turns >= options.maxTurns || options.maxTokens !== undefined && used.inputTokens + used.outputTokens >= options.maxTokens || options.maxBudgetUsd !== undefined && used.costUsd >= options.maxBudgetUsd) {
      return { ok: false, failureKind: 'limit', error: 'Job limit reached before launch.', usage, turns };
    }
    if (options.maxBudgetUsd === 0) return { ok: false, failureKind: 'limit', error: 'Job budget limit reached before launch.', usage, turns };
    const callerAvailable = !internal && readCallerContext(job, { limit: 1 }).available;
    const callerHint = !internal
      ? `\n\nDispatching agent channel: use MCP tool \`send_message\` (or \`total-recall meta-harness send-message "<text>"\`) to message the dispatching agent` +
        (callerAvailable ? `, and \`read_caller_context\` (or \`total-recall meta-harness caller-context\`) to read recent context from the dispatching chat.` : '.')
      : '';
    await wait(driver.start(internal ? `${INTERNAL_JOB_MARKER}\n${prompt}` : `${prompt}\n\nJob goal: ${goal}${callerHint}`));
    if (stopResult) return stopResult;
    emit({ kind: 'capabilities', text: 'Session controls reported.', capabilities: capabilities() });
    deferredWatcher = tailInbox(job, command => {
      if (command.type !== 'reply' || !command.requestId) return false;
      deferredReplies.set(command.requestId, command.text);
      replyWaiter?.();
      return { via: 'metaharness' };
    }, { recipient: 'deferred' });
    watcher = tailInbox(job, async command => {
      if (command.type === 'reply') return driver.send(command.text);
      if (command.type === 'approve') return driver.answer(command.requestId, command.value);
      if (command.type === 'interrupt') { await driver.interrupt(); stop('interrupted', 'Turn interrupted; the session can be resumed.'); return { via: 'metaharness' }; }
      if (command.type === 'goal') {
        if (driver.setGoal) await driver.setGoal(command.text); else await driver.send(`Job goal: ${command.text}`);
        goal = command.text;
        return { via: driver.setGoal ? 'native' : 'metaharness' };
      }
      if (command.type === 'fork') {
        const fork = await driver.fork({ atTurn: command.atTurn });
        emit({ kind: 'fork', commandId: command.id, ...fork });
        return { via: driver.capabilities.fork };
      }
      return false;
    });
    let result = await wait(driver.done);
    // Deferred questions (A-125): the agent ended its turn after asking. Hold the session with no
    // model calls until the operator replies, then start the next turn with the answer.
    while (result.ok && !stopResult && !internal) {
      const open = waitingRequests(job).filter(r => r.kind === 'question' && r.source === 'deferred');
      if (!open.length) break;
      emit({ kind: 'waiting', text: `Waiting for the operator on ${open.length} question(s); no model calls until a reply.` });
      const answer = await wait(new Promise(resolve => {
        const check = () => { const hit = open.find(r => deferredReplies.has(r.requestId)); if (hit) { replyWaiter = null; clearTimeout(limit); resolve({ request: hit, text: deferredReplies.get(hit.requestId) }); } };
        const limit = setTimeout(() => { replyWaiter = null; resolve({ request: open[0], text: NO_ANSWER, timeout: true }); }, options.questionTimeoutMs ?? QUESTION_TIMEOUT_MS);
        replyWaiter = check; check();
      }));
      if (!answer || stopResult) break;
      appendEvent(job, { kind: 'ack', command: 'ask', requestId: answer.request.requestId, ok: true, value: answer.text, text: answer.text, ...(answer.timeout ? { timeout: true } : {}) });
      result = await next(`The operator answered your question ${answer.request.text}: ${answer.text}\nContinue the task.`);
    }
    if (result.ok && options.maxTokens !== undefined && usage.inputTokens === null && usage.outputTokens === null) {
      result = { ...result, ok: false, failureKind: 'limit', error: 'The harness did not report token usage, so the token cap cannot be enforced.' };
    }
    if (result.ok && options.maxBudgetUsd !== undefined && usage.costUsd === null) {
      result = { ...result, ok: false, failureKind: 'limit', error: 'The harness did not report cost, so the USD cap cannot be enforced.' };
    }
    if ((result.ok || result.failureKind === 'schema') && options.resultSchema !== undefined) {
      let parsed = readResult(result, options.resultSchema);
      if (parsed.errors.length && !internal) {
        const corrected = await next(`Correct your final result once. Return only JSON matching ${JSON.stringify(options.resultSchema)}. Errors: ${parsed.errors.join('; ')}`, options.resultSchema);
        if (!corrected.ok) return { ...corrected, usage: { ...usage }, turns, capabilities: { ...driver.capabilities } };
        result = corrected; parsed = readResult(result, options.resultSchema);
      }
      if (parsed.errors.length) result = { ...result, ok: false, failureKind: 'schema', error: parsed.errors.join('; ') };
      else result.structured = parsed.value;
    }
    const work = result;
    if (result.ok && !internal) {
      const goalPrompt = goalCheckPrompt(goal, request);
      let check = await next(goalPrompt, GOAL_SCHEMA);
      // Like a result schema, the goal check gets one correction turn when its
      // reply does not parse (a schema failure) or does not validate; a second
      // bad reply fails as before.
      let parsed = check.ok || check.failureKind === 'schema' ? readResult(check, GOAL_SCHEMA) : { errors: [] };
      if (check.failureKind === 'schema' || (check.ok && parsed.errors.length)) {
        const why = check.failureKind === 'schema' ? check.error : parsed.errors.join('; ');
        check = await next(`Correct your goal check once. Return only JSON matching ${JSON.stringify(GOAL_SCHEMA)}. Errors: ${why}`, GOAL_SCHEMA);
        parsed = check.ok || check.failureKind === 'schema' ? readResult(check, GOAL_SCHEMA) : { errors: [] };
      }
      // A failed goal check is a goal failure, even when its reply would not
      // parse: the driver's schema error belongs to the goal check.
      if (!check.ok) result = check.failureKind === 'schema'
        ? { ...work, ok: false, failureKind: 'goal', error: check.error, response: check.response ?? work.response, usage: check.usage ?? work.usage }
        : { ...work, ...check };
      else result = { ...work, goalCheck: parsed.value, ...(parsed.errors.length ? { ok: false, failureKind: 'goal', error: parsed.errors.join('; ') }
        : !parsed.value.met ? { ok: false, failureKind: 'goal', error: parsed.value.remaining.join('\n') || 'The goal was not met.' }
        : !parsed.value.evidence.length || parsed.value.remaining.length ? { ok: false, failureKind: 'goal', error: 'The goal check needs evidence and no remaining work.' } : {}) };
    }
    return { ...result, ...stopResult, usage: { ...usage }, turns,
      capabilities: capabilities(),
      toolResults, toolExecutionVerified: toolResults.length > 0, commandExecutionVerified: toolResults.some(t => t.tool === 'shell' && t.status === 'completed') };
  } finally {
    budget.get(runId).stop = null;
    clearTimeout(timer); unregister();
    // Close outstanding questions before waiting for the inbox consumer.
    await tools.close();
    if (stopTask) {
      let grace;
      try { await Promise.race([stopTask, new Promise(resolve => { grace = setTimeout(resolve, 1000); })]); }
      finally { clearTimeout(grace); }
    }
    await driver.close();
    await watcher?.close();
    await deferredWatcher?.close();
  }
}
