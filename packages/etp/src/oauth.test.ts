import { createServer, type Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { OAuth2Error, authorizationHeader, oauth2ClientCredentials } from './auth.js';
import { Etp12Client, fetchServerCapabilities } from './v12/client.js';
import { Etp12Store } from './v12/server.js';

/** A token endpoint: Basic or form client credentials for client "rig-daemon" / secret "s3cret#1". */
function tokenServer(onRequest: (info: { auth?: string; body: URLSearchParams }) => void) {
  let issued = 0;
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const body = new URLSearchParams(raw);
      onRequest({ auth: req.headers.authorization, body });
      if (req.url !== '/oauth2/token' || req.method !== 'POST') {
        res.statusCode = 404;
        return res.end();
      }
      let id = body.get('client_id');
      let secret = body.get('client_secret');
      const h = req.headers.authorization;
      if (h?.startsWith('Basic ')) [id, secret] = Buffer.from(h.slice(6), 'base64').toString('utf8').split(':').map(decodeURIComponent);
      res.setHeader('content-type', 'application/json');
      if (body.get('grant_type') !== 'client_credentials') {
        res.statusCode = 400;
        return res.end(JSON.stringify({ error: 'unsupported_grant_type' }));
      }
      if (id !== 'rig-daemon' || secret !== 's3cret#1') {
        res.statusCode = 401;
        return res.end(JSON.stringify({ error: 'invalid_client', error_description: 'client authentication failed' }));
      }
      issued++;
      res.end(JSON.stringify({ access_token: `tok-${issued}-${body.get('scope') ?? ''}`, token_type: 'Bearer', expires_in: 120 }));
    });
  });
  return { server, issued: () => issued };
}

describe('OAuth 2.0 client credentials', () => {
  let server: Server;
  let base = '';
  let seen: Array<{ auth?: string; body: URLSearchParams }> = [];
  let issuedCount: () => number;

  beforeAll(async () => {
    const t = tokenServer((info) => seen.push(info));
    server = t.server;
    issuedCount = t.issued;
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });
  afterAll(() => new Promise<void>((r) => server.close(() => r())));

  it('fetches a token with the credentials in a Basic header, caches it and renews it before expiry', async () => {
    seen = [];
    let clock = 1_000_000;
    const src = oauth2ClientCredentials({ tokenUrl: `${base}/oauth2/token`, clientId: 'rig-daemon', clientSecret: 's3cret#1', scope: 'etp.read etp.write', now: () => clock });
    const [a, b] = await Promise.all([src.token(), src.token()]);
    expect(a).toBe(b);
    expect(a).toMatch(/^tok-\d+-etp.read etp.write$/);
    expect(seen).toHaveLength(1); // concurrent callers share one request
    expect(seen[0].auth).toBe(`Basic ${Buffer.from('rig-daemon:s3cret%231').toString('base64')}`);
    expect(seen[0].body.get('grant_type')).toBe('client_credentials');
    expect(seen[0].body.get('scope')).toBe('etp.read etp.write');
    expect(src.expiresAt).toBe(clock + 120_000);
    clock += 59_000; // 61 s left: still good (60 s skew)
    expect(await src.token()).toBe(a);
    clock += 2_000; // 59 s left: renewed
    const c = await src.token();
    expect(c).not.toBe(a);
    expect(seen).toHaveLength(2);
    src.invalidate();
    expect(src.expiresAt).toBeUndefined();
    await src.token();
    expect(seen).toHaveLength(3);
  });

  it('can send the credentials in the form body instead', async () => {
    seen = [];
    const src = oauth2ClientCredentials({ tokenUrl: `${base}/oauth2/token`, clientId: 'rig-daemon', clientSecret: 's3cret#1', credentialsIn: 'body', audience: 'https://etp.example.com' });
    await src.token();
    expect(seen[0].auth).toBeUndefined();
    expect(seen[0].body.get('client_id')).toBe('rig-daemon');
    expect(seen[0].body.get('client_secret')).toBe('s3cret#1');
    expect(seen[0].body.get('audience')).toBe('https://etp.example.com');
  });

  it('reports a refused client with the server message and the HTTP status', async () => {
    const src = oauth2ClientCredentials({ tokenUrl: `${base}/oauth2/token`, clientId: 'rig-daemon', clientSecret: 'wrong' });
    const err = await src.token().catch((e) => e as OAuth2Error);
    expect(err).toBeInstanceOf(OAuth2Error);
    expect(err.status).toBe(401);
    expect(err.error).toBe('invalid_client');
    expect(err.message).toBe('OAuth 2.0: the token endpoint answered HTTP 401 invalid_client: client authentication failed');
    const gone = oauth2ClientCredentials({ tokenUrl: 'http://127.0.0.1:9/oauth2/token', clientId: 'x', timeoutMs: 2000 });
    await expect(gone.token()).rejects.toThrow(/cannot reach the token endpoint/);
  });

  it('is an EtpAuth: Bearer header, and a refused handshake drops the cached token', async () => {
    const src = oauth2ClientCredentials({ tokenUrl: `${base}/oauth2/token`, clientId: 'rig-daemon', clientSecret: 's3cret#1' });
    const header = await authorizationHeader(src.auth);
    expect(header).toMatch(/^Bearer tok-/);
    expect(src.expiresAt).toBeDefined();
    src.auth.type === 'bearer' && src.auth.rejected?.();
    expect(src.expiresAt).toBeUndefined();
    expect(await authorizationHeader(undefined, 'u', 'p')).toBe(`Basic ${Buffer.from('u:p').toString('base64')}`);
    expect(await authorizationHeader(undefined)).toBeUndefined();
  });

  it('opens an ETP 1.2 session on a store that wants a Bearer token, and a refused handshake drops the token', async () => {
    const before = issuedCount();
    const src = oauth2ClientCredentials({ tokenUrl: `${base}/oauth2/token`, clientId: 'rig-daemon', clientSecret: 's3cret#1' });
    const token = await src.token();
    const store = new Etp12Store({ bearerTokens: [token] });
    const port = await store.listen(0);
    const url = `ws://127.0.0.1:${port}/etp`;
    try {
      const caps = await fetchServerCapabilities(url, { auth: src.auth });
      expect(caps.versions).toContain('etp12.energistics.org');
      const client = new Etp12Client({ url, auth: src.auth });
      const session = await client.connect();
      expect(session.applicationName).toBeTruthy();
      client.close();
      expect(issuedCount()).toBe(before + 1); // one token served both the document and the socket

      // Basic credentials are refused by a store that only takes tokens.
      await expect(new Etp12Client({ url, username: 'rig', password: 'pw' }).connect()).rejects.toThrow(/cannot open/);

      // A store that no longer accepts the token: the client drops it, the next attempt fetches anew.
      const stale = oauth2ClientCredentials({ tokenUrl: `${base}/oauth2/token`, clientId: 'rig-daemon', clientSecret: 's3cret#1' });
      const staleToken = await stale.token();
      const strict = new Etp12Store({ bearerTokens: [`${staleToken}-rotated`] });
      const strictPort = await strict.listen(0);
      try {
        expect(stale.expiresAt).toBeDefined();
        await expect(new Etp12Client({ url: `ws://127.0.0.1:${strictPort}/etp`, auth: stale.auth }).connect()).rejects.toThrow(/cannot open/);
        expect(stale.expiresAt).toBeUndefined();
      } finally {
        await strict.close();
      }
    } finally {
      await store.close();
    }
  });
});
