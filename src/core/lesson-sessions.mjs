import fs from 'node:fs';

const text = value => typeof value === 'string' ? value : Array.isArray(value)
  ? value.map(block => block.text || (block.type === 'tool_result' ? text(block.content) : JSON.stringify(block))).join('\n')
  : value == null ? '' : JSON.stringify(value);

const CHAT_BLOCKS = new Set(['text', 'input_text', 'output_text']);
const TOOL_ROLES = new Set(['tool', 'tool_result', 'toolResult', 'function']);
const CODEX_RESULTS = new Set(['function_call_output', 'custom_tool_call_output', 'dynamic_tool_call_response']);
const LEGACY_TOOL_LABEL = /^(?:\[tools?: [^\]\n]+\] *|\[tool_use: [^\]\n]+\] *)+/;
const NON_CHAT_BLOCKS = new Set(['thinking', 'redacted_thinking', 'tool_use', 'toolCall', 'tool_result',
  'tool_reference', 'server_tool_use', 'web_search_tool_result', 'image', 'document']);

function chatText(value, user) {
  if (typeof value === 'string') return value;
  if (!Array.isArray(value)) return '';
  return value.map(block => {
    if (CHAT_BLOCKS.has(block?.type) && typeof block.text === 'string') return block.text;
    if (user && ['image', 'input_image', 'document'].includes(block?.type)) return `[${block.type}]`;
    return '';
  }).filter(Boolean).join('\n');
}

