import { it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { rememberLessonRule } from './lesson-memory.mjs';
import { loadNodes } from './vault.mjs';
import { writeNodeValidatedAsync } from './validated-write.mjs';
import { fitsLessonReasoning } from './lesson-reasoning-windows.mjs';
let agent, brain;
beforeEach(() => { agent = fs.mkdtempSync(path.join(os.tmpdir(), 'lesson-remember-')); brain = path.join(agent, 'skills/total-recall'); });
afterEach(() => fs.rmSync(agent, { recursive: true, force: true }));
it('writes literal text and session provenance as a draft in the pinned brain when held', async () => {
  const options = { brainDir: brain, sharedBrain: brain, sourceRef: 's/turns/1-10', hold: true };
  const { slug } = await rememberLessonRule('Use tabs.', options);
  expect(slug).toMatch(/^lesson-rule-/);
  expect(loadNodes(path.join(brain, 'memory-vault'))).toMatchObject([
    { slug, status: 'draft', body: 'Use tabs.', source: { session_id: options.sourceRef } },
  ]);
  await expect(rememberLessonRule('Use tabs.', options)).resolves.toMatchObject({ slug, existing: true });
});
it('keeps the real remember hard limit and propagates its refusal without a canonical write', async () => {
  await expect(rememberLessonRule('X'.repeat(801), { brainDir: brain, sourceRef: 'fixture' })).rejects.toThrow('limit 800');
  // remember may create the empty vault folder at startup; the refusal must leave no memory file.
  const files = d => fs.existsSync(d) ? fs.readdirSync(d, { withFileTypes: true }).flatMap(e => e.isDirectory() ? files(path.join(d, e.name)) : [e.name]) : [];
  expect(files(path.join(brain, 'memory-vault')).filter(f => f.endsWith('.md'))).toEqual([]);
});
it('attaches a paraphrase and a proposed edit as evidence on the current rule', async () => {
  const vault = path.join(brain, 'memory-vault');
  const body = 'An operator must preserve a versioned copy before changing the production deployment.';
  expect((await writeNodeValidatedAsync({ slug: 'release-retention', title: 'Protect old releases', category: 'invariants', status: 'active', body }, vault)).success).toBe(true);
  const reason = vi.fn(async () => JSON.stringify({ id: 'local:release-retention', relationship: 'equivalent' }));
  const options = { brainDir: brain, sharedBrain: brain, reason, contradictionOptions: { reason: async () => '{"contradicts":[]}' } };
  const phrasing = 'Keep a tagged rollback copy before altering a live deploy.';
  for (let attempt = 0; attempt < 2; attempt++) {
    await expect(rememberLessonRule(phrasing, { ...options, sourceRef: 'fixture/turns/1-1' })).resolves.toMatchObject({ slug: 'release-retention', relationship: 'equivalent' });
  }
  reason.mockResolvedValue(JSON.stringify({ id: 'local:release-retention', relationship: 'proposed-edit' }));
  await rememberLessonRule('Keep the rollback copy for three days after activation.', { ...options, sourceRef: 'fixture/turns/2-2' });
  const nodes = loadNodes(vault);
  expect(nodes).toHaveLength(1);
  expect(nodes[0].body).toBe(body);
  expect(nodes[0].x_citations.filter(citation => citation.source?.startsWith('lesson-review'))).toEqual([
    { source: 'lesson-review', title: 'Supporting lesson', url: 'session://fixture/turns/1-1' },
    { source: 'lesson-review:proposed-edit', title: 'Keep the rollback copy for three days after activation.', url: 'session://fixture/turns/2-2' },
  ]);
});

it('compares every active rule across admitted request windows', async () => {
  const vault = path.join(brain, 'memory-vault');
  const directives = Array.from({ length: 17 }, (_, index) => ({
    slug: `guide-${index}`, category: 'invariants', title: `Fixture guide ${index}`, status: 'active',
    body: `Guide ${index} ${('é 🧭\\\n').repeat(1_000)} End ${index}`,
  }));
  for (const rule of directives) expect((await writeNodeValidatedAsync(rule, vault, { allowLong: true })).success).toBe(true);
  const reason = vi.fn(async (prompt, system) => {
    expect(fitsLessonReasoning(prompt, system)).toBe(true);
    return JSON.stringify({ id: null });
  });
  await rememberLessonRule('Record each reviewed change.', { brainDir: brain, sharedBrain: brain, reason, sourceRef: 'fixture' });
  expect(reason.mock.calls.length).toBeGreaterThan(1);
  const seen = reason.mock.calls.flatMap(([prompt]) => JSON.parse(prompt).rules);
  expect(seen.map(rule => rule.id).sort()).toEqual(directives.map(rule => `local:${rule.slug}`).sort());
  expect(seen.every(rule => rule.directive.endsWith(rule.id.replace('local:guide-', 'End ')))).toBe(true);
});
