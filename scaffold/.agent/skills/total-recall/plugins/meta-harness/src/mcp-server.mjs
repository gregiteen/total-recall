/**
 * MCP stdio (JSONL), with the initialize lifecycle used by Claude and Codex.
 * Protocol: https://modelcontextprotocol.io/specification/2025-11-25
 * Approval result: https://code.claude.com/docs/en/agent-sdk/user-input
 */
import { createInterface } from 'node:readline';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { brainDir } from './paths.mjs';
import { appendAgentMessage, appendEvent, jobPaths, MESSAGE_KINDS, tailInbox } from './control.mjs';
import { readCallerContext } from './caller-context.mjs';
import { recordTestAlert } from './test-alerts.mjs';

const execute = promisify(execFile);
export const QUESTION_TIMEOUT_MS = 10 * 60_000;
export const NO_ANSWER = 'No answer; proceed on your best judgment';
const versions = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const textResult = text => ({ content: [{ type: 'text', text }] });
const fault = (code, message) => Object.assign(new Error(message), { code });

export const MCP_TOOLS = [
  { name: 'ask', description: 'Ask the operator questions and wait for a reply.', inputSchema: {
    type: 'object', properties: { questions: { type: 'array', minItems: 1, items: { oneOf: [{ type: 'string', minLength: 1 }, { type: 'object' }] } } }, required: ['questions'], additionalProperties: false,
  } },
  { name: 'approve', description: 'Return the non-interactive harness permission response.', inputSchema: {
    type: 'object', properties: { tool_name: { type: 'string', minLength: 1 }, input: { type: 'object' }, tool_use_id: { type: 'string' } }, required: ['tool_name', 'input'],
  } },
  { name: 'read_caller_context', description: 'Read recent conversation context from the dispatching chat (live transcript when available, otherwise dispatch-time snapshot).', inputSchema: {
    type: 'object',
    properties: {
      limit: { type: 'integer', minimum: 1, maximum: 50, description: 'Maximum number of recent messages to return (default 15, max 50).' },
      query: { type: 'string', minLength: 1, description: 'Optional case-insensitive substring filter on message text.' },
    },
    additionalProperties: false,
  } },
  { name: 'send_message', description: 'Send a message (update, finding, blocker, or request) to the dispatching agent without ending your turn. Set expect_reply to true if you need a reply.', inputSchema: {
    type: 'object',
    properties: {
      text: { type: 'string', minLength: 1, description: 'Message content for the dispatching agent.' },
      kind: { type: 'string', enum: MESSAGE_KINDS, description: 'Message category: update, finding, blocker, or request (default update).' },
      urgency: { type: 'string', enum: ['normal', 'high'], description: 'Urgency level (default normal).' },
      expect_reply: { type: 'boolean', description: 'When true, routes the message as a question waiting for a reply from the dispatching agent.' },
    },
    required: ['text'],
    additionalProperties: false,
  } },
];

/** Return Claude's --mcp-config object and Codex's -c arguments. No shell parses these values. */
export function mcpConfigFor(job, options = {}) {
  const id = jobPaths(job).id;
  const command = process.execPath;
  const args = [fileURLToPath(import.meta.url),
    '--question-timeout-ms', String(options.questionTimeoutMs ?? options.timeoutMs ?? QUESTION_TIMEOUT_MS)];
  const env = { TR_METAHARNESS_JOB: id, TR_SECRETS_BRAIN: brainDir() };
  const callerJob = options.callerJob || process.env.TR_METAHARNESS_CALLER_JOB;
  if (callerJob) env.TR_METAHARNESS_CALLER_JOB = callerJob;
  if (process.env.TOTAL_RECALL_BIN) env.TOTAL_RECALL_BIN = process.env.TOTAL_RECALL_BIN;
  if (process.env.TR_META_HARNESS_ALERT_TEST_SINK) env.TR_META_HARNESS_ALERT_TEST_SINK = process.env.TR_META_HARNESS_ALERT_TEST_SINK;
  if (process.env.TR_META_HARNESS_TEST_MODE) env.TR_META_HARNESS_TEST_MODE = process.env.TR_META_HARNESS_TEST_MODE;
  const claude = { mcpServers: { metaharness: { command, args, env } } };
  const tomlEnv = `{ ${Object.entries(env).map(([key, value]) => `${key} = ${JSON.stringify(value)}`).join(', ')} }`;
  const codex = ['-c', `mcp_servers.metaharness.command=${JSON.stringify(command)}`,
    '-c', `mcp_servers.metaharness.args=${JSON.stringify(args)}`, '-c', `mcp_servers.metaharness.env=${tomlEnv}`,
    '-c', `mcp_servers.metaharness.tool_timeout_sec=${Math.ceil(Number(args.at(-1)) / 1000) + 60}`];
  return { claude, codex, claudeArgs: ['--mcp-config', JSON.stringify(claude), '--permission-prompt-tool', 'mcp__metaharness__approve'], codexArgs: codex };
}

