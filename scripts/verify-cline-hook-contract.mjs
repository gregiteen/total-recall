import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const witness = 'CLINE_NATIVE_HOOK_WITNESS';

export async function run(pressure = false, overflow = false) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'tr-cline-hooks-'));
  const config = path.join(root, 'config');
  const data = path.join(root, 'data');
  const workspace = path.join(root, 'workspace');
  const hooks = path.join(workspace, '.clinerules', 'hooks');
  const trace = path.join(root, 'hook-events.jsonl');
  const env = { HOME: root, PATH: process.env.PATH, CLINE_SESSION_BACKEND_MODE: 'local',
    CLINE_SANDBOX: '1', CLINE_DISABLE_TELEMETRY: '1', DO_NOT_TRACK: '1' };
  const requests = [];
  const diagnostics = [];
  let child;
  const server = http.createServer(async (req, res) => {
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      if (req.method === 'GET') {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ object: 'list', data: [{ id: 'fixture', object: 'model' }] }));
        return;
      }
      const request = JSON.parse(Buffer.concat(chunks));
      const tools = (request.tools || []).map(tool => tool.function || tool);
      const shell = tools.find(tool => /^(run_commands|execute_command|terminal)$/.test(tool.name));
      requests.push({ path: req.url, messages: request.messages || request.input || [], tools });
      if (overflow && requests.length === 4) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: {
          message: "This model's maximum context length has been exceeded. Please reduce the length of the messages.",
          type: 'invalid_request_error', code: 'context_length_exceeded',
        } }));
        return;
      }
      const useShell = requests.length === 1 || (pressure && shell && requests.length < 7);
      if (useShell) assert(shell, 'Cline did not offer a terminal tool');
      const schema = shell?.parameters?.properties || {};
      let input;
      if (useShell) {
        const command = 'printf ' + witness + '_' + requests.length;
        if (schema.command) input = { command };
        else if (schema.commands?.items?.type === 'string') input = { commands: [command] };
        else if (schema.commands) input = { commands: [{ command }] };
        else throw new Error('Unknown Cline terminal arguments.');
        if (schema.description) input.description = 'Print the local test witness';
        if (schema.requires_approval) input.requires_approval = false;
      }
      const message = useShell ? { role: 'assistant', tool_calls: [{
        id: 'tool_fixture_' + requests.length, type: 'function', function: { name: shell.name, arguments: JSON.stringify(input) },
      }] } : { role: 'assistant', content: 'Local test complete.' };
      const stop = useShell ? 'tool_calls' : 'stop';
      const common = { id: 'chatcmpl-loopback', model: 'fixture', created: 1 };
      if (request.stream) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        if (useShell) message.tool_calls[0].index = 0;
        for (const [delta, finish_reason] of [[message, null], [{}, stop]]) {
          res.write('data: ' + JSON.stringify({ ...common, object: 'chat.completion.chunk',
            choices: [{ index: 0, delta, finish_reason }] }) + '\n\n');
        }
        if (pressure) res.write('data: ' + JSON.stringify({ ...common, object: 'chat.completion.chunk',
          choices: [], usage: { prompt_tokens: requests.length >= 4 ? 240000 : 100,
            completion_tokens: 10, total_tokens: requests.length >= 4 ? 240010 : 110 } }) + '\n\n');
        res.end('data: [DONE]\n\n');
      } else {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ ...common, object: 'chat.completion', choices: [{ index: 0, message, finish_reason: stop }],
          usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } }));
      }
    } catch (error) {
      diagnostics.push(error.message);
      res.writeHead(500).end();
    }
  });
  try {
    await Promise.all([config, data, hooks].map(dir => fs.mkdir(dir, { recursive: true })));
    for (const event of ['TaskStart', 'TaskResume', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'PreCompact']) {
      await fs.writeFile(path.join(hooks, event), [
        '#!/usr/bin/env node',
        'const fs = require("node:fs");',
        'const input = JSON.parse(fs.readFileSync(0, "utf8"));',
        'fs.appendFileSync(' + JSON.stringify(trace) + ', JSON.stringify(input) + "\\n");',
        'console.log("{}");',
      ].join('\n') + '\n', { mode: 0o700 });
    }
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const endpoint = 'http://127.0.0.1:' + server.address().port + '/v1';
    const auth = spawnSync('cline', ['auth', 'openai', '--apikey', 'local-fixture', '--modelid', 'fixture',
      '--baseurl', endpoint, '--config', config, '--data-dir', data, '--cwd', workspace],
    { env, cwd: workspace, encoding: 'utf8', timeout: 12_000 });
    assert.equal(auth.status, 0, auth.stderr + auth.stdout);
    const argv = ['--config', config, '--data-dir', data, '--cwd', workspace,
      '--provider', 'openai', '--model', 'fixture', '--timeout', '20', '--json',
      ...(pressure ? ['--compaction', 'basic'] : []), 'Verify native hooks with read-only terminal calls.'];
    child = spawn('cline', argv, { env, cwd: workspace, stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout.on('data', chunk => diagnostics.push(String(chunk)));
    child.stderr.on('data', chunk => diagnostics.push(String(chunk)));
    const [code] = await once(child, 'exit');
    assert.equal(code, 0);
    const events = (await fs.readFile(trace, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    const pre = events.find(event => event.hookName === 'tool_call');
    const post = events.find(event => event.hookName === 'tool_result');
    assert(pre?.tool_call?.id && post?.tool_result);
    assert(JSON.stringify(post).includes(witness));
    assert(requests.slice(1).some(request => request.messages.some(message => message.role === 'tool' &&
      JSON.stringify(message.content).includes(witness))));
    const compact = events.find(event => event.hookName === 'pre_compact');
    console.log(JSON.stringify({ harness: 'Cline CLI', provider: 'loopback', events: events.map(event => event.hookName),
      preToolKeys: Object.keys(pre.tool_call), postToolKeys: Object.keys(post.tool_result), modelReceivedResult: true,
      requests: requests.length, ...(pressure && { nativePreCompactObserved: Boolean(compact) }),
      ...(overflow && { overflowInjected: requests.length >= 4 }) }, null, 2));
  } catch (error) {
    console.error(diagnostics.join('').slice(-6500));
    console.error(JSON.stringify(requests.map(({ path, tools }) => ({ path, toolNames: tools.map(tool => tool.name) }))).slice(-2200));
    throw error;
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit');
      child.kill();
      await exited;
    }
    if (server.listening) await new Promise(resolve => server.close(resolve));
    await fs.rm(root, { recursive: true, force: true });
  }
}

