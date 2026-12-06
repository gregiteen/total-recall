import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { readCodexDelivery } from '../src/core/codex-preflight-delivery.mjs';

const prompt = 'Run this one standalone read-only shell command: total-recall tr-preflight --ack --task "Measure live Codex rule delivery" --action read --rules-only. Read every part. Run total-recall tr-preflight --ack --continue only when the result requests it. Use no other commands, edits, or jobs. Report only the delivery mode and parts. Keep Metaharness paused.';

function payloads(items) {
  const parts = [];
  for (const item of items) {
    for (const match of (item.aggregatedOutput || '').matchAll(
      /Total Recall acknowledgment \((full|reuse|append)\)[^\n]*\nTR-ACK-BEGIN ([\w-]+)\n([\s\S]*?)\nTR-ACK-END \2/g
    )) parts.push({ mode: match[1], body: match[3] });
  }
  return parts;
}

export async function run(cwd) {
  const child = spawn('codex', ['app-server', '--listen', 'stdio://'], { cwd, stdio: ['pipe', 'pipe', 'pipe'] });
  child.stdin.on('error', () => {});
  const exited = once(child, 'exit');
  const diagnostics = [];
  child.stderr.on('data', data => diagnostics.push(String(data)));
  const events = [];
  const pending = new Map();
  let counter = 0;
  let wake;
  const send = value => child.stdin.write(JSON.stringify(value) + '\n');
  const lines = createInterface({ input: child.stdout });
  lines.on('line', line => {
    let event;
    try { event = JSON.parse(line); } catch { return; }
    if (event.id !== undefined && event.method) {
      send({ id: event.id, error: { code: -32000, message: 'Unexpected request in read-only acknowledgment check.' } });
    } else if (event.id !== undefined) {
      pending.get(event.id)?.(event);
      pending.delete(event.id);
    } else {
      events.push(event);
      wake?.();
    }
  });
  const waitEvent = async (after, match) => {
    const deadline = Date.now() + 90_000;
    while (true) {
      const found = events.slice(after).find(match);
      if (found) return found;
      const left = deadline - Date.now();
      if (left <= 0 || child.exitCode !== null || child.signalCode !== null) throw new Error('Missing app-server event.');
      await new Promise(resolve => {
        const timeout = setTimeout(resolve, Math.min(left, 1000));
        wake = () => { clearTimeout(timeout); resolve(); };
      });
      wake = null;
    }
  };
  const rpc = async (method, params) => {
    const id = ++counter;
    let timer;
    try {
      return await new Promise((resolve, reject) => {
        timer = setTimeout(() => reject(new Error('No RPC response for ' + method)), 15_000);
        pending.set(id, event => event.error ? reject(new Error(method + ': ' + event.error.message)) : resolve(event.result));
        send({ id, method, params });
      });
    } finally {
      clearTimeout(timer);
      pending.delete(id);
    }
  };
  try {
    await rpc('initialize', { clientInfo: { name: 'codex-rule-token-measurement', version: '1' } });
    send({ method: 'initialized' });
    const { thread } = await rpc('thread/start', { cwd, model: 'gpt-6.2-sol', ephemeral: true,
      approvalPolicy: 'never', sandbox: 'workspace-write' });
    const id = thread.id;
    const isThread = event => event.params?.threadId === id;
    const measure = async (label, expected) => {
      const after = events.length;
      const { turn } = await rpc('turn/start', { threadId: id, input: [{ type: 'text', text: prompt }] });
      const done = await waitEvent(after, event => isThread(event) && event.method === 'turn/completed' &&
        event.params.turn?.id === turn.id);
      assert.equal(done.params.turn.status, 'completed');
      const inTurn = events.slice(after).filter(isThread);
      const commands = inTurn.filter(event => event.method === 'item/completed' && event.params.item?.type === 'commandExecution')
        .map(event => event.params.item);
      const parts = payloads(commands);
      assert(parts.length && parts.every(part => part.mode === expected),
        label + ': expected ' + expected + ' acknowledgment; saw ' + parts.map(part => part.mode).join(', ') + ' from ' + commands.length + ' shell calls');
      const retained = readCodexDelivery(id);
      assert(retained?.retained && !retained.pending, 'Codex did not confirm all acknowledgment parts');
      const usage = inTurn.filter(event => event.method === 'thread/tokenUsage/updated').map(event => event.params.tokenUsage.last.inputTokens);
      const body = parts.map(part => part.body).join('');
      const supportingBoundary = body.indexOf('\n\n---\n\n---\nname:');
      const rules = supportingBoundary >= 0 ? body.slice(0, supportingBoundary) : body;
      console.log(JSON.stringify({ label, mode: expected, parts: parts.length,
        ruleBytes: Buffer.byteLength(rules), ruleTokensEstimated: Math.ceil(rules.length / 4),
        deliveredBodyBytes: Buffer.byteLength(body), deliveredBodyTokensEstimated: Math.ceil(body.length / 4),
        inputBefore: usage[0] ?? null, inputAfter: usage.at(-1) ?? null,
        modelInputIncrease: usage.length >= 2 ? usage.at(-1) - usage[0] : null }));
      return retained;
    };
    const before = await measure('first acknowledgment', 'full');
    await measure('next acknowledgment', 'reuse');
    const after = events.length;
    await rpc('thread/compact/start', { threadId: id });
    const finished = await waitEvent(after, event => isThread(event) && event.method === 'turn/completed');
    assert.equal(finished.params.turn.status, 'completed');
    const compact = events.slice(after).some(event => isThread(event) && event.method === 'item/completed' &&
      event.params.item?.type === 'contextCompaction');
    assert(compact, 'App server did not report a completed native compaction item');
    const immediatelyAfter = readCodexDelivery(id);
    console.log(JSON.stringify({ nativeCompaction: true,
      resetBeforeNextTurn: immediatelyAfter?.generation !== before.generation }));
    const restored = await measure('first acknowledgment after compaction', 'full');
    assert(restored.generation !== before.generation, 'Compaction did not change the rule delivery generation');
    console.log(JSON.stringify({ retainedReceiptInvalidated: true }));
  } catch (error) {
    console.error(diagnostics.join('').split('\n').filter(line => /error|warn/i.test(line)).slice(-8).join('\n'));
    throw error;
  } finally {
    lines.close();
    child.stdin.end();
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM');
      await exited;
    }
  }
}

