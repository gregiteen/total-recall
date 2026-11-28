import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { publishPostThreadPageNote } from './page-note-analyzer.mjs';
import { createPageNote, listPageNotes, readPageNoteGraph, rebuildPageNoteIndex, searchPageNotes } from './page-notes.mjs';

const analysisId = 'completed-analysis-52';
const sourceRef = 'fixture-thread-45';
const page = 'https://manual.example.org/guide';
const author = { kind: 'pat', id: 'fixture-agent', label: 'Fixture agent' };
const summary = 'Torque specifications live in the appendix.';

describe('post-thread page note publication', () => {
  let root;
  let workspace;

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'page-note-analyzer-')));
    workspace = { id: 'project:aaec767c-5d0e-4da8-b595-3399035d605a', brainDir: root, name: 'Synthetic workspace' };
  });

  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  function approved(overrides = {}) {
    return { analysisId, workspaceId: workspace.id, sourceRef, status: 'completed', share: 'page-notes',
      selectedPage: page, noteText: summary, ...overrides };
  }

  it('publishes an authorized completion through the same writer as an agent and preserves the first note on replay', async () => {
    const context = { workspace, author };
    const existing = await createPageNote(context, { url: page, text: 'Compare the exploded drawing.' });
    const resolvePublication = vi.fn()
      .mockResolvedValueOnce(approved({ selectedPage: 'https://MANUAL.EXAMPLE.ORG/guide?fixture=synthetic#table' }))
      .mockResolvedValueOnce(approved({ noteText: 'Find torque settings in the appendix.' }));

    const saved = await publishPostThreadPageNote(analysisId, { workspace, resolvePublication });
    const replay = await publishPostThreadPageNote(analysisId, { workspace, resolvePublication });

    expect(saved).toMatchObject({ status: 'saved', note: { url: page, text: summary,
      author: { kind: 'analyzer', id: 'post-thread-analyzer' }, global: { slug: expect.any(String) } } });
    expect(saved.note.id).not.toBe(existing.id);
    expect(replay.note).toEqual(saved.note);
    expect(JSON.stringify(saved.note)).not.toContain(sourceRef);
    expect(JSON.stringify(saved.note)).not.toContain(analysisId);
    const record = fs.readFileSync(path.join(root, 'page-notes', 'memory-vault', 'facts', saved.note.global.slug + '.md'), 'utf8');
    expect(record).toMatch(/"source"\s*:\s*"[0-9a-f]{64}"/);
    expect(record).not.toContain(sourceRef);
    expect(record).not.toContain(analysisId);
    expect(record).not.toContain('?fixture=');
    expect(resolvePublication).toHaveBeenNthCalledWith(1, {
      analysisId, workspaceId: workspace.id, permission: 'page-notes:publish',
    });
    expect(resolvePublication).toHaveBeenCalledTimes(2);

    const { notes } = await listPageNotes(context, page);
    expect(notes.map(note => note.id)).toHaveLength(2);
    expect(notes.map(note => note.id)).toEqual(expect.arrayContaining([existing.id, saved.note.id]));
    const otherPage = await listPageNotes(context, 'https://manual.example.org/parts');
    expect(otherPage.notes).toEqual([]);
    expect((await searchPageNotes(context, 'torque')).map(note => note.id)).toEqual([saved.note.id]);

    const { edges } = await readPageNoteGraph(context);
    const analyzerEdges = edges.filter(edge => edge.source === saved.note.global.slug);
    expect(analyzerEdges.map(edge => edge.relation).sort()).toEqual(['about_page', 'authored_by', 'in_workspace']);
    expect(await rebuildPageNoteIndex(context)).toMatchObject({ notesIndexed: 2 });
    expect((await searchPageNotes(context, 'torque')).map(note => note.id)).toEqual([saved.note.id]);
  });

  it('ignores legacy or forged analysis context and does not treat metadata as authority', async () => {
    const resolvePublication = vi.fn();
    expect(await publishPostThreadPageNote(analysisId, { workspace })).toMatchObject({ status: 'skipped' });
    expect(await publishPostThreadPageNote({ analysisId, page, author }, { workspace, resolvePublication }))
      .toMatchObject({ status: 'skipped' });
    expect(resolvePublication).not.toHaveBeenCalled();
    expect(fs.readdirSync(root)).toEqual([]);
  });

  it.each([
    ['absent', null],
    ['cross-workspace', { workspaceId: 'project:639971a1-a407-4c72-98cf-632cfeea01d4' }],
    ['unshared', { share: 'private' }],
    ['unfinished', { status: 'running' }],
    ['wrong analysis', { analysisId: 'different-analysis' }],
    ['raw source path', { sourceRef: '/private/thread.jsonl' }],
  ])('denies an %s source without writing', async (_label, state) => {
    const result = await publishPostThreadPageNote(analysisId, { workspace, resolvePublication: async () => state && approved(state) });
    expect(result).toEqual({ status: 'skipped', reason: 'source-not-authorized' });
    expect(fs.readdirSync(root)).toEqual([]);
  });

  it.each(['chrome://settings/passwords', 'https://manual.example.org/login', 'https://manual.example.org/checkout'])
    ('denies ineligible page %s without writing', async selectedPage => {
      const result = await publishPostThreadPageNote(analysisId, { workspace,
        resolvePublication: async () => approved({ selectedPage }) });
      expect(result).toEqual({ status: 'skipped', reason: 'ineligible-page' });
      expect(fs.readdirSync(root)).toEqual([]);
    });

  it.each(['', 'multiple\nlines', 'See https://example.org/?ticket=fixture', 'Contact agent@example.org',
    'verification code 123456', '<script>fixture</script>', 'a'.repeat(241)])
    ('denies unsafe or empty summaries without writing (%j)', async noteText => {
      const result = await publishPostThreadPageNote(analysisId, { workspace,
        resolvePublication: async () => approved({ noteText }) });
      expect(result).toEqual({ status: 'skipped', reason: 'unsafe-or-empty-summary' });
      expect(fs.readdirSync(root)).toEqual([]);
    });
});
