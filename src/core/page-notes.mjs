import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { normalizePageNoteUrl } from './page-note-url.mjs';
import { createMemoryNode, loadNodes } from './vault.mjs';
import { writeNodeValidatedAsync } from './validated-write.mjs';
import { findVfsDocumentByPath, listVfsDocumentsUnder } from './vfs-documents.mjs';
import { atomicWrite } from './vault-files.mjs';
import { inferMemoryLayer } from './memory-layers.mjs';
import { buildLocalSearchIndex, fastSearch } from './fast-recall.mjs';

const noteTag = 'workspace-page-note';
const noteId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const principalId = /^[a-zA-Z0-9_:.\/-]{1,160}$/;
const activeWrites = new Map();
const problem = (status, message) => Object.assign(new Error(message), { status });
const qualified = (kind, identity) => kind + '-' + digest(JSON.stringify(identity)).slice(0, 32);

function digest(value) {
  return createHash('sha256').update(value).digest('hex');
}

function noteValue(text) {
  if (typeof text !== 'string' || !text.trim() || text.length > 1200 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(text)) {
    throw problem(400, 'Page note text must contain 1–1200 plain-text characters.');
  }
  return text.trim();
}

function slugFor(id) {
  if (typeof id !== 'string' || !noteId.test(id)) throw problem(404, 'Page note was not found.');
  return 'page-note-' + id;
}

function storeFor({ workspace, author } = {}) {
  const id = workspace?.id;
  if ((id !== 'global' && (typeof id !== 'string' || !id.startsWith('project:') || !noteId.test(id.slice(8)))) ||
      typeof workspace?.name !== 'string' || !path.isAbsolute(workspace.brainDir || '') ||
      !author || !['pat', 'dashboard', 'analyzer'].includes(author.kind) || !principalId.test(author.id || '') ||
      typeof author.label !== 'string' || !author.label.trim() || author.label.length > 160) {
    throw problem(403, 'A verified workspace and author are required.');
  }
  const root = path.join(fs.realpathSync(workspace.brainDir), 'page-notes');
  const vaultDir = path.join(root, 'memory-vault');
  const derivedDir = path.join(root, 'memory-derived');
  for (const [target, directory] of [
    [root, true], [vaultDir, true], [derivedDir, true], [path.join(vaultDir, 'facts'), true],
    [path.join(derivedDir, 'graph-index.jsonl'), false], [path.join(derivedDir, 'local-search.json'), false],
  ]) {
    try {
      const stat = fs.lstatSync(target);
      if ((directory ? !stat.isDirectory() : !stat.isFile()) || fs.realpathSync(target) !== target) {
        throw problem(503, 'Page Notes storage is unavailable.');
      }
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  return { workspace, author, root, vaultDir, derivedDir };
}

function parseNote(doc) {
  if (doc?.type !== 'memory' || !doc.tags?.includes(noteTag)) return null;
  try {
    const note = JSON.parse(doc.body);
    if (!noteId.test(note.id) || doc.slug !== slugFor(note.id)) return null;
    return { ...note, status: doc.status };
  } catch {
    return null;
  }
}

function readNote(store, id, { archive = false } = {}) {
  const relative = 'facts/' + slugFor(id) + '.md';
  const file = path.join(store.vaultDir, relative);
  let before;
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || fs.realpathSync(file) !== file) throw problem(503, 'Page Notes storage is unavailable.');
    before = digest(fs.readFileSync(file));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  const note = parseNote(findVfsDocumentByPath(relative, store.vaultDir));
  return note && (archive || note.status === 'active') ? { note, before } : null;
}

function canEdit(note, store, canWrite) {
  return canWrite && (store.author.kind === 'dashboard' ||
    (note.author.kind === store.author.kind && note.author.id === store.author.id));
}

function result(note, store, canWrite = true) {
  return {
    id: note.id, url: note.url, text: note.text, author: note.author, status: note.status,
    createdAt: note.createdAt, updatedAt: note.updatedAt,
    canEdit: note.status === 'active' && canEdit(note, store, canWrite),
    global: { slug: slugFor(note.id), workspaceId: store.workspace.id, url: '/api/page-notes/' + note.id },
  };
}

function graphEdges(note, workspace) {
  const source = slugFor(note.id);
  return [
    { source, target: qualified('page', note.url), relation: 'about_page', type: 'page', label: note.url },
    { source, target: qualified('author', [note.author.kind, note.author.id]), relation: 'authored_by', type: 'author', label: note.author.label },
    { source, target: qualified('workspace', workspace.id), relation: 'in_workspace', type: 'workspace', label: workspace.name },
  ];
}

function rebuild(store) {
  const nodes = loadNodes(store.vaultDir).filter(doc => doc.status === 'active' && parseNote(doc));
  const graph = nodes.map(node => {
    const edges = graphEdges(parseNote(node), store.workspace);
    return {
      slug: node.slug, title: node.title, category: node.category, status: node.status,
      confidence: node.confidence, tags: node.tags, memory_layer: inferMemoryLayer(node),
      links: edges.map(edge => edge.target), typed_links: edges,
    };
  });
  fs.mkdirSync(store.derivedDir, { recursive: true });
  atomicWrite(path.join(store.derivedDir, 'graph-index.jsonl'), graph.map(node => JSON.stringify(node)).join('\n'));
  buildLocalSearchIndex(nodes.map(doc => ({ ...doc, body: parseNote(doc).text })), store);
  return graph;
}

function withWrite(store, callback) {
  const previous = activeWrites.get(store.root) || Promise.resolve();
  const pending = previous.catch(() => {}).then(callback).finally(() => {
    if (activeWrites.get(store.root) === pending) activeWrites.delete(store.root);
  });
  activeWrites.set(store.root, pending);
  return pending;
}

async function write(store, note, before) {
  const node = createMemoryNode({
    slug: slugFor(note.id), title: 'Page note for ' + note.url, category: 'facts', content: JSON.stringify(note),
  });
  Object.assign(node, {
    status: note.status, created: note.createdAt, updated: note.updatedAt, modality: 'descriptive', tags: [noteTag],
    related: graphEdges(note, store.workspace).map(edge => edge.target),
  });
  fs.mkdirSync(store.vaultDir, { recursive: true, mode: 0o700 });
  const outcome = await writeNodeValidatedAsync(node, store.vaultDir, {
    expectedBeforeHash: before,
    workspaceId: store.workspace.id.replace(':', '-'),
    allowLong: true,
  });
  if (!outcome.success) {
    if (outcome.error?.code === 'version_conflict' || outcome.code === 'version_conflict') {
      throw problem(409, 'The page note changed. Refresh and try again.');
    }
    throw problem(503, 'The Page Notes record could not be saved by SSSS.');
  }
  rebuild(store);
  return result(note, store);
}

/** Server and analyzer callers pass trusted, already-authorized provenance. */
export async function createPageNote(context, { url, text }, { sourceId } = {}) {
  const store = storeFor(context);
  const page = normalizePageNoteUrl(url);
  const body = noteValue(text);
  if (sourceId !== undefined && (typeof sourceId !== 'string' || !principalId.test(sourceId))) {
    throw problem(400, 'The Page Notes source identifier is invalid.');
  }
  const hash = sourceId && digest(JSON.stringify([store.workspace.id, store.author.kind, store.author.id, page, sourceId]));
  const id = hash
    ? [hash.slice(0, 8), hash.slice(8, 12), hash.slice(12, 16), hash.slice(16, 20), hash.slice(20, 32)].join('-')
    : randomUUID();
  return withWrite(store, async () => {
    const existing = readNote(store, id, { archive: true });
    if (existing) {
      rebuild(store);
      return result(existing.note, store);
    }
    const now = new Date().toISOString();
    try {
      return await write(store, {
        id, url: page, text: body, author: store.author, createdAt: now, updatedAt: now, status: 'active',
        ...(sourceId === undefined ? {} : { source: digest(sourceId) }),
      }, null);
    } catch (error) {
      if (error.status !== 409 || sourceId === undefined) throw error;
      const replay = readNote(store, id, { archive: true });
      if (!replay) throw error;
      rebuild(store);
      return result(replay.note, store);
    }
  });
}

export function listPageNotes(context, value, { canWrite = false } = {}) {
  const store = storeFor(context);
  const url = normalizePageNoteUrl(value);
  const notes = listVfsDocumentsUnder('facts', store.vaultDir).map(parseNote)
    .filter(note => note?.status === 'active' && note.url === url)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id));
  return { notes: notes.map(note => result(note, store, canWrite)), page: { url }, destination: store.workspace.name };
}

