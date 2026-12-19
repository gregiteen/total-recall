import { test } from 'node:test';
import assert from 'node:assert/strict';
import { filterExistingCommandGaps } from './post-mortem.mjs';

// Use a tiny projectRoot whose harvest yields only root-level verbs? harvest reads the real
// catalog; instead assert the shapes and the exact-name drop with the live CLI index.
test('filterExistingCommandGaps drops exact command names that exist', async () => {
  const gaps = [
    { name: 'csearch', description: 'search the web' },
    { name: 'zzz-not-a-command-xyz', description: 'frobnicate widgets with a custom flux' },
  ];
  const kept = await filterExistingCommandGaps(gaps, { projectRoot: process.cwd() });
  assert.ok(!kept.some(g => g.name === 'csearch'), 'existing exact command name must be dropped');
});

test('filterExistingCommandGaps keeps gaps when the list is empty', async () => {
  assert.deepEqual(await filterExistingCommandGaps([], { projectRoot: process.cwd() }), []);
  assert.deepEqual(await filterExistingCommandGaps(null, { projectRoot: process.cwd() }), null);
});
