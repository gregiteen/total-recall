import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { stageHarnessPackage } from './stage-harness-package.mjs';

// Run the installed package's own hooks in a disposable native Codex session.
const tarball = process.argv[2];
if (!tarball) throw new Error('Usage: node scripts/verify-codex-package.mjs <npm tarball>');
const legacy = process.argv.includes('--expect-legacy-refusal');
const lockedDependencies = process.argv.includes('--locked-deps');
const archive = path.resolve(tarball);
const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'tr-codex-package-')));
const home = path.join(root, 'home');
const codexHome = path.join(home, '.codex');
const project = path.join(root, 'fixture');
const fixtureBin = path.join(root, 'bin');
const prefix = path.join(root, 'prefix');
const core = path.join(prefix, 'bin', 'total-recall');
const events = path.join(home, '.agent', 'tr-preflight', 'decisions.jsonl');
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
  await fs.mkdir(project);
  await fs.mkdir(fixtureBin);
  const binary = name => spawnSync('which', [name], { encoding: 'utf8' }).stdout.trim();
  for (const name of ['node', 'npm', 'codex']) {
    assert(binary(name), name + ' must be available');
    await fs.symlink(binary(name), path.join(fixtureBin, name));
  }
  const environment = {
    HOME: home, CODEX_HOME: codexHome, PATH: [path.dirname(core), fixtureBin, '/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(path.delimiter),
    TR_SECRETS_NO_KEYCHAIN: '1', TR_ENV_FILE: path.join(root, 'no-env'),
    npm_config_audit: 'false', npm_config_fund: 'false',
  };
  const run = (command, args) => {
    const result = spawnSync(command, args, { cwd: project, env: environment, encoding: 'utf8', timeout: 300000 });
    assert.equal(result.status, 0, result.error?.message || result.stderr + result.stdout);
    return result.stdout;
  };
  const hookFile = path.join(codexHome, 'hooks.json');
  const migrationMarker = 'Unrelated fixture callback';
  if (!legacy) {
    const pilot = path.join(root, 'codex-rule-delivery-hook.mjs');
    await fs.writeFile(hookFile, JSON.stringify({ hooks: Object.fromEntries([
      ['PreToolUse', 'gate'], ['SessionStart', 'session-start'], ['PostToolUse', 'codex-ack-post'],
    ].map(([event, operation]) => [event, [{ hooks: [
      { type: 'command', command: `node '${pilot}' '${project}' '${core}' '${operation}'` },
      { type: 'command', command: `echo '${migrationMarker}'` },
    ] }]])) }));
  }
  if (lockedDependencies) {
    const dependencies = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../node_modules');
    await stageHarnessPackage(archive, await fs.realpath(dependencies), prefix);
  } else run('npm', ['install', '--global', '--prefix', prefix, archive]);
  run(core, ['init', '--yes']);
  const version = run(core, ['--version']).trim();

  const brain = path.join(project, '.agent', 'skills', 'total-recall');
  const vault = path.join(brain, 'memory-vault');
  await fs.mkdir(vault, { recursive: true });
  await fs.writeFile(path.join(brain, 'SKILL.md'), '# Test fixture skill\n');
  const ssss = path.join(project, '.agent', 'skills', 'ssss');
  await fs.mkdir(ssss, { recursive: true });
  await fs.writeFile(path.join(ssss, 'SKILL.md'), '# Test fixture SSSS skill\n');
  const packageRoot = path.resolve(path.dirname(await fs.realpath(core)), '..');
  const { readCodexDelivery } = await import(pathToFileURL(path.join(packageRoot, 'src/core/codex-preflight-delivery.mjs')).href);
  const writer = pathToFileURL(path.join(packageRoot, 'src/core/validated-write.mjs')).href;
  const fixtureRules = (rules) => {
    run('node', ['--input-type=module', '-e', `
      import { writeNodeValidatedAsync } from ${JSON.stringify(writer)};
      const now = new Date().toISOString();
      const [vault, json] = process.argv.slice(1);
      for (const rule of JSON.parse(json)) {
        const saved = await writeNodeValidatedAsync({
          type: 'memory', category: 'invariants', status: 'active', importance: 3, confidence: 1,
          project: 'fixture', created: now, updated: now, last_accessed: now, schema_version: 2,
          source: { type: 'remember-cli', session_id: 'fixture', evidence_count: 1, capture: 'self' },
          decay: { half_life_days: 180, access_count: 1 }, ...rule,
        }, vault);
        if (!saved.success) throw new Error(JSON.stringify(saved));
      }
    `, vault, JSON.stringify(rules)]);
  };
  const stable = { slug: 'ack-stable', title: 'Stable fixture rule', body: 'NATIVE_ACK_STABLE_ONE' };
  // Distinct complete rules make the installed path use more than one transport part.
  const markers = Array.from({ length: 12 }, (_, index) => 'NATIVE_ACK_REQUIRED_' + index);
  fixtureRules([stable, ...markers.map(marker => ({
    slug: marker.toLowerCase().replaceAll('_', '-'),
    title: marker,
    body: marker + ' ' + 'Retain this project rule in the package verifier. '.repeat(14).trim(),
  }))]);
  const installedHooks = JSON.parse(await fs.readFile(hookFile, 'utf8')).hooks;
  if (!legacy) {
    for (const event of ['PreToolUse', 'SessionStart', 'PostToolUse']) {
      const commands = installedHooks[event].flatMap(group => group.hooks.map(hook => hook.command));
      assert(commands.some(command => command.includes(migrationMarker)));
      assert(!commands.some(command => command.includes('codex-rule-delivery-hook.mjs')));
    }
  }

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
      const actions = 'read';
      const legacyRefusal = legacy && ['changed_rules', 'removed_rule'].includes(phase);
      const ack = 'total-recall tr-preflight --ack --task "Check rule delivery" --action ' + actions +
        ' --rules-only' + (legacyRefusal ? ' --json' : '');
      const probe = 'touch ' + JSON.stringify(path.join(root, 'native-ack-gate-check.txt')) +
        ' && printf "%s\\n" NATIVE_GATED_COMMAND_COMPLETED';
      const latestTool = Array.isArray(body.input) ? body.input.filter(item => item.type === 'function_call_output').at(-1) : null;
      let cmd = null;
      if (step === 0 && !phase.endsWith('before_ack')) cmd = ack;
      else if (step > 0 && !probed && (continueAfterProbe || JSON.stringify(latestTool || '').includes('Continue reading with'))) {
        if (!triedEarly) {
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
  child.on('error', error => diagnostics.push(error.message));
  child.stdin.on('error', error => diagnostics.push(error.message));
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
  const required = Object.entries(installedHooks).flatMap(([event, groups]) =>
    groups.flatMap(group => group.hooks).filter(hook => hook.command.includes('preflight')).map(hook => [event, hook.command]));
  assert(required.some(([event, command]) => event === 'PostToolUse' && command.includes('codex-ack-post')));
  assert(required.some(([event, command]) => event === 'SessionStart' && command.includes('--codex-delivery')));
  const preflightHooks = discovered.filter(hook => hook.sourcePath === hookFile &&
    required.some(([, command]) => hook.command === command));
  assert.equal(preflightHooks.length, required.length, JSON.stringify(discovered));
  await rpc('config/batchWrite', { reloadUserConfig: true, edits: preflightHooks.map(hook => ({
    keyPath: 'hooks.state.' + JSON.stringify(hook.key) + '.trusted_hash', value: hook.currentHash, mergeStrategy: 'upsert',
  })) });
  const readback = (await rpc('hooks/list', { cwds: [project] })).data[0].hooks;
  assert(preflightHooks.every(hook => readback.some(row => row.key === hook.key && row.trustStatus === 'trusted')));

  const begin = async () => (await rpc('thread/start', { cwd: project, approvalPolicy: 'never' })).thread.id;
  let session = await begin();
  const log = async () => (await fs.readFile(events, 'utf8').catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return '';
  })).trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
  const marker = /Total Recall acknowledgment \((full|reuse|append)\)/g;
  const turn = async (name, expectedMode, expectedDecision, expectedRules = []) => {
    phase = name;
    attempt = 0;
    probed = false;
    triedEarly = false;
    continueAfterProbe = false;
    const witness = path.join(root, 'native-ack-gate-check.txt');
    const earlyWitness = path.join(root, 'before-final-ack.txt');
    await fs.rm(witness, { force: true });
    const previousEvents = (await log()).length;
    const offset = messages.length;
    const started = await rpc('turn/start', { threadId: session, input: [{ type: 'text', text: 'Synthetic case ' + name }] });
    const finished = await waitFor(m => m.method === 'turn/completed' && m.params.turn.id === started.turn.id, name, offset);
    assert.equal(finished.params.turn.status, 'completed', JSON.stringify(finished.params.turn.error));
    const turnEvents = (await log()).slice(previousEvents);
    const decision = turnEvents.find(event => event.command?.includes('native-ack-gate-check'));
    assert.equal(decision?.decision, expectedDecision, JSON.stringify(turnEvents));
    const calls = messages.slice(offset).filter(m => m.method === 'item/completed').map(m => m.params.item);
    const gatedCall = calls.find(item => item.type === 'commandExecution' && item.command?.includes('native-ack-gate-check'));
    if (expectedDecision === 'allow') {
      assert.equal(gatedCall?.exitCode, 0, JSON.stringify(calls));
      assert(gatedCall.aggregatedOutput.includes('NATIVE_GATED_COMMAND_COMPLETED'));
    }
    const acknowledgments = calls.filter(item => item.type === 'commandExecution' && item.command?.includes('tr-preflight --ack'));
    const [acknowledgment] = acknowledgments;
    const nativeCommand = item => item ? {
      command: item.command, output: item.aggregatedOutput, exitCode: item.exitCode, status: item.status,
    } : null;
    assert.equal(await fs.access(witness).then(() => true, () => false), expectedDecision === 'allow');
    const afterAck = wire.filter(entry => entry.phase === name && entry.method === 'POST').at(-1)?.text || '';
    const latest = wire.filter(entry => entry.phase === name).at(0)?.text || '';
    const addedParts = [...afterAck.matchAll(marker)].length - [...latest.matchAll(marker)].length;
    let deliveredSha256;
    let receipt;
    let refusal;
    if (expectedMode) {
      assert.equal([...afterAck.matchAll(marker)].at(-1)?.[1], expectedMode, JSON.stringify(turnEvents));
      if (expectedMode === 'reuse') {
        assert.equal(afterAck.split('NATIVE_ACK_STABLE_ONE').length, latest.split('NATIVE_ACK_STABLE_ONE').length);
        assert.equal(addedParts, 1);
      }
      if (expectedMode === 'append') {
        assert(!latest.includes('NATIVE_ACK_ADDED'));
        assert.equal(afterAck.split('NATIVE_ACK_STABLE_ONE').length, latest.split('NATIVE_ACK_STABLE_ONE').length);
      }
      if (expectedMode === 'full') {
        assert(addedParts > 1);
        assert(triedEarly);
        assert.equal(turnEvents.find(event => event.command?.includes('before-final-ack'))?.decision, 'deny');
        assert.equal(await fs.access(earlyWitness).then(() => true, () => false), false);
        const current = JSON.parse(run(core, ['context', 'Check rule delivery', '--action', 'read', '--rules-only', '--format', 'json']));
        const blocks = [...afterAck.matchAll(/TR-ACK-BEGIN ([^\n]+)\n([\s\S]*?)\nTR-ACK-END \1/g)];
        const delivered = blocks.slice(-addedParts).map(match => match[2]).join('');
        assert(current.ready);
        assert(delivered.startsWith(current.context), 'The model request must include the complete compiled capsule');
        deliveredSha256 = crypto.createHash('sha256').update(delivered).digest('hex');
        for (const rule of [...markers, 'NATIVE_ACK_STABLE_ONE', 'NATIVE_ACK_STABLE_TWO', 'NATIVE_ACK_ADDED']) {
          assert.equal(delivered.includes(rule), markers.includes(rule) || expectedRules.includes(rule), name + ' ' + rule);
        }
      }
      if (!legacy) {
        const state = readCodexDelivery(session, { home });
        assert.equal(state?.retained?.session, session);
        assert.equal(state.retained.generation, state.generation);
        assert.equal(state.receipt?.repo, project);
        assert.equal(state.receipt.task, 'Check rule delivery');
        assert(!state.pending && !state.activeToolUseId);
        const current = JSON.parse(run(core, ['context', 'Check rule delivery', '--action', 'read', '--rules-only', '--format', 'json']));
        assert.equal(state.receipt.rules_hash, current.stats.rules_hash);
        receipt = { ...state.receipt, session, generation: state.generation };
      }
    }
    if (['changed_rules', 'removed_rule'].includes(name)) {
      assert.equal(acknowledgment?.exitCode, legacy ? 1 : 0, JSON.stringify(calls));
      assert(afterAck.includes(legacy ? 'require a fresh Codex session' : 'supersedes every earlier Total Recall acknowledgment'));
      if (legacy) {
        refusal = JSON.parse(acknowledgment.aggregatedOutput.trimEnd().split('\n').at(-1));
        assert.equal(refusal.ok, false);
        assert.match(refusal.problems.join(' '), /require a fresh Codex session/);
      }
    }
    if (name === 'truncated_ack') assert(!afterAck.includes('TR-ACK-END'));
    evidence.push({ case: name, session, turn: started.turn.id, mode: expectedMode, decision: expectedDecision,
      gateRule: decision.rule, gateSession: decision.session, gatedExit: gatedCall?.exitCode ?? null,
      gateDecision: decision, deniedBeforeFinal: turnEvents.find(event => event.command?.includes('before-final-ack')),
      rejection: refusal, acknowledgments: acknowledgments.map(nativeCommand),
      gatedCommand: nativeCommand(gatedCall), receipt, deliveredSha256, addedParts });
  };
  await turn('before_ack', null, 'deny');
  await turn('truncated_ack', null, 'deny');
  if (legacy) session = await begin();
  await turn('initial', 'full', 'allow', ['NATIVE_ACK_STABLE_ONE']);
  await turn('same_rules', 'reuse', 'allow', ['NATIVE_ACK_STABLE_ONE']);
  if (!legacy) {
    const existing = session;
    session = await begin();
    await turn('foreign_receipt_before_ack', null, 'deny');
    session = existing;
  }
  const added = { slug: 'zz-ack-added', title: 'Added fixture rule', body: 'NATIVE_ACK_ADDED', importance: 1 };
  fixtureRules([added]);
  await turn('added_rule', 'append', 'allow', ['NATIVE_ACK_STABLE_ONE', 'NATIVE_ACK_ADDED']);
  fixtureRules([{ ...stable, body: 'NATIVE_ACK_STABLE_TWO' }]);
  if (legacy) {
    await turn('changed_rules', null, 'deny');
    session = await begin();
    await turn('new_context', 'full', 'allow', ['NATIVE_ACK_STABLE_TWO', 'NATIVE_ACK_ADDED']);
  } else {
    await turn('revision_before_ack', null, 'deny');
    await turn('changed_rules', 'full', 'allow', ['NATIVE_ACK_STABLE_TWO', 'NATIVE_ACK_ADDED']);
  }
  fixtureRules([{ ...added, status: 'archived' }]);
  if (legacy) {
    await turn('removed_rule', null, 'deny');
    session = await begin();
    await turn('after_removal', 'full', 'allow', ['NATIVE_ACK_STABLE_TWO']);
  } else {
    await turn('removal_before_ack', null, 'deny');
    await turn('removed_rule', 'full', 'allow', ['NATIVE_ACK_STABLE_TWO']);
  }
  phase = 'compaction';
  const offset = messages.length;
  await rpc('thread/compact/start', { threadId: session });
  await waitFor(m => m.method === 'turn/completed' && m.params.threadId === session && m.params.turn.status === 'completed', 'native compaction', offset);
  assert(messages.slice(offset).some(m => m.params?.item?.type === 'contextCompaction'));
  await turn('compacted_before_ack', null, 'deny');
  await turn('compacted_after_ack', 'full', 'allow', ['NATIVE_ACK_STABLE_TWO']);
  if (!legacy) {
    const expectedSession = evidence.find(entry => entry.case === 'initial').session;
    for (const name of ['truncated_ack', 'revision_before_ack', 'changed_rules', 'removal_before_ack', 'removed_rule', 'compacted_after_ack']) {
      assert.equal(evidence.find(entry => entry.case === name).session, expectedSession, name);
    }
    assert.notEqual(evidence.find(entry => entry.case === 'foreign_receipt_before_ack').session, expectedSession);
  }
  const thread = (await rpc('thread/read', { threadId: session })).thread;
  const transcriptSha256 = crypto.createHash('sha256').update(await fs.readFile(thread.path)).digest('hex');
  console.log(JSON.stringify({ version, archiveSha256: crypto.createHash('sha256').update(await fs.readFile(archive)).digest('hex'),
    transport: 'loopback', dependencyMode: lockedDependencies ? 'linked-locked-checkout' : 'fresh-install', installedCli: await fs.realpath(core), legacyRefusal: legacy, transcript: { thread: thread.id, sha256: transcriptSha256 },
    nativeCompaction: true, installedPreflightHooks: required.length,
    trustedHooks: readback.filter(hook => preflightHooks.some(row => row.key === hook.key))
      .map(({ eventName, command, trustStatus }) => ({ eventName, command, trustStatus })), cases: evidence }, null, 2));
} catch (error) {
    console.error(JSON.stringify({ phase, error: error.message, evidence, events: (await fs.readFile(events, 'utf8').catch(() => '')).slice(-6000), stderr: diagnostics.join('').slice(-3500) }));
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
