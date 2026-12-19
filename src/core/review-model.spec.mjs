import { test } from 'node:test';
import assert from 'node:assert/strict';
import { callReviewModel, reviewWithFallback, resetReviewModel } from './review-model.mjs';

test('reviewWithFallback uses the primary when it answers', async () => {
  let used = 0;
  const out = await reviewWithFallback('p', 's', {
    primary: async () => { used += 1; return '{"ok":true}'; },
    invokeInference: async () => { throw new Error('must not be called'); },
  });
  assert.equal(out, '{"ok":true}');
  assert.equal(used, 1);
});

test('reviewWithFallback falls back to the direct model when the primary fails', async () => {
  const out = await reviewWithFallback('p', 's', {
    primary: async () => { throw new Error('Plugin meta-harness is inactive'); },
    invokeInference: async ({ messages }) => {
      assert.equal(messages.at(-1).role, 'user');
      return { ok: true, text: '{"contradicts":[]}' };
    },
  });
  assert.equal(out, '{"contradicts":[]}');
});

test('reviewWithFallback throws the primary error when both paths fail', async () => {
  await assert.rejects(() => reviewWithFallback('p', 's', {
    primary: async () => { throw new Error('primary-down'); },
    invokeInference: async () => { throw new Error('fallback-down'); },
  }), /primary-down/);
});

test('callReviewModel sends the system message and requires text', async () => {
  const seen = [];
  const out = await callReviewModel('hello', 'sys', {
    invokeInference: async (req) => { seen.push(req); return { ok: true, text: 'world' }; },
  });
  assert.equal(out, 'world');
  assert.equal(seen[0].messages[0].role, 'system');
  assert.equal(seen[0].messages[0].content, 'sys');
  assert.equal(seen[0].app, 'total-recall');
  assert.equal(seen[0].use, 'lessons');
  await assert.rejects(() => callReviewModel('p', 's', { invokeInference: async () => ({ ok: true, text: '' }) }), /no text/);
});

test('resetReviewModel is a no-op seam that keeps the module usable', () => {
  resetReviewModel();
  assert.equal(typeof resetReviewModel, 'function');
});
