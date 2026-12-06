import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, extname, join, normalize, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance } from 'fastify';

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.json': 'application/json',
  '.map': 'application/json',
};

/** The built desktop screen: OPENWITSML_UI_DIR, else apps/desktop/dist next to this daemon. */
export function uiDir(): string {
  if (process.env.OPENWITSML_UI_DIR) return process.env.OPENWITSML_UI_DIR;
  return resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', 'desktop', 'dist');
}

/**
 * Serves the built screen from the daemon itself, so one process is the whole app: open
 * http://127.0.0.1:7391/ (the Windows service included). `pnpm dev:desktop` (Vite on :5173) still
 * works for development. Without a build (`pnpm build`) only the API is served.
 */
export function registerUi(app: FastifyInstance, dir = uiDir()): boolean {
  const index = join(dir, 'index.html');
  if (!existsSync(index)) return false;
  const root = resolve(dir);
  // The screen talks only to its own origin; a script smuggled into a page (or a browser extension)
  // cannot load code from elsewhere or send the session token away.
  const CSP = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'";
  app.get('/', async (_req, reply) =>
    reply
      .header('cache-control', 'no-cache')
      .header('content-security-policy', CSP)
      .header('x-content-type-options', 'nosniff')
      .header('referrer-policy', 'no-referrer')
      .type(TYPES['.html'])
      .send(readFileSync(index)),
  );
  // The tutorial ships with the screen (Help → Full tutorial). Plain HTML, inline styles, no scripts.
  const tutorial = join(dir, 'tutorial.html');
  app.get('/tutorial.html', async (_req, reply) => {
    if (!existsSync(tutorial)) return reply.status(404).send({ error: { kind: 'request', message: 'Not found' } });
    return reply
      .header('cache-control', 'no-cache')
      .header('content-security-policy', "default-src 'none'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com data:; img-src 'self' data:; base-uri 'self'; form-action 'none'; frame-ancestors 'none'")
      .header('x-content-type-options', 'nosniff')
      .header('referrer-policy', 'no-referrer')
      .type(TYPES['.html'])
      .send(readFileSync(tutorial));
  });
  app.get<{ Params: { '*': string } }>('/assets/*', async (req, reply) => {
    const file = normalize(join(root, 'assets', req.params['*']));
    if (!file.startsWith(root + sep) || !existsSync(file) || !statSync(file).isFile()) return reply.status(404).send({ error: { kind: 'request', message: 'Not found' } });
    // Vite fingerprints asset names, so they can be cached for good.
    return reply.header('cache-control', 'public, max-age=31536000, immutable').type(TYPES[extname(file)] ?? 'application/octet-stream').send(readFileSync(file));
  });
  return true;
}