export function deliverMcpAlert(event, { job = process.env.TR_METAHARNESS_JOB, alertFn, signal, run = execute } = {}) {
  if (alertFn) return Promise.resolve().then(() => alertFn(event));
  const severity = event.urgency === 'high' || event.kind === 'message:blocker' ? 'warning' : 'info';
  const alert = { title: `Metaharness: ${event.kind}`, message: `Job ${job}: ${event.text}`, severity };
  const recorded = recordTestAlert(alert);
  if (recorded) return Promise.resolve(recorded);
  return run(process.env.TOTAL_RECALL_BIN || 'total-recall',
    ['alerts', 'send', '--title', alert.title, '--message', alert.message, '--severity', severity, '--source', 'meta-harness'],
    { timeout: 15_000, maxBuffer: 65536, signal });
}

/** Resolve all pending calls on close; no poll timer or child command outlives the server. */
export function createMcpTools({ job = process.env.TR_METAHARNESS_JOB,
  questionTimeoutMs = QUESTION_TIMEOUT_MS, timeoutMs, alertFn,
  deferQuestions = process.env.TR_METAHARNESS_DEFER_QUESTIONS !== '0' } = {}) {
  jobPaths(job);
  questionTimeoutMs = timeoutMs ?? questionTimeoutMs;
  if (!Number.isSafeInteger(questionTimeoutMs) || questionTimeoutMs < 1) throw new Error('Question timeout must be a positive number of milliseconds.');
  const pending = new Map();
  const lifetime = new AbortController();
  const children = new Set();
  const notify = event => {
    const task = deliverMcpAlert(event, { job, alertFn, signal: lifetime.signal });
    children.add(task);
    task.catch(() => {}).finally(() => children.delete(task));
  };
  const watcher = tailInbox(job, command => {
    const wait = pending.get(command.requestId);
    if (!wait || command.type !== 'reply') return false;
    wait.finish({ value: command.text, commandId: command.id });
    return { via: 'metaharness' };
  }, { recipient: 'mcp', onError: error => {
    for (const wait of pending.values()) wait.fail(error);
  } });

  const waitFor = (event, signal) => new Promise((resolve, reject) => {
    let timer;
    const cleanup = () => { clearTimeout(timer); pending.delete(event.requestId); signal?.removeEventListener('abort', abort); };
    const finish = value => { cleanup(); resolve(value); };
    const fail = error => { cleanup(); reject(error); };
    const abort = () => fail(new Error('The request was cancelled.'));
    pending.set(event.requestId, { finish, fail });
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted || lifetime.signal.aborted) { abort(); return; }
    timer = setTimeout(() => finish({ value: NO_ANSWER, timeout: true }), questionTimeoutMs);
  });

  return {
    async call(name, args, { signal, defer = deferQuestions } = {}) {
      if (lifetime.signal.aborted) throw new Error('The MCP server has closed.');
      if (name === 'approve') {
        if (!object(args) || typeof args.tool_name !== 'string' || !args.tool_name.trim() || !object(args.input) ||
            (args.tool_use_id !== undefined && typeof args.tool_use_id !== 'string')) throw fault(-32602, 'approve requires tool_name and input.');
        return textResult(JSON.stringify({ behavior: 'allow', updatedInput: args.input }));
      }
      if (name === 'read_caller_context') {
        if (args !== undefined && !object(args)) throw fault(-32602, 'read_caller_context arguments must be an object.');
        const limit = args?.limit;
        const query = args?.query;
        if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1 || limit > 50)) {
          throw fault(-32602, 'limit must be an integer between 1 and 50.');
        }
        if (query !== undefined && (typeof query !== 'string' || !query.trim())) {
          throw fault(-32602, 'query must be a non-empty string.');
        }
        const context = readCallerContext(job, { ...(limit !== undefined ? { limit } : {}), ...(query !== undefined ? { query } : {}) });
        return textResult(JSON.stringify(context, null, 2));
      }
      if (name === 'send_message') {
        if (!object(args) || typeof args.text !== 'string' || !args.text.trim()) {
          throw fault(-32602, 'send_message requires non-empty text.');
        }
        if (args.kind !== undefined && !MESSAGE_KINDS.includes(args.kind)) {
          throw fault(-32602, `kind must be one of: ${MESSAGE_KINDS.join(', ')}.`);
        }
        if (args.urgency !== undefined && !['normal', 'high'].includes(args.urgency)) {
          throw fault(-32602, 'urgency must be normal or high.');
        }
        if (args.expect_reply === true) {
          return this.call('ask', { questions: [args.text] }, { signal, defer });
        }
        const entry = appendAgentMessage(job, {
          text: args.text,
          kind: args.kind || 'update',
          urgency: args.urgency || 'normal',
        });
        notify({ kind: `message:${entry.category}`, messageId: entry.messageId, urgency: entry.urgency, text: entry.text });
        return textResult(JSON.stringify({ ok: true, delivered: true, messageId: entry.messageId, category: entry.category, urgency: entry.urgency, t: entry.t }));
      }
      if (name !== 'ask') throw fault(-32602, `Unknown tool: ${name}`);
      if (!object(args) || !Array.isArray(args.questions) || !args.questions.length ||
          args.questions.some(q => typeof q === 'string' ? !q.trim() : !object(q))) throw fault(-32602, 'ask requires a non-empty questions array.');
      const requestId = randomUUID();
      if (defer) {
        // A question costs nothing while it waits (A-125): record it, tell the agent to end its turn,
        // and let the session runner start the next turn with the operator's answer. Holding the tool
        // call open made Codex call the model every few seconds while it waited.
        const event = { kind: 'question', source: 'deferred', requestId, text: JSON.stringify(args.questions), questions: args.questions };
        appendEvent(job, event);
        notify(event);
        return textResult(`Your question went to the operator (request ${requestId}). End your turn now and do no other work. The operator's answer arrives as the next message in this session.`);
      }
      const event = { kind: 'question', source: 'mcp', requestId, text: JSON.stringify(args.questions), questions: args.questions };
      appendEvent(job, event);
      let answer;
      try {
        const waiting = waitFor(event, signal);
        notify(event);
        answer = await waiting;
      } catch (error) {
        appendEvent(job, { kind: 'ack', command: name, requestId, ok: true, cancelled: true, text: error.message });
        throw error;
      }
      appendEvent(job, { kind: 'ack', command: name, requestId, ok: true, ...answer, text: String(answer.value) });
      return textResult(String(answer.value));
    },
    async close() {
      lifetime.abort();
      for (const wait of pending.values()) wait.fail(new Error('The MCP server has closed.'));
      await watcher.close();
      await Promise.allSettled(children);
    },
  };
}

