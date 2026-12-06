import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { StateDb } from '@openwitsml/state';
import { buildApp } from './app.js';
import { requiredRole } from './auth.js';
import { openSecretBox } from './secrets.js';

describe('QA/QC routes', () => {
  let built: Awaited<ReturnType<typeof buildApp>>;
  const post = (op: string, body: unknown) => built.app.inject({ method: 'POST', url: `/qaqc/${op}`, headers: { 'content-type': 'application/json' }, payload: JSON.stringify(body) });

  beforeAll(async () => {
    const dir = mkdtempSync(join(tmpdir(), 'owml-qaqc-'));
    built = await buildApp({ dataDir: dir, state: new StateDb(':memory:'), secrets: openSecretBox(join(dir, 'secret.key'), { protection: 'file' }), logger: false });
  });
  afterAll(async () => {
    await built.etp.shutdown();
    await built.app.close();
  });

  it('knows the six operations and refuses the rest', async () => {
    expect((await post('nope', {})).statusCode).toBe(404);
    for (const op of ['analyse', 'trim', 'offset', 'prune-curves']) {
      const r = await post(op, {});
      expect(r.statusCode, op).toBe(400);
      expect(r.body).toMatch(/required/);
    }
    expect((await post('compare', { a: { store: { url: 'http://127.0.0.1:1/a' } } })).statusCode).toBe(400);
    expect((await post('splice', { sources: [], target: {} })).statusCode).toBe(400);
    expect((await post('trim', { store: { url: 'http://127.0.0.1:1/a' }, log: { uidWell: 'W' }, keep: {} })).statusCode).toBe(400);
    expect((await post('offset', { store: { url: 'http://127.0.0.1:1/a' }, log: { uidWell: 'W', uidWellbore: 'B', uid: 'L' }, delta: 'x' })).statusCode).toBe(400);
    expect((await post('analyse', { store: { connectionId: 'missing' }, log: { uidWell: 'W', uidWellbore: 'B', uid: 'L' } })).statusCode).toBeGreaterThanOrEqual(400);
  });

  it('reaches the store client for a well-formed request (a store that is not there answers upstream)', async () => {
    const r = await post('analyse', { store: { url: 'http://127.0.0.1:1/store' }, log: { uidWell: 'W', uidWellbore: 'B', uid: 'L' } });
    expect([502, 504]).toContain(r.statusCode);
  });

  it('lets a viewer analyse and compare, and asks an editor for the rest', () => {
    expect(requiredRole('POST', '/qaqc/analyse')).toBe('viewer');
    expect(requiredRole('POST', '/qaqc/compare')).toBe('viewer');
    expect(requiredRole('POST', '/qaqc/trim')).toBe('editor');
    expect(requiredRole('POST', '/qaqc/splice')).toBe('editor');
  });
});
