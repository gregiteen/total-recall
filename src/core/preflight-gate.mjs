/**
 * Harness-neutral gate decision. Every harness adapter normalises its native
 * hook payload into `{ tool, command, path, cwd }` and asks `decide`; the answer
 * is the same in every harness.
 *
 * Rules, in order:
 *   1. Tools that only display or discover (`meta`, `ui`) are always open.
 *   2. Reads of skill files are open: reading them is how the preflight is earned.
 *   3. A single plain Total Recall preflight, context, compact, recall, rules or help command is
 *      open, so the gate can always be satisfied or repaired. Chaining, piping,
 *      substitution and redirects are not plain, so the exemption cannot carry
 *      other work and a capsule cannot be truncated through a pipe. Text the shell
 *      keeps literal may hold anything, because task descriptions are written in prose.
 *   4. Everything else needs a fresh receipt, and when the harness sends a session id, this
 *      session must have acknowledged. Another agent's receipt does not count. An agent is not
 *      bound to one repository: its acknowledgement goes with it, and it is told once about each
 *      other project brain it starts working under, including one a folder borrows from a parent.
 *      Until it has that brain's capsule, working tools there are denied: reading, searching and
 *      plain Total Recall commands stay open, so one `context` command clears it.
 *      An acknowledgement is for the work the user had asked for. When the user sends a new
 *      instruction, the session acknowledges again before any tool call, naming the new task.
 *      Compaction or clear voids the acknowledgement, because the session no longer has its capsule.
 *      With no session id there is no agent to follow, so the directory needs its own receipt. Subagents and runs Metaharness started are
 *      delegated, so they never stop to acknowledge.
 *   5. With a receipt, a repository-wide source sweep still needs a recent
 *      Total Recall consult (the rule DSH enforced alone until now).
 *   6. With a receipt, a raw shell command that an installed plugin declares it owns
 *      draws the plugin's command. Plugins declare these in their manifest
 *      (`gate.owned_commands`), so core names no plugin here. Text in quotes or a
 *      heredoc is not a command being run, so a remote command passed to
 *      `total-recall mesh exec` or a commit message never matches.
 *   7. Rules routed to a skill (`routes_to_skills`) stay out of the task capsule. A session receives them
 *      with `total-recall context --skill <id>`. Until it has, `total-recall <id> ...` is denied, and so is
 *      every working tool once the session has read that skill's file. Help stays open.
 *   The session the user is talking to is never asked to route its own work and never loses
 *   writes to a harness a router picked: the user chose it by talking to it. Routing applies
 *   when work is handed to another harness, which rule 6 steers through its owner's command.
 * Rule 6 follows a mode (see gate-mode.mjs).
 * `enforce` blocks only while the owner passes its health check, so a broken plugin can
 * never trap an agent. Warnings are statements of fact, because harnesses treat
 * command-style text from a hook as a possible prompt injection.
 * Any error inside the gate denies work, because most harnesses fail open when a hook crashes.
 * What repairs the gate stays open (see whenGateFails), so a bad edit to this code can never deny
 * the edit that fixes it.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_GATE_MODE } from './gate-mode.mjs';
import { ACK_COMMAND } from './preflight-receipt.mjs';
import { resolveRegisteredRepoRoot } from './brain-registry.mjs';

export const TOOL_CLASSES = ['shell', 'read', 'write', 'search', 'web', 'mcp', 'agent', 'meta', 'ui', 'other'];
export const SWEEP_CONSULT_MS = 15 * 60 * 1000;
/** Where a failure in this gate gets fixed: its own package. */
export const GATE_PACKAGE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

const SKILL_PATH = /\/\.(agent|claude)\/skills\//;
const SATISFYING = /^(?:cd[ \t]+[^\s;&|`<>$()]+[ \t]*&&\s*|env[ \t]+-C[ \t]+[^\s;&|`<>$()]+[ \t]+)?(npx[ \t]+)?(total-recall|node[ \t]+[^\s;&|`<>$()]*bin\/total-recall\.mjs)[ \t]+(tr-preflight|preflight|context|compact|recall|rules|help|--help)([ \t]+[^;&|`<>$()\n]*)?$/;
const LIVE_IN_DOUBLE_QUOTES = /\$\(|\$\{(?!\w+\})|`/;

/**
 * The command with text the shell keeps literal blanked, read the way a POSIX shell reads it.
 * Single-quoted text is always literal. Double-quoted text is literal unless it holds a
 * substitution the shell would still run, which stays visible so a check can refuse it. An
 * escaped quote opens nothing. An unterminated quote returns the command unchanged, so a
 * check fails closed. This is a scanner because a regex misreads `\"` and would let
 * `\" ; rm -rf x ; "` hide a command.
 */
function blankLiterals(command, liveInDoubleQuotes = LIVE_IN_DOUBLE_QUOTES) {
  const text = String(command || '');
  let out = '';
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '\\') {
      out += text.slice(i, i + 2);
      i += 1;
    } else if (ch === "'") {
      const end = text.indexOf("'", i + 1);
      if (end === -1) return text;
      out += "''";
      i = end;
    } else if (ch === '"') {
      let end = i + 1;
      while (end < text.length && text[end] !== '"') end += text[end] === '\\' ? 2 : 1;
      if (end >= text.length) return text;
      const live = liveInDoubleQuotes.test(text.slice(i + 1, end).replace(/\\[\s\S]/g, ''));
      out += live ? text.slice(i, end + 1) : "''";
      i = end;
    } else {
      out += ch;
    }
  }
  return out;
}

/** True when the whole command is one plain Total Recall invocation that satisfies or repairs the gate. */
export function isSatisfyingCommand(command) {
  return SATISFYING.test(blankLiterals(String(command || '').trim()));
}

const PLAIN_TR = /^(?:cd\s+\S+\s*&&\s*|env\s+-C\s+\S+\s+)?(npx\s+)?(total-recall|node\s+\S*bin\/total-recall\.mjs)\s/;

