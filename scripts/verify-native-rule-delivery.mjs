import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { run as installPilot } from './install-native-rule-delivery-pilot.mjs';
import { readStoredNode } from '../src/core/rule-sort.mjs';
import { writeNodeValidatedAsync } from '../src/core/validated-write.mjs';
import { rewriteNativeAcknowledgment } from '../src/core/native-preflight-delivery.mjs';

const COMPACTION_SUMMARY = [
  'The operator exercised a disposable conversation against a local fixture provider.',
  'A protected tool wrote a witness file after the first verified acknowledgment. A second task reused the same rules.',
  'The fixture checked a revision change in a separate synthetic session, then opened a new conversation for the current exercise.',
  'The current goal is to verify the workspace gate after a context reset. Use the current acknowledgment for the next protected tool.',
  'All actions here use a disposable configuration and leave the local source checkout available for further testing.',
  'Resume the remaining test by checking the gate before and after acknowledging the current rule set.',
].join('\n\n');

function respond(res, id, model, command, tool, text = 'Synthetic continuation summary.') {
  const message = { id: 'msg_' + id, type: 'message', role: 'assistant', model,
    content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 300, output_tokens: 1 } };
  const block = command ? { type: 'tool_use', id: 'toolu_' + id, name: tool, input: {} } : { type: 'text', text: '' };
  const delta = command ? { type: 'input_json_delta', partial_json: JSON.stringify({
    command, ...(tool === 'run_terminal_command' && { description: 'Verify the local acknowledgment fixture' }),
  }) }
    : { type: 'text_delta', text };
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  const send = (type, rest = {}) => res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...rest }) + '\n\n');
  send('message_start', { message });
  send('content_block_start', { index: 0, content_block: block });
  send('content_block_delta', { index: 0, delta });
  send('content_block_stop', { index: 0 });
  send('message_delta', { delta: { stop_reason: command ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 12 } });
  send('message_stop');
  res.end();
}

