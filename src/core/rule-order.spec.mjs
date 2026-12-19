import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildRuleOrderQuestions, lexicalRuleOrder, orderRules } from './rule-order.mjs';

const RULES = [
  { id: 'project:gate', title: 'Gate', text: 'The gate blocks tools until the receipt is acknowledged.' },
  { id: 'project:billing', title: 'Billing', text: 'Stripe invoices and refunds.' },
  { id: 'project:writing', title: 'Writing', text: 'Prefer clear prose.' },
];

// One noul per rule; `yes` maps rule id -> boolean.
const fakeDecision = ({ yes = { 'project:gate': true } } = {}) => ({
  async requestDecision({ questions }) {
    assert.ok(questions['project:gate'], 'every rule is offered a question');
    return {
      modelVersion: 'typesafe/jev-1.14',
      confidence: () => 0.9,
      noul: (key) => yes[key] ?? false,
      choice: () => null,
    };
  },
});

test('the question set has one noul per delivered rule', () => {
  const q = buildRuleOrderQuestions(RULES, { query: 'fix the preflight gate', actions: ['edit'] });
  for (const r of RULES) assert.equal(q[r.id].type, 'noul');
  assert.deepEqual(Object.keys(q).sort(), RULES.map(r => r.id).sort());
});

test('a confident yes leads and every rule is kept (R-31)', async () => {
  const result = await orderRules(RULES, {
    query: 'fix the preflight gate',
    requestDecision: fakeDecision({ yes: { 'project:gate': true, 'project:billing': true } }).requestDecision,
    cache: false,
  });
  assert.equal(result.source, 'jev');
  assert.equal(result.order.length, RULES.length);
  assert.deepEqual(result.order.slice(0, 2).map(r => r.id), ['project:gate', 'project:billing']);
});

test('a verdict with no yes answers is uncertain', async () => {
  const result = await orderRules(RULES, { query: 'x', requestDecision: fakeDecision({ yes: {} }).requestDecision, cache: false });
  assert.equal(result.source, 'uncertain');
});

test('no provider keeps the deterministic order', async () => {
  const result = await orderRules(RULES, { query: 'fix the preflight gate', requestDecision: async () => null, cache: false });
  assert.equal(result.source, 'unavailable');
  assert.equal(result.order.length, RULES.length);
});

test('the verdict is cached per brain and reused', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rule-order-'));
  let calls = 0;
  const requestDecision = async opts => { calls += 1; return fakeDecision().requestDecision(opts); };
  const first = await orderRules(RULES, { query: 'gate', requestDecision, brainDir: dir, cache: true, now: 1000 });
  const second = await orderRules(RULES, { query: 'gate', requestDecision, brainDir: dir, cache: true, now: 2000 });
  assert.equal(first.source, 'jev');
  assert.equal(second.source, 'cache');
  assert.equal(calls, 1);
  assert.deepEqual(second.order.map(r => r.id), first.order.map(r => r.id));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('lexical order puts task-matching rules first and keeps the rest', () => {
  const ordered = lexicalRuleOrder(RULES, { query: 'billing refunds' });
  assert.equal(ordered[0].id, 'project:billing');
  assert.equal(ordered.length, RULES.length);
});
