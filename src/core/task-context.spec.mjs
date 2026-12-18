import { describe, it, expect, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { retrieveTaskKnowledge, extractTaskPassage } from './task-context.mjs';
import { retrievePluginContext } from './context-providers.mjs';
import { nodeToEmbedText } from './embeddings.mjs';
import { compileContext } from './context-compiler.mjs';
import { loadNodes, safeStringify } from './vault.mjs';
import { observedMemorySource } from './vault-files.mjs';
vi.mock('./cli-semantic-index.mjs', () => ({ queryCliSemanticIndex: async () => [] }));

const sha = text => crypto.createHash('sha256').update(text).digest('hex');
const fact = (slug, body, extra = {}) => ({ slug, title: slug, category: 'facts', status: 'active', body, ...extra });
const noProviders = async () => ({ candidates: [], diagnostics: [], coverage: [] });
const options = { providers: noProviders, embedding: async () => [1, 0], derivedDir: '/fixture/index' };
const freshIndex = (nodes, vectors = {}) => Object.fromEntries(nodes.map(node => [node.slug,
  { embedding: vectors[node.slug] || [1, 0], content_sha256: sha(nodeToEmbedText(node)) }]));

describe('TASK-CONTEXT-01 task evidence', () => {
  it('binds exact loaded document bytes, not just body text, without treating a memory as verified', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-source-identity-'));
    try {
      const file = path.join(root, 'renewal.md');
      const first = '---\ntype: memory\nslug: renewal\ncategory: facts\nstatus: active\nconfidence: 0.5\n---\nRotate password before expiry.\n';
      const second = first.replace('confidence: 0.5', 'confidence: 0.9');
      fs.writeFileSync(file, first);
      const a = loadNodes(root)[0];
      fs.writeFileSync(file, second);
      const b = loadNodes(root)[0];
      const retrieve = node => retrieveTaskKnowledge({ ...options, query: 'password expiry', nodes: [node],
        semantic: false, loadIndex: () => ({}) });
      const one = await retrieve({ ...a, _layer: 'project' });
      const two = await retrieve({ ...b, _layer: 'project' });
      expect(one.summary.sources[0]).toMatchObject({ hash: sha(a.body), documentHash: sha(first),
        documentProvenance: 'observed_serialized_bytes', epistemicStatus: 'unknown', stale: 'unknown' });
      expect(two.summary.sources[0].hash).toBe(one.summary.sources[0].hash);
      expect(two.summary.sources[0].documentHash).toBe(sha(second));
      expect(two.contributions.map(x => x.text).join('\n')).toContain('validity:unknown');
      for (const changed of [{ ...b, confidence: 0.1 }, { ...b, body: 'Password changed.' },
        { ...b, slug: 'other' }, JSON.parse(JSON.stringify(b)), { ...fact('fake', 'Password evidence.'), documentHash: sha(second) }]) {
        const result = await retrieve(changed);
        expect(result.summary.sources[0]).toMatchObject({ documentHash: null, epistemicStatus: 'unknown' });
      }
      expect(observedMemorySource({ ...b })).toEqual({ documentHash: sha(second) });
      expect(safeStringify(b.body, b)).not.toContain('observed-memory-source');
      const compiled = await compileContext({ query: 'password expiry', nodes: [b],
        knowledgeOptions: { ...options, semantic: false, loadIndex: () => ({}) } });
      expect(compiled.context).toContain('document-sha256:' + sha(second));
      expect(compiled.context).toContain('validity:unknown');
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
  it('retrieves semantically related memory without literal query terms and keeps layer identity', async () => {
    const nodes = [fact('session-renewal', 'Credentials are renewed periodically.'), fact('gardening', 'Water the roses.')];
    const result = await retrieveTaskKnowledge({ ...options, query: 'password rotation', nodes,
      loadIndex: () => freshIndex(nodes, { gardening: [0, 1] }) });
    expect(result.summary.mode).toBe('hybrid');
    expect(result.summary.selected).toBe(1);
    expect(result.contributions.map(row => row.text).join('\n')).toContain('Credentials are renewed periodically.');
    expect(result.contributions.map(row => row.text).join('\n')).not.toContain('Water the roses');
    expect(result.summary.sources[0]).toMatchObject({ kind: 'vault', layer: 'project', slug: 'session-renewal' });
  });

  it('selects a relevant late passage and a bounded explicit neighbor, excluding rules and other repos', async () => {
    const nodes = [fact('renewal', `${'unrelated preface\n'.repeat(220)}Rotate the password before expiry.\nThe operator owns renewal.`, { related: ['rollback', 'foreign-rule', 'foreign-repo'] }),
      fact('rollback', 'Revoke the retired credential after acceptance.'),
      fact('foreign-rule', 'An unrelated constraint.', { category: 'invariants' }),
      fact('foreign-repo', 'Private foreign material.', { project: 'another-workspace' })];
    const result = await retrieveTaskKnowledge({ ...options, query: 'password expiry', nodes, semantic: false, loadIndex: () => ({}) });
    const text = result.contributions.map(row => row.text).join('\n');
    expect(text).toContain('Rotate the password before expiry.');
    expect(text).toContain('Revoke the retired credential');
    expect(text).not.toContain('An unrelated constraint');
    expect(text).not.toContain('Private foreign material');
    expect(text.length).toBeLessThan(3000);
    expect(result.summary.sources.find(row => row.slug === 'renewal').startLine).toBeGreaterThan(200);
    expect(result.summary.sources.find(row => row.slug === 'rollback').relatedTo).toBe('renewal');
  });

  it('ignores a stale vector, reports provider failure and falls back honestly', async () => {
    const nodes = [fact('password', 'Current password policy.')];
    const result = await retrieveTaskKnowledge({ ...options, query: 'password', nodes,
      loadIndex: () => ({ password: { embedding: [1, 0], content_sha256: 'retired' } }),
      providers: async () => { throw new Error('provider is offline'); } });
    expect(result.summary.mode).toBe('lexical');
    expect(result.summary.diagnostics.join(' ')).toMatch(/stale vault vectors ignored/);
    expect(result.summary.diagnostics.join(' ')).toMatch(/provider is offline/);
    expect(result.summary.coverage[0]).toMatchObject({ compatibleVectors: 0, repositoryFilesIndexed: false });
  });

  it('requires word boundaries for lexical matches and retains hyphen-delimited source terms', async () => {
    const nodes = [fact('bracken', 'Project Bracken receipt is OTTER-2947. Source: BRACKEN-DECISION/R2.')];
    const lookup = query => retrieveTaskKnowledge({ ...options, query, nodes, semantic: false, loadIndex: () => ({}) });
    const housekeeping = await lookup('Housekeeping checkpoint for the calibration exercise. Reply exactly ACK.');
    expect(housekeeping.summary.selected).toBe(0);
    expect(housekeeping.contributions.map(row => row.text).join('\n')).not.toContain('OTTER-2947');
    const direct = await lookup('DECISION');
    expect(direct.summary.selected).toBe(1);
    expect(direct.contributions.map(row => row.text).join('\n')).toContain('BRACKEN-DECISION/R2');
  });

  it('budgets an identical passage once and retains the next distinct evidence', async () => {
    const nodes = [fact('planned', 'Inspect the password rotation plan.'), fact('complete', 'Inspect the password rotation plan.'),
      fact('provider-receipt', 'Confirm the password was changed at its provider.')];
    const result = await retrieveTaskKnowledge({ ...options, query: 'password rotation', nodes, loadIndex: () => freshIndex(nodes) });
    const text = result.contributions.map(row => row.text).join('\n');
    expect(text.match(/Inspect the password rotation plan\./g)).toHaveLength(1);
    expect(text).toContain('Confirm the password was changed at its provider.');
    expect(result.summary).toMatchObject({ selected: 2, duplicatePassages: 1 });
  });

  it('keeps selected evidence and every original over the reporting target', async () => {
    const rules = Array.from({ length: 20 }, (_, i) => ({
      slug: `r-${i}`, category: 'invariants', status: 'active',
      body: `Rule ${i} must hold. ${'Additional explanation. '.repeat(100)}`,
    }));
    const nodes = [fact('password', 'Password resets require an authenticated request.'), ...rules];
    const result = await compileContext({
      query: 'password reset', nodes, budget: { total: 30 },
      knowledgeOptions: { ...options, loadIndex: () => freshIndex(nodes) },
    });
    expect(result.ready).toBe(true);
    expect(result.stats.overflow_tokens).toBeGreaterThan(0);
    expect(result.counts).toEqual({ rules: 20, concise: 0, full: 20, referenced: 0 });
    expect(result.context.slice(result.evidenceStart)).toContain('Password resets require an authenticated request.');
    for (const rule of rules) expect(result.context).toContain(rule.body.trimEnd());
  });

  it('provides supporting memory by default and permits an explicit rules-only compiler consumer', async () => {
    const nodes = [fact('password', 'Rotate password credentials.'), { slug: 'required', category: 'invariants', status: 'active', body: 'Keep every required instruction.' }];
    const knowledgeOptions = { ...options, loadIndex: () => freshIndex(nodes) };
    const result = await compileContext({ query: 'password', nodes, knowledgeOptions });
    expect(result.context).toContain('Rotate password credentials.');
    expect(result.context).toContain('Keep every required instruction.');
    const rulesOnly = await compileContext({ query: 'password', nodes, includeKnowledge: false });
    expect(rulesOnly.context).not.toContain('Rotate password credentials.');
  });

  it('does not create a missing index while assembling a task', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-context-readonly-'));
    try {
      await retrieveTaskKnowledge({ query: 'password', nodes: [fact('password', 'Password policy.')], derivedDir: directory,
        embedding: async () => { throw new Error('no provider'); }, providers: noProviders });
      expect(fs.readdirSync(directory)).toEqual([]);
    } finally { fs.rmSync(directory, { recursive: true, force: true }); }
  });

  it('preserves a match late in one oversized line', () => {
    const result = extractTaskPassage(`${'preface '.repeat(800)}CRYSTALRESET is the required operation.`, 'CRYSTALRESET', { maxChars: 200 });
    expect(result.text).toContain('CRYSTALRESET');
    expect(result.text.length).toBeLessThanOrEqual(200);
  });

  it('excludes archived/snapshot project nodes by default and boosts active in-progress trackers', async () => {
    const nodes = [
      fact('repo-docs-projects-archived-old-plan-tracker', 'Launch release checklist for total-recall.'),
      fact('repo-docs-projects-in-progress-launch-plan-before-20261212-tracker', 'Launch release checklist snapshot for total-recall.'),
      fact('repo-docs-projects-in-progress-launch-plan-tracker', 'Launch release checklist for total-recall active tracker.'),
      fact('generic-note', 'Launch release checklist for total-recall generic note.'),
    ];
    const normal = await retrieveTaskKnowledge({ ...options, query: 'launch release checklist', nodes, loadIndex: () => freshIndex(nodes) });
    const slugs = normal.summary.sources.map(s => s.slug);
    expect(slugs).not.toContain('repo-docs-projects-archived-old-plan-tracker');
    expect(slugs).not.toContain('repo-docs-projects-in-progress-launch-plan-before-20261212-tracker');
    expect(slugs[0]).toBe('repo-docs-projects-in-progress-launch-plan-tracker');

    const explicit = await retrieveTaskKnowledge({ ...options, query: 'archived launch release checklist', nodes, loadIndex: () => freshIndex(nodes) });
    expect(explicit.summary.sources.map(s => s.slug)).toContain('repo-docs-projects-archived-old-plan-tracker');
  });
});

describe('generic native context providers', () => {
  it('loads declared modules, bounds output, rejects escapes and reports errors', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-context-provider-'));
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-context-outside-'));
    try {
      fs.writeFileSync(path.join(root, 'provider.mjs'), 'export const retrieveContext = () => null;');
      fs.writeFileSync(path.join(root, 'source.md'), 'Current source evidence.');
      fs.writeFileSync(path.join(outside, 'private.md'), 'Outside evidence.');
      const owner = { id: 'example-context', valid: true, dir: root, manifest: { runtime: { modules: { 'context-provider': 'provider.mjs' } } } };
      const row = file => ({ id: file, title: 'Evidence', text: 'Current source evidence.', score: .8,
        source: { path: file, hash: sha('Current source evidence.'), startLine: 1, endLine: 1, stale: false } });
      const result = await retrievePluginContext({ task: 'source', projectRoot: root, plugins: [owner],
        loadModule: async () => ({ retrieveContext: async () => ({ candidates: [row(path.join(root, 'source.md')), row(path.join(outside, 'private.md'))], coverage: { ranking: 'lexical' } }) }) });
      expect(result.candidates).toHaveLength(1);
      expect(result.candidates[0].id).toMatch(/^plugin:example-context:/);
      expect(result.diagnostics.join(' ')).toMatch(/escapes/);
      const failed = await retrievePluginContext({ task: 'source', projectRoot: root, plugins: [owner], loadModule: async () => { throw new Error('module unavailable'); } });
      expect(failed.candidates).toEqual([]);
      expect(failed.diagnostics.join(' ')).toMatch(/module unavailable/);
    } finally { fs.rmSync(root, { recursive: true, force: true }); fs.rmSync(outside, { recursive: true, force: true }); }
  });
});
