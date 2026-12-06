import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { readStoredNode } from '../src/core/rule-sort.mjs';
import { writeNodeValidatedAsync } from '../src/core/validated-write.mjs';

const ACK = 'total_recall_ack';
const CLI = fileURLToPath(new URL('../bin/total-recall.mjs', import.meta.url));
const MODEL = 'fixture';
const ONE = 'DSH_RULE_REVISION_ONE';
const TWO = 'DSH_RULE_REVISION_TWO';
const HIDDEN = 'DSH_ADDED_RULE';
const summary = 'The fixture completed the earlier stages. Continue with the current task.';

function sendMessage(res, id, tool, input = {}) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  const send = (type, payload = {}) => res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...payload }) + '\n\n');
  const block = tool ? { type: 'tool_use', id: 'toolu_' + id, name: tool, input: {} } : { type: 'text', text: '' };
  send('message_start', { message: { type: 'message', id: 'msg_' + id, role: 'assistant', model: MODEL,
    content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 100, output_tokens: 0 } } });
  send('content_block_start', { index: 0, content_block: block });
  send('content_block_delta', { index: 0, delta: tool
    ? { type: 'input_json_delta', partial_json: JSON.stringify(input) }
    : { type: 'text_delta', text: summary } });
  send('content_block_stop', { index: 0 });
  send('message_delta', { delta: { stop_reason: tool ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 10 } });
  send('message_stop');
  res.end();
}

function toolResults(request) {
  return request.messages.flatMap(message => Array.isArray(message.content) ? message.content : [])
    .filter(block => block.type === 'tool_result').map(block => ({
      id: block.tool_use_id, text: typeof block.content === 'string' ? block.content : block.content?.map(item => item.text).join('\n'),
      error: block.is_error === true,
    }));
}

function wireClient(child, notifications, diagnostics) {
  const pending = new Map();
  let requestId = 0;
  const lines = createInterface({ input: child.stdout });
  lines.on('line', line => {
    let message;
    try { message = JSON.parse(line); } catch { diagnostics.push(line); return; }
    if (message.method && message.id !== undefined) {
      const result = message.method === 'approval/request' && message.params.toolName === 'bash'
        ? { outcome: 'allowed-once' } : { outcome: 'rejected' };
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }) + '\n');
      return;
    }
    if (message.method) notifications.push(message);
    const resolve = pending.get(message.id);
    if (resolve) {
      pending.delete(message.id);
      resolve(message);
    }
  });
  return async (method, params = {}) => {
    const id = ++requestId;
    let timer;
    try {
      return await new Promise((resolve, reject) => {
        timer = setTimeout(() => reject(new Error('DSH wire call exceeded local fixture deadline: ' + method)), 30_000);
        pending.set(id, message => message.error ? reject(new Error(method + ' ' + JSON.stringify(message.error))) : resolve(message.result));
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n', error => { if (error) reject(error); });
      });
    } finally {
      clearTimeout(timer);
      pending.delete(id);
    }
  };
}

