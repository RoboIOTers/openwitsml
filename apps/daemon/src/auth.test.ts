import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { StateDb } from '@openwitsml/state';
import { buildApp } from './app.js';
import { requiredRole } from './auth.js';
import { openSecretBox } from './secrets.js';

async function daemon() {
  const dir = mkdtempSync(join(tmpdir(), 'owml-auth-'));
  const built = await buildApp({ dataDir: dir, state: new StateDb(':memory:'), secrets: openSecretBox(join(dir, 'secret.key'), { protection: 'file' }), logger: false });
  const call = async (method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, token?: string, payload?: unknown) => {
    const r = await built.app.inject({ method, url, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(payload !== undefined ? { 'content-type': 'application/json' } : {}) }, payload: payload === undefined ? undefined : JSON.stringify(payload) });
    return { status: r.statusCode, body: r.body ? JSON.parse(r.body) : undefined };
  };
  return { ...built, call };
}

describe('sign-in and roles', () => {
  it('stays open until the first admin exists, then requires a session', async () => {
    const d = await daemon();
    expect((await d.call('GET', '/auth/status')).body).toMatchObject({ authRequired: false, user: null });
    expect((await d.call('GET', '/jobs')).status).toBe(200);

    const setup = await d.call('POST', '/auth/setup', undefined, { username: 'chief', password: 'rig-to-town-1', displayName: 'Chief' });
    expect(setup.status).toBe(200);
    const admin = setup.body.token as string;
    expect(setup.body.user).toMatchObject({ username: 'chief', role: 'admin' });
    expect(setup.body.user.passwordHash).toBeUndefined();

    expect((await d.call('GET', '/jobs')).status).toBe(401);
    expect((await d.call('GET', '/health')).status).toBe(200);
    expect((await d.call('GET', '/jobs', admin)).status).toBe(200);
    expect((await d.call('GET', '/auth/status', admin)).body).toMatchObject({ authRequired: true, user: { username: 'chief' } });
    expect((await d.call('POST', '/auth/setup', undefined, { username: 'x', password: 'whatever-123' })).status).toBe(409);
  });

  it('enforces roles and records the signed-in user in the audit trail', async () => {
    const d = await daemon();
    const admin = (await d.call('POST', '/auth/setup', undefined, { username: 'boss', password: 'boss-password' })).body.token as string;
    expect((await d.call('POST', '/users', admin, { username: 'watcher', password: 'watch-only-1', role: 'viewer' })).status).toBe(201);
    expect((await d.call('POST', '/users', admin, { username: 'driller', password: 'driller-pass', role: 'operator' })).status).toBe(201);
    const viewer = (await d.call('POST', '/auth/login', undefined, { username: 'watcher', password: 'watch-only-1' })).body.token as string;
    const operator = (await d.call('POST', '/auth/login', undefined, { username: 'DRILLER', password: 'driller-pass' })).body.token as string;

    expect((await d.call('GET', '/audit', viewer)).status).toBe(200);
    const denied = await d.call('PUT', '/dictionary', viewer, { csv: 'ROPA,ROP' });
    expect(denied.status).toBe(403);
    expect(denied.body.error.message).toMatch(/needs the editor role; watcher is viewer/);
    expect((await d.call('PUT', '/dictionary', operator, { csv: 'ROPA,ROP' })).status).toBe(403);
    expect((await d.call('POST', '/users', operator, { username: 'x2', password: 'whatever-123', role: 'admin' })).status).toBe(403);

    expect((await d.call('PUT', '/dictionary', admin, { csv: 'ROPA,ROP' })).status).toBe(200);
    const last = d.state.auditEntries({ action: 'dictionary.update' })[0];
    expect(last.actor).toBe('boss');
    expect(d.state.auditEntries({ action: 'auth.denied' }).map((a) => a.actor)).toEqual(['driller', 'driller', 'watcher']);
  });

  it('rejects wrong passwords, slows down guessing, and keeps one admin', async () => {
    const d = await daemon();
    const setup = (await d.call('POST', '/auth/setup', undefined, { username: 'boss', password: 'boss-password' })).body;
    expect((await d.call('POST', '/auth/login', undefined, { username: 'boss', password: 'nope-nope' })).status).toBe(401);
    for (let i = 0; i < 4; i++) await d.call('POST', '/auth/login', undefined, { username: 'boss', password: 'nope-nope' });
    const locked = await d.call('POST', '/auth/login', undefined, { username: 'boss', password: 'boss-password' });
    expect(locked.status).toBe(429);
    expect(d.state.auditEntries({ action: 'auth.login' }).filter((a) => !a.ok).length).toBeGreaterThanOrEqual(5);

    expect((await d.call('PUT', `/users/${setup.user.id}`, setup.token, { role: 'viewer' })).body.error.message).toMatch(/at least one active admin/);
    expect((await d.call('DELETE', `/users/${setup.user.id}`, setup.token)).status).toBe(400);
    expect((await d.call('POST', '/users', setup.token, { username: 'short', password: '123', role: 'viewer' })).body.error.message).toMatch(/at least 8/);
  });

  it('disabling a user ends their sessions', async () => {
    const d = await daemon();
    const admin = (await d.call('POST', '/auth/setup', undefined, { username: 'boss', password: 'boss-password' })).body.token as string;
    const u = (await d.call('POST', '/users', admin, { username: 'temp', password: 'temp-password', role: 'editor' })).body;
    const t = (await d.call('POST', '/auth/login', undefined, { username: 'temp', password: 'temp-password' })).body.token as string;
    expect((await d.call('GET', '/jobs', t)).status).toBe(200);
    await d.call('PUT', `/users/${u.id}`, admin, { disabled: true });
    expect((await d.call('GET', '/jobs', t)).status).toBe(401);
  });

  it('throttles per address, so a stranger cannot lock the admin out', async () => {
    const d = await daemon();
    await d.call('POST', '/auth/setup', undefined, { username: 'boss', password: 'boss-password' });
    for (let i = 0; i < 5; i++) await d.auth.login('boss', 'nope-nope', '10.0.0.9').catch(() => undefined);
    await expect(d.auth.login('boss', 'boss-password', '10.0.0.9')).rejects.toMatchObject({ statusCode: 429 });
    // The admin, from the rig PC, still gets in.
    await expect(d.auth.login('boss', 'boss-password', '127.0.0.1')).resolves.toMatchObject({ user: { username: 'boss' } });
    // An address that keeps failing against any names is refused outright.
    for (let i = 0; i < 30; i++) await d.auth.login(`ghost${i}`, 'x', '10.0.0.7').catch(() => undefined);
    await expect(d.auth.login('boss', 'boss-password', '10.0.0.7')).rejects.toThrow(/from 10.0.0.7/);
  });

  it('answers CORS only for its own screen, local dev servers and the shell', async () => {
    const d = await daemon();
    const probe = async (origin: string) => (await d.app.inject({ method: 'OPTIONS', url: '/jobs', headers: { origin, host: '127.0.0.1:7391', 'access-control-request-method': 'POST' } })).headers['access-control-allow-origin'];
    expect(await probe('http://127.0.0.1:7391')).toBe('http://127.0.0.1:7391');
    expect(await probe('http://localhost:5173')).toBe('http://localhost:5173');
    expect(await probe('tauri://localhost')).toBe('tauri://localhost');
    expect(await probe('https://evil.example')).toBeUndefined();
    // A plain-text POST slips past preflight; the daemon refuses the content type instead of acting on it.
    const smuggled = await d.app.inject({ method: 'POST', url: '/jobs', headers: { origin: 'https://evil.example', 'content-type': 'text/plain' }, payload: '{"name":"x"}' });
    expect(smuggled.statusCode).toBe(415);
  });

  it('maps every write route to a sensible role', () => {
    expect(requiredRole('GET', '/connections')).toBe('viewer');
    expect(requiredRole('POST', '/connections/abc/query')).toBe('viewer');
    expect(requiredRole('POST', '/connections/abc/store/delete')).toBe('editor');
    expect(requiredRole('POST', '/connections')).toBe('admin');
    expect(requiredRole('DELETE', '/connections/abc')).toBe('admin');
    expect(requiredRole('POST', '/jobs/j1/start')).toBe('operator');
    expect(requiredRole('POST', '/wits/feeds/f1/stop')).toBe('operator');
    expect(requiredRole('PUT', '/jobs/j1')).toBe('editor');
    expect(requiredRole('POST', '/copy')).toBe('editor');
    expect(requiredRole('POST', '/sync/preview')).toBe('viewer');
    expect(requiredRole('PUT', '/alerts/settings')).toBe('admin');
    expect(requiredRole('GET', '/alerts/settings')).toBe('admin');
    expect(requiredRole('GET', '/alerts')).toBe('viewer');
    expect(requiredRole('POST', '/alerts/test')).toBe('operator');
    expect(requiredRole('POST', '/alerts/syncLag:j1:town/ack')).toBe('operator');
    expect(requiredRole('GET', '/metrics')).toBe('viewer');
    expect(requiredRole('POST', '/auth/login')).toBe('public');
    expect(requiredRole('OPTIONS', '/jobs')).toBe('public');
  });
});
