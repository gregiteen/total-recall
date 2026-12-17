import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import matter from 'gray-matter';
import edit, { applyEdit, findNodeFile, parseEditArgs, directReviewRequest, directReviewVerdict } from './edit.mjs';

vi.mock('../core/runtime.mjs', () => ({ callIncludedPlanRuntime: async () => '{"contradicts":[]}' }));

const baseNode = {
  type: 'memory',
  slug: 'anti-patterns-abc12345',
  category: 'anti-patterns',
  title: 'Old title',
  description: 'Old title',
  status: 'active',
  confidence: 1,
  importance: 3,
  created: '2026-09-01T00:00:00.000Z',
  updated: '2026-09-01T00:00:00.000Z',
  modality: 'should',
  tags: ['a'],
  body: 'Old body.',
};

describe('parseEditArgs', () => {
  it('reads the slug, body and options', () => {
    const parsed = parseEditArgs([
      'my-rule', 'New body.', '--priority', 'absolute', '-m', 'must', '-i', '5', '--tags', 'x, y', '--no-compile',
    ]);
    expect(parsed.slug).toBe('my-rule');
    expect(parsed.body).toBe('New body.');
    expect(parsed.noCompile).toBe(true);
    expect(parsed.changes).toEqual({ priority: 'absolute', modality: 'must', importance: 5, tags: ['x', 'y'] });
  });

  it('allows options without a body and bodies that start with a dash', () => {
    expect(parseEditArgs(['s', '--title', 'T']).body).toBeUndefined();
    expect(parseEditArgs(['s', '- a list item']).body).toBe('- a list item');
    expect(parseEditArgs(['s', '-']).body).toBe('-');
  });

  it('rejects invalid values and unknown options', () => {
    expect(() => parseEditArgs(['s', '--importance', '9'])).toThrow(/1 to 5/);
    expect(() => parseEditArgs(['s', '--priority', 'urgent'])).toThrow(/--priority/);
    expect(() => parseEditArgs(['s', '--modality', 'maybe'])).toThrow(/--modality/);
    expect(() => parseEditArgs(['s', '--bogus'])).toThrow(/Unknown option/);
    expect(() => parseEditArgs(['s', '--title'])).toThrow(/requires a value/);
    expect(() => parseEditArgs(['s', 'one', 'two'])).toThrow(/single argument/);
  });
});

describe('direct rule review', () => {
  const prompt = JSON.stringify({ candidate: { slug: 'new', text: 'Keep logs.' }, neighbours: [{ slug: 'old', text: 'Delete logs.' }], skillText: [] });
  const request = directReviewRequest(prompt, 'review');
  const receipt = { request_sha256: request.request_sha256, reviewer: 'direct reviewer', operator_approval: 'explicit instruction', assessments: [{ slug: 'old', disposition: 'conflict', rationale: 'Opposite requirements.', quote_new: 'Keep logs.', quote_old: 'Delete logs.' }] };
  it('returns grounded conflicts rather than overriding the existing gate', () => {
    expect(directReviewVerdict(request, receipt)).toEqual({ contradicts: [{ slug: 'old', quote_new: 'Keep logs.', quote_old: 'Delete logs.' }] });
  });
  it('rejects stale, incomplete, fabricated and duplicate reviews', () => {
    expect(() => directReviewVerdict(request, { ...receipt, request_sha256: 'stale' })).toThrow(/stale/);
    expect(() => directReviewVerdict(request, { ...receipt, assessments: [] })).toThrow(/every supplied source/);
    expect(() => directReviewVerdict(request, { ...receipt, assessments: [{ ...receipt.assessments[0], quote_old: 'invented' }] })).toThrow(/exact excerpts/);
    expect(() => directReviewVerdict(request, { ...receipt, assessments: [...receipt.assessments, ...receipt.assessments] })).toThrow(/Invalid/);
    expect(() => parseEditArgs(['rule', '--review-request', '--review-file', 'r.json'])).toThrow(/not both/);
  });
});

describe('applyEdit', () => {
  const now = '2026-09-26T12:00:00.000Z';

  it('changes only the given fields and stamps updated', () => {
    const { node, changed } = applyEdit(baseNode, { body: 'New body.', changes: { importance: 5 } }, now);
    expect(changed).toEqual(['body', 'importance']);
    expect(node.body).toBe('New body.');
    expect(node.importance).toBe(5);
    expect(node.slug).toBe(baseNode.slug);
    expect(node.created).toBe(baseNode.created);
    expect(node.updated).toBe(now);
  });

  it('reports no change when nothing differs', () => {
    const { node, changed } = applyEdit(baseNode, { body: ' Old body. ', changes: { importance: 3 } }, now);
    expect(changed).toEqual([]);
    expect(node.updated).toBe(baseNode.updated);
  });

  it('keeps description in step with a title it mirrored', () => {
    const { node } = applyEdit(baseNode, { changes: { title: 'New title' } }, now);
    expect(node.description).toBe('New title');
  });

  it('sets immutable with absolute priority and clears it otherwise', () => {
    const absolute = applyEdit(baseNode, { changes: { priority: 'absolute' } }, now).node;
    expect(absolute.immutable).toBe(true);
    const normal = applyEdit(absolute, { changes: { priority: 'normal' } }, now).node;
    expect(normal.immutable).toBeUndefined();
  });
});