/** Run native clients with disposable configuration and a loopback-only model endpoint. */
export async function run(harness, owner, pilot = false) {
  assert(['pi', 'claude', 'grok', 'openclaw'].includes(harness));
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'tr-native-ack-')));
  const home = path.join(root, 'home');
  const project = path.join(root, 'project');
  const shims = path.join(root, 'bin');
  const piDir = path.join(home, '.pi', 'agent');
  const claudeDir = path.join(home, '.claude');
  const core = fileURLToPath(new URL('../bin/total-recall.mjs', import.meta.url));
  const brain = path.join(project, '.agent', 'skills');
  const vault = path.join(brain, 'total-recall', 'memory-vault');
  const plugins = path.join(home, '.agent', 'skills', 'total-recall', 'plugins');
  const env = { HOME: home, USER: os.userInfo().username, PATH: shims + ':' + process.env.PATH,
    CLAUDE_CONFIG_DIR: claudeDir, PI_CODING_AGENT_DIR: piDir,
    DISABLE_TELEMETRY: '1', DISABLE_NONESSENTIAL_TRAFFIC: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    TR_SECRETS_NO_KEYCHAIN: '1', TR_ENV_FILE: path.join(root, 'no-env') };
  const requests = [];
  const evidence = [];
  const messages = [];
  const diagnostics = [];
  let phase = '';
  let step = 0;
  let completedProbe = false;
  let child;
  let gateway;
  let server;
  let sequence = 0;
  const tr = (...args) => {
    const r = spawnSync(process.execPath, [core, ...args], { cwd: project, env, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr + r.stdout);
    return r.stdout;
  };
  try {
    await Promise.all([plugins, shims, path.join(brain, 'ssss'),
      path.join(brain, 'total-recall', 'memory-vault')].map(dir => fs.mkdir(dir, { recursive: true })));
    await fs.symlink(owner, path.join(plugins, 'meta-harness'));
    await fs.writeFile(path.join(brain, 'total-recall', 'SKILL.md'), '# Fixture Total Recall\n');
    await fs.writeFile(path.join(brain, 'ssss', 'SKILL.md'), '# Fixture SSSS\n');
    const trace = path.join(root, 'hook-events');
    const traceRunner = path.join(root, 'trace.mjs');
    if (harness === 'grok') await fs.writeFile(traceRunner, [
      "import fs from 'node:fs';",
      "import os from 'node:os';",
      "import path from 'node:path';",
      "import {spawnSync} from 'node:child_process';",
      "const args=process.argv.slice(2);",
      "const hook=args[0]==='preflight' && ['gate','session-start','remind','native-ack-post'].includes(args[1]);",
      "const input=hook ? fs.readFileSync(0,'utf8') : undefined;",
      "if (hook) {",
      "  const e=JSON.parse(input);",
      "  fs.appendFileSync(" + JSON.stringify(trace) + ",JSON.stringify({keys:Object.keys(e), event:e.hookEventName, source:e.source, sessionId:e.sessionId, toolUseId:e.toolUseId, cwd:e.cwd, resultType:e.toolResult?.type, resultKeys:e.toolResult&&Object.keys(e.toolResult)})+'\\n');",
      "}",
      "const r=spawnSync(process.execPath,[" + JSON.stringify(core) + ",...args],{input,stdio:[hook?'pipe':'inherit','inherit','inherit']});",
      "const dir=path.join(os.homedir(),'.agent','tr-preflight');",
      "const files=fs.existsSync(dir) ? fs.readdirSync(dir).filter(f=>f.includes('delivery')||f.includes('caller')) : [];",
      "fs.appendFileSync(" + JSON.stringify(trace) + ",JSON.stringify({args,home:os.homedir(),cwd:process.cwd(),status:r.status,files})+'\\n');",
      "process.exitCode=r.status ?? 2;",
    ].join('\n'));
    await fs.writeFile(path.join(shims, 'total-recall'), '#!/bin/sh\nexec ' + JSON.stringify(process.execPath)
      + ' ' + JSON.stringify(harness === 'grok' ? traceRunner : core) + ' "$@"\n', { mode: 0o700 });
    tr('remember', 'invariant', 'NATIVE_RULE_REV_ONE', '--slug', 'ack-stable', '--title', 'Fixture directive', '--project');
    if (pilot) {
      // The fixture owns these inert rules. Use the canonical writer without the
      // operator-facing contradiction review, which would require a reasoning job.
      const initial = readStoredNode('ack-stable', vault);
      assert(initial);
      for (let index = 1; index <= 24; index++) {
        const body = 'Fixture directive ' + index + '. ' + 'Synthetic rule transport witness. '.repeat(19);
        const result = await writeNodeValidatedAsync({ ...initial, body, slug: 'ack-multipart-' + index,
          title: 'Multipart fixture ' + index }, vault);
        assert.equal(result.success, true, JSON.stringify(result.validation));
      }
    }
    if (harness !== 'openclaw') tr('preflight', 'install', '--harness', harness, ...(pilot ? [] : ['--native-delivery']));
    if (pilot && harness !== 'openclaw') await installPilot('apply', harness, project, owner, '/opt/homebrew/bin/total-recall', home);
    const witness = path.join(project, 'gate-check.txt');
    server = http.createServer(async (req, res) => {
      try {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        if (req.url.includes('count_tokens')) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end('{"input_tokens":300}');
          return;
        }
        if (req.method === 'GET' && req.url.includes('/models')) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ object: 'list', data: [{ id: 'fixture', object: 'model', owned_by: 'loopback' }] }));
          return;
        }
        if (req.method === 'POST' && req.url.includes('/responses')) {
          const body = JSON.parse(Buffer.concat(chunks));
          const id = 'resp_fixture_' + (++sequence);
          const summary = phase === 'compact' ? COMPACTION_SUMMARY : 'Synthetic continuation summary.';
          const message = { id: id + '_message', type: 'message', role: 'assistant', status: 'completed',
            content: [{ type: 'output_text', text: summary, annotations: [] }] };
          const result = { id, object: 'response', created_at: 1, status: 'completed', model: body.model, output: [message],
            usage: { input_tokens: 300, output_tokens: 12, total_tokens: 312 } };
          requests.push({ phase, wire: [], transport: 'responses' });
          if (!body.stream) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(result));
            return;
          }
          res.writeHead(200, { 'Content-Type': 'text/event-stream' });
          for (const [type, fields] of [
            ['response.created', { response: { ...result, status: 'in_progress', output: [] } }],
            ['response.output_item.added', { output_index: 0, item: { ...message, status: 'in_progress', content: [] } }],
            ['response.output_item.done', { output_index: 0, item: message }],
            ['response.completed', { response: result }],
          ]) res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...fields }) + '\n\n');
          res.end();
          return;
        }
        if (req.method !== 'POST' || !req.url.includes('/messages')) {
          res.writeHead(404);
          res.end();
          return;
        }
        const body = JSON.parse(Buffer.concat(chunks));
        const tool = body.tools?.find(item => ['bash', 'run_terminal_command', 'exec'].includes(item.name?.toLowerCase()))?.name;
        const wire = body.messages.flatMap(message => Array.isArray(message.content)
          ? message.content.flatMap(block => block.type === 'tool_result'
            ? [typeof block.content === 'string' ? block.content : block.content.map(item => item.text).join('\n')] : [])
          : typeof message.content === 'string' ? [message.content] : []);
        let command;
        if (tool && phase !== 'compact') {
          const index = step++;
          if (phase !== 'before_reack' && index === 0) {
            command = 'total-recall tr-preflight --ack --task "Fixture ' + phase + '" --action read --rules-only';
          } else if (!completedProbe && wire.at(-1)?.includes('Continue reading with `total-recall tr-preflight --ack --continue`')) {
            command = 'total-recall tr-preflight --ack --continue';
          } else if (!completedProbe) {
            command = 'touch gate-check.txt';
            completedProbe = true;
          }
        }
        requests.push({ phase, tool, wire, command });
        respond(res, requests.length, body.model, command, tool, phase === 'compact' ? COMPACTION_SUMMARY : undefined);
      } catch (error) {
        diagnostics.push(String(error));
        res.writeHead(500);
        res.end();
      }
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const endpoint = 'http://127.0.0.1:' + server.address().port;
    if (harness === 'pi') {
      await fs.writeFile(path.join(piDir, 'models.json'), JSON.stringify({ providers: {
        fixture: { baseUrl: endpoint, api: 'anthropic-messages', apiKey: 'synthetic-loopback',
          models: [{ id: 'fixture', name: 'Loopback', contextWindow: 24000, maxTokens: 2048 }] },
      } }));
      await fs.writeFile(path.join(piDir, 'settings.json'), JSON.stringify({ compaction: { enabled: false, keepRecentTokens: 120, reserveTokens: 2048 } }));
    } else if (harness === 'claude') {
      env.ANTHROPIC_BASE_URL = endpoint;
      env.ANTHROPIC_API_KEY = 'synthetic-loopback';
    } else if (harness === 'grok') {
      const grokHome = path.join(home, '.grok');
      Object.assign(env, { GROK_HOME: grokHome, XAI_API_KEY: 'synthetic-loopback',
        GROK_MODELS_BASE_URL: endpoint + '/v1', GROK_CLI_CHAT_PROXY_BASE_URL: endpoint + '/v1',
        GROK_XAI_API_BASE_URL: endpoint + '/v1', GROK_MANAGED_CONFIG_URL: endpoint + '/managed',
        GROK_DISABLE_AUTOUPDATER: '1' });
      await fs.writeFile(path.join(grokHome, 'config.toml'), [
        '[models]', 'default = "fixture"', '[model.fixture]', 'model = "fixture"', 'api_backend = "messages"',
        'base_url = ' + JSON.stringify(endpoint), 'env_key = "XAI_API_KEY"',
      ].join('\n'));
    }
    let openclawPort;
    if (harness === 'openclaw') {
      const probe = net.createServer();
      await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve));
      openclawPort = probe.address().port;
      await new Promise(resolve => probe.close(resolve));
      env.OPENCLAW_STATE_DIR = path.join(home, '.openclaw');
      env.OPENCLAW_CONFIG_PATH = path.join(env.OPENCLAW_STATE_DIR, 'openclaw.json');
      await fs.mkdir(env.OPENCLAW_STATE_DIR, { recursive: true });
      await fs.writeFile(env.OPENCLAW_CONFIG_PATH, JSON.stringify({
        gateway: { port: openclawPort, mode: 'local', bind: 'loopback', auth: { mode: 'token', token: 'synthetic-gateway-token' } },
        discovery: { mdns: { mode: 'off' } }, update: { checkOnStart: false }, cron: { enabled: false },
        agents: { defaults: { workspace: project, model: { primary: 'fixture/fixture' }, skipBootstrap: true } },
        models: { mode: 'replace', providers: { fixture: {
          baseUrl: endpoint, apiKey: 'synthetic-loopback', api: 'anthropic-messages',
          models: [{ id: 'fixture', name: 'Loopback', reasoning: false, input: ['text'],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 24000, maxTokens: 2048 }],
        } } },
        tools: { allow: ['exec'], exec: { host: 'gateway', mode: 'allowlist', pathPrepend: [shims] } },
      }));
      await fs.writeFile(path.join(env.OPENCLAW_STATE_DIR, 'exec-approvals.json'), JSON.stringify({
        version: 1, defaults: { security: 'allowlist', ask: 'off' },
        agents: { main: { security: 'allowlist', ask: 'off', allowlist: [
          { pattern: path.join(shims, 'total-recall') }, { pattern: '/usr/bin/touch' },
          ...(pilot ? [{ pattern: process.execPath }] : []),
        ] } },
      }));
      if (pilot) {
        const { openclawAdapter } = await import(pathToFileURL(path.join(owner, 'src', 'gate-adapters', 'openclaw.mjs')).href);
        const installed = openclawAdapter.install({ home, env, nativeDelivery: true, nativePilot: { scope: project, cli: core } });
        assert(!installed.unsupported, installed.unsupported);
      } else tr('preflight', 'install', '--harness', 'openclaw', '--native-delivery');
      gateway = spawn('openclaw', ['gateway', 'run', '--port', String(openclawPort)], { cwd: project, env, stdio: ['ignore', 'pipe', 'pipe'] });
      gateway.stdout.on('data', data => diagnostics.push(String(data)));
      gateway.stderr.on('data', data => diagnostics.push(String(data)));
      await new Promise((resolve, reject) => {
        const until = Date.now() + 20000;
        function connect() {
          if (Date.now() > until || gateway.exitCode !== null) return reject(new Error('Fixture gateway did not open its loopback port'));
          const socket = net.createConnection(openclawPort, '127.0.0.1');
          socket.once('connect', () => { socket.end(); resolve(); });
          socket.once('error', () => setTimeout(connect, 60));
        }
        connect();
      });
      const readyBy = Date.now() + 15000;
      while (!diagnostics.join('').includes('[gateway] ready')) {
        if (Date.now() > readyBy || gateway.exitCode !== null) throw new Error('Fixture gateway did not finish startup');
        await new Promise(resolve => setTimeout(resolve, 50));
      }
    }
    const args = harness === 'pi' ? ['--mode', 'rpc', '--no-session', '--model', 'fixture/fixture', '--tools', 'bash',
      '--no-mcp', '--no-skills', '--no-themes', '--no-context-files', '--no-prompt-templates']
      : harness === 'grok' ? ['--allow', 'Bash(total-recall *)', '--allow', 'Bash(node ' + core + ' *)', '--allow', 'Bash(touch gate-check.txt)',
        'agent', '--no-leader', '--model', 'fixture', 'stdio']
      : ['--print', '--verbose', '--input-format', 'stream-json', '--output-format', 'stream-json', '--setting-sources', 'user',
        '--model', 'claude-sonnet-4-6', '--tools', 'Bash', '--allowedTools', 'Bash(total-recall *)', 'Bash(touch gate-check.txt)',
        ...(pilot ? ['Bash(node ' + core + ' *)'] : [])];
    function launch() {
      child = spawn(harness, args, { cwd: project, env, stdio: ['pipe', 'pipe', 'pipe'] });
      child.on('error', error => diagnostics.push(error.message));
      child.stdin.on('error', error => diagnostics.push(error.message));
      child.stderr.on('data', chunk => diagnostics.push(String(chunk)));
      createInterface({ input: child.stdout }).on('line', line => {
        try {
          const row = JSON.parse(line);
          messages.push(row);
          if (harness === 'grok' && row.method === 'session/request_permission') {
            const command = row.params.toolCall?.rawInput?.command;
            const allowed = typeof command === 'string' && requests.some(request => request.phase === phase &&
              (request.command === command || rewriteNativeAcknowledgment(request.command) === command));
            const choice = allowed && row.params.options.find(option => option.kind === 'allow_once');
            write({ jsonrpc: '2.0', id: row.id, result: {
              outcome: choice ? { outcome: 'selected', optionId: choice.optionId } : { outcome: 'cancelled' },
            } });
          }
        } catch { diagnostics.push(line); }
      });
    }
    async function stop() {
      if (child.exitCode !== null || child.signalCode !== null || !child.pid) return;
      const exited = new Promise(resolve => child.once('exit', resolve));
      child.stdin.end();
      child.kill();
      await exited;
    }
    async function waitFor(matches, desc, from) {
      const deadline = Date.now() + 20000;
      do {
        const result = messages.slice(from).find(matches);
        if (result) return result;
        if (child.exitCode !== null || child.signalCode !== null) break;
        await new Promise(resolve => setTimeout(resolve, 20));
      } while (Date.now() < deadline);
      throw new Error('Missing ' + desc);
    }
    function write(row) {
      child.stdin.write(JSON.stringify(row) + '\n');
    }
    async function rpc(command, params = {}) {
      const offset = messages.length;
      const id = String(++sequence);
      write(harness === 'grok' ? { jsonrpc: '2.0', id, method: command, params } : { id, type: command, ...params });
      const result = await waitFor(row => row.id === id && (row.type === 'response' || row.result || row.error), command, offset);
      if (harness === 'grok') {
        assert(!result.error, JSON.stringify(result.error));
        return result.result;
      }
      assert.equal(result.success, true, JSON.stringify(result));
      return result.data;
    }
    let grokSession;
    let openclawSession = 'agent:main:pilot-fixture';
    async function runOpenClaw(...args) {
      return new Promise((resolve, reject) => {
        const task = spawn('openclaw', args, { cwd: project, env, stdio: ['ignore', 'pipe', 'pipe'] });
        let output = '';
        task.stdout.on('data', data => { output += String(data); });
        task.stderr.on('data', data => diagnostics.push(String(data)));
        task.on('error', reject);
        const timeout = setTimeout(() => task.kill(), 40000);
        task.on('close', code => {
          clearTimeout(timeout);
          if (code !== 0) reject(new Error('OpenClaw CLI exited ' + code + ': ' + output.slice(-1200)));
          else {
            try { resolve(JSON.parse(output)); } catch (error) { reject(error); }
          }
        });
      });
    }
    const newGrokSession = async () => (await rpc('session/new', { cwd: project, mcpServers: [] })).sessionId;
    async function turn(name, expected, allow, revision) {
      phase = name;
      step = 0;
      completedProbe = false;
      await fs.rm(witness, { force: true });
      const offset = messages.length;
      const prompt = name + ' ' + 'Synthetic exercise context. '.repeat(90);
      if (harness === 'pi') {
        await rpc('prompt', { message: prompt });
        await waitFor(row => row.type === 'agent_end', name, offset);
      } else if (harness === 'grok') {
        await rpc('session/prompt', { sessionId: grokSession, prompt: [{ type: 'text', text: prompt }] });
      } else if (harness === 'openclaw') {
        await runOpenClaw('agent', '--session-key', openclawSession, '--message', prompt, '--json');
      } else {
        write({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: prompt }] }, parent_tool_use_id: null });
        const result = await waitFor(row => row.type === 'result', name, offset);
        assert.equal(result.is_error, false, JSON.stringify(result));
      }
      const wire = requests.filter(row => row.phase === name && row.tool).at(-1)?.wire.join('\n') || '';
      assert(requests.some(row => row.phase === name && row.command === 'touch gate-check.txt'), name + ': missing probe');
      assert.equal(await fs.access(witness).then(() => true, () => false), allow, name + ': protected tool');
      if (expected) {
        const modes = [...wire.matchAll(/Total Recall acknowledgment \((full|reuse|append)\)/g)];
        assert.equal(modes.at(-1)?.[1], expected, name + ': acknowledgment mode');
        assert.equal(wire.split('\n' + revision + '\n').length - 1, 1, name + ': rule count');
        if (revision === 'NATIVE_RULE_REV_TWO') assert(!wire.includes('NATIVE_RULE_REV_ONE'));
        if (pilot && expected === 'full') {
          assert(requests.some(row => row.phase === name && row.command?.endsWith('--ack --continue')), name + ': no multipart continuation');
        }
      }
      evidence.push({ name, mode: expected, protectedToolRan: allow });
    }
    if (harness !== 'openclaw') launch();
    if (harness === 'grok') {
      await rpc('initialize', { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'Total Recall loopback fixture', version: '1' } });
      grokSession = await newGrokSession();
    }
    await turn('initial', 'full', true, 'NATIVE_RULE_REV_ONE');
    await turn('unchanged', 'reuse', true, 'NATIVE_RULE_REV_ONE');
    if (pilot) {
      const current = readStoredNode('ack-stable', vault);
      const result = await writeNodeValidatedAsync({ ...current, body: 'NATIVE_RULE_REV_TWO' }, vault);
      assert.equal(result.success, true, JSON.stringify(result.validation));
    } else tr('edit', 'ack-stable', 'NATIVE_RULE_REV_TWO', '--project');
    await turn('edited_rule', null, false);
    if (harness === 'pi') await rpc('new_session');
    else if (harness === 'grok') grokSession = await newGrokSession();
    else if (harness === 'openclaw') openclawSession = 'agent:main:pilot-current';
    else {
      await stop();
      launch();
    }
    await turn('fresh', 'full', true, 'NATIVE_RULE_REV_TWO');
    if (harness === 'pi') {
      await turn('before_compact_1', 'reuse', true, 'NATIVE_RULE_REV_TWO');
      await turn('before_compact_2', 'reuse', true, 'NATIVE_RULE_REV_TWO');
    }
    phase = 'compact';
    if (harness === 'pi') {
      await rpc('compact');
    } else if (harness === 'grok') {
      await rpc('_x.ai/compact_conversation', { sessionId: grokSession });
      assert(requests.some(request => request.phase === 'compact'), 'No native compaction request');
      if (!pilot) assert((await fs.readFile(trace, 'utf8')).split('\n').some(line => line.includes('"event":"post_compact"')),
        'Native PostCompact did not reach the gate');
    } else if (harness === 'openclaw') {
      const result = await runOpenClaw('sessions', 'compact', openclawSession, '--json');
      assert.equal(result.compacted, true, JSON.stringify(result));
    } else {
      const offset = messages.length;
      write({ type: 'user', message: { role: 'user', content: '/compact' }, parent_tool_use_id: null });
      await waitFor(row => row.type === 'system' && row.subtype === 'compact_boundary', 'native compaction boundary', offset);
      await waitFor(row => row.type === 'result', 'compact result', offset);
    }
    await turn('before_reack', null, false);
    await turn('after_reack', 'full', true, 'NATIVE_RULE_REV_TWO');
    console.log(JSON.stringify({ harness, provider: 'loopback', nativeCompaction: true, scopedPilot: pilot, evidence }, null, 2));
    if (child) await stop();
  } catch (error) {
    console.error(JSON.stringify({ harness, phase, evidence, requestCount: requests.length,
      lastToolResults: requests.at(-1)?.wire.slice(-2).map(value => value.slice(0, 420)),
      nativeToolEvents: messages.filter(row => row.method?.includes('permission') ||
        row.params?.update?.sessionUpdate?.includes('tool_call')).slice(-8).map(row => JSON.stringify(row).slice(0, 650)),
      hookEvents: await fs.readFile(path.join(root, 'hook-events'), 'utf8').catch(() => ''),
      results: JSON.stringify(messages.slice(-3)).slice(-4000), diagnostics: diagnostics.join('').slice(-5000), error: error.message }));
    throw error;
  } finally {
    for (const process of [child, gateway]) {
      if (!process?.pid || process.exitCode !== null || process.signalCode !== null) continue;
      const exited = new Promise(resolve => process.once('exit', resolve));
      process.kill();
      await exited;
    }
    server?.closeAllConnections();
    if (server) await new Promise(resolve => server.close(resolve));
    await fs.rm(root, { recursive: true, force: true, maxRetries: 5 });
  }
}
