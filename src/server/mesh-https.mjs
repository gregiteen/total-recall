import { X509Certificate } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { createServer as createNetServer, isIP } from 'node:net';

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
  const server = createHttpsServer({ cert, key }, app);
  if (onUpgrade) server.on('upgrade', onUpgrade);
  if (onError) server.on('error', onError);
  server.listen(port, ip, onListening);
  return server;
}

/**
 * Bind a single TCP port that accepts both TLS (HTTPS, first byte 0x16) and
 * plain HTTP on the same address so browsers upgrading via HSTS/HTTPS-First
 * and thin CLI clients speaking plain HTTP over WireGuard both succeed.
 */
export function listenDualHttpHttps(
  app,
  { cert, key },
  { port, host },
  { onUpgrade, onListening, onError } = {},
) {
  // Verify valid X.509 certificate PEM before binding dual multiplexer
  new X509Certificate(cert);
  const httpServer = createHttpServer(app);
  const httpsServer = createHttpsServer({ cert, key }, app);
  if (onUpgrade) {
    httpServer.on('upgrade', onUpgrade);
    httpsServer.on('upgrade', onUpgrade);
  }
  if (onError) {
    httpServer.on('error', onError);
    httpsServer.on('error', onError);
  }

  const mux = createNetServer((socket) => {
    const onEarlyError = () => {
      socket.destroy();
    };
    const onReadable = () => {
      const first = socket.read(1);
      if (first === null) {
        socket.once('readable', onReadable);
        return;
      }
      socket.removeListener('error', onEarlyError);
      socket.unshift(first);
      if (first[0] === 0x16) {
        httpsServer.emit('connection', socket);
      } else {
        httpServer.emit('connection', socket);
      }
    };
    socket.once('error', onEarlyError);
    socket.once('readable', onReadable);
  });

  if (onError) mux.on('error', onError);
  const origClose = mux.close.bind(mux);
  mux.close = (cb) => {
    try { httpServer.close(); } catch { /* ignore */ }
    try { httpsServer.close(); } catch { /* ignore */ }
    return origClose(cb);
  };
  mux.listen(port, host, onListening);
  return mux;
}