describe('edit command', () => {
  let home;
  let cwd;
  let prevAgentDir;
  let vaultDir;

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-edit-'));
    prevAgentDir = process.env.AGENT_DIR;
    process.env.AGENT_DIR = path.join(home, '.agent');
    vaultDir = path.join(home, '.agent', 'skills', 'total-recall', 'memory-vault');
    fs.mkdirSync(path.join(vaultDir, 'anti-patterns'), { recursive: true });
    const { body, ...data } = baseNode;
    fs.writeFileSync(path.join(vaultDir, 'anti-patterns', `${baseNode.slug}.md`), matter.stringify(`${body}\n`, data));
    cwd = process.cwd();
    process.chdir(home);
    process.exitCode = undefined;
  });

  afterEach(() => {
    process.chdir(cwd);
    if (prevAgentDir === undefined) delete process.env.AGENT_DIR;
    else process.env.AGENT_DIR = prevAgentDir;
    fs.rmSync(home, { recursive: true, force: true });
    process.exitCode = undefined;
  });

  it('finds a node file in any category', () => {
    expect(findNodeFile(baseNode.slug, vaultDir)).toBe(path.join(vaultDir, 'anti-patterns', `${baseNode.slug}.md`));
    expect(findNodeFile('missing', vaultDir)).toBeNull();
    expect(findNodeFile('../escape', vaultDir)).toBeNull();
  });

  it('rewrites the node in place under the same slug', async () => {
    await edit([baseNode.slug, 'New body.', '--priority', 'absolute', '--global', '--no-compile']);
    expect(process.exitCode).toBeUndefined();
    const files = fs.readdirSync(path.join(vaultDir, 'anti-patterns'));
    expect(files).toEqual([`${baseNode.slug}.md`]);
    const { data, content } = matter(fs.readFileSync(path.join(vaultDir, 'anti-patterns', files[0]), 'utf8'));
    expect(content.trim()).toBe('New body.');
    expect(data.priority).toBe('absolute');
    expect(data.immutable).toBe(true);
    expect(data.created).toBe(baseNode.created);
  });

  it('never activates a revision from a self-asserted direct review file', async () => {
    const file = path.join(vaultDir, 'anti-patterns', `${baseNode.slug}.md`);
    const before = fs.readFileSync(file, 'utf8');
    const receiptFile = path.join(vaultDir, 'review-fixture.json');
    fs.writeFileSync(receiptFile, JSON.stringify({ reviewer: 'agent', operator_approval: 'approved', assessments: [] }));
    await edit([baseNode.slug, 'Unapproved revision.', '--review-file', receiptFile, '--global', '--no-compile']);
    expect(process.exitCode).toBe(1);
    expect(fs.readFileSync(file, 'utf8')).toBe(before);
    expect(fs.readdirSync(path.dirname(file))).toEqual([`${baseNode.slug}.md`]);
  });

  it('denies activation even with a matching, complete, compatible review receipt', async () => {
    const file = path.join(vaultDir, 'anti-patterns', `${baseNode.slug}.md`);
    const before = fs.readFileSync(file, 'utf8');
    writeRule('anti-patterns-def67890', 'Old title. Keep the old body.');
    const args = [baseNode.slug, 'Old title. Proposed body.', '--global', '--no-compile'];
    const output = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await edit([...args, '--review-request']);
      const request = JSON.parse(output.mock.calls.at(-1)[0]);
      expect(request.request_sha256).toMatch(/^[a-f0-9]{64}$/);
      const sources = [...request.neighbours, ...request.skillText];
      expect(sources.length).toBeGreaterThan(0);
      const receiptFile = path.join(home, 'matching-review.json');
      fs.writeFileSync(receiptFile, JSON.stringify({request_sha256: request.request_sha256, reviewer: 'agent', operator_approval: 'approved', assessments: sources.map(({slug}) => ({slug, disposition: 'compatible', rationale: 'claimed compatible'}))}));
      await edit([...args, '--review-file', receiptFile]);
      expect(JSON.parse(output.mock.calls.at(-1)[0])).toMatchObject({review_validated:true, activation_authorized:false});
      expect(process.exitCode).toBe(1);
      expect(fs.readFileSync(file, 'utf8')).toBe(before);
      expect(fs.readdirSync(path.dirname(file)).sort()).toEqual([`${baseNode.slug}.md`, 'anti-patterns-def67890.md'].sort());
    } finally { output.mockRestore(); }
  });

  it('fails for an unknown slug', async () => {
    await edit(['nope', 'x', '--global', '--no-compile']);
    expect(process.exitCode).toBe(1);
  });

  const writeRule = (slug, body) => {
    const { body: _, ...data } = { ...baseNode, slug };
    fs.writeFileSync(path.join(vaultDir, 'anti-patterns', `${slug}.md`), matter.stringify(`${body}\n`, data));
  };
  const readRule = slug => matter(fs.readFileSync(path.join(vaultDir, 'anti-patterns', `${slug}.md`), 'utf8')).data;

  it('links a node to its successor and takes it out of force', async () => {
    writeRule('anti-patterns-def67890', 'Corrected body.');
    await edit([baseNode.slug, '--superseded-by', 'anti-patterns-def67890', '--global', '--no-compile']);
    expect(process.exitCode).toBeUndefined();
    const data = readRule(baseNode.slug);
    expect(data.superseded_by).toBe('anti-patterns-def67890');
    expect(data.status).toBe('deprecated');
    expect(readRule('anti-patterns-def67890').status).toBe('active');
  });

  it('clears the link with none', async () => {
    writeRule('anti-patterns-def67890', 'Corrected body.');
    await edit([baseNode.slug, '--superseded-by', 'anti-patterns-def67890', '--status', 'archived', '--global', '--no-compile']);
    expect(readRule(baseNode.slug).status).toBe('archived');
    await edit([baseNode.slug, '--superseded-by', 'none', '--status', 'active', '--global', '--no-compile']);
    expect(process.exitCode).toBeUndefined();
    expect(readRule(baseNode.slug).superseded_by).toBeNull();
    expect(readRule(baseNode.slug).status).toBe('active');
  });

  it('refuses a missing successor and leaves the node unchanged', async () => {
    const before = fs.readFileSync(path.join(vaultDir, 'anti-patterns', `${baseNode.slug}.md`), 'utf8');
    await edit([baseNode.slug, '--superseded-by', 'no-such-rule', '--global', '--no-compile']);
    expect(process.exitCode).toBe(1);
    expect(fs.readFileSync(path.join(vaultDir, 'anti-patterns', `${baseNode.slug}.md`), 'utf8')).toBe(before);
  });
});

