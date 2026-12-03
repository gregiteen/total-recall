import { X509Certificate } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:https';
import { isIP } from 'node:net';

export function loadMeshTls(env = process.env) {
  const { TR_TLS_CERT: certFile, TR_TLS_KEY: keyFile, TR_TLS_PORT: portText = '3443' } = env;
  if (!certFile && !keyFile) return null;
  if (!certFile || !keyFile) throw new Error('Set both TR_TLS_CERT and TR_TLS_KEY to PEM file paths.');
  const port = Number(portText);
  if (!/^\d+$/.test(portText) || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('TR_TLS_PORT must be a TCP port from 1 to 65535.');
  }
  return { cert: readFileSync(certFile), key: readFileSync(keyFile), port };
}

export function listenMeshHttps(app, { cert, key, port }, { ip, hostname }, { onUpgrade, onListening, onError }) {
  if (!isIP(ip) || !hostname || !new X509Certificate(cert).checkHost(hostname)) {
    throw new Error('The TLS certificate must cover the enrolled mesh hostname.');
  }
  const server = createServer({ cert, key }, app);
  if (onUpgrade) server.on('upgrade', onUpgrade);
  server.on('error', onError);
  server.listen(port, ip, onListening);
  return server;
}
