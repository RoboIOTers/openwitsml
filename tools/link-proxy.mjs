#!/usr/bin/env node
/**
 * Link proxy: a transparent HTTP forwarder you can cut and restore on command, to rehearse the
 * rig→town satellite dropping while a sync job runs. When "down", new TCP connections are destroyed
 * and requests on existing keep-alive sockets are reset — what a dead link looks like to a client.
 *
 *   node tools/link-proxy.mjs [listenPort=8086] [targetPort=8085] [controlPort=8087]
 *   curl http://127.0.0.1:8087/down   |   /up   |   /status
 *
 * Also importable: createLinkProxy({ listenPort, targetPort }).
 */
import http from 'node:http';
import { pathToFileURL } from 'node:url';

export function createLinkProxy({ listenPort, targetHost = '127.0.0.1', targetPort, controlPort } = {}) {
  let down = false;
  const stats = { forwarded: 0, refused: 0, upstreamErrors: 0 };

  const server = http.createServer((req, res) => {
    if (down) {
      stats.refused++;
      req.socket.destroy();
      return;
    }
    stats.forwarded++;
    const headers = { ...req.headers, host: `${targetHost}:${targetPort}` };
    const upstream = http.request({ host: targetHost, port: targetPort, method: req.method, path: req.url, headers }, (ur) => {
      res.writeHead(ur.statusCode ?? 502, ur.headers);
      ur.pipe(res);
    });
    upstream.on('error', (e) => {
      stats.upstreamErrors++;
      if (!res.headersSent) res.writeHead(502, { 'content-type': 'text/plain' });
      res.end(`link-proxy upstream error: ${e.message}`);
    });
    req.pipe(upstream);
  });
  server.on('connection', (socket) => {
    if (down) socket.destroy();
  });
  server.keepAliveTimeout = 30_000;

  const control = controlPort
    ? http.createServer((req, res) => {
        if (req.url === '/down') down = true;
        else if (req.url === '/up') down = false;
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ down, ...stats }));
      })
    : undefined;

  const listenAll = () =>
    new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(listenPort, '127.0.0.1', () => {
        if (!control) return resolve();
        control.once('error', reject);
        control.listen(controlPort, '127.0.0.1', () => resolve());
      });
    });

  const close = () =>
    new Promise((resolve) => {
      server.closeAllConnections?.();
      server.close(() => (control ? control.close(() => resolve()) : resolve()));
    });

  return {
    listen: listenAll,
    close,
    setDown(v) {
      down = v;
      if (v) server.closeAllConnections?.();
    },
    get down() {
      return down;
    },
    stats,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [listenPort = 8086, targetPort = 8085, controlPort = 8087] = process.argv.slice(2).map(Number);
  const proxy = createLinkProxy({ listenPort, targetPort, controlPort });
  await proxy.listen();
  console.log(`link-proxy: http://127.0.0.1:${listenPort} -> 127.0.0.1:${targetPort}   control: http://127.0.0.1:${controlPort}/{down,up,status}`);
  const stop = () => proxy.close().then(() => process.exit(0));
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}