export async function run(ownerRoot, installedProject) {
  const owner = path.join(ownerRoot, 'src/gate-adapters/dsh.mjs');
  const { installNativeDshGate } = await import(pathToFileURL(owner).href);
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'tr-dsh-')));
  const home = path.join(root, 'home');
  const dshHome = path.join(home, '.dsh');
  const project = installedProject || path.join(root, 'project');
  const brain = path.join(project, '.agent', 'skills');
  const vault = path.join(brain, 'total-recall', 'memory-vault');
  const plugins = path.join(home, '.agent', 'skills', 'total-recall', 'plugins');
  const env = { HOME: home, DSH_HOME: dshHome, DSH_PRIMARY_RUNTIME: '', PATH: process.env.PATH,
    DEEPSEEK_API_KEY: 'synthetic-loopback', TR_SECRETS_NO_KEYCHAIN: '1', TR_ENV_FILE: path.join(root, 'no-env') };
  const notifications = [];
  const requests = [];
  const diagnostics = [];
  const stages = [];
  let server;
  let child;
  let phase;
  let sequence = 0;
  const tr = (...args) => {
    const r = spawnSync(process.execPath, [CLI, ...args], { cwd: project, env, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr + r.stdout);
    return r.stdout;
  };
  const fileExists = name => fs.access(path.join(project, name)).then(() => true, () => false);
  try {
    await Promise.all([plugins, dshHome, ...(installedProject ? [] : [vault, path.join(brain, 'ssss')])]
      .map(dir => fs.mkdir(dir, { recursive: true })));
    await fs.symlink(ownerRoot, path.join(plugins, 'meta-harness'));
    let rule;
    if (installedProject) {
      const mounted = installNativeDshGate({ dshHome: path.join(os.homedir(), '.dsh'), scope: project, cli: CLI });
      assert(mounted.installed);
      await fs.copyFile(mounted.patch, path.join(dshHome, 'cordis.patch.yml'));
    } else {
      await Promise.all([
        fs.writeFile(path.join(project, 'AGENTS.md'), ''),
        fs.writeFile(path.join(brain, 'total-recall', 'SKILL.md'), '# Total Recall loopback fixture\n'),
        fs.writeFile(path.join(brain, 'ssss', 'SKILL.md'), '# SSSS loopback fixture\n'),
      ]);
      tr('remember', 'invariant', ONE, '--slug', 'dsh-rule', '--title', 'A loopback rule', '--project');
      rule = readStoredNode('dsh-rule', vault);
      assert(rule);
      for (let index = 0; index < 20; index++) {
        const saved = await writeNodeValidatedAsync({ ...rule, slug: 'dsh-padding-' + index, title: 'Loopback rule ' + index,
          body: 'Loopback transport witness ' + index + '. ' + 'This inert rule exercises multipart native acknowledgment. '.repeat(9) }, vault);
        assert(saved.success, JSON.stringify(saved.validation));
      }
    }

    server = http.createServer(async (req, res) => {
      try {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        if (req.method !== 'POST' || !req.url.endsWith('/messages')) {
          res.writeHead(404).end();
          return;
        }
        const request = JSON.parse(Buffer.concat(chunks));
        const results = toolResults(request);
        const step = phase.step++;
        const entry = { phase: phase.name, results, wire: JSON.stringify(request.messages) };
        requests.push(entry);
        let tool;
        let input;
        if (phase.kind === 'compact' || phase.kind === 'filler') {
          sendMessage(res, ++sequence);
          return;
        }
        if (phase.kind === 'deny' || phase.precheck && step === 0) {
          if (step === 0) {
            tool = 'bash';
            input = { command: installedProject ? 'wc -c package.json' : 'touch ' + phase.name + '-premature.txt',
              description: 'Probe protected access before acknowledgment' };
          }
        } else if (step === Number(Boolean(phase.precheck))) {
          tool = ACK;
          input = { task: 'Native DSH fixture ' + phase.name, actions: 'read' };
        } else if (results.at(-1)?.text?.includes('continuation: true') || phase.continueAfterDenial) {
          if (!installedProject && phase.name === 'initial' && !phase.interleaved) {
            phase.interleaved = true;
            phase.continueAfterDenial = true;
            tool = 'bash';
            input = { command: 'touch initial-partial.txt', description: 'Record execution with an incomplete rule capsule' };
          } else {
            phase.continueAfterDenial = false;
            tool = ACK;
            input = { continuation: true };
          }
        } else if (!phase.probed && phase.kind === 'allow') {
          tool = 'bash';
          phase.probed = true;
          input = { command: installedProject ? 'wc -c package.json' : 'touch ' + phase.name + '-allowed.txt',
            description: 'Verify access after acknowledgment' };
        }
        entry.tool = tool;
        if (tool) assert(request.tools.some(row => row.name === tool), 'Missing native tool ' + tool);
        sendMessage(res, ++sequence, tool, input);
      } catch (error) {
        diagnostics.push(error.stack);
        res.writeHead(500).end();
      }
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const endpoint = 'http://127.0.0.1:' + server.address().port;
    // Leave the native package's permission preset and tool sandbox enabled.
    const patch = path.join(root, 'provider.patch.yml');
    await fs.writeFile(patch, JSON.stringify([
      { id: 'llm-deepseek', config: { baseURL: endpoint, models: [{ id: MODEL, contextWindow: 128000, maxTokens: 2048 }], thinking: 'disabled' } },
      { id: 'compaction-basic', config: { retainTokens: 100, maxTokens: 512 } },
      { id: 'compaction-image-offload', disabled: true }, { id: 'schedule', disabled: true },
    ]));
    if (!installedProject) assert(installNativeDshGate({ dshHome, scope: project, cli: CLI, operation: 'apply' }).installed);
    const mount = installNativeDshGate({ dshHome, scope: project, cli: CLI });
    assert(mount.installed);
    child = spawn('dsh', ['--profile', 'sdk', '--patch', patch], { cwd: project, env, stdio: ['pipe', 'pipe', 'pipe'] });
    child.stderr.on('data', chunk => diagnostics.push(String(chunk)));
    child.on('error', error => diagnostics.push(error.message));
    const exited = once(child, 'exit');
    const rpc = wireClient(child, notifications, diagnostics);
    const initialized = await rpc('initialize', { cwd: project, provider: 'deepseek-official', model: MODEL, approvalRequests: true });
    assert.equal(initialized.serverInfo.name, 'deepseek-harness-sdk-runtime');
    const session = 'dsh-rule-fixture';
    const fresh = 'dsh-rule-fresh';
    const ask = async (sessionId, name, kind, precheck = false) => {
      phase = { name, kind, precheck, step: 0, probed: false };
      const content = kind === 'compact' ? '/compact' : kind === 'filler'
        ? 'Filler for manual compaction. ' + 'Earlier inert material was reviewed and retained in the chat. '.repeat(600)
        : 'Run the isolated fixture stage ' + name + '.';
      const result = await rpc('session/query', { sessionId, contentBlocks: [{ type: 'text', text: content }] });
      await rpc('session/wait', { sessionId });
      const entries = requests.filter(entry => entry.phase === name);
      assert(entries.length > 0, 'No provider request for ' + name);
      const wire = entries.at(-1).wire;
      const texts = entries.at(-1).results;
      const blocks = texts.map(row => row.text || '').filter(text => /^Total Recall acknowledgment/.test(text));
      if (kind === 'allow') {
        const executed = installedProject ? /\b\d+\s+package\.json/.test(texts.at(-1)?.text) : await fileExists(name + '-allowed.txt');
        assert(executed, 'Gated tool did not run in ' + name);
      }
      if (kind === 'deny' || precheck) {
        if (!installedProject) assert.equal(await fileExists(name + '-premature.txt'), false);
        assert(texts.some(row => row.error && row.text?.includes('TR-PREFLIGHT')), 'Missing preflight denial in ' + name);
      }
      stages.push({ name, providerRequests: entries.length, acknowledgmentPartsInLastRequest: blocks.length,
        lastAcknowledgmentBytes: Buffer.byteLength(blocks.at(-1) || '') });
      return { texts, blocks, wire, entries, result };
    };

    await ask(session, 'before-first', 'deny');
    const first = await ask(session, 'initial', 'allow');
    if (installedProject) {
      assert(first.blocks[0]?.includes('acknowledgment (full)'));
      const unchanged = await ask(session, 'unchanged', 'allow', true);
      assert(unchanged.blocks.at(-1).includes('acknowledgment (reuse)'));
      await ask(session, 'filler', 'filler');
      assert.equal((await ask(session, 'compact', 'compact')).result.kind, 'command');
      const denied = await ask(session, 'after-compact', 'deny');
      assert.equal(denied.blocks.length, 0);
      const recovered = await ask(session, 'recovered', 'allow');
      assert.equal(recovered.blocks.length, first.blocks.length);
      await rpc('shutdown');
      assert.deepEqual(await exited, [0, null]);
      console.log(JSON.stringify({ harness: 'DSH', scope: installedProject, mount: 'verified copy of installed patch',
        application: 'DSH SDK', protectedRead: 'denied before acknowledgment and allowed after', stages }, null, 2));
      return;
    }
    assert(first.blocks.length >= 2, 'Expected multipart first acknowledgment');
    assert(!await fileExists('initial-partial.txt'));
    assert(first.texts.some(row => row.error && row.text?.includes('TR-PREFLIGHT')), 'Incomplete acknowledgment allowed work');
    assert(first.wire.includes(ONE));
    const unchanged = await ask(session, 'unchanged', 'allow', true);
    assert(unchanged.blocks.at(-1).includes('acknowledgment (reuse)'));
    assert(!unchanged.blocks.at(-1).includes(ONE));
    const added = await writeNodeValidatedAsync({ ...rule, slug: 'zz-dsh-new', title: 'Z loopback addition', body: HIDDEN }, vault);
    assert(added.success);
    const appended = await ask(session, 'appended', 'allow');
    assert(appended.blocks.at(-1).includes('acknowledgment (append)'));
    assert(appended.blocks.at(-1).includes(HIDDEN));
    assert(!appended.blocks.at(-1).includes(ONE));

    const changed = await writeNodeValidatedAsync({ ...rule, body: TWO }, vault);
    assert(changed.success);
    const rejected = await ask(session, 'revision-changed', 'reject', true);
    assert(rejected.texts.at(-1).error && /fresh|new session/i.test(rejected.texts.at(-1).text));
    assert(!rejected.wire.includes(TWO));
    await ask(session, 'still-denied', 'deny');

    const current = await ask(fresh, 'fresh-revision', 'allow');
    assert(current.wire.includes(TWO) && current.wire.includes(HIDDEN) && !current.wire.includes(ONE));
    await ask(fresh, 'filler', 'filler');
    const compacted = await ask(fresh, 'compact', 'compact');
    assert.equal(compacted.result.kind, 'command');
    const events = notifications.filter(n => n.method === 'session.event' && n.params.sessionId === fresh)
      .map(n => n.params.event);
    const replacement = events.find(event => event.type === 'user/message' && event.surfaceOp?.op === 'replace');
    assert(replacement, 'Native compaction did not commit a replacement');
    assert(events.some(event => event.type === 'compaction/end' && !event.data.error));
    const denied = await ask(fresh, 'after-compact', 'deny');
    assert(!denied.entries[0].wire.includes(TWO), 'Acknowledgment unexpectedly survived native compaction');
    const recovered = await ask(fresh, 'recovered', 'allow');
    assert(recovered.blocks.length >= 2);
    assert(recovered.wire.includes(TWO) && recovered.wire.includes(HIDDEN) && !recovered.wire.includes(ONE));
    const archived = await writeNodeValidatedAsync({ ...rule, body: TWO, status: 'archived' }, vault);
    assert(archived.success);
    const removed = await ask(fresh, 'rule-removed', 'reject', true);
    assert(removed.texts.at(-1).error && /fresh|new session/i.test(removed.texts.at(-1).text));
    const afterRemoval = await ask('dsh-rule-after-removal', 'fresh-after-removal', 'allow');
    assert(afterRemoval.wire.includes(HIDDEN) && !afterRemoval.wire.includes(TWO));

    await rpc('shutdown');
    assert.deepEqual(await exited, [0, null]);
    assert.equal(installNativeDshGate({ dshHome, scope: project, cli: CLI, operation: 'rollback' }).installed, false);
    assert.equal(installNativeDshGate({ dshHome, scope: project, cli: CLI }).installed, false);
    console.log(JSON.stringify({ harness: 'DSH', profile: 'sdk', provider: 'loopback DeepSeek Messages',
      nativeReplacement: replacement.surfaceOp, stages, providerRequests: requests.length,
      incompleteAcknowledgmentDenied: true, rollback: 'verified' }, null, 2));
  } catch (error) {
    console.error(diagnostics.join('').slice(-12000));
    console.error(JSON.stringify({ stage: phase?.name, requests: requests.map(entry => ({ phase: entry.phase, tool: entry.tool,
      lastOutcome: installedProject ? undefined : entry.results.at(-1)?.text?.slice(0, 450) })),
      lastNotice: installedProject ? notifications.at(-1)?.method : notifications.at(-1) }).slice(-9500));
    throw error;
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit');
      child.kill('SIGTERM');
      await exited;
    }
    if (server) await new Promise(resolve => server.close(resolve));
    await fs.rm(root, { recursive: true, force: true });
  }
}

