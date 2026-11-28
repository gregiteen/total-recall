import { it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { rememberLessonRule, DUPLICATE_RULE_EXIT_CODE } from './lesson-memory.mjs';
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
  expect(args).toContain('draft'); expect(args).toContain('--draft-if-similar'); expect(opts.env.AGENT_DIR).toBe(agent);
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
it('keeps a lesson that contradicts an active rule as a draft through the real remember command', async () => {
  const rules = path.join(brain, 'memory-vault/invariants');
  fs.mkdirSync(rules, { recursive: true });
  const active = path.join(rules, 'share-over-mesh.md');
  fs.writeFileSync(active, '---\ntype: memory\nslug: share-over-mesh\ncategory: invariants\ntitle: Sharing\nstatus: active\nschema_version: 2\n---\nShare every plugin between owner machines over the private mesh network.\n');
  const result = await rememberLessonRule('Never share any plugin between owner machines over the private mesh network.', { brainDir: brain, sourceRef: 'fixture' });
  const saved = fs.readFileSync(path.join(rules, `${result.slug}.md`), 'utf8');
  expect(result.duplicate).toBeUndefined();
  expect(saved).toContain('Never share any plugin');
  expect(saved).toMatch(/status: draft/);
  expect(saved).toContain('share-over-mesh');
  expect(fs.readFileSync(active, 'utf8')).toMatch(/status: active/);
}, 120_000);
it('still fails on any other remember refusal', async () => {
  const execute = vi.fn((binary, args, opts, done) => done(new Error('exit 1'), '', 'Validation failed: title'));
  await expect(rememberLessonRule('Use tabs.', { brainDir: brain, sourceRef: 'fixture', execute })).rejects.toThrow('Lesson remember failed: Validation failed: title');
});
