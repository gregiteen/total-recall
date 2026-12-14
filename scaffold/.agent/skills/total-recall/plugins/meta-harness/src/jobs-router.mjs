import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { createJobTransport } from './jobs-mesh.mjs';
import { runInOrchestratorContext } from './submission-guard.mjs';
import { jobBody, jobError, jobText } from './jobs-service.mjs';

const jobs = '/api/meta-harness/jobs';

function integer(text, fallback, max = Number.MAX_SAFE_INTEGER) {
  if (text === undefined || text === '') return fallback;
  if (typeof text !== 'string' || !/^\d+$/.test(text) || Number(text) > max) {
    throw jobError(400, 'Invalid jobs cursor or page.');
  }
  return Number(text);
}

function reply(body) {
  jobBody(body, ['text', 'request_id', 'requestId']);
  const requestId = requestedId(body);
  return { text: jobText(body.text, 'reply text'), ...(requestId ? { requestId } : {}) };
}

function requestedId(body) {
  if (body.request_id !== undefined && body.requestId !== undefined) throw jobError(400, 'Supply one request ID.');
  const id = body.request_id === undefined ? body.requestId : body.request_id;
  return id === undefined ? undefined : jobText(id, 'request ID', 256);
}

function approval(body) {
  jobBody(body, ['request_id', 'requestId', 'value']);
  const requestId = requestedId(body);
  if (!requestId || !['allow', 'deny'].includes(body.value)) {
    throw jobError(400, 'Approval requires a request ID and allow or deny.');
  }
  return { requestId, value: body.value };
}

async function streamEvents(req, res, transport, pollMs) {
  let cursor = integer(req.get('Last-Event-ID'), 0);
  const id = req.params.id;
  const abort = new AbortController();
  const { signal } = abort;
  const onClose = () => abort.abort();
  res.once('close', onClose);
  let lastWrite = Date.now();
  let observed = null;
  const write = async data => {
    if (!res.write(data)) await once(res, 'drain', { signal });
    lastWrite = Date.now();
  };
  try {
    let batch = await transport('events', { id, cursor });
    if (signal.aborted) return;
    res.set({
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store, no-transform',
      'X-Accel-Buffering': 'no',
    });
    res.flushHeaders();
    for (;;) {
      if (signal.aborted) return;
      if (batch.snapshot && (batch.snapshot.state !== observed?.state || batch.snapshot.hold_reason !== observed?.hold_reason)) {
        observed = batch.snapshot;
        await write(`event: snapshot\ndata: ${JSON.stringify(observed)}\n\n`);
      }
      for (const { type, data } of batch.frames) {
        await write(`id: ${data.seq}\nevent: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
        cursor = data.seq;
      }
      if (batch.done) return res.end();
      if (!batch.more) {
        if (Date.now() - lastWrite >= 15_000) await write(': keep-alive\n\n');
        await delay(pollMs, undefined, { signal });
      }
      batch = await transport('events', { id, cursor, follow: !batch.more,
        ...(observed ? { knownState: observed.state, knownHoldReason: observed.hold_reason } : {}) });
    }
  } catch (error) {
    if (!signal.aborted) throw error;
  } finally {
    res.off('close', onClose);
  }
}

export function createJobsRouter({ Router, requireAuth, requireScope, transport = createJobTransport(), pollMs = 1000, queueApi = null, emitQueueEvent = null }) {
  const router = Router();
  const read = requireScope('jobs:read');
  const write = requireScope('jobs:write');
  const loadQueueApi = async () => {
    if (queueApi) return queueApi;
    const [{ readQueueSnapshot, reorderIncludedJob }, { activeSessions }] = await Promise.all([
      import('./usage-queue.mjs'),
      import('./jobs.mjs'),
    ]);
    return {
      readQueueSnapshot: async () => {
        let active = [];
        try { active = activeSessions().sessions || []; } catch { active = []; }
        return readQueueSnapshot({ active });
      },
      reorderIncludedJob,
    };
  };
  const notifyQueueEvent = async payload => {
    if (typeof emitQueueEvent === 'function') {
      try { await emitQueueEvent(payload); } catch { /* non-fatal */ }
      return;
    }
    try {
      const { hostPackageRoot } = await import('./executor.mjs');
      const { pathToFileURL } = await import('node:url');
      const pathMod = await import('node:path');
      const bus = await import(pathToFileURL(pathMod.default.join(hostPackageRoot(), 'src/server/event-bus.mjs')).href);
      if (typeof bus?.emitEvent === 'function') bus.emitEvent('jobs', payload);
      else if (typeof bus?.publishEvent === 'function') bus.publishEvent('jobs', payload);
    } catch { /* host event bus optional in standalone tests */ }
  };
  const handle = fn => async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try { await fn(req, res); }
    catch (error) {
      if (res.destroyed) return;
      if (res.headersSent) return res.end();
      const status = [400, 403, 404, 409, 503].includes(error.status) ? error.status : 500;
      const body = { error: status === 500 ? 'The jobs service could not complete the request.' : error.message };
      if (status === 409 && error.snapshot) body.snapshot = error.snapshot;
      if (error.code) body.code = error.code;
      return res.status(status).json(body);
    }
  };
  router.get('/api/meta-harness/queue', requireAuth, read, handle(async (_req, res) => {
    const api = await loadQueueApi();
    res.json(await api.readQueueSnapshot());
  }));
  router.post('/api/meta-harness/queue/reorder', requireAuth, write, handle(async (req, res) => {
    const body = jobBody(req.body, ['job_id', 'target_index', 'before_job_id', 'after_job_id', 'priority', 'expected_revision']);
    const api = await loadQueueApi();
    const result = await api.reorderIncludedJob(body.job_id, {
      targetIndex: body.target_index,
      beforeJobId: body.before_job_id,
      afterJobId: body.after_job_id,
      priority: body.priority,
      expectedRevision: body.expected_revision,
    });
    await notifyQueueEvent({ type: 'queue-reordered', job_id: body.job_id, revision: result.snapshot?.revision || null });
    res.json(result);
  }));
  router.post(jobs, requireAuth, write, handle(async (req, res) => {
    const { node, ...body } = jobBody(req.body, ['prompt', 'node', 'brain', 'agent', 'model', 'cwd']);
    // The authenticated jobs:write intake is a bounded owner entry; callers cannot set the scope themselves.
    const value = await runInOrchestratorContext(() => transport('create', body, node));
    res.location(`${jobs}/${value.job_id}`).status(202).json(value);
  }));
  router.get(jobs, requireAuth, read, handle(async (req, res) => {
    const limit = integer(req.query.limit, 50, 100);
    if (!limit) throw jobError(400, 'A page must include at least one job.');
    const offset = integer(req.query.offset, 0);
    res.json(await transport('list', { limit, offset }, req.query.node));
  }));
  router.get(`${jobs}/:id`, requireAuth, read, handle(async (req, res) => {
    res.json(await transport('get', { id: req.params.id }));
  }));
  router.get(`${jobs}/:id/events`, requireAuth, read, handle((req, res) => streamEvents(req, res, transport, pollMs)));
  router.post(`${jobs}/:id/reply`, requireAuth, write, handle(async (req, res) => {
    res.json(await transport('reply', { id: req.params.id, command: reply(req.body) }));
  }));
  router.post(`${jobs}/:id/approve`, requireAuth, write, handle(async (req, res) => {
    res.json(await transport('approve', { id: req.params.id, command: approval(req.body) }));
  }));
  router.post(`${jobs}/:id/cancel`, requireAuth, write, handle(async (req, res) => {
    res.json(await transport('cancel', { id: req.params.id }));
  }));
  return router;
}