function jsonObject(value) {
  if (typeof value !== 'string' || !/^[{\[]/.test(value)) return null;
  try { return JSON.parse(value); } catch { return null; }
}

function legacyChatLine(line) {
  const content = line.replace(LEGACY_TOOL_LABEL, '');
  const block = jsonObject(content);
  if (!content && line) return null;
  if (NON_CHAT_BLOCKS.has(block?.type) || block?.function?.arguments !== undefined) return null;
  if (Array.isArray(block) && block.length && block.every(item => item?.type === 'function' || item?.function?.arguments !== undefined)) return null;
  return content;
}

function metadataOutcome(value) {
  if (!value || typeof value !== 'object') return;
  if (value.outcome === 'succeeded' || value.outcome === 'failed') return value.outcome;
  const exitCode = value.exit_code ?? value.exitCode;
  if (Number.isInteger(exitCode)) return exitCode === 0 ? 'succeeded' : 'failed';
  const isError = value.is_error ?? value.isError;
  if (typeof isError === 'boolean') return isError ? 'failed' : 'succeeded';
  if (typeof value.success === 'boolean') return value.success ? 'succeeded' : 'failed';
  if (value.interrupted === true) return 'failed';
  if (['failed', 'error', 'declined', 'cancelled', 'canceled', 'aborted', 'denied'].includes(value.status)) return 'failed';
  if (['succeeded', 'success'].includes(value.status)) return 'succeeded';
}

function codexResultOutcome(result) {
  const output = result.output;
  const metadata = metadataOutcome(result) || metadataOutcome(jsonObject(output));
  if (metadata) return metadata;
  const wrapper = typeof output === 'string' ? output : output?.[0]?.text;
  const lines = typeof wrapper === 'string' ? wrapper.split('\n', 4) : [];
  // Match the execution wrapper, never a line in the command's stdout/stderr.
  const [first, second, third] = lines;
  const match = (/^Chunk ID: \S+$/.test(first) && /^Wall time: /.test(second)
    ? third : first)?.match(/^Process exited with code (-?\d+)$/);
  if (match) return Number(match[1]) === 0 ? 'succeeded' : 'failed';
  if (/^(Script failed|Command blocked by PreToolUse hook:|Tool call blocked by PreToolUse hook:)/.test(first) ||
      (first === 'Script completed' && lines[2]?.startsWith('Output:') && lines[3]?.startsWith('Command blocked by PreToolUse hook:'))) return 'failed';
  if (first === 'Script completed') return 'succeeded';
}

/** Claude result blocks default to success when the optional is_error flag is absent. */
export function lessonToolOutcomes(row, message = row.message || row) {
  if (Array.isArray(row.toolOutcomes)) return row.toolOutcomes.filter(status => status === 'succeeded' || status === 'failed');
  const blocks = Array.isArray(message.content) ? message.content.filter(block => block?.type === 'tool_result') : [];
  if (blocks.length) return blocks.map(block => metadataOutcome(block) ?? 'succeeded');
  const legacy = jsonObject(message.content);
  const outcome = metadataOutcome(message) || metadataOutcome(row) || metadataOutcome(row.toolUseResult) ||
    (CODEX_RESULTS.has(legacy?.type) ? codexResultOutcome(legacy) : undefined);
  return outcome ? [outcome] : [];
}

// Harness-injected user text: hook output, slash-command output, interruption notes,
// Codex environment/instruction blocks and automatic goal checks. Kept as context, never a turn.
const SYSTEM_BLOCK = /<system-reminder>[\s\S]*?<\/system-reminder>/g;
const NOT_A_PROMPT = /^(<command-name>|<command-message>|<command-args>|<local-command-stdout>|<local-command-stderr>|<local-command-caveat>|<environment_context>|<user_instructions>|<permissions|<turn_aborted>|<user_shell_command>|<task-notification>|<side-sessions-event>|<ci-monitor-event>|# AGENTS\.md instructions|\[Request interrupted|Check the goal against what you did|Launching skill:|Base directory for this skill:|This session is being continued from a previous conversation|The user doesn't want to proceed with this tool use|Caveat: The messages below were generated)/;

/** True when user-role text is something the person typed, not text a harness injected. */
export function isHumanPrompt(content) {
  const remainder = String(content || '').replace(SYSTEM_BLOCK, '').trim();
  return Boolean(remainder) && !NOT_A_PROMPT.test(remainder);
}

/** Match a quote seen in this evidence slice outside harness-injected spans. */
export function lessonUserQuoteOffset(content, quote, start, end) {
  const injected = [...content.matchAll(SYSTEM_BLOCK)].map(match => [match.index, match.index + match[0].length]);
  for (let at = content.indexOf(quote, start); at >= 0 && at + quote.length <= end; at = content.indexOf(quote, at + 1)) {
    if (!injected.some(([from, to]) => at < to && at + quote.length > from)) return at;
  }
  return -1;
}

/**
 * The role an entry has in a review. The session watcher uses it too, so a saved session
 * and its native transcript count the same turns.
 */
export function transcriptRole(row, message, content) {
  const role = message.role === 'human' || (!message.role && row.role === 'human') ? 'user' : message.role || row.role;
  // Claude tool results have role user, but do not start a user turn.
  // Claude marks tool output with toolUseResult even when it is stored as text.
  if (TOOL_ROLES.has(role) || row.toolUseResult !== undefined || (Array.isArray(message.content) &&
      message.content.length && message.content.every(block => ['tool_result', 'tool_reference'].includes(block?.type)))) return 'tool';
  if (row.isMeta === true || row.isCompactSummary === true || row.isSidechain === true) return 'context';
  // Request blobs and harness events annotate the conversation.
  if (role === 'user' && row.message && typeof row.type === 'string' && !['user', 'assistant', 'message'].includes(row.type)) return 'context';
  // Keep injected text out of the human turn count.
  if (role === 'user' && !isHumanPrompt(content)) return 'context';
  return role;
}

/** Normalize native hook transcripts and saved sessions for turn counting and review. */
export function readLessonEntries(file) {
  const records = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).flatMap(line => {
    try {
      const record = JSON.parse(line);
      return record && typeof record === 'object' && !Array.isArray(record) ? [record] : [];
    } catch { return []; }
  });
  // Codex records messages both as event notifications and as response items.
  const hasResponseMessages = records.some(row => row.type === 'response_item' && row.payload?.type === 'message');
  const executionEvents = new Map(records.filter(row => row.type === 'event_msg' &&
    row.payload?.type === 'exec_command_end' && row.payload.call_id).map(row => [row.payload.call_id, row.payload]));
  const resultIds = new Set(records.filter(row => row.type === 'response_item' && CODEX_RESULTS.has(row.payload?.type))
    .map(row => row.payload.call_id).filter(Boolean));
  const seenResults = new Set();
  return records.flatMap(row => {
    if (row.internal === true) return [{ role: 'context', content: '', internal: true }];
    // Claude rows carry a type; only user and assistant rows are the conversation.
    // Others (api-request-blob, attachment, system) repeat or annotate it.
    if (row.message && typeof row.type === 'string' && !['user', 'assistant', 'message'].includes(row.type)) return [];
    let message = row.message || row;
    if (row.type === 'response_item') {
      message = row.payload || {};
      if (CODEX_RESULTS.has(message.type)) {
        const { call_id: id } = message;
        if (id && seenResults.has(id)) return [];
        if (id) seenResults.add(id);
        const outcome = metadataOutcome(executionEvents.get(id)) || codexResultOutcome(message);
        return [{ role: 'tool', content: text(message), ts: row.timestamp, ...(outcome ? { outcome } : {}) }];
      }
      if (message.type !== 'message') return [];
    } else if (row.type === 'event_msg') {
      const payload = row.payload || {};
      if (payload.type === 'exec_command_end' && !resultIds.has(payload.call_id) && !seenResults.has(payload.call_id)) {
        const outcome = metadataOutcome(payload);
        if (!outcome) return [];
        if (payload.call_id) seenResults.add(payload.call_id);
        return [{ role: 'tool', content: '', outcome, ts: row.timestamp }];
      }
      if (hasResponseMessages) return [];
      if (!['user_message', 'agent_message'].includes(payload.type)) return [];
      message = { role: payload.type === 'user_message' ? 'user' : 'assistant', content: payload.message };
    }
    const sourceRole = message.role || row.role;
    if (!['user', 'human', 'assistant', 'context'].includes(sourceRole) && !TOOL_ROLES.has(sourceRole)) return [];
    const value = message.content ?? message.text;
    const content = chatText(value, sourceRole === 'user' || sourceRole === 'human');
    const role = transcriptRole(row, message, content);
    const entry = { role, content, ts: row.ts || row.timestamp, ...(row.cwd ? { cwd: row.cwd } : {}) };
    const outcomes = role === 'tool' || Array.isArray(value) ? lessonToolOutcomes(row, message) : [];
    const tools = outcomes.map(outcome => ({ ...entry, role: 'tool', content: '', outcome }));
    if (role === 'tool') return tools.length ? tools : [{ ...entry, content: text(value) }];
    return [...(content.trim() ? [entry] : []), ...tools];
  });
}

/** The only transcript data allowed into review prompts and their evidence checks. */
export function lessonReviewEntry(entry) {
  if (entry.role === 'tool') {
    return ['succeeded', 'failed'].includes(entry.outcome) ? { ...entry, content: entry.outcome } : null;
  }
  if (entry.role !== 'user' && entry.role !== 'assistant') return null;
  let content = String(entry.content ?? '').replace(SYSTEM_BLOCK, '');
  if (entry.role === 'assistant') content = content.split('\n').map(legacyChatLine).filter(line => line !== null).join('\n');
  if (!content.trim() || (entry.role === 'user' && !isHumanPrompt(content))) return null;
  return { ...entry, content };
}

export function countLessonTurns(entries) {
  return entries.filter(entry => entry.role === 'user').length;
}

export function selectLessonTurns(entries, { fromTurn = 1, toTurn = Infinity } = {}) {
  if (!Number.isInteger(fromTurn) || fromTurn < 1 || !(toTurn === Infinity || Number.isInteger(toTurn)) || toTurn < fromTurn) {
    throw new Error('Lesson turn range must be positive and ordered');
  }
  let turn = 0;
  return entries.filter(entry => {
    if (entry.role === 'user') turn++;
    return turn >= fromTurn && turn <= toTurn;
  });
}