export function getPageNote(context, id, { canWrite = false } = {}) {
  const store = storeFor(context);
  const current = readNote(store, id);
  if (!current) throw problem(404, 'Page note was not found.');
  return result(current.note, store, canWrite);
}

export function searchPageNotes(context, query, { canWrite = false } = {}) {
  const store = storeFor(context);
  if (typeof query !== 'string' || !query.trim() || query.length > 200) throw problem(400, 'Use 1–200 characters to search.');
  const hits = fastSearch(query, { ...store, fullText: true, tags: [noteTag], top_k: 20 });
  return hits.map(hit => readNote(store, hit.slug.slice('page-note-'.length))?.note)
    .filter(Boolean).map(note => result(note, store, canWrite));
}

export function readPageNoteGraph(context) {
  const store = storeFor(context);
  const filename = path.join(store.derivedDir, 'graph-index.jsonl');
  try {
    const notes = fs.readFileSync(filename, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line))
      .filter(record => readNote(store, record.slug.slice('page-note-'.length)));
    const targets = new Map();
    const edges = notes.flatMap(note => note.typed_links);
    for (const edge of edges) targets.set(edge.target, { slug: edge.target, title: edge.label, type: edge.type });
    return { nodes: [...notes, ...targets.values()], edges };
  } catch (error) {
    if (error.code === 'ENOENT') return { nodes: [], edges: [] };
    throw error;
  }
}

export function rebuildPageNoteIndex(context) {
  const store = storeFor(context);
  return withWrite(store, () => ({ notesIndexed: rebuild(store).length }));
}

export function updatePageNote(context, id, { url, text }, { archive = false } = {}) {
  const store = storeFor(context);
  const page = normalizePageNoteUrl(url);
  const body = archive ? undefined : noteValue(text);
  slugFor(id);
  return withWrite(store, async () => {
    const current = readNote(store, id, { archive });
    if (!current || current.note.url !== page) throw problem(404, 'Page note was not found.');
    if (!canEdit(current.note, store, true)) throw problem(403, 'Only the note author or dashboard operator may change this note.');
    const status = archive ? 'superseded' : 'active';
    if (current.note.status === status && (archive || current.note.text === body)) {
      rebuild(store);
      return result(current.note, store);
    }
    return write(store, {
      ...current.note, status, text: body ?? current.note.text, updatedAt: new Date().toISOString(),
    }, current.before);
  });
}
