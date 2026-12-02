// @vitest-environment node
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import express from 'express';
import request from 'supertest';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { issueKey } from '../keys.mjs';
import { createFilesRouter } from './files.mjs';
import { parseRequestBody } from '../request-body.mjs';
import { listVfsDocumentsUnder } from '../../core/vfs-documents.mjs';
import { listVfsEvents } from '../../core/ssss-operation-service.mjs';

const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const filename = 'report #1.bin';
const url = name => `/api/files/${encodeURIComponent(name)}`;
const headers = bytes => ({
  'Content-Type': 'application/octet-stream',
  'If-None-Match': '*',
  'X-Content-SHA256': sha(bytes),
});

let root, filesDir, vaultDir, app, reader, writer;
beforeAll(() => {
  reader = issueKey('file reader', { scopes: ['files:read'] });
  writer = issueKey('file writer', { scopes: ['files:write'] });
});
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'tr-file-routes-'));
  filesDir = path.join(root, 'files');
  vaultDir = path.join(root, 'vault');
  app = express().use(parseRequestBody).use(createFilesRouter({ filesDir, vaultDir, maxBytes: 64 }));
});
afterEach(async () => { await fs.rm(root, { recursive: true, force: true }); });

function upload(bytes, name = filename, conditions = headers(bytes), key = writer, application = app) {
  const req = request(application).put(url(name)).set(conditions);
  if (key) req.set('Authorization', `Bearer ${key.token}`);
  return req.send(bytes);
}

