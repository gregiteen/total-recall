import express from 'express';

const json = express.json({
  limit: '50mb',
  verify: (req, _res, buffer) => {
    if (req.originalUrl?.startsWith('/api/webhooks/')) {
      req.rawBody = Buffer.from(buffer);
    }
  },
});
const form = express.urlencoded({ limit: '50mb', extended: true });

export function parseRequestBody(req, res, next) {
  // The file router authenticates first, then streams the original bytes
  // for every content type, including JSON and URL-encoded data.
  if (req.method === 'PUT' && /^\/api\/files\/[^/]+\/?$/i.test(req.path)) return next();
  return json(req, res, error => error ? next(error) : form(req, res, next));
}
