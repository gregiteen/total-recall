/**
 * Run a plugin's CLI handler in a separate Node process.
 *
 * The dashboard runner used to import() handlers into the brain server and
 * swap console.log process-wide to capture output: a plugin calling
 * process.exit() stopped the server, and concurrent runs interleaved output.
 */
import { asksForHelp, manifestHelp } from './plugin-help.mjs';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PACKAGE_ROOT, projectPluginsDir, resolvePluginFile } from './plugin-loader.mjs';
import { readPluginRecord, recordPluginsDir } from './plugin-store.mjs';
import { pluginExecutionEnabled } from './plugin-state.mjs';
import { activatePluginOnUse, setPluginActive } from './plugin-activation.mjs';
import { MANAGED_NODE_ENV, resolveManagedNodePath } from './stable-node.mjs';
import { MAX_PLUGIN_TIMEOUT_MS, MAX_PLUGIN_CLI_TIMEOUT_MS } from './plugin-contracts/manifest.mjs';

const CHILD = path.join(path.dirname(fileURLToPath(import.meta.url)), 'plugin-runner-child.mjs');
export const DEFAULT_TIMEOUT_MS = 30_000;
export const MAX_OUTPUT_BYTES = 256 * 1024;
// A terminal call (stdin inherited from the operator) is read by a person or an
// agent, not buffered by the server, so it gets the ceiling the host's other
// child processes use instead of the server's bound.
export const CLI_MAX_OUTPUT_BYTES = 16 * 1024 * 1024;
export const MAX_INPUT_BYTES = 64 * 1024;
export const MAX_REQUEST_BYTES = 1024 * 1024;

/** Both ends a person types into and reads from are a terminal. */
export function stdioIsTerminal() {
  return process.stdin.isTTY === true && process.stdout.isTTY === true;
}

/** A credential is one declared string on stdin, never a command-line value. */
export function validatePluginSecretInput(plugin, subcommand, input) {
  if (input === undefined) return;
  if (typeof input !== 'string' || !input.length || Buffer.byteLength(input, 'utf8') > MAX_INPUT_BYTES) {
    throw new Error('Secret input must be a non-empty string of at most 65536 bytes');
  }
  const command = plugin?.manifest?.cli?.subcommands?.find(item => item.name === subcommand);
  const secrets = command?.args?.filter(arg => arg.secret === true) || [];
  if (secrets.length !== 1 || secrets[0].type !== 'string' || secrets[0].flag !== undefined) {
    throw new Error('Secret input requires exactly one declared stdin string argument');
  }
}

/**
 * @param {object} plugin  A discovered plugin ({ id, dir, manifest }).
 * @param {{ subcommand?: string, args?: string[], cwd?: string, projectRoot?: string|null, timeoutMs?: number, tty?: boolean }} [options]
 *   `tty` overrides terminal detection (stdin and stdout are TTYs) for an interactive subcommand.
 * @returns {Promise<{ ok: boolean, exitCode: number|null, signal: string|null, timedOut: boolean, truncated: boolean, output: string, durationMs: number, interactive?: boolean }>}
 */
