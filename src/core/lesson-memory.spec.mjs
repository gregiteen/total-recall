import { it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { rememberLessonRule, DUPLICATE_RULE_EXIT_CODE } from './lesson-memory.mjs';
import { loadNodes } from './vault.mjs';
import { writeNodeValidatedAsync } from './validated-write.mjs';
import { fitsLessonReasoning } from './lesson-reasoning-windows.mjs';
let agent, brain;
beforeEach(() => { agent = fs.mkdtempSync(path.join(os.tmpdir(), 'lesson-remember-')); brain = path.join(agent, 'skills/total-recall'); });
afterEach(() => fs.rmSync(agent, { recursive: true, force: true }));
it('calls remember with literal content, a pinned brain, provenance and guarded draft status', async () => {
  const execute = vi.fn((binary, args, opts, done) => done(null, 'saved', ''));
  const result = await rememberLessonRule('Use tabs.', { brainDir: brain, sourceRef: 's/turns/1-10', hold: true, execute });
  expect(result.slug).toMatch(/^lesson-rule-/);
  const [, args, opts] = execute.mock.calls[0];
  expect(args.slice(1, 4)).toEqual(['remember', 'invariant', 'Use tabs.']);
  expect(args).not.toContain('--allow-long'); expect(args).not.toContain('--force');
  expect(args).toContain('draft'); expect(opts.env.AGENT_DIR).toBe(agent);
  expect(opts.env.TR_SESSION_ID).toBe('s/turns/1-10');
});
it('keeps the real remember hard limit and propagates its refusal without a canonical write', async () => {
  await expect(rememberLessonRule('X'.repeat(801), { brainDir: brain, sourceRef: 'fixture' })).rejects.toThrow('limit 800');
  // remember may create the empty vault folder at startup; the refusal must leave no memory file.
  const files = d => fs.existsSync(d) ? fs.readdirSync(d, { withFileTypes: true }).flatMap(e => e.isDirectory() ? files(path.join(d, e.name)) : [e.name]) : [];
  expect(files(path.join(brain, 'memory-vault')).filter(f => f.endsWith('.md'))).toEqual([]);
});
const exitWith = code => Object.assign(new Error(`Lesson remember failed: exited ${code}`), { code, exitCode: code });
it('resolves a duplicate as already saved when remember exits with the duplicate code', async () => {
  const execute = vi.fn((binary, args, opts, done) => done(exitWith(DUPLICATE_RULE_EXIT_CODE), '', 'Rule already exists'));
  const result = await rememberLessonRule('Use tabs.', { brainDir: brain, sourceRef: 's/turns/1-10', execute });
  expect(DUPLICATE_RULE_EXIT_CODE).toBe(3);
  expect(result).toMatchObject({ duplicate: true });
  expect(result.slug).toMatch(/^lesson-rule-/);
  expect(execute).toHaveBeenCalledTimes(1);
});
it('rejects every other remember failure, including a generic exit code 1', async () => {
  const execute = vi.fn((binary, args, opts, done) => done(exitWith(1), '', 'validation failed'));
  await expect(rememberLessonRule('Use tabs.', { brainDir: brain, sourceRef: 's/turns/1-10', execute })).rejects.toThrow('Lesson remember failed');
  const killed = vi.fn((binary, args, opts, done) => done(Object.assign(new Error('killed'), { code: 'ETIMEDOUT' }), '', ''));
  await expect(rememberLessonRule('Use tabs.', { brainDir: brain, sourceRef: 's/turns/1-10', execute: killed })).rejects.toThrow('Lesson remember failed');
});

it('attaches a paraphrase and a proposed edit as evidence on the current rule', async () => {
  const vault = path.join(brain, 'memory-vault');
  const body = 'An operator must preserve a versioned copy before changing the production deployment.';
  expect((await writeNodeValidatedAsync({ slug: 'release-retention', title: 'Protect old releases', category: 'invariants', status: 'active', body }, vault)).success).toBe(true);
  const execute = vi.fn();
  const reason = vi.fn(async () => JSON.stringify({ id: 'local:release-retention', relationship: 'equivalent' }));
  const options = { brainDir: brain, sharedBrain: brain, execute, reason };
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
  expect(execute).not.toHaveBeenCalled();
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
  const execute = vi.fn((binary, args, opts, done) => done(null, '', ''));
  await rememberLessonRule('Record each reviewed change.', { brainDir: brain, sharedBrain: brain, reason, execute, sourceRef: 'fixture' });
  expect(reason.mock.calls.length).toBeGreaterThan(1);
  const seen = reason.mock.calls.flatMap(([prompt]) => JSON.parse(prompt).rules);
  expect(seen.map(rule => rule.id).sort()).toEqual(directives.map(rule => `local:${rule.slug}`).sort());
  expect(seen.every(rule => rule.directive.endsWith(rule.id.replace('local:guide-', 'End ')))).toBe(true);
});
