import { Router } from 'express';
import { createReadStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import config from '../../core/local-config.mjs';
import { requireAuth, requireAuthenticated, requireScope } from '../auth.mjs';
import { checkedFileName, createFileStore, uploadConditions } from '../file-store.mjs';
import { serverError, FILES_DIR, VAULT_DIR } from './_shared.mjs';

function fileHeaders(res, sha256) {
  res.set({
    'ETag': `"${sha256}"`,
    'X-Content-SHA256': sha256,
    'Cache-Control': 'private, no-store',
  });
}

function replyWithError(req, res, error) {
  if (res.destroyed) return;
  if (res.headersSent) return res.destroy();
  if (req.method === 'PUT' && !req.readableEnded) res.set('Connection', 'close');
  if (error.status >= 400 && error.status < 500) {
    return res.status(error.status).json({ error: error.message });
  }
  return serverError(res, error);
}

export function createFilesRouter({ filesDir = FILES_DIR, vaultDir = VAULT_DIR, maxBytes = config.filesMaxBytes } = {}) {
  const router = Router();
  const store = createFileStore({ filesDir, vaultDir, maxBytes });

  router.get('/api/files', requireAuth, requireScope('files:read'), async (req, res) => {
    try { res.json(await store.list()); }
    catch (error) { replyWithError(req, res, error); }
  });

  router.get('/api/files/:name', requireAuthenticated, requireScope('files:read'), async (req, res) => {
    try {
      const name = checkedFileName(req.params.name);
      const file = await store.download(name);
      if (!file) return res.status(404).json({ error: 'File not found' });
      try {
        fileHeaders(res, file.sha256);
        res.attachment(name);
        res.set({
          'Content-Type': 'application/octet-stream',
          'Content-Length': String(file.size),
          'X-Content-Type-Options': 'nosniff',
        });
        if (req.method === 'HEAD' || file.size === 0) return res.end();
        await pipeline(createReadStream(null, { fd: file.handle.fd, start: 0, end: file.size - 1, autoClose: false }), res);
      } finally { await file.handle.close(); }
    } catch (error) { replyWithError(req, res, error); }
  });

  router.put('/api/files/:name', requireAuthenticated, requireScope('files:write'), async (req, res) => {
    try {
      const conditions = uploadConditions(req, maxBytes);
      const receipt = await store.upload(req, checkedFileName(req.params.name), conditions);
      fileHeaders(res, receipt.sha256);
      res.status(conditions.expected === null ? 201 : 200).json(receipt);
    } catch (error) { replyWithError(req, res, error); }
  });

  return router;
}

export default createFilesRouter();
