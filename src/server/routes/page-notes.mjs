import { Router } from 'express';
import {
  createPageNote, getPageNote, listPageNotes, readPageNoteGraph,
  rebuildPageNoteIndex, searchPageNotes, updatePageNote,
} from '../../core/page-notes.mjs';
import { readProjectId } from '../../core/project-id.mjs';

const problem = (status, message) => Object.assign(new Error(message), { status });
const pageNotesId = 'x-total-recall-brain';
const requestIdPattern = /^[a-zA-Z0-9_-]{8,96}$/;

export function createPageNotesRouter({ requireAuth, requireScope, resolveTargets, keyHasScope }) {
  const router = Router();

  function context(req) {
    const auth = req.auth;
    if (!auth || auth.local || !['pat', 'dashboard_session'].includes(auth.type)) {
      throw problem(401, 'Sign in or use an authorized Brain agent token for Page Notes.');
    }
    if (auth.type === 'pat' && !auth.key_id) throw problem(401, 'An authenticated agent identity is required.');
    const header = req.get(pageNotesId);
    const query = req.query.brain;
    if ((query !== undefined && typeof query !== 'string') || (header && query && header !== query)) {
      throw problem(400, 'Select one workspace.');
    }
    const selector = header || query || 'global';
    const [target] = resolveTargets([selector], auth);
    if (!target) throw problem(404, 'Workspace unavailable.');
    const id = selector === 'global' ? 'global' : 'project:' + readProjectId(target.brainDir);
    const author = auth.type === 'pat'
      ? { kind: 'pat', id: auth.key_id, label: String(auth.key_name || 'Brain agent').slice(0, 160) }
      : { kind: 'dashboard', id: 'dashboard', label: 'Dashboard operator' };
    return { author, workspace: { id, name: target.name, brainDir: target.brainDir } };
  }

  function payload(req, keys) {
    const data = req.body;
    if (!req.is('application/json') || !data || Array.isArray(data) || typeof data !== 'object' ||
        Object.keys(data).some(key => !keys.includes(key))) {
      throw problem(400, 'Use the supported Page Notes JSON fields.');
    }
    return data;
  }

  function stableSource(req) {
    const header = req.get('Idempotency-Key');
    const query = req.query.requestId;
    if (header === undefined && query === undefined) return undefined;
    if ((header && query && header !== query) || typeof (header ?? query) !== 'string' ||
        !requestIdPattern.test(header ?? query)) throw problem(400, 'Use a valid Page Notes request ID.');
    return 'client/' + (header ?? query);
  }

  function handle(scope, action, status = 200) {
    return [requireAuth, requireScope(scope), async (req, res) => {
      res.set('Cache-Control', 'no-store');
      try {
        const selected = context(req);
        const canWrite = selected.author.kind === 'dashboard' || keyHasScope(req.auth, 'memory:write');
        const value = await action(req, selected, { canWrite });
        res.status(status).json(value);
      } catch (error) {
        const candidate = Number(error.status);
        const code = [400, 401, 403, 404, 409, 503].includes(candidate) ? candidate : 503;
        res.status(code).json({ error: code === candidate ? error.message : 'Page Notes is currently unavailable.' });
      }
    }];
  }

  router.get('/api/page-notes', ...handle('memory:read', (req, selected, options) =>
    listPageNotes(selected, req.query.url, options)));
  router.get('/api/page-notes/search', ...handle('memory:read', (req, selected, options) =>
    ({ notes: searchPageNotes(selected, req.query.q, options), destination: selected.workspace.name })));
  router.get('/api/page-notes/graph', ...handle('memory:read', (_req, selected) => readPageNoteGraph(selected)));
  router.post('/api/page-notes/rebuild', ...handle('memory:write', (req, selected) => {
    payload(req, []);
    return rebuildPageNoteIndex(selected);
  }));
  router.get('/api/page-notes/:id', ...handle('memory:read', (req, selected, options) =>
    ({ note: getPageNote(selected, req.params.id, options) })));
  router.post('/api/page-notes', ...handle('memory:write', async (req, selected) =>
    ({ note: await createPageNote(selected, payload(req, ['url', 'text']), { sourceId: stableSource(req) }) }), 201));
  router.patch('/api/page-notes/:id', ...handle('memory:write', async (req, selected) =>
    ({ note: await updatePageNote(selected, req.params.id, payload(req, ['url', 'text'])) })));
  router.delete('/api/page-notes/:id', ...handle('memory:write', async (req, selected) =>
    ({ note: await updatePageNote(selected, req.params.id, payload(req, ['url']), { archive: true }) })));
  return router;
}