export function runPluginCommand(plugin, options = {}) {
  const { subcommand = '', args = [], cwd = process.cwd(), timeoutMs: requestedTimeoutMs, stdin = 'ignore', stdinText, stdinRequest, composable = false, secretsBrainDir } = options;
  const { projectRoot = cwd } = options;
  const help = manifestHelp(plugin, { subcommand, args });
  if (help !== null) return Promise.resolve({ ok: true, exitCode: 0, stdout: help, stderr: '', output: help, durationMs: 0, timedOut: false });
  const maxOutputBytes = options.maxOutputBytes ?? (stdin === 'inherit' ? CLI_MAX_OUTPUT_BYTES : MAX_OUTPUT_BYTES);
  if (!Number.isInteger(maxOutputBytes) || maxOutputBytes < 1 || maxOutputBytes > CLI_MAX_OUTPUT_BYTES) return Promise.reject(new Error(`Plugin output limit must be 1..${CLI_MAX_OUTPUT_BYTES} bytes`));
  if (stdinRequest !== undefined && stdinText !== undefined) return Promise.reject(new Error('Pass stdinText or stdinRequest, not both'));
  try { validatePluginSecretInput(plugin, subcommand, stdinText); }
  catch (err) { return Promise.reject(err); }
  // stdinText is a credential, so its output is discarded. stdinRequest is an ordinary request whose answer the caller needs.
  if (stdinRequest !== undefined && (typeof stdinRequest !== 'string' || !stdinRequest.length || Buffer.byteLength(stdinRequest, 'utf8') > MAX_REQUEST_BYTES)) {
    return Promise.reject(new Error(`A stdin request must be a non-empty string of at most ${MAX_REQUEST_BYTES} bytes`));
  }
  const stdinPayload = stdinText ?? stdinRequest;
  const subcommands = plugin?.manifest?.cli?.subcommands || [];
  const resolveOperation = () => {
    const tokens = [subcommand, ...args].filter(Boolean).map(String);
    if (!tokens.length) return undefined;
    if (!tokens[0].startsWith('-')) return tokens[0];
    // Match declared subcommand past leading flags such as `total-recall git -C <repo> push`.
    const declaredNames = new Set(subcommands.map(item => item.name));
    for (let i = 0; i < tokens.length; i += 1) {
      const tok = tokens[i];
      if (tok === '-C' || tok === '-c' || tok === '--git-dir' || tok === '--work-tree' || tok === '--namespace') {
        i += 1;
        continue;
      }
      if (tok.startsWith('-')) continue;
      if (declaredNames.has(tok)) return tok;
      return tok;
    }
    return tokens[0];
  };
  const operation = resolveOperation();
  const declaration = subcommands.find(item => item.name === operation);
  const helpRequested = asksForHelp(args, subcommand);
  // Reserved activation aliases apply only when the owner has not declared
  // an operation with that name. Help must never reach a state mutation.
  if (!declaration && (operation === 'on' || operation === 'off')) {
    if (helpRequested) {
      const text = `Usage: total-recall plugin ${operation} ${plugin.id}\nEnable or disable the plugin without invoking its handler.\n`;
      return Promise.resolve({ ok: true, exitCode: 0, stdout: text, stderr: '', output: text, durationMs: 0, timedOut: false });
    }
    return setPluginActive(plugin.id, operation === 'on', { projectRoot: projectRoot ?? cwd }).then(result => ({
      ok: result.compilation.ok && result.cleanup?.ok !== false, exitCode: result.compilation.ok && result.cleanup?.ok !== false ? 0 : 1,
      output: JSON.stringify(result), durationMs: 0, timedOut: false,
    }));
  }
  // A plugin that answers its own help skips manifest help above; its help call reads nothing and
  // runs no work, so it must not be refused as an inactive operation.
  const ownHelp = plugin?.manifest?.cli?.answers_help === true && helpRequested;
  // Held Metaharness must remain observable without activating its executor.
  // Match the exact command and permitted arguments, not a generic read effect.
  const heldInspection = plugin.id === 'meta-harness' && declaration &&
    subcommand === operation && stdinPayload === undefined &&
    ((operation === 'active-sessions' && args.every(arg => arg === '--json')) ||
     (operation === 'usage-queue' && args.every(arg => ['--json', '--summary'].includes(arg))));
  const passive = ['status', 'health', 'jobs', '--help', '-h', 'help'].includes(operation) || ownHelp || heldInspection;
  // Manifests declare this as `timeoutMs`; the runner only read `timeout_ms`, so every declared
  // timeout was ignored and each command fell back to DEFAULT_TIMEOUT_MS (30s). That killed work
  // that legitimately takes longer — `mesh nodes` and `tr-transcribe transcribe` (model load) both
  // died at 30s while their manifests asked for far more. Accept both spellings.
  if (!passive && !pluginExecutionEnabled(plugin, { projectRoot })) {
    if (options.activateOnUse && declaration && !args.includes('--help') && !args.includes('-h')) {
      return activatePluginOnUse(plugin.id, { projectRoot }).then(result => {
        if (result && !result.compilation.ok) throw new Error('Plugin was activated, but the repository instructions could not be refreshed.');
        return runPluginCommand(plugin, { ...options, activateOnUse: false });
      });
    }
    return Promise.reject(new Error(`Plugin ${plugin.id} is inactive; run total-recall plugin on ${plugin.id}`));
  }
  const declaredTimeout = declaration?.timeout_ms ?? declaration?.timeoutMs;
  const cliTimeout = stdin === 'inherit' && stdinPayload === undefined && !composable ? declaration?.cli_timeout_ms : undefined;
  const timeoutMs = requestedTimeoutMs ?? cliTimeout ?? declaredTimeout ?? DEFAULT_TIMEOUT_MS;
  const maxTimeout = cliTimeout === undefined ? MAX_PLUGIN_TIMEOUT_MS : MAX_PLUGIN_CLI_TIMEOUT_MS;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > maxTimeout) return Promise.reject(new Error(`Plugin timeout must be 1..${maxTimeout} ms`));
  const handlerRel = plugin?.manifest?.cli?.handler;
  if (!handlerRel) return Promise.reject(new Error(`Plugin ${plugin?.id} does not declare a CLI handler`));

  let handler;
  try { handler = resolvePluginFile(plugin.dir, handlerRel); }
  catch (err) { return Promise.reject(err); }

  const command = plugin.manifest.cli.command || plugin.id;
  const safeArgs = (Array.isArray(args) ? args : []).map(String);
  if (stdinPayload !== undefined && !safeArgs.includes('--stdin')) safeArgs.push('--stdin');
  const childArgv = [CHILD, handler, command, ...(subcommand ? [String(subcommand)] : []), ...safeArgs];
  const attach = declaration?.interactive === true && stdin === 'inherit' && stdinPayload === undefined &&
    !composable && (options.tty ?? stdioIsTerminal());
  let nodeBin;
  try { nodeBin = resolveManagedNodePath({ interactive: attach }); }
  catch (err) { return Promise.reject(err); }
  // Only an explicitly selected project owns repository state. The cwd fallback above preserves legacy activation.
  const statePluginsDir = options.projectRoot ? projectPluginsDir(projectRoot) : recordPluginsDir(plugin);
  const env = {
    ...process.env,
    TR_PACKAGE_ROOT: PACKAGE_ROOT,
    [MANAGED_NODE_ENV]: nodeBin,
    TOTAL_RECALL_BIN: path.join(PACKAGE_ROOT, 'bin', 'total-recall.mjs'),
    TR_PLUGIN_ID: plugin.id,
    TR_PLUGIN_DIR: plugin.dir,
    TR_PLUGIN_CONFIG: JSON.stringify(readPluginRecord(plugin)?.configuration || {}),
    ...(statePluginsDir ? { TR_PLUGIN_STATE_DIR: path.join(path.dirname(statePluginsDir), 'plugin-state', plugin.id) } : {}),
    ...(secretsBrainDir ? { TR_SECRETS_BRAIN: secretsBrainDir } : {}),
    TR_PLUGIN_COMMAND_MODE: composable ? 'composable' : 'cli',
    // The handler sizes its own deadlines to the timer that will actually stop it.
    TR_PLUGIN_TIMEOUT_MS: String(timeoutMs),
  };

  // An interactive subcommand (a remote shell, a sign-in) run by a person at a terminal is
  // attached to that terminal: no pipes, no output buffer, no timer. Every other caller (the
  // server, a script, a nested composable call, a stdin request) keeps the bounded path below.
  if (attach) return runAttached(childArgv, { cwd, env, nodeBin });

  return new Promise((resolve) => {
    const started = Date.now();
    const chunks = [];
    const stdoutChunks=[],stderrChunks=[];
    let bytes = 0;
    let truncated = false;
    let timedOut = false;
    let settled = false;
    let timeoutCleanup;

    const child = spawn(nodeBin, childArgv, {
      cwd,
      detached: cliTimeout === undefined && process.platform !== 'win32',
      env: { ...env, FORCE_COLOR: '0', NO_COLOR: '1' },
      stdio: [stdinPayload !== undefined ? 'pipe' : stdin === 'inherit' ? 'inherit' : 'ignore', 'pipe', 'pipe']
    });

    const stopCli = signal => { try { child.kill(signal); } catch { /* process exited */ } };
    const relayInterrupt = () => stopCli('SIGINT');
    const relayTermination = () => stopCli('SIGTERM');
    if (cliTimeout !== undefined) {
      process.on('SIGINT', relayInterrupt);
      process.on('SIGTERM', relayTermination);
    }

    const collect = (buf,stream) => {
      // Even a faulty owner that echoes stdin cannot return credential material.
      if (stdinText !== undefined) return;
      if (truncated) return;
      if (bytes + buf.length > maxOutputBytes) {
        const partial=buf.subarray(0, maxOutputBytes - bytes);chunks.push(partial);stream.push(partial);
        bytes = maxOutputBytes;
        truncated = true;
        return;
      }
      chunks.push(buf);
      stream.push(buf);
      bytes += buf.length;
    };
    child.stdout.on('data', buf=>collect(buf,stdoutChunks));
    child.stderr.on('data', buf=>collect(buf,stderrChunks));
    if (stdinPayload !== undefined) {
      // A handler may exit without reading; EPIPE must not crash the server.
      child.stdin.on('error', () => {});
      child.stdin.end(stdinPayload);
    }

    const timer = setTimeout(() => {
      timedOut = true;
      if (cliTimeout !== undefined) {
        stopCli('SIGTERM');
        timeoutCleanup = setTimeout(() => stopCli('SIGKILL'), 5_000);
      } else {
        try { if (process.platform !== 'win32') process.kill(-child.pid, 'SIGKILL'); else child.kill('SIGKILL'); } catch { /* process already exited */ }
      }
    }, timeoutMs);

    const finish = (exitCode, signal, spawnError) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(timeoutCleanup);
      if (cliTimeout !== undefined) {
        process.off('SIGINT', relayInterrupt);
        process.off('SIGTERM', relayTermination);
      }
      let output = Buffer.concat(chunks).toString('utf8');
      if (spawnError) output += `${output ? '\n' : ''}[runner] ${spawnError.message}`;
      if (truncated) output += `\n[runner] output truncated at ${maxOutputBytes} bytes`;
      if (timedOut) output += `\n[runner] killed after ${timeoutMs} ms`;
      let stderr=Buffer.concat(stderrChunks).toString('utf8');
      if(spawnError)stderr+=`\n[runner] ${spawnError.message}`;
      if(truncated)stderr+=`\n[runner] output truncated at ${maxOutputBytes} bytes`;
      if(timedOut)stderr+=`\n[runner] killed after ${timeoutMs} ms`;
      resolve({
        ok: !spawnError && !timedOut && exitCode === 0,
        exitCode,
        signal,
        timedOut,
        truncated,
        output,
        stdout:Buffer.concat(stdoutChunks).toString('utf8'),
        stderr,
        durationMs: Date.now() - started
      });
    };

    // spawn reports a missing binary / bad cwd as an 'error' event, not a throw.
    child.on('error', (err) => finish(null, null, err));
    child.on('close', (code, signal) => finish(code, signal));
  });
}