describe('parseEditArgs --superseded-by', () => {
  it('refuses self-supersession, an active status and an unsafe slug', () => {
    expect(() => parseEditArgs(['a', '--superseded-by', 'a'])).toThrow('cannot supersede itself');
    expect(() => parseEditArgs(['a', '--superseded-by', 'b', '--status', 'active'])).toThrow('cannot stay active');
    expect(() => parseEditArgs(['a', '--superseded-by', '../x'])).toThrow('memory slug or none');
    expect(parseEditArgs(['a', '--superseded-by', 'b']).changes).toEqual({ superseded_by: 'b', status: 'deprecated' });
  });
});

describe('edit --routes-to-skills (R-RB10)', () => {
  it('reads a skill list, and none clears it', () => {
    expect(parseEditArgs(['r', '--routes-to-skills', 'Plugin, security']).changes.routes_to_skills).toEqual(['plugin', 'security']);
    const cleared = parseEditArgs(['r', '--routes-to-skills', 'none']);
    expect(Object.hasOwn(cleared.changes, 'routes_to_skills')).toBe(true);
    expect(cleared.changes.routes_to_skills).toBeUndefined();
    expect(() => parseEditArgs(['r', '--routes-to-skills', 'bad id!'])).toThrow('skill ids');
    expect(() => parseEditArgs(['r', '--routes-to-skills', ','])).toThrow('skill ids');
  });
  it('sets and removes the field on the node', () => {
    const routed = applyEdit(baseNode, { changes: { routes_to_skills: ['plugin'] } });
    expect(routed.node.routes_to_skills).toEqual(['plugin']);
    expect(routed.changed).toEqual(['routes_to_skills']);
    const cleared = applyEdit(routed.node, { changes: { routes_to_skills: undefined } });
    expect('routes_to_skills' in cleared.node).toBe(false);
    expect(cleared.changed).toEqual(['routes_to_skills']);
    expect(applyEdit(baseNode, { changes: { routes_to_skills: undefined } }).changed).toEqual([]);
  });
});
