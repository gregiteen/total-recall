import { Router } from 'express';
import { requireAuthenticated } from '../auth.mjs';
import { findValidKeyByToken, keyHasScope } from '../keys.mjs';
import { EVENT_TOPIC_SCOPES, subscribeToHostEvents } from '../../core/host-events.mjs';

const router = Router();
const HEARTBEAT_MS = 15_000;
const STREAM_LIFETIME_MS = 10 * 60_000;
const MAX_PENDING_BYTES = 128 * 1024;

function canSubscribe(auth, scopes) {
  return auth?.type === 'dashboard_session' || scopes.every(scope => keyHasScope(auth, scope));
}

router.get('/api/events', requireAuthenticated, (req, res) => {
  if (process.isShuttingDown) return res.status(503).json({ error: 'Server is shutting down' });
  const input = req.query.topics;
  const topics = input === undefined ? Object.keys(EVENT_TOPIC_SCOPES)
    : typeof input === 'string' ? [...new Set(input.split(',').map(topic => topic.trim()))] : [];
  if (!topics.length || topics.some(topic => !Object.hasOwn(EVENT_TOPIC_SCOPES, topic))) {
    return res.status(400).json({ error: 'Unknown or invalid event topics' });
  }
  const scopes = [...new Set(topics.map(topic => EVENT_TOPIC_SCOPES[topic]))];
  if (!canSubscribe(req.auth, scopes)) {
    return res.status(403).json({ error: 'Insufficient token scope', required_scopes: scopes });
  }

  const headers = {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'private, no-cache, no-transform',
    'X-Accel-Buffering': 'no',
  };
  if (req.method === 'HEAD') return res.set(headers).end();

  const token = req.auth.type === 'pat' ? req.get('authorization').slice('Bearer '.length) : null;
  const writeFrame = frame => {
    if (res.destroyed || res.writableEnded) return;
    if (res.writableLength + Buffer.byteLength(frame) > MAX_PENDING_BYTES) return res.destroy();
    try {
      if (token && !canSubscribe(findValidKeyByToken(token), scopes)) return res.end();
    } catch {
      return res.end();
    }
    res.write(frame);
  };
  const unsubscribe = subscribeToHostEvents(topics, writeFrame, () => res.end());
  if (!unsubscribe) return res.status(503).json({ error: 'Event stream is at capacity' });

  const heartbeat = setInterval(() => writeFrame(': heartbeat\n\n'), HEARTBEAT_MS);
  const lifetime = setTimeout(() => res.end(), STREAM_LIFETIME_MS);
  res.once('close', () => {
    unsubscribe();
    clearInterval(heartbeat);
    clearTimeout(lifetime);
  });
  res.set(headers).flushHeaders();
  writeFrame(': connected\n\n');
});

export default router;