describe('scoped host file transfer', () => {
  it('streams a binary round trip and writes a validated receipt and canonical event', async () => {
    const bytes = Buffer.from([0, 255, 16, 10, 13, 128]);
    const created = await upload(bytes).expect(201);
    const receipt = { name: filename, sha256: sha(bytes), size: bytes.length };
    expect(created.body).toEqual({ ...receipt, device_id: writer.id, timestamp: expect.any(String) });
    expect(created.headers.etag).toBe(`"${sha(bytes)}"`);
    const received = await request(app).get(url(filename)).auth(reader.token, { type: 'bearer' }).expect(200);
    expect(received.body).toEqual(bytes);
    expect(received.headers['content-disposition']).toContain('attachment');
    expect(received.headers['x-content-sha256']).toBe(sha(bytes));

    const documents = listVfsDocumentsUnder('system/file-receipts', vaultDir);
    expect(documents).toEqual([expect.objectContaining({
      type: 'file:receipt', title: filename, description: expect.any(String), timestamp: created.body.timestamp,
      principal: `pat:${writer.id}`, ...receipt,
    })]);
    const events = await listVfsEvents({ vaultRoot: vaultDir });
    expect(events).toEqual([expect.objectContaining({
      action: 'create', primitive_id: 'file:receipt', subject: documents[0].vfs_path,
      principal: expect.objectContaining({ id: `pat:${writer.id}` }), after_hash: expect.stringMatching(/^sha256:/),
    })]);
    expect(JSON.stringify({ documents, events })).not.toContain(writer.token);
    const listed = await request(app).get('/api/files').auth(reader.token, { type: 'bearer' }).expect(200);
    expect(listed.body).toEqual([expect.objectContaining({ name: filename, size: bytes.length })]);
  });

  it('accepts arbitrary content types without parsing or re-encoding upload bytes', async () => {
    const bytes = Buffer.from('{ invalid JSON but valid file bytes ');
    await upload(bytes.toString(), filename, { ...headers(bytes), 'Content-Type': 'application/json' }).expect(201);
    await request(app).get(url(filename)).auth(reader.token, { type: 'bearer' })
      .expect('Content-Type', 'application/octet-stream').expect(200, bytes);
    const empty = Buffer.alloc(0);
    await upload(empty, 'empty').expect(201);
    await request(app).get(url('empty')).auth(reader.token, { type: 'bearer' }).expect('Content-Length', '0').expect(200);
  });

  it('requires credentials and independent read and write grants', async () => {
    const bytes = Buffer.from('data');
    await upload(bytes, filename, headers(bytes), null).expect(401);
    await upload(bytes, filename, headers(bytes), reader).expect(403);
    await request(app).get(url(filename)).expect(401);
    await request(app).get(url(filename)).auth(writer.token, { type: 'bearer' }).expect(403);
    await request(app).get(url(filename)).auth(reader.token, { type: 'bearer' }).expect(404);
  });

  it('rejects missing or malformed digest, wrong digest and ambiguous conditions', async () => {
    const bytes = Buffer.from('data');
    await upload(bytes, filename, { 'If-None-Match': '*' }).expect(400);
    await upload(bytes, filename, { ...headers(bytes), 'X-Content-SHA256': 'bad' }).expect(400);
    await upload(bytes, filename, { ...headers(bytes), 'X-Content-SHA256': sha('other') }).expect(400);
    await upload(bytes, filename, { ...headers(bytes), 'X-Expected-Version': sha('old') }).expect(400);
    await upload(bytes, filename, { 'X-Content-SHA256': sha(bytes) }).expect(400);
    expect(listVfsDocumentsUnder('system/file-receipts', vaultDir)).toEqual([]);
    expect(await fs.readdir(path.join(filesDir, '.total-recall-uploads'))).toEqual([]);
  });

  it('enforces the configured limit with and without a Content-Length header', async () => {
    const bytes = Buffer.alloc(65);
    await upload(bytes).expect(413);
    const server = app.listen(0, '127.0.0.1');
    try {
      await new Promise((resolve, reject) => server.once('listening', resolve).once('error', reject));
      const status = await new Promise((resolve, reject) => {
        const req = http.request({
          method: 'PUT', hostname: '127.0.0.1', port: server.address().port, path: url(filename),
          headers: { ...headers(bytes), Authorization: `Bearer ${writer.token}` },
        }, res => { res.resume(); res.once('end', () => resolve(res.statusCode)); });
        req.once('error', reject);
        req.write(bytes.subarray(0, 40));
        req.end(bytes.subarray(40));
      });
      expect(status).toBe(413);
      expect(listVfsDocumentsUnder('system/file-receipts', vaultDir)).toEqual([]);
      expect(await fs.readdir(path.join(filesDir, '.total-recall-uploads'))).toEqual([]);
    } finally {
      await new Promise(resolve => server.close(resolve));
    }
  });

  it('refuses traversal, directory targets, symbolic links and private upload paths', async () => {
    const bytes = Buffer.from('data');
    await fs.mkdir(path.join(filesDir, 'dir'), { recursive: true });
    await fs.writeFile(path.join(root, 'outside'), 'private bytes');
    await fs.symlink(path.join(root, 'outside'), path.join(filesDir, 'linked'));
    for (const name of ['../outside', '..\\outside', 'dir', 'linked', '.total-recall-uploads', 'a\0b']) {
      await upload(bytes, name).expect(400);
      await request(app).get(url(name)).auth(reader.token, { type: 'bearer' }).expect(400);
    }
    expect(await fs.readFile(path.join(root, 'outside'), 'utf8')).toBe('private bytes');
  });

  it('rejects stale replacements and serializes concurrent writers', async () => {
    const original = Buffer.from('original');
    const version = sha(original);
    const a = Buffer.from('replacement A');
    const b = Buffer.from('replacement B');
    const replace = bytes => ({
      'Content-Type': 'application/octet-stream', 'X-Content-SHA256': sha(bytes), 'X-Expected-Version': version,
    });
    await upload(a, filename, replace(a)).expect(409);
    await upload(original).expect(201);
    await upload(a).expect(409);
    const other = express().use(parseRequestBody).use(createFilesRouter({ filesDir, vaultDir, maxBytes: 64 }));
    const results = await Promise.all([
      upload(a, filename, replace(a)),
      upload(b, filename, replace(b), writer, other),
    ]);
    expect(results.map(result => result.status).sort()).toEqual([200, 409]);
    await upload(a, filename, replace(a)).expect(409);
    const winner = results.find(result => result.status === 200).body.sha256;
    const download = await request(app).get(url(filename)).auth(reader.token, { type: 'bearer' }).expect(200);
    expect(sha(download.body)).toBe(winner);
    const events = await listVfsEvents({ vaultRoot: vaultDir });
    expect(events.map(event => event.action)).toEqual(['create', 'create']);
    const documents = listVfsDocumentsUnder('system/file-receipts', vaultDir);
    expect(documents.find(doc => doc.sha256 === winner).replaced_sha256).toBe(version);
    const byPath = new Map(documents.map(doc => [doc.vfs_path, doc.sha256]));
    expect(events.map(event => byPath.get(event.subject))).toEqual([version, winner]);
    expect(await fs.readdir(path.join(filesDir, '.total-recall-uploads'))).toHaveLength(1);
  });

  it('preserves existing files and accepts a replacement with their current hash', async () => {
    const old = Buffer.from('legacy');
    const updated = Buffer.from('managed');
    await fs.mkdir(filesDir);
    await fs.writeFile(path.join(filesDir, filename), old);
    await request(app).get(url(filename)).auth(reader.token, { type: 'bearer' }).expect(200, old);
    await upload(updated).expect(409);
    await upload(updated, filename, {
      'Content-Type': 'application/octet-stream', 'X-Content-SHA256': sha(updated), 'X-Expected-Version': sha(old),
    }).expect(200);
    await request(app).get(url(filename)).auth(reader.token, { type: 'bearer' }).expect(200, updated);
  });

  it('does not expose a receipt before its canonical mutation event exists', async () => {
    const committed = Buffer.from('committed');
    await upload(committed).expect(201);
    const [receipt] = listVfsDocumentsUnder('system/file-receipts', vaultDir);
    const staged = Buffer.from('staged');
    const blobId = randomUUID();
    await fs.writeFile(path.join(filesDir, '.total-recall-uploads', blobId), staged);
    const original = path.join(vaultDir, receipt.vfs_path);
    const raw = await fs.readFile(original, 'utf8');
    await fs.writeFile(path.join(path.dirname(original), '000000000000002.md'), raw
      .replace(sha(committed), sha(staged))
      .replace(receipt.blob_id, blobId)
      .replace(`size: ${committed.length}`, `size: ${staged.length}`));
    await request(app).get(url(filename)).auth(reader.token, { type: 'bearer' }).expect(200, committed);
    expect(await listVfsEvents({ vaultRoot: vaultDir })).toHaveLength(1);
  });
});
