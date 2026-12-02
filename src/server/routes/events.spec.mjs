// @vitest-environment node
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import express from 'express';
import request from 'supertest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { issueKey, revokeKey } from '../keys.mjs';
import router from './events.mjs';
import { events, loadPluginRouters } from '../../core/plugin-runtime.mjs';
import { closeHostEventStreams } from '../../core/host-events.mjs';

let full, jobs, server, fixture, connection;
const origin = () => `http://127.0.0.1:${server.address().port}`;
const app = () => express().use(router);

beforeAll(() => {
  full = issueKey('event stream', { scopes: ['jobs:read', 'config:read', 'health:read'] });
  jobs = issueKey('job events only', { scopes: ['jobs:read'] });
});

afterEach(async () => {
  connection?.abort();
  if (server) {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
  if (fixture) await fs.rm(fixture, { recursive: true, force: true });
  server = fixture = connection = undefined;
});

async function listen(application) {
  server = await new Promise(resolve => {
    const listener = application.listen(0, '127.0.0.1', () => resolve(listener));
  });
}

async function connect(topics, token = full.token) {
  connection = new AbortController();
  return fetch(`${origin()}/api/events?topics=${topics}`, {
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.any([connection.signal, AbortSignal.timeout(5000)]),
  });
}

async function readThrough(reader, marker) {
  const decoder = new TextDecoder();
  let text = '';
  while (!text.includes(marker)) {
    const { value, done } = await reader.read();
    if (done) throw new Error('Event connection ended early');
    text += decoder.decode(value, { stream: true });
  }
  return text;
}

describe('scoped host event stream', () => {
  it('rejects unauthenticated, insufficiently scoped and invalid topic requests', async () => {
    await request(app()).get('/api/events?topics=jobs').expect(401);
    await request(app()).get('/api/events?topics=jobs,alerts').auth(jobs.token, { type: 'bearer' }).expect(403);
    await request(app()).get('/api/events?topics=presence').auth(jobs.token, { type: 'bearer' }).expect(403);
    await request(app()).get('/api/events?topics=plugins').auth(jobs.token, { type: 'bearer' }).expect(403);
    await request(app()).get('/api/events?topics=constructor').auth(full.token, { type: 'bearer' }).expect(400);
    await request(app()).get('/api/events?topics=jobs&topics=alerts').auth(full.token, { type: 'bearer' }).expect(400);
  });

  it('streams all four named topics and preserves payload framing', async () => {
    await listen(app());
    const response = await connect('jobs,alerts,presence,plugins');
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toMatch(/^text\/event-stream/);
    expect(response.headers.get('x-accel-buffering')).toBe('no');
    const reader = response.body.getReader();
    expect(await readThrough(reader, ': connected\n\n')).toBe(': connected\n\n');
    for (const topic of ['jobs', 'alerts', 'presence', 'plugins']) events.publish(topic, { message: 'first\nsecond' });
    const frames = await readThrough(reader, 'event: plugins\ndata: {"message":"first\\nsecond"}\n\n');
    for (const topic of ['jobs', 'alerts', 'presence', 'plugins']) {
      expect(frames).toContain(`event: ${topic}\ndata: {"message":"first\\nsecond"}\n\n`);
    }
  });

  it('delivers only subscribed topics through a mounted plugin router capability', async () => {
    fixture = await fs.mkdtemp(path.join(os.tmpdir(), 'tr-events-plugin-'));
    await fs.writeFile(path.join(fixture, 'router.mjs'), `
      export function createRouter({ events }) {
        return (req, res, next) => {
          if (req.path !== '/fixture-publisher') return next();
          events.publish('alerts', { id: 'outside-subscription' });
          events.publish('jobs', { id: 'mounted-producer' });
          res.status(204).end();
        };
      }
    `);
    const plugin = { id: 'fixture', dir: fixture, scope: 'project', valid: true, manifest: { runtime: { routers: ['router.mjs'] } } };
    const routers = await loadPluginRouters({ discover: () => [plugin], activation: () => ({ enabled: true }) });
    await listen(app().use(...routers));
    const response = await connect('jobs', jobs.token);
    expect(response.status).toBe(200);
    const reader = response.body.getReader();
    await readThrough(reader, ': connected\n\n');
    expect((await fetch(`${origin()}/fixture-publisher`)).status).toBe(204);
    const frames = await readThrough(reader, 'mounted-producer"}\n\n');
    expect(frames).toBe('event: jobs\ndata: {"id":"mounted-producer"}\n\n');
  });

  it('refuses unknown topics and invalid or sensitive publisher payloads', () => {
    expect(() => events.publish('other', {})).toThrow('Unknown');
    expect(() => events.publish('jobs', [1])).toThrow('object');
    expect(() => events.publish('jobs', { nested: { accessToken: 'private' } })).toThrow('secret-free');
    expect(() => events.publish('jobs', { credentials: ['private'] })).toThrow('secret-free');
    expect(() => events.publish('jobs', { url: 'https://name:private@example.test' })).toThrow('secret-free');
    expect(() => events.publish('jobs', { text: 'x'.repeat(65536) })).toThrow('oversized');
  });

  it('ends an open stream when the bearer grant is revoked', async () => {
    const key = issueKey('revocable stream', { scopes: ['jobs:read'] });
    await listen(app());
    const response = await connect('jobs', key.token);
    const reader = response.body.getReader();
    await readThrough(reader, ': connected\n\n');
    revokeKey(key.id);
    events.publish('jobs', { id: 'must-not-deliver' });
    expect(await reader.read()).toMatchObject({ done: true });
  });

  it('closes open streams when the host starts to shut down', async () => {
    await listen(app());
    const response = await connect('jobs', jobs.token);
    const reader = response.body.getReader();
    await readThrough(reader, ': connected\n\n');
    closeHostEventStreams();
    expect(await reader.read()).toMatchObject({ done: true });
  });
});