/**
 * Run a handler on this process's own terminal. The child is not detached: it stays in the
 * terminal's session and foreground process group, so it gets window resizes (SIGWINCH), Ctrl-C
 * and the other terminal signals itself. Like a shell waiting on a job, this process ignores
 * SIGINT and SIGQUIT until the child exits, then reports the child's exit code.
 */
function runAttached(childArgv, { cwd, env, nodeBin }) {
  return new Promise((resolve) => {
    const started = Date.now();
    const signals = process.platform === 'win32' ? ['SIGINT'] : ['SIGINT', 'SIGQUIT'];
    const ignore = () => {};
    for (const name of signals) process.on(name, ignore);
    let settled = false;
    const finish = (exitCode, signal, spawnError) => {
      if (settled) return;
      settled = true;
      for (const name of signals) process.removeListener(name, ignore);
      const message = spawnError ? `[runner] ${spawnError.message}` : '';
      resolve({
        ok: !spawnError && exitCode === 0, exitCode, signal, timedOut: false, truncated: false, interactive: true,
        output: message, stdout: '', stderr: message, durationMs: Date.now() - started,
      });
    };
    const child = spawn(nodeBin, childArgv, { cwd, env, stdio: 'inherit' });
    child.on('error', (err) => finish(null, null, err));
    child.on('close', (code, signal) => finish(code, signal));
  });
}