/** One Total Recall command with nothing chained after it. Quoted arguments may hold anything. */
export function isPlainTotalRecall(command) {
  const text = String(command || '').trim();
  return PLAIN_TR.test(text) && !/[;&|`\n<>]|\$\(/.test(runnableText(text).replace(PLAIN_TR, ''));
}

/** The harness's session id from a raw hook payload, or null when it sends none. */
export function sessionOf(payload) {
  for (const key of ['session_id', 'sessionId', 'conversation_id', 'conversationId']) {
    const value = payload?.[key];
    if (typeof value === 'string' && value.trim()) return value;
  }
  return null;
}

/** The tool's own name in the harness, so a tool an adapter does not recognize can be found. */
export function nativeToolOf(payload) {
  for (const value of [payload?.tool_name, payload?.toolName, payload?.toolCall?.name, payload?.tool]) {
    if (typeof value === 'string' && value.trim()) return value;
  }
  return null;
}

/** True when the harness marks this hook call as coming from a subagent. */
export function isSubagentPayload(payload) {
  return [payload?.agent_id, payload?.agentId].some((value) => typeof value === 'string' && value.trim());
}

/** True when the command is one plain acknowledgement, whatever its quoted task says. */
export function isAckCommand(command) {
  return isSatisfyingCommand(command)
    && /total-recall(?:\.mjs)?[ \t]+(?:tr-preflight|preflight)[ \t]+(?:--ack|ack)(?:[ \t]|$)/.test(blankLiterals(String(command || '').trim()));
}

export function isAckContinuation(command) {
  return /(?:--ack|\back)[ \t]+--continue(?:[ \t]|$)/.test(blankLiterals(String(command || '').trim()));
}

/** The command that hands an agent the capsule, when it runs alone so all of its output arrives. */
export function capsuleVerb(command) {
  if (!isSatisfyingCommand(command)) return null;
  if (isAckCommand(command)) return 'ack';
  return /total-recall(?:\.mjs)?[ \t]+context(?:[ \t]|$)/.test(blankLiterals(String(command || '').trim())) ? 'context' : null;
}

/** True when the command asks whether this agent may work, which it cannot answer unless the gate names the agent. */
export function isCheckCommand(command) {
  return isSatisfyingCommand(command)
    && /total-recall(?:\.mjs)?[ \t]+(?:tr-preflight|preflight)[ \t]+(?:--check|check)(?:[ \t]|$)/.test(blankLiterals(String(command || '').trim()));
}

/** The folder an acknowledgement applies to, from `--repo <name>` or a leading `cd`/`env -C`. */
export function ackDirectory(command, cwd, options = {}) {
  const text = String(command || '');
  const cmds = shellCommands(text);
  const lastWords = cmds.at(-1)?.words || [];
  for (let i = 0; i < lastWords.length; i += 1) {
    const w = lastWords[i];
    let repoName = null;
    if (w === '--repo' && lastWords[i + 1]) {
      repoName = lastWords[i + 1];
    } else if (w.startsWith('--repo=')) {
      repoName = w.slice('--repo='.length);
    }
    if (repoName) {
      const resolved = resolveRegisteredRepoRoot(repoName, options);
      if (resolved) return resolved;
    }
  }
  const match = /^\s*(?:cd\s+("[^"]*"|'[^']*'|\S+)\s*&&|env\s+-C\s+("[^"]*"|'[^']*'|\S+)\s+)/.exec(text);
  const target = match?.[1] || match?.[2];
  return target ? path.resolve(cwd || process.cwd(), target.replace(/^(["'])([\s\S]*)\1$/, '$2')) : cwd;
}

export function isBlockedGrep(command, options = {}) {
  const text = runnableText(command);
  if (/(^|[\s;&|(])(grep|egrep|fgrep|rg|ripgrep|ag)(\s|$)/.test(text)) return true;
  if (/(^|[\s;&|(])git\s+grep(\s|$)/.test(text)) return true;
  return searchEquivalent(command, options) !== null;
}

const TRACKED_SEARCH = 'total-recall git -c grep.fallbackToNoIndex=false grep --no-color --no-textconv --no-recurse-submodules -n -i -I -F -e';
const TRACKED_SEARCH_USAGE = `${TRACKED_SEARCH} '<text>' -- [paths]`;
const FS_GREP_USAGE = 'total-recall fs grep "<text>" [paths]';
// The printed form must name both the command and the shape it is refused in. An agent that pipes
// the owner command (`| head`, `2>&1`, `; echo`) sees the grep denial and a recommendation that,
// read literally, omits the one thing that would get it through: run it alone.
const FS_GREP_STANDALONE_NOTE = `Run the owner search on its own line, with no \`|\`, \`;\`, \`&&\` or redirect after it: \`${FS_GREP_USAGE}\` (a \`cd <dir> &&\` prefix is allowed).`;

/**
 * The owning file-search command: a standalone `total-recall fs grep` that searches tracked files.
 * The `cd <dir> &&` or `env -C <dir>` prefix that agents use to pick the repository is allowed,
 * exactly as `isPlainTotalRecall` allows it; nothing else may be chained before or after.
 */
function isOwnerSearch(command) {
  const raw = String(command || '').trim();
  const prefix = /^(?:cd[ \t]+("[^"]*"|'[^']*'|[^\s;&|`<>$()]+)[ \t]*&&[ \t]*|env[ \t]+-C[ \t]+("[^"]*"|'[^']*'|[^\s;&|`<>$()]+)[ \t]+)/.exec(raw);
  const text = prefix ? raw.slice(prefix[0].length) : raw;
  if (!/^total-recall fs grep [^\n]+$/.test(text)) return false;
  // A redirect (`>`, `>>`, `<`) is a shell operator, not a word; shellCommands keeps it
  // inside a word, so check the raw text for any operator before trusting the parse.
  if (/[|&;`$()<>]/.test(blankLiterals(text))) return false;
  const commands = shellCommands(text);
  return commands.length === 1 && commands[0].words[0] === 'total-recall' && commands[0].words[1] === 'fs' && commands[0].words[2] === 'grep' && !commands[0].words.some(w => /[|&;`$]/.test(w));
}

/**
 * True when the line is an owner search (`total-recall fs grep ...`) composed with extra
 * work — a pipe, redirect, `;`, `&&`, or a second command. `isOwnerSearch` refuses those on
 * purpose, because the composition can carry other work; the denial must say so, because the
 * printed usage reads as if the composition were fine.
 */
export function isComposedOwnerSearch(command) {
  const raw = String(command || '').trim();
  if (isOwnerSearch(raw)) return false;
  return /^(?:cd[ \t]+(?:"[^"]*"|'[^']*'|[^\s;&|`<>$()]+)[ \t]*&&[ \t]*|env[ \t]+-C[ \t]+(?:"[^"]*"|'[^']*'|[^\s;&|`<>$()]+)[ \t]+)?total-recall fs grep[ \t]+\S/.test(raw);
}

// The usage the gate prints carries `<text>` and `[paths]` placeholders. They are literal text
// only in that exact printed form: any other `<`/`>` or `[` still fails the literal guard.
const TRACKED_SEARCH_PLACEHOLDERS = / -e '<text>' -- \[paths\]/g;

/** Admit only a standalone, literal search of tracked files through the Git owner (with optional -C <repo>). */
function isTrackedSearch(command) {
  const text = String(command || '').trim();
  const guarded = text.replace(TRACKED_SEARCH_PLACEHOLDERS, match => match.replace(/[^\w./ =:\t'-]/g, ''));
  if (!/^total-recall git (?:-C \S+ )?-c /.test(text) || !/^[\w./ =:\t'"-]+$/.test(blankLiterals(guarded, /[$`]/))) return false;
  const commands = shellCommands(text);
  if (commands.length !== 1) return false;
  const prefix = TRACKED_SEARCH.split(' ');
  const { words } = commands[0];
  const normalized = (words[0] === 'total-recall' && words[1] === 'git' && words[2] === '-C' && words[3])
    ? [words[0], words[1], ...words.slice(4)]
    : words;
  if (!prefix.every((word, index) => normalized[index] === word)) return false;
  // The prefix ends with `-e`, so the first pattern is the word right after it. Further
  // `-e <text>` pairs are allowed before `--`; the recommendation prints exactly one.
  let index = prefix.length;
  if (normalized[index - 1] === '-e') {
    const first = normalized[index];
    if (!first || /[\r\n]/.test(first)) return false;
    index += 1;
    while (normalized[index] === '-e') {
      const pattern = normalized[index + 1];
      if (!pattern || /[\r\n]/.test(pattern)) return false;
      index += 2;
    }
    return normalized[index] === '--';
  }
  return false;
}

/**
 * The commands a shell line would run, each as its words' literal values plus
 * any heredoc body it reads. A reader rather than a regex: the programs that
 * search (an awk script, a `node -e` body) sit inside the quotes that the
 * matchers above blank on purpose. Approximate where the shell is subtle
 * (redirections split on `&`); it only has to find commands, not run them.
 * @returns {{ words: string[], heredoc: string }[]}
 */
export function shellCommands(command, { keepDoubleQuotedBackslashes = false } = {}) {
  const text = String(command || '');
  const commands = [];
  let current = { words: [], heredoc: '' };
  let word = null;
  const pending = [];
  const endWord = () => { if (word !== null) { current.words.push(word); word = null; } };
  const endCommand = () => {
    endWord();
    if (current.words.length) commands.push(current);
    current = { words: [], heredoc: '' };
  };
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '\\' && i + 1 < text.length) { word = (word ?? '') + text[i + 1]; i += 1; continue; }
    if (ch === "'") {
      const end = text.indexOf("'", i + 1);
      const stop = end === -1 ? text.length : end;
      word = (word ?? '') + text.slice(i + 1, stop);
      i = stop;
      continue;
    }
    if (ch === '"') {
      let j = i + 1;
      let value = '';
      while (j < text.length && text[j] !== '"') {
        if (text[j] === '\\' && j + 1 < text.length) {
          const next = text[j + 1];
          value += keepDoubleQuotedBackslashes && !['$', '`', '"', '\\', '\n'].includes(next) ? '\\' + next : next === '\n' ? '' : next;
          j += 2;
        } else { value += text[j]; j += 1; }
      }
      word = (word ?? '') + value;
      i = j;
      continue;
    }
    if (ch === '<' && text[i + 1] === '<' && text[i + 2] !== '<') {
      const heredoc = /^<<-?[ \t]*(['"]?)([A-Za-z_]\w*)\1/.exec(text.slice(i));
      if (heredoc) { endWord(); pending.push(heredoc[2]); i += heredoc[0].length - 1; continue; }
    }
    if (ch === '\n') {
      endWord();
      let at = i + 1;
      for (const delimiter of pending.splice(0)) {
        const body = [];
        while (at < text.length) {
          const next = text.indexOf('\n', at);
          const line = text.slice(at, next === -1 ? text.length : next);
          at = next === -1 ? text.length : next + 1;
          if (line.trim() === delimiter) break;
          body.push(line);
        }
        current.heredoc += `${body.join('\n')}\n`;
      }
      i = at - 1;
      endCommand();
      continue;
    }
    if (ch === '$' && text[i + 1] === '(') { endCommand(); i += 1; continue; }
    if (';&|()`'.includes(ch)) { endCommand(); continue; }
    if (/\s/.test(ch)) { endWord(); continue; }
    word = (word ?? '') + ch;
  }
  endCommand();
  return commands;
}

/** Match the actual handler argv, not a substring of a task. */
export function callerArguments(command, verb) {
  const raw = shellCommands(command, { keepDoubleQuotedBackslashes: true }).at(-1)?.words || [];
  let start = 0;
  // Skip leading `env [-C <dir>] [VAR=VAL ...]` wrappers so `env -C <repo> total-recall context ...` matches.
  if (raw[start] === 'env') {
    start += 1;
    while (start < raw.length) {
      if (raw[start] === '-C' && start + 1 < raw.length) { start += 2; continue; }
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(raw[start]) || raw[start].startsWith('-')) { start += 1; continue; }
      break;
    }
  }
  const words = raw.slice(start);
  let offset = words[0] === 'npx' ? 1 : 0;
  offset += words[offset] === 'node' ? 2 : 1;
  return words.slice(offset + (verb === 'context' ? 1 : 2));
}

const SEARCH_TOOLS = new Set(['grep', 'egrep', 'fgrep', 'zgrep', 'zegrep', 'zfgrep', 'bzgrep', 'xzgrep', 'lzgrep', 'zstdgrep',
  'pcregrep', 'pcre2grep', 'rg', 'ripgrep', 'ag', 'ack', 'ack-grep', 'ugrep', 'ug', 'pt', 'sift', 'findstr', 'select-string', 'git-grep']);
const WRAPPERS = new Set(['sudo', 'doas', 'env', 'time', 'nice', 'ionice', 'nohup', 'command', 'builtin', 'exec', 'stdbuf', 'caffeinate', 'timeout', 'gtimeout', 'npx']);
const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'fish']);
const AWKS = new Set(['awk', 'gawk', 'mawk', 'nawk', 'busybox-awk']);
const INLINE_FLAGS = {
  node: ['-e', '--eval', '-p', '--print'], nodejs: ['-e', '--eval', '-p', '--print'], bun: ['-e', '--eval', '-p', '--print'],
  deno: ['eval'], python: ['-c'], python2: ['-c'], python3: ['-c'], pypy: ['-c'], pypy3: ['-c'],
  ruby: ['-e'], php: ['-r'], osascript: ['-e'], lua: ['-e'], tclsh: [],
};
// What makes an inline script a search: it reads files or input, matches text
// in what it read, and writes nothing (a script that writes is editing).
const READS = /readFileSync|readFile\(|createReadStream|readdirSync|readdir\(|opendirSync|globSync|\bglob\(|process\.stdin|\bopen\(|\.read_text\(|\.read_bytes\(|\.readlines?\(|\.read\(\)|os\.walk|os\.scandir|os\.listdir|\.r?glob\(|sys\.stdin|fileinput|File\.(read|foreach|readlines)|IO\.(read|readlines|foreach)|Dir\[|Dir\.glob|ARGF|\$stdin|STDIN|file_get_contents|\bfopen\(|scandir\(/;
const MATCHES = /\.test\(|\.match(All)?\(|\.search\(|\.includes\(|\.indexOf\(|\.startsWith\(|\.endsWith\(|\bre\.(search|match|fullmatch|findall|finditer|compile)\b|=~|\.scan\(|\bpreg_match|\bstrpos\(|\bstr_contains\(|\.find\(|\.contains\(|\bin\s+[A-Za-z_]\w*\s*[:)]|\bif\b[^\n]*\bin\b/;
const WRITES = /writeFileSync|writeFile\(|appendFileSync|createWriteStream|\.write\(|write_text\(|write_bytes\(|open\([^)]*['"][wax]\+?['"]|File\.write|IO\.write|file_put_contents|\bfwrite\(|\brmSync\(|unlinkSync|renameSync|copyFileSync|cpSync\(|mkdirSync\(|os\.(remove|rename|replace)|shutil\./;
const TEMP_DIRS = () => [...new Set([os.tmpdir(), '/tmp', '/private/tmp', '/var/folders', '/private/var/folders', process.env.TMPDIR].filter(Boolean).map((dir) => path.resolve(dir)))];

const KEYWORDS = new Set(['{', '}', '!', 'if', 'then', 'elif', 'else', 'do', 'while', 'until', 'time']);

function unwrap(words) {
  let i = 0;
  while (i < words.length) {
    const word = words[i];
    if (KEYWORDS.has(word) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(word)) { i += 1; continue; }
    const name = path.basename(word);
    if (!WRAPPERS.has(name)) break;
    i += 1;
    while (i < words.length && words[i].startsWith('-')) i += 1;
    if (name === 'timeout' || name === 'gtimeout') i += 1;
  }
  return words.slice(i);
}

// Matching text in a file on disk is a search. Reading command output on stdin
// is one only when lines or items are selected by a pattern: slicing or parsing
// one value out of structured output also calls indexOf or includes (3.52.4
// refused `JSON.parse(t.slice(t.indexOf('{')))`).
const READS_FILES = /readFileSync|readFile\(|createReadStream|readdirSync|readdir\(|opendirSync|globSync|\bglob\(|\bopen\(|\.read_text\(|\.read_bytes\(|os\.walk|os\.scandir|os\.listdir|\.r?glob\(|fileinput|File\.(read|foreach|readlines)|IO\.(read|readlines|foreach)|Dir\[|Dir\.glob|file_get_contents|\bfopen\(|scandir\(/;
const SELECTS = /\.split\(\s*(?:(['"`])\\r?\\n\1|\/\\r?\\n\/|os\.EOL)|\.forEach\(|\.filter\(|\bfor\s*\(\s*(?:const|let|var)\s+\w+\s+of\b|\bfor\s+\w+\s+in\b|readline|createInterface|\.lines\(|readlines|splitlines|each_line|\.each\b|\bgrep\s*[({]/;

function looksLikeSearchScript(code) {
  return READS.test(code) && MATCHES.test(code) && !WRITES.test(code)
    && (READS_FILES.test(code) || SELECTS.test(code));
}

function gitSearch(args) {
  let i = 0;
  while (i < args.length && args[i].startsWith('-')) i += ['-C', '-c', '--git-dir', '--work-tree', '--namespace'].includes(args[i]) ? 2 : 1;
  const sub = args[i];
  if (sub === 'grep') return '`git grep` searches text';
  if (['log', 'show', 'diff', 'rev-list', 'whatchanged', 'format-patch'].includes(sub)
    && args.slice(i + 1).some((arg) => /^-[SG]/.test(arg) || /^--(pickaxe-regex|grep)(=|$)/.test(arg))) {
    return `\`git ${sub} -S/-G\` searches the history's text`;
  }
  return null;
}

function awkSearch(words) {
  const args = words.slice(1);
  let program = null;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '-f' || arg.startsWith('--file')) return null;
    if (arg === '-F' || arg === '-v') { i += 1; continue; }
    if (arg.startsWith('-')) continue;
    program = arg;
    break;
  }
  if (program === null) return null;
  return /(^|[\s(!&|,;{])\/[^/\n]+\//.test(program) || /!?~/.test(program) || /\b(match|index)\s*\(/.test(program)
    ? `\`${path.basename(words[0])}\` matches a pattern` : null;
}

function sedSearch(words) {
  const args = words.slice(1);
  let quiet = false;
  const scripts = [];
  let explicit = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    // Editing a file in place is a change, not a search.
    if (/^-[A-Za-z]*i/.test(arg) || arg.startsWith('--in-place')) return null;
    if (arg === '-n' || arg === '--quiet' || arg === '--silent' || /^-[A-Za-z]*n/.test(arg)) quiet = true;
    if (arg === '-e' || arg === '--expression') { scripts.push(args[i + 1] || ''); explicit = true; i += 1; continue; }
    if (arg.startsWith('--expression=')) { scripts.push(arg.slice(13)); explicit = true; continue; }
    if (arg.startsWith('-')) continue;
    if (!explicit && !scripts.length) scripts.push(arg);
  }
  const script = scripts.join('\n');
  const addressed = /(^|[;\n{,])\s*\\?\/[^/\n]*\/[IM]*\s*(,\s*(\\?\/[^/\n]*\/[IM]*|\$|\d+)\s*)?!?\s*[pdqQ]/.test(script);
  const printsMatches = quiet && /s(.)(?:(?!\1).)*\1(?:(?!\1).)*\1[gIi0-9]*p/.test(script);
  return addressed || printsMatches ? '`sed` selects lines by pattern' : null;
}

function perlSearch(words, heredoc) {
  // Bundled flags may start with a digit (`-0pi`): read them all, or an in-place edit hides its `i`.
  const flags = words.slice(1).filter((arg) => /^-[A-Za-z0-9]/.test(arg)).join('');
  if (/i/.test(flags.replace(/-I\S*/g, ''))) return null;
  const code = [...words.slice(1).filter((arg, index, all) => /^-[A-Za-z]*e$/.test(all[index - 1] || '')), heredoc].join('\n');
  const regex = /m?\/[^/\n]+\/|=~|\bgrep\s*[({]|\bindex\s*\(/.test(code);
  if (!regex) return null;
  if (/[np]/.test(flags) || READS.test(code) || /<\w*>|<\$\w+>/.test(code)) return '`perl` matches a pattern';
  return null;
}

function scriptSearch(name, words, heredoc, readFile) {
  const flags = INLINE_FLAGS[name] || [];
  const args = words.slice(1);
  const inline = [];
  let file = null;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    const flag = flags.find((f) => arg === f || arg.startsWith(`${f}=`));
    if (flag) { inline.push(arg === flag ? (args[i + 1] || '') : arg.slice(flag.length + 1)); i += 1; continue; }
    if (arg === '-' || arg.startsWith('-')) continue;
    file = file || arg;
  }
  const code = [...inline, heredoc].join('\n');
  if (code.trim() && looksLikeSearchScript(code)) return `an inline \`${name}\` script reads and matches text`;
  if (!inline.length && file && readFile) {
    const full = path.resolve(file);
    if (TEMP_DIRS().some((dir) => full === dir || full.startsWith(`${dir}${path.sep}`))) {
      const source = readFile(full);
      if (source && looksLikeSearchScript(source)) return `a temporary \`${name}\` script reads and matches text`;
    }
  }
  return null;
}

// ssh options that take a value, so the host is the first word after them.
const SSH_VALUE_FLAGS = new Set(['-b', '-c', '-D', '-E', '-e', '-F', '-I', '-i', '-J', '-L', '-l', '-m', '-O', '-o', '-p', '-Q', '-R', '-S', '-W', '-w']);
// `total-recall mesh exec|ssh <node>` flags that take a value.
const MESH_VALUE_FLAGS = new Set(['--timeout', '--user', '--port', '--identity', '--host', '--tail', '--wait']);

/**
 * The words a remote command runner sends to a node's shell, or null. A search
 * sent to a node (this host included, when it is the node named) is still a
 * search (WA-05), so the classifier reads it like a local command line.
 */
function remoteCommand(name, words) {
  if (name === 'ssh') {
    let i = 1;
    while (i < words.length && words[i].startsWith('-')) i += SSH_VALUE_FLAGS.has(words[i]) ? 2 : 1;
    return i + 1 < words.length ? words.slice(i + 1) : null;
  }
  if (name === 'total-recall' && words[1] === 'mesh' && (words[2] === 'exec' || words[2] === 'ssh')) {
    let i = 3;
    while (i < words.length && words[i].startsWith('-') && words[i] !== '--') i += MESH_VALUE_FLAGS.has(words[i]) ? 2 : 1;
    i += 1; // the node
    while (i < words.length && words[i].startsWith('-') && words[i] !== '--') i += MESH_VALUE_FLAGS.has(words[i]) ? 2 : 1;
    if (words[i] === '--') i += 1;
    return i < words.length ? words.slice(i) : null;
  }
  return null;
}

function classify(words, heredoc, ctx, depth) {
  words = unwrap(words);
  if (!words.length || depth > 4) return null;
  const name = path.basename(words[0]).toLowerCase();
  if (SEARCH_TOOLS.has(name)) return `\`${name}\` searches text`;
  if (name === 'git') return gitSearch(words.slice(1));
  if (name === 'total-recall' && words[1] === 'git') return gitSearch(words.slice(2));
  const remote = remoteCommand(name, words);
  if (remote) {
    const found = searchEquivalentAt(remote.join(' '), ctx, depth + 1);
    return found ? `${found} on a node` : null;
  }
  if (SHELLS.has(name) || name === 'eval') {
    const at = name === 'eval' ? 1 : words.indexOf('-c') + 1;
    if (at > 0 && words[at] !== undefined) return searchEquivalentAt(words.slice(at).join(' '), ctx, depth + 1);
    if (heredoc) return searchEquivalentAt(heredoc, ctx, depth + 1);
    const file = words.slice(1).find((word) => !word.startsWith('-'));
    const full = file ? path.resolve(file) : null;
    if (full && ctx.readFile && TEMP_DIRS().some((dir) => full.startsWith(`${dir}${path.sep}`))) {
      const source = ctx.readFile(full);
      if (source) return searchEquivalentAt(source, ctx, depth + 1);
    }
    return null;
  }
  if (name === 'xargs' || name === 'parallel') {
    const at = words.findIndex((word, index) => index > 0 && !word.startsWith('-') && classify([word], '', ctx, depth + 1) !== null
      || index > 0 && [...SEARCH_TOOLS, ...AWKS, 'sed', 'perl', 'git', ...Object.keys(INLINE_FLAGS)].includes(path.basename(word)));
    return at > 0 ? classify(words.slice(at), '', ctx, depth + 1) : null;
  }
  if (name === 'find') {
    for (let i = 1; i < words.length; i += 1) {
      if (!['-exec', '-execdir', '-ok', '-okdir'].includes(words[i])) continue;
      const end = words.findIndex((word, index) => index > i && (word === ';' || word === '+'));
      const found = classify(words.slice(i + 1, end === -1 ? undefined : end), '', ctx, depth + 1);
      if (found) return found;
    }
    return null;
  }
  if (AWKS.has(name)) return awkSearch(words);
  if (name === 'sed' || name === 'gsed') return sedSearch(words);
  if (name === 'perl') return perlSearch(words, heredoc);
  if (Object.hasOwn(INLINE_FLAGS, name) || /^python3(\.\d+)?$/.test(name)) return scriptSearch(name.replace(/^python3\.\d+$/, 'python3'), words, heredoc, ctx.readFile);
  return null;
}

function searchEquivalentAt(command, ctx, depth) {
  for (const { words, heredoc } of shellCommands(command)) {
    const found = classify(words, heredoc, ctx, depth);
    if (found) return found;
  }
  return null;
}

function readSmallFile(file) {
  try {
    const stat = fs.statSync(file);
    return stat.isFile() && stat.size <= 512 * 1024 ? fs.readFileSync(file, 'utf8') : null;
  } catch { return null; }
}

/**
 * Why this command searches text the way `grep` does, or null. The gate refuses
 * `grep` itself; without this, the same search ran through `node -e`, `awk`,
 * `sed -n '/re/p'`, `perl -ne`, `git log -S` or a script written to a temporary
 * directory, which an agent did on 2026-11-29 right after `grep` was refused.
 * Repository scripts are not inspected, and a script that writes files is an
 * edit, not a search.
 * @param {string} command
 * @param {{ readFile?: (file: string) => string|null }} [options]
 */
export function searchEquivalent(command, options = {}) {
  return searchEquivalentAt(command, { readFile: options.readFile || readSmallFile }, 0);
}

/** A repository-wide search used to answer a question, as the DSH `tr-first.sh` rule defined it. */
export function isRepoSweep(command) {
  const c = String(command || '');
  if (c.includes('total-recall')) return false;
  const sweep = /(^|[\s;&|(])(rg|ripgrep|ag)\s/.test(c)
    || /(^|[\s;&|(])grep\s+(-[A-Za-z]*[rR][A-Za-z]*|--recursive)(\s|$)/.test(c)
    || /(^|[\s;&|(])find\s+(\.|\/Users)/.test(c)
    || /(^|[\s;&|(])git\s+grep(\s|$)/.test(c);
  if (!sweep) return false;
  if (/\|\s*(grep|rg|ag)(\s|$)/.test(c)) return false; // filtering command output is not a source question
  if (/node_modules|\.agent\/skills|\/tmp\/|\.git\//.test(c)) return false;
  return true;
}

/** The command as the shell would run it: quoted text and heredoc bodies removed. */
function runnableText(command) {
  return String(command || '')
    .replace(/<<-?\s*['"]?(\w+)['"]?[\s\S]*?\n\s*\1(?=\n|$)/g, ' ')
    .replace(/'[^']*'|"(?:[^"\\]|\\.)*"/g, "''");
}

/**
 * The first declared owner of this command, or null. A pattern matches at the start of
 * a command: the start of the line, after a separator, or after a shell keyword. A
 * declaration whose pattern does not compile is skipped, so one plugin's bad manifest
 * cannot deny every call on the machine.
 * @param {string} command
 * @param {{ plugin: string, pattern: string, use: string }[]} owned
 */
export function findOwnedCommand(command, owned = []) {
  const text = runnableText(command);
  for (const row of owned) {
    let re;
    try { re = new RegExp(`(^|\\n|[;&|(]\\s*|\\b(?:do|then|else)\\s+)\\s*(?:${row.pattern})`); } catch { continue; }
    if (re.test(text)) return row;
  }
  return null;
}

/** The skill a `SKILL.md` path belongs to, or null. Reading it is how a skill loads. */
export function skillOfPath(target) {
  return /\/skills\/([A-Za-z0-9][\w-]*)\/SKILL\.md$/.exec(String(target || ''))?.[1]?.toLowerCase() || null;
}

/** The skill a harness's own skill tool is loading (`{ tool_name: 'Skill', tool_input: { skill } }`), or null. A plugin prefix is dropped. */
export function skillOfPayload(payload) {
  if (!/^skill$/i.test(String(nativeToolOf(payload) || ''))) return null;
  const input = payload?.tool_input ?? payload?.toolInput;
  const name = typeof input?.skill === 'string' ? input.skill.trim().split(':').pop().toLowerCase() : '';
  return /^[a-z0-9][\w-]*$/.test(name) ? name : null;
}

/**
 * Whether a path is one of a repository's Project Manager documents. The five-document suite
 * lives under `docs/projects/<state>/<PROJECT>/`: AUDIT, PRD, ARCHITECTURE, DEVELOPMENT_PLAN
 * and PROJECT_TRACKER. The match is on the file name only, so the same rule holds for every
 * repository and every harness.
 */
export function isProjectDocPath(target) {
  const norm = String(target || '').replace(/\\/g, '/');
  if (!/(?:^|\/)docs\/projects\/(?:in-progress|planned|completed|archived)\/[^/]+\/[^/]+\.md$/i.test(norm)) return false;
  return /(?:^|[\/_])(?:PROJECT_)?(?:AUDIT|PRD|ARCHITECTURE|DEVELOPMENT_PLAN|DEV_PLAN|TRACKER)\.md$/i.test(norm);
}

/** Core's own inventory commands, which every agent is told to run before anything else. */
const DISCOVERY = { plugin: /^(library|list)(\s|$)/ };

/**
 * The Total Recall namespaces a command runs, in order: `total-recall auth secret list` names `auth`.
 * Asking for help names nothing, because help is how an agent finds out what a command does.
 */
export function skillCommands(command) {
  const names = [];
  const re = /(?:^|[\s;&|(])(?:npx[ \t]+)?(?:total-recall|\S*bin\/total-recall\.mjs)[ \t]+([a-z][\w-]*)([^;&|\n]*)/g;
  for (const match of runnableText(command).matchAll(re)) {
    if (/(^|\s)(--help|-h)(\s|$)/.test(match[2]) || DISCOVERY[match[1]]?.test(match[2].trim())) continue;
    names.push(match[1]);
  }
  return names;
}

const allow = (rule) => ({ decision: 'allow', rule });
const deny = (rule, reason, fix = ACK_COMMAND) => ({ decision: 'deny', rule, reason, fix });

const GATE_VERB = /(?:^|[\s;&|(])(?:npx[ \t]+)?(?:total-recall|\S*bin\/total-recall\.mjs)[ \t]+(tr-preflight|preflight|context|compact|recall|rules|help)\b/;
/** Say what stays open, from GATE_VERB itself: a message naming fewer verbs hid the `rules` repair path (R-RB1). */
export const OPEN_COMMANDS = `Until then only these Total Recall commands run, each on its own: ${GATE_VERB.source.match(/\(tr-preflight[^)]*\)/)[0].slice(1, -1).split('|').join(', ')}; \`rules audit|draft|apply|prune\` repairs a failing rules check.`;
const CD_PREFIX = /^cd[ \t]+[^\s;&|`<>$()]+[ \t]*&&\s*/;
const SHELL_CONSTRUCT = /\|\||&&|[;&|`\n<>()]|\$\(|\$\{|\$/;
const minutes = (ms) => Math.round(ms / 60000);

/** What a preflight command carried that cost it the exemption, or null when the call is not one. */
function whyNotExempt(call) {
  if (call?.tool !== 'shell') return null;
  const text = blankLiterals(String(call.command || '').trim());
  const verb = GATE_VERB.exec(text)?.[1];
  const construct = verb ? SHELL_CONSTRUCT.exec(text.replace(CD_PREFIX, ''))?.[0] : null;
  return construct ? { verb, construct } : null;
}

/**
 * What a denied agent needs. The reason has to carry the command: adapters send the reason and
 * use the fix only when there is none, and a harness that reads a JSON decision ignores stderr.
 */
/** The concrete ack command for this session, or the placeholder when it has no record yet. */
function ackCommandFor(deps = {}) {
  const hint = deps.ackHint ? deps.ackHint() : null;
  return hint?.task && hint?.actions
    ? `total-recall tr-preflight --ack --task ${JSON.stringify(hint.task)} --action ${hint.actions}`
    : ACK_COMMAND;
}

/** A foreground code-quality run/test, not already backgrounded by the agent or the harness. */
function isLongForegroundRun(call) {
  const command = String(call?.command || '');
  if (!/\btotal-recall\b[^\n]*\bcode-quality\s+(?:run|test)\b/.test(command)) return false;
  if (/--background\b/.test(command)) return false;
  if (call?.run_in_background === true || call?.background === true || call?.runInBackground === true) return false;
  return true;
}

function nextStep(call, deps = {}) {
  const refused = whyNotExempt(call);
  let why = '';
  if (refused) {
    const named = refused.construct === '\n' ? 'a line break' : `\`${refused.construct}\``;
    const live = ['$(', '${', '`'].includes(refused.construct);
    why = `This \`${refused.verb}\` command was refused because it contains ${named}. `
      + (live ? 'The shell would run that even inside double quotes. Single quotes keep it literal. '
        : 'Preflight commands are exempt only when each runs alone. Text in quotes may hold anything. ');
  }
  // Fill the session's own task and actions when it has acknowledged before: a placeholder is
  // ambiguous and agents re-ran --ack with the wrong task. Unknown stays a placeholder.
  return `${why}Run this on its own, with nothing piped, chained or redirected, and read everything it prints: ${ackCommandFor(deps)}`;
}

/** Why a receipt is stale, in numbers, so an expected expiry does not read as a fault. */
const staleness = (receipt) => (receipt.ageMs > receipt.limitMs
  ? ` It is ${minutes(receipt.ageMs)} minutes old and a receipt lasts ${minutes(receipt.limitMs)}.` : '');

/**
 * What a rule that steers work toward a plugin does with a call it matched: nothing (null),
 * a denial, or a warning to carry.
 */
function steer(deps, { plugin, name, reason, note, use }) {
  if (!deps.ownerHealthy || deps.ownerHealthy(plugin, use)) return deny(name, reason, use);
  return { name, warning: `${note} The ${plugin} plugin failed its health check, so this call was not blocked.` };
}

/**
 * The gate itself failed, so it has no verdict. Work stays denied, because most harnesses fail open
 * on a crash and this is all that holds the line. What can repair the gate stays open, or a bad edit
 * to this code would deny the edit that fixes it: displaying, reading and searching, any plain
 * Total Recall command, and changes inside this gate's own package.
 */
/** A command that starts by changing into the gate's package: `cd <package> && ...`. */
function cdIntoPackage(command, inPackage) {
  const match = typeof command === 'string' && command.match(/^\s*cd\s+("([^"]+)"|'([^']+)'|(\S+))\s*(&&|;|$)/);
  if (!match) return false;
  const target = (match[2] || match[3] || match[4]).replace(/^~(?=$|\/)/, os.homedir());
  return inPackage(target);
}

/**
 * The gate's own package with its dependency tree deleted (what `npm ci` leaves while it runs, or a
 * failed install). Every total-recall command fails then, so a stale receipt cannot be renewed;
 * this is a gate failure, and the repair must stay open. Cheap: one stat per call.
 */
export function gatePackageBroken(root = GATE_PACKAGE) {
  if (!fs.existsSync(path.join(root, 'package-lock.json'))) return null;
  if (fs.existsSync(path.join(root, 'node_modules', '.package-lock.json'))) return null;
  return `the Total Recall package at ${root} has no installed dependencies; run 'npm install' there`;
}

export function whenGateFails(call, err) {
  const from = typeof call?.cwd === 'string' ? call.cwd : process.cwd();
  const inPackage = (target) => {
    const full = path.resolve(from, target);
    return full === GATE_PACKAGE || full.startsWith(`${GATE_PACKAGE}${path.sep}`);
  };
  const open = ['meta', 'ui', 'read', 'search'].includes(call?.tool)
    || (call?.tool === 'write' && typeof call.path === 'string' && inPackage(call.path))
    || (call?.tool === 'shell' && (isPlainTotalRecall(call.command) || inPackage(from) || cdIntoPackage(call.command, inPackage)));
  if (open) {
    return { decision: 'allow', rule: 'gate-error:repair', warned: ['gate-error'],
      warning: `Total Recall note: the preflight gate failed (${err.message}), so it made no decision. This call is open because it can repair the gate, which lives in ${GATE_PACKAGE}. Other work stays denied until that is fixed.` };
  }
  return deny('gate-error', `TR-PREFLIGHT gate error: ${err.message}. The gate fails closed. Reading, plain Total Recall commands and changes inside ${GATE_PACKAGE} stay open so it can be repaired.`,
    `repair the gate in ${GATE_PACKAGE}`);
}

/**
 * @param {{ tool: string, command?: string, path?: string, cwd?: string }} call
 * `skillRules(names)` answers `{ skill, count, command, use }` when a skill named by this command, or one this
 * session loaded, holds rules the session has not received; `command` says which of the two.
 * @param {{ check: () => { ok: boolean, problems: string[], ageMs?: number|null, limitMs?: number }, recentConsult?: () => boolean, readablePaths?: RegExp[], ownedCommands?: () => { plugin: string, pattern: string, use: string }[], sessionAcknowledged?: (receipt: object) => boolean, sessionLapsed?: () => (boolean | 'compacted'), arrival?: () => ({ brain: string, use: string, told: boolean } | null), promptPending?: () => boolean, mode?: (kind: 'owned', plugin: string) => string, ownerHealthy?: (plugin: string, use: string) => boolean }} deps
 */
const CONTROL_PLANE_SHELL_WRITERS = new Set([
  'tee', 'cp', 'mv', 'rm', 'ln', 'install', 'touch', 'truncate', 'chmod', 'chown', 'dd',
]);

function expandHome(target) {
  return String(target || '').replace(/^~(?=$|\/)/, os.homedir());
}

function resolveControlPlanePath(target, cwd) {
  const raw = expandHome(target).trim();
  if (!raw) return '';
  return path.resolve(cwd || process.cwd(), raw);
}

function classifyControlPlaneTarget(resolvedPath) {
  if (!resolvedPath) return null;
  const norm = resolvedPath.replace(/\\/g, '/');
  if (/(?:^|\/)\.git(?:\/|$)/.test(norm)) return '.git';
  if (/(?:^|\/)\.claude\/(?:hooks(?:\/|$)|settings(?:\.[^/]+)?\.json$)/.test(norm)) return '.claude hooks/settings';
  if (/(?:^|\/)\.codex\/(?:config(?:\.[^/]+)?\.(?:toml|json|ya?ml)$|hooks(?:\/|$)|hooks\.json$)/.test(norm)) return '.codex config/hooks';
  if (/(?:^|\/)\.gemini\/(?:[^/]+\/)*hooks(?:\/|$)/.test(norm)) return '.gemini hooks';
  if (/\/node_modules\/(?:@[^/]+\/)?total-recall-brain(?:\/|$)/.test(norm)) return 'installed GATE_PACKAGE';
  const gateNorm = GATE_PACKAGE.replace(/\\/g, '/');
  if (gateNorm.includes('/node_modules/') && (norm === gateNorm || norm.startsWith(`${gateNorm}/`))) {
    return 'installed GATE_PACKAGE';
  }
  return null;
}

function shellWritesControlPlane(command, cwd) {
  if (!command || isPlainTotalRecall(command)) return null;
  const text = String(command);

  // 1. Shell redirections (> or >>)
  const redirectRe = /(?:^|[\s\d])>>?\s*(?:"([^"]+)"|'([^']+)'|([^\s;&|<>]+))/g;
  for (const m of text.matchAll(redirectRe)) {
    const rawTarget = m[1] || m[2] || m[3];
    if (!rawTarget || rawTarget === '/dev/null' || rawTarget.startsWith('&')) continue;
    const hit = classifyControlPlaneTarget(resolveControlPlanePath(rawTarget, cwd));
    if (hit) return hit;
  }

  // 2. Shell write commands and inline mutators
  for (const { words, heredoc } of shellCommands(text)) {
    const unwrapped = unwrap(words);
    if (!unwrapped.length) continue;
    const base = path.basename(unwrapped[0]).toLowerCase();
    const args = unwrapped.slice(1);

    if (CONTROL_PLANE_SHELL_WRITERS.has(base)) {
      for (const arg of args) {
        if (!arg || arg === '-') continue;
        if (base === 'dd' && arg.startsWith('of=')) {
          const hit = classifyControlPlaneTarget(resolveControlPlanePath(arg.slice(3), cwd));
          if (hit) return hit;
          continue;
        }
        if (arg.startsWith('-')) continue;
        const hit = classifyControlPlaneTarget(resolveControlPlanePath(arg, cwd));
        if (hit) return hit;
      }
      continue;
    }

    if ((base === 'sed' || base === 'gsed') && args.some((a) => /^-[A-Za-z]*i/.test(a) || a.startsWith('--in-place'))) {
      for (const arg of args) {
        if (!arg || arg.startsWith('-')) continue;
        const hit = classifyControlPlaneTarget(resolveControlPlanePath(arg, cwd));
        if (hit) return hit;
      }
      continue;
    }

    if (base === 'perl' && args.some((a) => /^-[A-Za-z0-9]*i/.test(a))) {
      for (const arg of args) {
        if (!arg || arg.startsWith('-')) continue;
        const hit = classifyControlPlaneTarget(resolveControlPlanePath(arg, cwd));
        if (hit) return hit;
      }
      continue;
    }

    if (Object.hasOwn(INLINE_FLAGS, base) || /^python3(\.\d+)?$/.test(base)) {
      const code = [...args, heredoc].join('\n');
      if (WRITES.test(code)) {
        if (/(?:^|[\s'"`/])\.git(?:\/|['"`\s]|$)/.test(code)) return '.git';
        if (/\.claude\/(?:hooks|settings)/.test(code)) return '.claude hooks/settings';
        if (/\.codex\/(?:config|hooks)/.test(code)) return '.codex config/hooks';
        if (/\.gemini\/(?:[^/'"`\s]+\/)*hooks/.test(code)) return '.gemini hooks';
        if (/node_modules\/(?:@[^/]+\/)?total-recall-brain/.test(code)) return 'installed GATE_PACKAGE';
      }
    }
  }
  return null;
}

/**
 * Block agent writes (tool writes or shell writes) to control-plane files:
 * .git, .claude hooks/settings, .codex config/hooks, .gemini hooks, and installed
 * node_modules GATE_PACKAGE, unless TR_OPERATOR_CONTROL_PLANE_WRITE=1.
 * Source-checkout repair of GATE_PACKAGE in whenGateFails remains unaffected.
 */
export function controlPlaneWriteDenial(payload, cwd) {
  if (process.env.TR_OPERATOR_CONTROL_PLANE_WRITE === '1') return null;
  if (!payload || typeof payload !== 'object') return null;
  const baseCwd = typeof cwd === 'string' && cwd
    ? cwd
    : (typeof payload.cwd === 'string' && payload.cwd ? payload.cwd : process.cwd());

  const input = payload.tool_input ?? payload.toolInput ?? payload.input ?? {};
  const rawTool = String(payload.tool || payload.tool_name || payload.toolName || '').toLowerCase();
  const isWriteTool = payload.tool === 'write'
    || /^(?:write|edit|multiedit|write_file|edit_file|replace_file_content|multi_replace_file_content|apply_patch|notebookedit)$/i.test(rawTool);
  const isShellTool = payload.tool === 'shell'
    || SHELLS.has(rawTool)
    || /^(?:run_command|exec_command|execute_command|terminal)$/i.test(rawTool);

  if (isWriteTool) {
    const candidates = [
      payload.path,
      payload.file_path,
      payload.target,
      input.path,
      input.file_path,
      input.notebook_path,
      input.TargetFile,
    ].filter((v) => typeof v === 'string' && v.trim());
    for (const candidate of candidates) {
      const hit = classifyControlPlaneTarget(resolveControlPlanePath(candidate, baseCwd));
      if (hit) {
        return deny(
          'control-plane:write',
          `TR-PREFLIGHT gate: writing to control-plane target (${hit}) is blocked. Set TR_OPERATOR_CONTROL_PLANE_WRITE=1 only for explicit operator maintenance.`,
          'Set TR_OPERATOR_CONTROL_PLANE_WRITE=1 for operator maintenance',
        );
      }
    }
  }

  if (isShellTool) {
    const cmd = typeof payload.command === 'string'
      ? payload.command
      : (typeof input.command === 'string' ? input.command : (typeof input.CommandLine === 'string' ? input.CommandLine : ''));
    const hit = shellWritesControlPlane(cmd, baseCwd);
    if (hit) {
      return deny(
        'control-plane:write',
        `TR-PREFLIGHT gate: shell write to control-plane target (${hit}) is blocked. Set TR_OPERATOR_CONTROL_PLANE_WRITE=1 only for explicit operator maintenance.`,
        'Set TR_OPERATOR_CONTROL_PLANE_WRITE=1 for operator maintenance',
      );
    }
  }

  return null;
}

export function decide(call, deps) {
  try {
    // Adapters hand the call over in their own shape, and a harness may name the tool natively
    // ("bash") rather than by class. Normalize here, at the one point every adapter reaches, so a
    // shell command is never mistaken for an unknown tool: the shell exemptions below are what keep
    // a plain Total Recall command reachable and stop the gate locking an agent out of a repository.
    const raw = String(call?.tool || '').toLowerCase();
    const tool = TOOL_CLASSES.includes(call?.tool) ? call.tool : SHELLS.has(raw) ? 'shell' : 'other';
    if (tool === 'meta' || tool === 'ui') return allow(`class:${tool}`);
    if (tool === 'read') {
      const target = String(call.path || '');
      if (SKILL_PATH.test(target)) return allow('read:skill-file');
      // Persisted output of an allowed command is readable; each adapter names its host's paths (audit F-019).
      if ((deps.readablePaths || []).some((re) => re.test(target))) return allow('read:persisted-output');
    }
    if (tool === 'shell' && isSatisfyingCommand(call.command)) return allow('shell:satisfying-command');

    const cpDenial = controlPlaneWriteDenial(call, call?.cwd);
    if (cpDenial) return cpDenial;

    const pending = tool !== 'agent' && deps.pendingDelivery ? deps.pendingDelivery() : null;
    if (pending) {
      return deny('receipt:pending-parts',
        `TR-PREFLIGHT gate: this session has unread preflight capsule parts (part ${pending.nextPart} of ${pending.totalParts} remaining). `
        + `Read every part before running other tools: ${pending.use}`,
        pending.use);
    }

    const receipt = deps.check();
    if (!receipt.ok) {
      return deny('receipt', `TR-PREFLIGHT gate: ${receipt.problems[0] || 'check failed'} (directory: ${call.cwd || 'unknown'}).${staleness(receipt)} `
        + `No work may start until it passes. ${OPEN_COMMANDS} ${nextStep(call, deps)}`, ackCommandFor(deps));
    }
    if (tool !== 'agent' && deps.sessionAcknowledged && !deps.sessionAcknowledged(receipt)) {
      const lapsed = deps.sessionLapsed ? deps.sessionLapsed(receipt) : false;
      const state = lapsed === 'compacted'
        ? `this session was compacted or cleared, so it no longer has the rules it acknowledged (directory: ${call.cwd || 'unknown'}).`
        : lapsed === 'sources-changed'
        ? 'this session acknowledged different rule sources; acknowledge the current instructions.'
        : lapsed
        ? `this session's acknowledgement lapsed${receipt.limitMs ? ` after ${minutes(receipt.limitMs)} minutes` : ''} (directory: ${call.cwd || 'unknown'}). A newer receipt from another agent does not renew it.`
        : `this session has not acknowledged (directory: ${call.cwd || 'unknown'}). A receipt from another agent does not count.`;
      return deny('receipt:session', `TR-PREFLIGHT gate: ${state} ${nextStep(call, deps)}`, ackCommandFor(deps));
    }
    if (tool !== 'agent' && deps.promptPending && deps.promptPending()) {
      return deny('receipt:prompt', `TR-PREFLIGHT gate: the user sent a new instruction after this session's acknowledgement, which was for earlier work (directory: ${call.cwd || 'unknown'}). Acknowledge for the new task before any tool call. ${nextStep(call, deps)}`, ackCommandFor(deps));
    }
    const trackedSearch = tool === 'shell' && isTrackedSearch(call.command);
    const ownerSearch = tool === 'shell' && isOwnerSearch(call.command);
    if (tool === 'shell' && !trackedSearch && !ownerSearch && isBlockedGrep(call.command, deps.readFile ? { readFile: deps.readFile } : {})) {
      const equivalent = searchEquivalent(call.command, deps.readFile ? { readFile: deps.readFile } : {});
      const literal = !equivalent || /^`(grep|egrep|fgrep|rg|ripgrep|ag|git grep)` /.test(equivalent);
      const reason = literal
        ? 'TR-PREFLIGHT gate: `grep`/`rg`/`ag` is blocked. Use Total Recall OpenWiki (`total-recall openwiki` / `openwiki/`) or `total-recall recall "<topic>" --local` instead.'
        : `TR-PREFLIGHT gate: this command searches text the way \`grep\` does (${equivalent}), and is blocked like \`grep\`. Read the file itself, or use Total Recall OpenWiki (\`total-recall openwiki context "<question>"\`) or \`total-recall recall "<topic>" --local\`.`;
      const standalone = isComposedOwnerSearch(call.command) ? ` ${FS_GREP_STANDALONE_NOTE}` : '';
      return deny('grep', `${reason} For an exact search of tracked files, run \`${FS_GREP_USAGE}\` (or \`${TRACKED_SEARCH_USAGE}\`).${standalone}`, FS_GREP_USAGE);
    }
    if ((tool === 'search' || trackedSearch || ownerSearch || (tool === 'shell' && isRepoSweep(call.command))) && !(deps.recentConsult ? deps.recentConsult() : false)) {
      return deny('sweep', 'TR-PREFLIGHT gate: rule `sweep` (owning CLI: Total Recall) — do not sweep or search the repository before consulting Total Recall / OpenWiki. What satisfies this: run `total-recall openwiki hubs --json`, `total-recall recall "<topic>" --local`, or `total-recall help "<task>"` first.',
        'total-recall help "<task>"');
    }
    const notes = [];
    const arrival = deps.arrival ? deps.arrival() : null;
    if (arrival) {
      const open = ['read', 'search', 'web', 'agent'].includes(tool) || (tool === 'shell' && isPlainTotalRecall(call.command));
      if (!open) {
        return deny('arrival', `TR-PREFLIGHT gate: this session is working under the brain at ${arrival.brain}, which has its own rules and skills, and it has not received them. Run this on its own, with nothing piped, chained or redirected, and read everything it prints: ${arrival.use} An acknowledgement made there clears it too.`, arrival.use);
      }
      if (!arrival.told) {
        notes.push({ name: 'arrival', warning: `Total Recall note: this session is now working under the brain at ${arrival.brain}, which has its own rules and skills, and it has not received them. Reading stays open; every other tool there is denied until it runs \`${arrival.use}\`.` });
      }
    }
    // Rules held for a skill are owed before its commands run, and once its file was read (R-RB10).
    const due = deps.skillRules ? deps.skillRules(tool === 'shell' ? skillCommands(call.command) : []) : null;
    if (due) {
      const open = !due.command && (['read', 'search', 'web', 'agent'].includes(tool) || (tool === 'shell' && isPlainTotalRecall(call.command)));
      if (!open) {
        return deny(`skill-rules:${due.skill}`, `TR-PREFLIGHT gate: the ${due.skill} skill holds ${due.count} rule${due.count === 1 ? '' : 's'} this session has not received. `
          + `${due.command ? `\`total-recall ${due.skill}\` commands stay` : 'This session loaded that skill, so working tools stay'} denied until it has. `
          + `Run this on its own, with nothing piped, chained or redirected, and read everything it prints: ${due.use}`, due.use);
      }
    }
    if (tool === 'write' && deps.skillWrite?.allow === false) {
      return deny('skill-manager:write-guard', deps.skillWrite.message, deps.skillWrite.commands?.export || 'total-recall skill-manager --help');
    }
const CLI_FIRST_BLOCKED = new Set([
  'ls', 'cat', 'head', 'tail', 'sed', 'awk', 'find', 'curl', 'wget',
  'python', 'python3', 'sh', 'bash', 'zsh', 'ssh', 'scp', 'gh', 'docker', 'pm2',
  // The rest are ways around the CLI-first rule: raw process and service inspection and
  // generic build tools an owning plugin already wraps. Inline interpreter scripts
  // (`node -e`, `python -c`) are handled separately below because the base binary is a
  // legitimate runner for a real script file.
  'ps', 'kill', 'pkill', 'lsof', 'netstat', 'systemctl', 'launchctl', 'service',
  'make', 'cargo', 'go', 'java', 'javac', 'gradle', 'mvn', 'npx', 'pnpm', 'yarn', 'bun', 'deno',
  // Testing, typechecking and linting are owned by the code-quality plugin: `code-quality test
  // [-- <paths>]` runs a targeted test, `code-quality run` the configured gates. Raw runners bypass
  // that owner, so they are blocked like any other bypass.
  'npm', 'vitest', 'jest', 'mocha',
  'tsc', 'eslint', 'prettier', 'biome', 'oxlint', 'ruff', 'flake8', 'mypy', 'tsx', 'ts-node',
]);
// The owning Total Recall command for each blocked shell verb. Every replacement exists and is
// read-only (or the owner's own command): a block without a working replacement is a workaround
// generator, which is what kept agents looping on grep/ls.
const CLI_FIRST_REPLACEMENT = {
  ls: 'total-recall fs list [dir]',
  find: 'total-recall fs find <pattern> [dir]',
  cat: 'total-recall fs read <path>',
  head: 'total-recall fs read <path> --lines 1-N',
  tail: 'total-recall fs read <path> --lines A-B',
  sed: 'total-recall fs read <path> --lines A-B',
  awk: 'total-recall fs grep <text> [paths]',
  grep: 'total-recall fs grep <text> [paths]',
  curl: 'total-recall openwiki (search/context/read) or the owning plugin CLI',
  wget: 'total-recall openwiki (search/context/read) or the owning plugin CLI',
  npx: 'total-recall code-quality run (or `total-recall code-quality test -- <paths>` for one spec)',
  npm: 'total-recall code-quality run (or `total-recall code-quality test -- <paths>` for one spec)',
  pnpm: 'total-recall code-quality run (or `total-recall code-quality test -- <paths>` for one spec)',
  yarn: 'total-recall code-quality run (or `total-recall code-quality test -- <paths>` for one spec)',
  bun: 'total-recall code-quality run (or `total-recall code-quality test -- <paths>` for one spec)',
  deno: 'total-recall code-quality run (or `total-recall code-quality test -- <paths>` for one spec)',
  vitest: 'total-recall code-quality test -- <paths>',
  jest: 'total-recall code-quality test -- <paths>',
  mocha: 'total-recall code-quality test -- <paths>',
  tsc: 'total-recall code-quality run (the configured typecheck gate)',
  eslint: 'total-recall code-quality run (the configured lint gate)',
  prettier: 'total-recall code-quality run (the configured format/diff gate)',
  biome: 'total-recall code-quality run (the configured lint gate)',
  oxlint: 'total-recall code-quality run (the configured lint gate)',
  ruff: 'total-recall code-quality run (the configured lint gate)',
  flake8: 'total-recall code-quality run (the configured lint gate)',
  mypy: 'total-recall code-quality run (the configured typecheck gate)',
  tsx: 'total-recall code-quality run',
  'ts-node': 'total-recall code-quality run',
  ssh: 'total-recall mesh exec <node> "<cmd>"',
  scp: 'total-recall mesh exec <node> "<cmd>" or total-recall git handoff <branch>',
  gh: 'total-recall git <same args>',
  ps: 'total-recall agent list',
  kill: 'total-recall agent kill <id|pid>',
  pkill: 'total-recall agent kill <id|pid>',
  lsof: 'total-recall startup check',
  netstat: 'total-recall mesh status',
  systemctl: 'total-recall server ensure [--dry-run]',
  launchctl: 'total-recall server ensure [--dry-run]',
  service: 'total-recall daemon status',
  make: 'total-recall code-quality run',
  cargo: 'total-recall code-quality run',
  go: 'total-recall code-quality run',
  java: 'total-recall code-quality run',
  javac: 'total-recall code-quality run',
  gradle: 'total-recall code-quality run',
  mvn: 'total-recall code-quality run',
  python: 'total-recall composable-cli create (write a script and register it)',
  python3: 'total-recall composable-cli create (write a script and register it)',
  sh: 'total-recall composable-cli create (write a script and register it)',
  bash: 'total-recall composable-cli create (write a script and register it)',
  zsh: 'total-recall composable-cli create (write a script and register it)',
  docker: 'the owning service plugin command (see total-recall --help)',
  pm2: 'total-recall daemon status / total-recall server ensure',
};

/**
 * A command that runs inline code through an interpreter (`node -e`, `python3 -c`,
 * `deno eval`, `bun -e`). That code can read, search and write anything the agent can,
 * which is exactly what the plugins own, so the gate refuses it like `grep`/`sed`.
 */
function inlineInterpreters(text) {
  for (const { words } of shellCommands(text)) {
    const unwrapped = unwrap(words);
    if (!unwrapped.length) continue;
    const base = path.basename(unwrapped[0]).toLowerCase();
    const args = unwrapped.slice(1).map(a => String(a));
    const inlineFlag = args.some(a => /^(?:-e|-p|--eval|--print|-c|-)$/.test(a) || /^--input-type=/.test(a));
    if (/^(?:node|nodejs|deno|bun)$/.test(base) && inlineFlag) return base;
    if (/^python3?(?:\.\d+)?$/.test(base) && args.some(a => a === '-c' || a === '-')) return base;
  }
  return null;
}

function cliFirstDenial(command) {
  if (isPlainTotalRecall(command)) return null;
  const inline = inlineInterpreters(command);
  if (inline) {
    return deny(
      'cli-first',
      `TR-PREFLIGHT gate: inline interpreter code through \`${inline}\` is blocked by CLI-first policy. Use the owning plugin or Total Recall CLI instead: \`total-recall --help\`, \`total-recall openwiki\`, \`total-recall project-manager\`, or write the script and register it with \`total-recall composable-cli create\`. What satisfies this: run a plain Total Recall command, or write the script to a file and run it.`,
      'total-recall --help',
    );
  }
  const segments = runnableText(command).split(/(?:&&|\|\||[;|\n])+/);
  for (const rawSegment of segments) {
    const segment = rawSegment.trim().replace(/^(?:env\s+-C\s+\S+\s+)+/, '').replace(/^(?:[A-Za-z_]\w*=\S*\s+)+/, '');
    if (!segment) continue;
    const token = segment.split(/\s+/)[0];
    const base = path.basename(token);
    if (CLI_FIRST_BLOCKED.has(base)) {
      const replacement = CLI_FIRST_REPLACEMENT[base] || 'the owning Total Recall plugin command';
      return deny(
        'cli-first',
        `TR-PREFLIGHT gate: raw ad-hoc shell command \`${base}\` is blocked by CLI-first policy. Use \`${replacement}\`. Start at \`total-recall --help\` or \`total-recall <namespace> --help\`. If no owning command exists, add it to the owner instead of routing around the gate.`,
        'total-recall --help',
      );
    }
  }
  return null;
}

    // The rule "before any task, use Project Manager" is enforced before the first working tool:
    // until this session has run a Project Manager command for this repository, a writing or
    // running tool waits. Reads, the ack, and Project Manager commands themselves stay open.
    const pmRequired = deps.projectManagerRequired ? deps.projectManagerRequired({ tool, command: call.command, path: call.path }) : null;
    if (pmRequired) {
      return deny('project-manager:first', pmRequired.reason, pmRequired.fix);
    }

    if (tool === 'shell') {
      // The rule "when MetaHarness is paused, work directly" is enforced here, not only delivered:
      // a paused Metaharness refuses the dispatch anyway, and the refusal must stop the call
      // before the agent burns a dispatch attempt and then waits on a job it never runs.
      const paused = deps.metaharnessPaused ? deps.metaharnessPaused(call.command) : null;
      if (paused) {
        return deny('metaharness:paused', paused.reason, paused.fix);
      }
      const owner = findOwnedCommand(call.command, deps.ownedCommands ? deps.ownedCommands() : []);
      if (owner) {
        const result = steer(deps, {
          kind: 'owned',
          plugin: owner.plugin,
          name: `owned:${owner.plugin}`,
          reason: `TR-PREFLIGHT gate: the ${owner.plugin} plugin owns this. Run \`${owner.use}\` instead of the raw command.`,
          note: `Total Recall note: the ${owner.plugin} plugin owns this command. Its equivalent is \`${owner.use}\`.`,
          use: owner.use,
        });
        if (result?.decision === 'deny') return result;
        if (result) notes.push(result);
      }
      if (!notes.some((n) => n.name?.startsWith('owned:'))) {
        const cliFirst = cliFirstDenial(call.command);
        if (cliFirst) return cliFirst;
      }
      // Long owner runs (gates, tests) must not block the agent: steer a foreground run to the
      // background form. A harness that already runs this call in the background (payload flag)
      // is not told. A warning, not a deny: the run is legitimate.
      if (isLongForegroundRun(call)) {
        notes.push({ name: 'background', warning: 'Total Recall note: run long commands in the background so you keep working — add --background (`total-recall code-quality run|test --background`), or use your harness background flag, then continue; check the report/log later.' });
      }
    }
    if (!notes.length) return allow('receipt:fresh');
    const warned = notes.map((note) => note.name);
    return { decision: 'allow', rule: `warn:${warned.join(',')}`, warned, warning: notes.map((note) => note.warning).join(' ') };
  } catch (err) {
    return whenGateFails(call, err);
  }
}