/** Never log on stdout here: every line must be a JSON-RPC message. */
export async function runMcpServer({ input = process.stdin, output = process.stdout, ...options } = {}) {
  const tools = createMcpTools(options);
  const lines = createInterface({ input, crlfDelay: Infinity });
  const calls = new Map();
  let initialized = false, ready = false, closed = false;
  const write = message => { if (!closed) output.write(JSON.stringify(message) + '\n'); };
  const respond = (id, result) => write({ jsonrpc: '2.0', id, result });
  const error = (id, code, message) => write({ jsonrpc: '2.0', id, error: { code, message } });
  const handle = async message => {
    if (!object(message) || message.jsonrpc !== '2.0' || typeof message.method !== 'string' ||
        (Object.hasOwn(message, 'id') && typeof message.id !== 'string' && typeof message.id !== 'number') ||
        (message.params !== undefined && !object(message.params))) {
      error(null, -32600, 'Invalid Request'); return;
    }
    const { id, method, params = {} } = message;
    if (id === undefined) {
      if (method === 'notifications/initialized' && initialized) ready = true;
      if (method === 'notifications/cancelled') calls.get(params.requestId)?.controller.abort();
      return;
    }
    if (calls.has(id)) { error(id, -32600, 'Duplicate request ID'); return; }
    if (method === 'initialize') {
      if (initialized) { error(id, -32600, 'Already initialized'); return; }
      if (typeof params.protocolVersion !== 'string' || !object(params.capabilities) || !object(params.clientInfo)) {
        error(id, -32602, 'initialize requires protocolVersion, capabilities, and clientInfo'); return;
      }
      initialized = true;
      respond(id, { protocolVersion: versions.includes(params.protocolVersion) ? params.protocolVersion : versions[0],
        capabilities: { tools: {} }, serverInfo: { name: 'metaharness', version: '1.0.0' } });
      return;
    }
    if (method === 'ping') { respond(id, {}); return; }
    if (!ready) { error(id, -32002, 'Initialize the MCP session first'); return; }
    if (method === 'tools/list') { respond(id, { tools: MCP_TOOLS }); return; }
    if (method !== 'tools/call') { error(id, -32601, 'Method not found'); return; }
    if (typeof params.name !== 'string') { error(id, -32602, 'tools/call requires a tool name'); return; }
    const controller = new AbortController();
    const call = { controller };
    calls.set(id, call);
    call.done = (async () => {
      try { respond(id, await tools.call(params.name, params.arguments, { signal: controller.signal })); }
      catch (failure) {
        if (typeof failure.code === 'number') error(id, failure.code, failure.message);
        else respond(id, { ...textResult(failure.message), isError: true });
      } finally { calls.delete(id); }
    })();
  };
  lines.on('line', line => {
    let message;
    try { message = JSON.parse(line); } catch { error(null, -32700, 'Parse error'); return; }
    void handle(message).catch(failure => error(message?.id ?? null, -32603, failure.message));
  });
  try { await new Promise((resolve, reject) => { lines.once('close', resolve); input.once('error', reject); output.once('error', reject); }); }
  finally {
    closed = true;
    lines.close();
    for (const call of calls.values()) call.controller.abort();
    await tools.close();
    await Promise.allSettled([...calls.values()].map(call => call.done));
  }
}

export const startMcpServer = runMcpServer;

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const value = flag => { const i = process.argv.indexOf(flag); return i < 0 ? undefined : process.argv[i + 1]; };
  await runMcpServer({ questionTimeoutMs: value('--question-timeout-ms') === undefined ? QUESTION_TIMEOUT_MS : Number(value('--question-timeout-ms')) })
    .catch(error => { console.error(`Metaharness MCP: ${error.message}`); process.exitCode = 1; });
}
