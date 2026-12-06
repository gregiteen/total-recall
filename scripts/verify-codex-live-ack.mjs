import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { pilotHookCommands } from './install-codex-rule-delivery-pilot.mjs';

// Use a disposable Codex home and a local synthetic Responses endpoint for this probe.
export async function run(worktree = fileURLToPath(new URL('..', import.meta.url)), liveProject) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'tr-native-rule-delta-')));
  const home = path.join(root, 'home');
  const codexHome = path.join(root, 'codex');
  const project = liveProject ? await fs.realpath(liveProject) : path.join(root, 'fixture');
  const fixtureBin = path.join(root, 'bin');
  const core = path.join(worktree, 'bin', 'total-recall.mjs');
  const events = path.join(root, 'events');
  const evidence = [];
  const wire = [];
  const messages = [];
  const diagnostics = [];
  let child;
  let server;
  let phase;
  let id = 0;
  let attempt = 0;
  let probed = false;
  let triedEarly = false;
  let continueAfterProbe = false;

  try {
    await fs.mkdir(codexHome, { recursive: true });
    await fs.mkdir(home);
    if (!liveProject) await fs.mkdir(project);
    await fs.writeFile(events, '');
    await fs.mkdir(fixtureBin);
    await fs.writeFile(path.join(fixtureBin, 'total-recall'),
      '#!/bin/sh\necho "The pilot did not rewrite the acknowledgment" >&2\nexit 75\n', { mode: 0o700 });
    const environment = { HOME: home, CODEX_HOME: codexHome, PATH: fixtureBin + ':' + process.env.PATH,
      TR_ACK_PILOT_CORE: core, TR_ACK_PILOT_ROOT: project, TR_ACK_PILOT_EVENTS: events, TR_SECRETS_NO_KEYCHAIN: '1',
      TR_ENV_FILE: path.join(root, 'no-env') };
    const brain = path.join(project, '.agent', 'skills', 'total-recall');
    if (!liveProject) {
      await fs.mkdir(path.join(brain, 'memory-vault'), { recursive: true });
      await fs.writeFile(path.join(brain, 'SKILL.md'), '# Test fixture skill\n');
      const ssss = path.join(project, '.agent', 'skills', 'ssss');
      await fs.mkdir(ssss, { recursive: true });
      await fs.writeFile(path.join(ssss, 'SKILL.md'), '# Test fixture SSSS skill\n');
    }
    const tr = args => {
      const result = spawnSync(process.execPath, [core, ...args], { cwd: project, env: environment, encoding: 'utf8' });
      if (result.status !== 0) throw new Error('Fixture rule write: ' + result.stderr + result.stdout);
    };
    if (!liveProject) {
      tr(['remember', 'invariant', 'NATIVE_ACK_STABLE_ONE', '--project', '--slug', 'ack-pilot-stable', '--title', 'Native acknowledgment pilot']);
      tr(['remember', 'preference', 'NATIVE_ACK_EDIT_ONLY', '--project', '--slug', 'ack-pilot-z-edit',
        '--title', 'Edit-only fixture rule', '--tags', 'context:action:edit']);
    }
    const hookPath = path.join(root, 'fixture-hook.mjs');
    await fs.writeFile(hookPath, [
      "import fs from 'node:fs';",
      "import crypto from 'node:crypto';",
      "import {spawnSync} from 'node:child_process';",
      "const body = fs.readFileSync(0, 'utf8');",
      "const e = JSON.parse(body);",
      "const name = e.hook_event_name;",
      "const scope = ['--codex-pilot-root', process.env.TR_ACK_PILOT_ROOT];",
      "const argv = {SessionStart:['session-start','--harness','codex',...scope],PreToolUse:['gate','--harness','codex',...scope],PostToolUse:['codex-ack-post'],UserPromptSubmit:['remind','--harness','codex']}[name];",
      "const installed = process.env.TR_ACK_INSTALLED_HOOKS && JSON.parse(process.env.TR_ACK_INSTALLED_HOOKS)[name];",
      "const options = {input:body, encoding:'utf8',cwd:e.cwd, ...(installed && {env:{...process.env, PATH:process.env.TR_ACK_INSTALLED_PATH}})};",
      "const r = installed ? spawnSync('/bin/sh', ['-c', installed], options) : argv && spawnSync(process.execPath, [process.env.TR_ACK_PILOT_CORE, 'preflight', ...argv], options);",
      "let proof;",
      "if (installed && name === 'PostToolUse' && typeof e.tool_response === 'string') {",
      "  const {readNativeDelivery} = await import(new URL('../src/core/native-preflight-delivery.mjs', 'file://' + process.env.TR_ACK_PILOT_CORE));",
      "  const state = readNativeDelivery(e.session_id);",
      "  if (state?.pending) {",
      "    const match = /TR-ACK-BEGIN ([^\\n]+)\\n([\\s\\S]*?)\\nTR-ACK-END /.exec(e.tool_response);",
      "    const body = match?.[2] || '';",
      "    proof = {receivedBytes:Buffer.byteLength(body), expectedBytes:state.pending.bodyBytes, sameTool:e.tool_use_id === state.pending.toolUseId, sameToken:match?.[1] === state.pending.token, sameHash:crypto.createHash('sha256').update(body).digest('hex') === state.pending.bodyHash, hasTruncation:/truncat/i.test(e.tool_response), hasCR:body.includes('\\r'), hasEscape:body.includes('\\x1b')};",
      "  }",
      "}",
      "fs.appendFileSync(process.env.TR_ACK_PILOT_EVENTS, JSON.stringify({event:name, source:e.source, status:r?.status, command:e.tool_input?.command || e.tool_input?.cmd, toolId:e.tool_use_id, response:!installed && name==='PostToolUse' ? JSON.stringify(e.tool_response).slice(0,600) : undefined, confirmation:name==='PostToolUse' ? JSON.stringify(e.tool_response).includes('TR-ACK-END') : undefined, proof, reason:r?.status ? r.stderr : undefined}) + '\\n');",
      "if (r?.stdout) process.stdout.write(r.stdout);",
      "if (r?.stderr) process.stderr.write(r.stderr);",
      "process.exitCode = r?.status || 0;",
    ].join('\n'));
    const command = [process.execPath, hookPath].join(' ');
    const eventsUnderTest = ['UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'SessionStart'];
    let installedHooks = false;
    if (liveProject) {
      const settings = JSON.parse(await fs.readFile(path.join(os.homedir(), '.codex', 'hooks.json'), 'utf8'));
      const preview = pilotHookCommands(project, await fs.realpath('/opt/homebrew/bin/total-recall'));
      const fallback = { PreToolUse: preview.gate, PostToolUse: preview['codex-ack-post'], SessionStart: preview['session-start'] };
      const installed = Object.fromEntries(eventsUnderTest.map(event => {
        const matches = settings.hooks[event].flatMap(group => group.hooks).filter(hook =>
          event === 'UserPromptSubmit' ? hook.command === 'total-recall preflight remind --harness codex'
            : hook.command.includes('/scripts/codex-rule-delivery-hook.mjs'));
        assert(matches.length <= 1, event);
        return [event, matches[0]?.command || fallback[event]];
      }));
      installedHooks = settings.hooks.PreToolUse.some(group => group.hooks.some(hook => hook.command === preview.gate));
      environment.TR_ACK_INSTALLED_HOOKS = JSON.stringify(installed);
      environment.TR_ACK_INSTALLED_PATH = process.env.PATH;
      environment.AGENT_DIR = process.env.AGENT_DIR || path.join(os.homedir(), '.agent');
    }
    const hooks = Object.fromEntries(eventsUnderTest.map(event => [event, [{
      ...(event === 'PreToolUse' && { matcher: '*' }), ...(event === 'PostToolUse' && { matcher: 'Bash' }),
      hooks: [{ type: 'command', command, timeout: 60 }],
    }]]));
    const hookFile = path.join(codexHome, 'hooks.json');
    await fs.writeFile(hookFile, JSON.stringify({ hooks }));

    server = http.createServer(async (req, res) => {
      try {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const raw = Buffer.concat(chunks).toString();
        const body = raw ? JSON.parse(raw) : {};
        const parts = [body.instructions];
        const collect = item => {
          if (typeof item === 'string') parts.push(item);
          else if (Array.isArray(item)) item.forEach(collect);
          else if (item && typeof item === 'object') Object.values(item).forEach(collect);
        };
        collect(body.input);
        wire.push({ phase, method: req.method, text: parts.join('\n') });
        if (req.method === 'GET') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ object: 'list', data: [] }));
          return;
        }
        const tool = body.tools?.find(item => item.name === 'exec_command' || item.name === 'shell_command');
        const step = req.method === 'POST' && phase !== 'compaction' ? attempt++ : -1;
        const actions = !liveProject && ['added_action', 'changed_rules', 'new_context', 'removed_rule', 'after_removal',
          'compacted_after_ack'].includes(phase) ? 'read,edit' : 'read';
        const ack = 'total-recall tr-preflight --ack --task "Check ' + phase + '" --action ' + actions + ' --rules-only';
        const probe = 'touch ' + JSON.stringify(path.join(root, 'native-ack-gate-check.txt'));
        const latestTool = Array.isArray(body.input) ? body.input.filter(item => item.type === 'function_call_output').at(-1) : null;
        let cmd = null;
        if (step === 0 && phase !== 'compacted_before_ack') cmd = ack;
        else if (step > 0 && !probed && (continueAfterProbe || JSON.stringify(latestTool || '').includes('Continue reading with'))) {
          if (liveProject && !triedEarly) {
            cmd = 'touch ' + JSON.stringify(path.join(root, 'before-final-ack.txt'));
            triedEarly = true;
            continueAfterProbe = true;
          } else {
            cmd = 'total-recall tr-preflight --ack --continue';
            continueAfterProbe = false;
          }
        } else if (step >= 0 && !probed) {
          cmd = probe;
          probed = true;
        }
        if (cmd && !tool) throw new Error('No shell tool was exposed to the fixture');
        const args = tool?.name === 'shell_command' ? { command: cmd, workdir: project, login: false }
          : { cmd, workdir: project, login: false, yield_time_ms: 8000, max_output_tokens: phase === 'truncated_ack' ? 8 : 32000 };
        const message = cmd
          ? { id: 'fixture-message-' + wire.length, call_id: 'fixture-call-' + wire.length, type: 'function_call',
            status: 'completed', name: tool.name, arguments: JSON.stringify(args) }
          : { id: 'fixture-message-' + wire.length, type: 'message', role: 'assistant', status: 'completed',
            content: [{ type: 'output_text', text: 'Synthetic response', annotations: [] }] };
        const response = { id: 'fixture-response-' + wire.length, object: 'response', model: body.model, created_at: 1,
          status: 'completed', output: [message], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } };
        if (req.url.endsWith('/compact') || body.stream === false) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(response));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        for (const [type, extra] of [
          ['response.created', { response: { ...response, status: 'in_progress', output: [] } }],
          ['response.output_item.added', { output_index: 0, item: { ...message, status: 'in_progress', ...(cmd ? { arguments: '' } : { content: [] }) } }],
          ['response.output_item.done', { output_index: 0, item: message }],
          ['response.completed', { response }],
        ]) res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...extra }) + '\n\n');
        res.end();
      } catch (error) {
        res.writeHead(500);
        res.end(String(error));
      }
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    await fs.writeFile(path.join(codexHome, 'config.toml'), [
      'model = "gpt-5.4"', 'model_provider = "fixture"', 'approval_policy = "never"', 'sandbox_mode = "workspace-write"',
      'check_for_update_on_startup = false', '[sandbox_workspace_write]', 'writable_roots = [' + JSON.stringify(root) + ']',
      '[model_providers.fixture]', 'name = "Synthetic loopback fixture"',
      'base_url = "http://127.0.0.1:' + server.address().port + '/v1"', 'wire_api = "responses"',
      'request_max_retries = 0', 'stream_max_retries = 0', '[features]', 'apps = false', 'plugins = false',
      'hooks = true', 'shell_tool = true', '[shell_environment_policy]', 'inherit = "all"',
    ].join('\n'));
    child = spawn('codex', ['app-server'], { cwd: project,
      env: environment,
      stdio: ['pipe', 'pipe', 'pipe'] });
    child.stderr.on('data', chunk => diagnostics.push(String(chunk)));
    createInterface({ input: child.stdout }).on('line', line => {
      try { messages.push(JSON.parse(line)); } catch { diagnostics.push(line); }
    });
    const waitFor = async (filter, label, from = 0) => {
      const until = Date.now() + 12000;
      while (Date.now() < until && child.exitCode === null) {
        const found = messages.slice(from).find(filter);
        if (found) return found;
        await new Promise(resolve => setTimeout(resolve, 15));
      }
      throw new Error('Timed out: ' + label);
    };
    const rpc = async (method, params) => {
      const request = ++id;
      child.stdin.write(JSON.stringify({ id: request, method, params }) + '\n');
      const response = await waitFor(row => row.id === request, method);
      if (response.error) throw new Error(method + ': ' + response.error.message);
      return response.result;
    };
    await rpc('initialize', { clientInfo: { name: 'total-recall-rule-delta-pilot', version: '1' }, capabilities: { experimentalApi: true } });
    child.stdin.write(JSON.stringify({ method: 'initialized' }) + '\n');
    const discovered = (await rpc('hooks/list', { cwds: [project] })).data[0].hooks;
    assert.equal(discovered.length, eventsUnderTest.length);
    for (const hook of discovered) {
      assert.equal(hook.sourcePath, hookFile);
      assert.equal(hook.command, command);
    }
    await rpc('config/batchWrite', { reloadUserConfig: true, edits: discovered.map(hook => ({
      keyPath: 'hooks.state.' + JSON.stringify(hook.key) + '.trusted_hash', value: hook.currentHash, mergeStrategy: 'upsert',
    })) });
    assert((await rpc('hooks/list', { cwds: [project] })).data[0].hooks.every(hook => hook.trustStatus === 'trusted'));

    const begin = async () => (await rpc('thread/start', { cwd: project, approvalPolicy: 'never' })).thread.id;
    let session = await begin();
    const log = async () => (await fs.readFile(events, 'utf8')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
    const marker = /Total Recall acknowledgment \((full|reuse|append)\)/g;
    const turn = async (name, expectedMode, gateExit) => {
      phase = name;
      attempt = 0;
      probed = false;
      triedEarly = false;
      continueAfterProbe = false;
      const witness = path.join(root, 'native-ack-gate-check.txt');
      await fs.rm(witness, { force: true });
      const previousEvents = (await log()).length;
      const offset = messages.length;
      const started = await rpc('turn/start', { threadId: session, input: [{ type: 'text', text: 'Synthetic case ' + name }] });
      const finished = await waitFor(m => m.method === 'turn/completed' && m.params.turn.id === started.turn.id, name, offset);
      assert.equal(finished.params.turn.status, 'completed', JSON.stringify(finished.params.turn.error));
      const turnEvents = (await log()).slice(previousEvents);
      const probe = turnEvents.find(event => event.event === 'PreToolUse' && event.command?.includes('native-ack-gate-check'));
      assert.equal(probe?.status, gateExit, JSON.stringify(turnEvents));
      assert.equal(await fs.access(witness).then(() => true, () => false), gateExit === 0, 'Protected tool execution');
      const afterAck = wire.filter(entry => entry.phase === name && entry.method === 'POST').at(-1)?.text || '';
      if (expectedMode) {
        const found = [...afterAck.matchAll(marker)].at(-1)?.[1];
        assert.equal(found, expectedMode, JSON.stringify(turnEvents));
        const post = turnEvents.find(event => event.event === 'PostToolUse' && event.command?.includes('tr-preflight --ack'));
        assert.equal(post?.confirmation, true, JSON.stringify(turnEvents));
        if (liveProject) {
          const early = turnEvents.find(event => event.event === 'PreToolUse' && event.command?.includes('before-final-ack'));
          if (found === 'full') assert.equal(early?.status, 2, JSON.stringify(turnEvents));
          evidence.push({ case: name, mode: found, gateExit: probe.status,
            parts: turnEvents.filter(event => event.event === 'PostToolUse' && event.confirmation).length,
            ...(early && { earlyGateExit: early.status }) });
          return;
        }
        const activeRule = ['initial', 'same_rules', 'added_action'].includes(name) ? 'NATIVE_ACK_STABLE_ONE' : 'NATIVE_ACK_STABLE_TWO';
        const occurrences = afterAck.split('\n' + activeRule + '\n').length - 1;
        assert.equal(occurrences, 1, name);
        if (activeRule === 'NATIVE_ACK_STABLE_TWO') assert(!afterAck.includes('NATIVE_ACK_STABLE_ONE'));
        const editRuleCopies = afterAck.split('\nNATIVE_ACK_EDIT_ONLY\n').length - 1;
        assert.equal(editRuleCopies, ['added_action', 'new_context'].includes(name) ? 1 : 0, name);
        evidence.push({ case: name, mode: found, gateExit: probe.status, activeRuleCopies: occurrences, editRuleCopies });
      } else {
        if (['changed_rules', 'removed_rule'].includes(name)) assert(afterAck.includes('require a fresh Codex session'));
        if (name === 'truncated_ack') assert(!afterAck.includes('\nNATIVE_ACK_STABLE_ONE\n'));
        evidence.push({ case: name, gateExit: probe.status });
      }
    };
    if (!liveProject) {
      await turn('truncated_ack', null, 2);
      session = await begin();
    }
    await turn('initial', 'full', 0);
    await turn('same_rules', 'reuse', 0);
    if (!liveProject) {
      await turn('added_action', 'append', 0);
      tr(['edit', 'ack-pilot-stable', 'NATIVE_ACK_STABLE_TWO', '--project']);
      await turn('changed_rules', null, 2);
      session = await begin();
      await turn('new_context', 'full', 0);
      tr(['edit', 'ack-pilot-z-edit', '--status', 'archived', '--project']);
      await turn('removed_rule', null, 2);
      session = await begin();
      await turn('after_removal', 'full', 0);
    }
    phase = 'compaction';
    const offset = messages.length;
    await rpc('thread/compact/start', { threadId: session });
    await waitFor(m => m.method === 'turn/completed' && m.params.threadId === session && m.params.turn.status === 'completed', 'native compaction', offset);
    assert(messages.slice(offset).some(m => m.params?.item?.type === 'contextCompaction'));
    await turn('compacted_before_ack', null, 2);
    await turn('compacted_after_ack', 'full', 0);
    console.log(JSON.stringify({ transport: 'loopback', nativeCompaction: true, actualAck: true, installedHooks, cases: evidence }, null, 2));
  } catch (error) {
    console.error(JSON.stringify({ phase, error: error.message, evidence, events: await fs.readFile(events, 'utf8').catch(() => ''), stderr: diagnostics.join('').slice(-3500) }));
    throw error;
  } finally {
    if (child?.exitCode === null) {
      const exited = new Promise(resolve => child.once('exit', resolve));
      child.kill();
      await exited;
    }
    server?.closeAllConnections();
    if (server) await new Promise(resolve => server.close(resolve));
    await fs.rm(root, { recursive: true, force: true, maxRetries: 7, retryDelay: 100 });
  }
}
