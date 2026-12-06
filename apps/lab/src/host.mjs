/**
 * The small local web server both lab programs run behind their window.
 *
 * It listens on 127.0.0.1 only, serves the program's screen, and answers `/api/...` routes with JSON.
 * The window host (src-tauri) picks the port and a random token and passes both in the environment;
 * every API call must carry the token, so a web page in a browser cannot drive the program.
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { dirname, extname, join, normalize, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Files the screens load that live elsewhere in the repository when run from source. Installed, they are
 * staged into the screen's folder (tools/bundle-lab.mjs), which is looked in first.
 */
const FROM_SOURCE = { 'tokens.css': resolve(dirname(fileURLToPath(import.meta.url)), '../../desktop/src/tokens.css') };

const TYPES = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.svg': 'image/svg+xml' };

/** An error whose message is meant for the person at the screen. */
export class UserError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

/** A file shipped with the program: beside the bundled server when installed, in the repository when run from source. */
export function asset(metaUrl, bundled, fromSource) {
  const here = dirname(fileURLToPath(metaUrl));
  const inBundle = join(here, bundled);
  return existsSync(inBundle) ? inBundle : resolve(here, fromSource);
}

/** Opens a web address in the person's browser. Only http(s) addresses are accepted. */
export function openInBrowser(url) {
  if (!/^https?:\/\/[^\s"]+$/i.test(url)) throw new UserError('Only http and https addresses can be opened');
  spawn('rundll32.exe', ['url.dll,FileProtocolHandler', url], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
}

/**
 * @param {{ uiDir: string, routes: Record<string, (body: any, query: URLSearchParams) => any>, onExit?: () => void }} o
 * @returns {Promise<number>} the port
 */
export function startHost({ uiDir, routes, onExit }) {
  const token = process.env.LAB_TOKEN ?? '';
  const wanted = Number(process.env.LAB_PORT ?? 0);

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const send = (status, body, type = 'application/json') => {
      const data = typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body);
      res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
      res.end(data);
    };
    try {
      // A page on another site reaches 127.0.0.1 under its own Host name only through DNS tricks: refuse it.
      const host = String(req.headers.host ?? '').replace(/:\d+$/, '');
      if (host !== '127.0.0.1' && host !== 'localhost') return send(403, { error: 'This address is for the program on this computer only' });

      if (url.pathname.startsWith('/api/')) {
        if (token && req.headers['x-lab-token'] !== token) return send(403, { error: 'This screen is out of date. Close the program and open it again.' });
        const handler = routes[`${req.method} ${url.pathname}`];
        if (!handler) return send(404, { error: `No such action: ${req.method} ${url.pathname}` });
        let body = {};
        if (req.method !== 'GET') {
          const chunks = [];
          let size = 0;
          for await (const c of req) {
            size += c.length;
            if (size > 1024 * 1024) throw new UserError('Request too large', 413);
            chunks.push(c);
          }
          const text = Buffer.concat(chunks).toString('utf8');
          body = text ? JSON.parse(text) : {};
        }
        return send(200, (await handler(body, url.searchParams)) ?? { ok: true });
      }

      const rel = normalize(decodeURIComponent(url.pathname === '/' ? '/index.html' : url.pathname)).replace(/^[\\/]+/, '');
      // The screen's own folder first, then the folder of files both programs share (when run from source).
      for (const dir of [uiDir, dirname(uiDir)]) {
        const file = join(dir, rel);
        if (!file.startsWith(dir)) return send(403, 'Forbidden', 'text/plain');
        if (!TYPES[extname(file)]) continue;
        const data = await readFile(file).catch(() => null);
        if (data) return send(200, data, TYPES[extname(file)]);
      }
      const shared = FROM_SOURCE[rel] ? await readFile(FROM_SOURCE[rel]).catch(() => null) : null;
      if (shared) return send(200, shared, TYPES[extname(rel)]);
      return send(404, 'Not found', 'text/plain');
    } catch (e) {
      const status = e instanceof UserError ? e.status : 500;
      if (status === 500) console.error(e);
      send(status, { error: e instanceof Error ? e.message : String(e) });
    }
  });

  const stop = () => {
    try {
      onExit?.();
    } finally {
      process.exit(0);
    }
  };
  // The window host keeps our stdin open; when it closes, the window is gone and so are we.
  if (process.env.LAB_EXIT_WITH_STDIN === '1') {
    process.stdin.resume();
    process.stdin.on('end', stop);
    process.stdin.on('close', stop);
  }
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);

  return new Promise((ok, fail) => {
    server.once('error', fail);
    server.listen(wanted, '127.0.0.1', () => {
      const { port } = server.address();
      console.log(`listening on http://127.0.0.1:${port}/${token ? '' : '  (no token: started from source)'}`);
      ok(port);
    });
  });
}
