// @vitest-environment node
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import https from 'node:https';
import express from 'express';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { listenMeshHttps, loadMeshTls } from './mesh-https.mjs';

const hostname = 'node.mesh.example.com';
let root, files;
beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-mesh-tls-'));
  files = { TR_TLS_CERT: path.join(root, 'cert.pem'), TR_TLS_KEY: path.join(root, 'key.pem') };
  const config = path.join(root, 'openssl.cnf');
  fs.writeFileSync(config, `[req]
distinguished_name = subject
x509_extensions = extensions
[subject]
[extensions]
subjectAltName = DNS:${hostname}
`);
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-config', config, '-subj', `/CN=${hostname}`, '-keyout', files.TR_TLS_KEY, '-out', files.TR_TLS_CERT], { stdio: 'ignore' });
});
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

it('disables TLS when absent and refuses incomplete, invalid or wrong-name configuration', () => {
  expect(loadMeshTls({})).toBeNull();
  expect(() => loadMeshTls({ TR_TLS_CERT: files.TR_TLS_CERT })).toThrow('Set both');
  expect(() => loadMeshTls({ ...files, TR_TLS_PORT: '443x' })).toThrow('TCP port');
  expect(() => listenMeshHttps(express(), loadMeshTls(files), { ip: '127.0.0.1', hostname: 'other.example.com' }, {})).toThrow('mesh hostname');
});

it('serves the same Express app on HTTPS with valid hostname, secure cookies and the upgrade handler', async () => {
  const app = express().get('/health', (req, res) => {
    res.cookie('test', 'session', { secure: req.secure });
    res.json({ transport: req.protocol });
  });
  const options = loadMeshTls(files);
  const onUpgrade = vi.fn((_req, socket) => socket.end());
  const tls = listenMeshHttps(app, { ...options, port: 0 }, { ip: '127.0.0.1', hostname }, {
    onUpgrade, onError: error => { throw error; },
  });
  const http = app.listen(0, '127.0.0.1');
  try {
    await Promise.all([once(http, 'listening'), once(tls, 'listening')]);
    const ofHttp = await fetch(`http://127.0.0.1:${http.address().port}/health`);
    expect(await ofHttp.json()).toEqual({ transport: 'http' });
    expect(ofHttp.headers.get('set-cookie')).not.toContain('Secure');
    const tlsRequest = headers => https.request({
      hostname: '127.0.0.1', servername: hostname, port: tls.address().port, path: '/health',
      ca: options.cert, headers,
    });
    const response = await new Promise((resolve, reject) => {
      tlsRequest().on('response', resolve).on('error', reject).end();
    });
    expect(response.headers['set-cookie'][0]).toContain('Secure');
    const body = [];
    for await (const chunk of response) body.push(chunk);
    expect(JSON.parse(Buffer.concat(body))).toEqual({ transport: 'https' });
    await new Promise((resolve, reject) => {
      tlsRequest({ Connection: 'Upgrade', Upgrade: 'websocket' })
        .on('error', error => error.code === 'ECONNRESET' ? resolve() : reject(error)).end();
    });
    expect(onUpgrade).toHaveBeenCalledTimes(1);
  } finally {
    await Promise.all([http, tls].map(server => new Promise(resolve => server.close(resolve))));
  }
});
