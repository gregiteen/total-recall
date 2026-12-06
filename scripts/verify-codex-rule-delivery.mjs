import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import assert from 'node:assert/strict';
import { fileURLToPath, pathToFileURL } from 'node:url';

// Use a disposable Codex home and a local synthetic Responses endpoint for this probe.
export async function run(worktree = fileURLToPath(new URL('..', import.meta.url))) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'tr-native-rule-delta-')));
  const home = path.join(root, 'home');
  const codexHome = path.join(home, '.codex');
  const project = path.join(root, 'fixture');
  const payload = path.join(root, 'payload');
  const events = path.join(root, 'events');
  const evidence = [];
  const wire = [];
  const messages = [];
  const diagnostics = [];
  let child;
  let server;
  let phase;
  let id = 0;

  try {
    await fs.mkdir(codexHome, { recursive: true });
    await fs.mkdir(project);
    await fs.writeFile(events, '');
    const hookPath = path.join(root, 'fixture-hook.mjs');
    await fs.writeFile(hookPath, [
      "import fs from 'node:fs';",
      "const e = JSON.parse(fs.readFileSync(0, 'utf8'));",
      "if (e.hook_event_name === 'UserPromptSubmit') {",
      "  const text = fs.readFileSync(process.env.TR_DELTA_PILOT_PAYLOAD, 'utf8');",
      "  if (text) console.log(JSON.stringify({hookSpecificOutput:{hookEventName:e.hook_event_name, additionalContext:text}}));",
      "}",
      "fs.appendFileSync(process.env.TR_DELTA_PILOT_EVENTS, JSON.stringify({ event:e.hook_event_name, source:e.source ?? null, trigger:e.trigger ?? null }) + '\\n');",
    ].join('\n'));
    const command = [process.execPath, hookPath].join(' ');
    const eventsUnderTest = ['UserPromptSubmit', 'PreCompact', 'PostCompact', 'SessionStart'];
    const hooks = Object.fromEntries(eventsUnderTest.map(event => [event, [{ hooks: [{ type: 'command', command, timeout: 5 }] }]]));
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
        const message = { id: 'fixture-message-' + wire.length, type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'Synthetic response', annotations: [] }] };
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
          ['response.output_item.added', { output_index: 0, item: { ...message, status: 'in_progress', content: [] } }],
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
      'model = "gpt-5.4"', 'model_provider = "fixture"', 'approval_policy = "never"', 'sandbox_mode = "read-only"',
      'check_for_update_on_startup = false', '[model_providers.fixture]', 'name = "Synthetic loopback fixture"',
      'base_url = "http://127.0.0.1:' + server.address().port + '/v1"', 'wire_api = "responses"',
      'request_max_retries = 0', 'stream_max_retries = 0', '[features]', 'apps = false', 'plugins = false',
      'hooks = true', 'shell_tool = false',
    ].join('\n'));
    child = spawn('codex', ['app-server'], { cwd: project,
      env: { HOME: home, CODEX_HOME: codexHome, PATH: process.env.PATH, TR_DELTA_PILOT_PAYLOAD: payload, TR_DELTA_PILOT_EVENTS: events },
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

    const { compileContext, planInstructionDelivery } = await import(pathToFileURL(path.join(worktree, 'src/core/context-compiler.mjs')));
    const begin = async () => (await rpc('thread/start', { cwd: project, approvalPolicy: 'never', sandbox: 'read-only' })).thread.id;
    let session = await begin();
    let generation = 0;
    let retained;
    const original = { slug: 'stable', category: 'invariants', status: 'active', body: 'PILOT_STABLE_ONE' };
    const revised = { ...original, body: 'PILOT_STABLE_TWO' };
    const edit = { ...original, slug: 'z-edit', body: 'PILOT_EDIT_ONLY', tags: ['context:action:edit'] };
    const knownLabels = [original.body, revised.body, edit.body];
    const move = async (name, nodes, actions, mode, present) => {
      phase = name;
      const result = await compileContext({ nodes, actions, projectRoot: project, includeKnowledge: false, includeInstructionDelivery: true });
      let plan = planInstructionDelivery(result.instructionDelivery, { session, generation: String(generation), retained });
      assert.equal(plan.mode, mode);
      if (plan.mode === 'replace') {
        session = await begin();
        plan = planInstructionDelivery(result.instructionDelivery, { session, generation: String(++generation) });
        assert.equal(plan.mode, 'full');
      }
      await fs.writeFile(payload, plan.text);
      const offset = messages.length;
      const started = await rpc('turn/start', { threadId: session, input: [{ type: 'text', text: 'Synthetic case ' + name }] });
      const finished = await waitFor(m => m.method === 'turn/completed' && m.params.turn.id === started.turn.id, name, offset);
      assert.equal(finished.params.turn.status, 'completed');
      const request = wire.findLast(entry => entry.phase === name && entry.method === 'POST');
      assert(request, name + ' produced no model request');
      for (const label of knownLabels) {
        const count = request.text.split(label).length - 1;
        assert.equal(count, present.includes(label) ? 1 : 0, name + ' ' + label);
      }
      for (const { text } of result.instructionDelivery.instructions) assert(request.text.includes(text));
      retained = plan.receipt;
      evidence.push({ case: name, decision: mode, sentBytes: Buffer.byteLength(plan.text), requiredRulesInRequest: present.length });
    };
    await move('first', [original, edit], ['read'], 'full', [original.body]);
    await move('new_task_same_rules', [original, edit], ['read'], 'reuse', [original.body]);
    await move('read_to_edit', [original, edit], ['read', 'edit'], 'append', [original.body, edit.body]);
    await move('replacement', [revised, edit], ['read', 'edit'], 'replace', [revised.body, edit.body]);
    await move('removal', [revised], ['read'], 'replace', [revised.body]);
    phase = 'compaction';
    const offset = messages.length;
    await rpc('thread/compact/start', { threadId: session });
    await waitFor(m => m.method === 'turn/completed' && m.params.threadId === session && m.params.turn.status === 'completed', 'native compaction', offset);
    const logged = (await fs.readFile(events, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    assert(logged.some(event => event.event === 'PostCompact'));
    assert(messages.slice(offset).some(m => m.params?.item?.type === 'contextCompaction'));
    generation++;
    await move('after_compaction', [revised], ['read'], 'replace', [revised.body]);
    console.log(JSON.stringify({ transport: 'loopback', actualNativeCompaction: true, confirmedDeliveries: evidence }, null, 2));
  } catch (error) {
    console.error(JSON.stringify({ phase, error: error.message, evidence, stderr: diagnostics.join('').slice(-3500) }));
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
