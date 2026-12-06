import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ConnectionStore } from './connections.js';
import { StateDb } from '@openwitsml/state';
import { JobManager } from './jobs.js';
import { isSealed, openSecretBox } from './secrets.js';

const tmp = () => mkdtempSync(join(tmpdir(), 'owml-secrets-'));
const quiet = () => {};

describe('SecretBox', () => {
  it('seals with a fresh IV each time and opens with the same key file', () => {
    const dir = tmp();
    const box = openSecretBox(join(dir, 'secret.key'), { protection: 'file' });
    const a = box.seal('pa$$wörd');
    expect(isSealed(a)).toBe(true);
    expect(a).not.toBe(box.seal('pa$$wörd'));
    expect(openSecretBox(join(dir, 'secret.key')).open(a)).toBe('pa$$wörd');
  });

  it('refuses a value sealed with another key', () => {
    const sealed = openSecretBox(join(tmp(), 'secret.key'), { protection: 'file' }).seal('x');
    expect(() => openSecretBox(join(tmp(), 'secret.key'), { protection: 'file' }).open(sealed)).toThrow();
  });

  it.runIf(process.platform === 'win32')('wraps the key with DPAPI on Windows', () => {
    const keyFile = join(tmp(), 'secret.key');
    const box = openSecretBox(keyFile, { protection: 'dpapi-user' });
    const kf = JSON.parse(readFileSync(keyFile, 'utf8'));
    expect(kf.protection).toBe('dpapi-user');
    expect(Buffer.from(kf.key, 'base64').length).toBeGreaterThan(100); // a DPAPI blob, not the raw 32 bytes
    expect(openSecretBox(keyFile).open(box.seal('secret'))).toBe('secret');
  });
});

describe('ConnectionStore secrets', () => {
  it('migrates plaintext passwords and keeps them usable in memory', () => {
    const dir = tmp();
    writeFileSync(join(dir, 'connections.json'), JSON.stringify({ connections: [{ id: 'a', name: 'A', url: 'http://x', username: 'u', password: 'hunter2', createdAt: '', updatedAt: '' }] }));
    const box = openSecretBox(join(dir, 'secret.key'), { protection: 'file' });
    const state = StateDb.open(dir);
    const store = new ConnectionStore(state, box);
    expect(JSON.stringify(state.records('connection'))).not.toContain('hunter2');
    expect(store.get('a')?.password).toBe('hunter2');
    expect(store.list()[0]).toMatchObject({ hasPassword: true });
    expect(new ConnectionStore(state, box).get('a')?.password).toBe('hunter2');
  });

  it('keeps a password it cannot open, reports it, and drops it once replaced', () => {
    const dir = tmp();
    const foreign = openSecretBox(join(tmp(), 'secret.key'), { protection: 'file' }).seal('old');
    writeFileSync(join(dir, 'connections.json'), JSON.stringify({ connections: [{ id: 'a', name: 'A', url: 'http://x', password: foreign, createdAt: '', updatedAt: '' }] }));
    const box = openSecretBox(join(dir, 'secret.key'), { protection: 'file' });
    const state = StateDb.open(dir);
    const store = new ConnectionStore(state, box);
    expect(store.get('a')?.password).toBeUndefined();
    expect(store.list()[0]).toMatchObject({ hasPassword: true, passwordUnreadable: true });
    store.update('a', { name: 'A2' });
    expect(state.records<{ password: string }>('connection')[0].password).toBe(foreign);
    store.update('a', { password: 'new' });
    expect(store.list()[0].passwordUnreadable).toBeUndefined();
    expect(new ConnectionStore(state, box).get('a')?.password).toBe('new');
  });
});

describe('JobManager secrets', () => {
  it('seals inline-store passwords, redacts them in views and keeps them across a PUT without one', async () => {
    const dir = tmp();
    const box = openSecretBox(join(dir, 'secret.key'), { protection: 'file' });
    const state = new StateDb(':memory:');
    const conns = new ConnectionStore(state, box);
    const jobs = new JobManager(state, conns, box, quiet);
    const input = {
      name: 'j',
      enabled: false,
      source: { url: 'http://rig/store', username: 'r', password: 'rigpass', uidWell: 'W', uidWellbore: 'B' },
      targets: [{ id: 't', store: { url: 'http://town/store', username: 't', password: 'townpass' } }],
    };
    const created = jobs.create(input as never, { origin: 'api', actor: 'tester' });
    const raw = JSON.stringify(state.records('job'));
    expect(raw).not.toMatch(/rigpass|townpass/);
    expect(JSON.stringify(created)).not.toMatch(/rigpass|townpass/);
    expect(created.config.source).toMatchObject({ hasPassword: true });

    const { password: _p, ...sourceNoPass } = input.source;
    await jobs.update(created.config.id, { ...input, name: 'j2', source: { ...sourceNoPass, hasPassword: true } } as never);
    const reloaded = new JobManager(state, conns, box, quiet);
    const stored = (reloaded as unknown as { jobs: Array<{ source: { password?: string }; targets: Array<{ store: { password?: string } }> }> }).jobs[0];
    expect(stored.source.password).toBe('rigpass');
    expect(stored.targets[0].store.password).toBe('townpass');
    // job changes are audited, never with the password
    const audit = state.auditEntries();
    expect(audit.map((a) => a.action)).toEqual(['job.update', 'job.create']);
    expect(audit[1]).toMatchObject({ actor: 'tester', origin: 'api', uidWell: 'W' });
    expect(JSON.stringify(audit)).not.toMatch(/rigpass|townpass/);
  });
});

describe('ConnectionStore ETP secrets', () => {
  it('seals the ETP token or client secret like the password and reports it without returning it', () => {
    const dir = tmp();
    const box = openSecretBox(join(dir, 'secret.key'), { protection: 'file' });
    const state = StateDb.open(dir);
    const store = new ConnectionStore(state, box);
    const c = store.create({ name: 'Cloud', url: 'http://x', etpUrl: 'wss://etp.example.com', etpAuth: 'oauth2', etpTokenUrl: 'https://login.example.com/token', etpClientId: 'rig', etpSecret: 'cs-9' });
    const stored = JSON.stringify(state.records('connection'));
    expect(stored).not.toContain('cs-9');
    expect(stored).toContain('"etpClientId":"rig"');
    expect(store.list()[0]).toMatchObject({ hasEtpSecret: true, hasPassword: false, etpAuth: 'oauth2' });
    expect('etpSecret' in store.list()[0]).toBe(false);
    expect(new ConnectionStore(state, box).get(c.id)?.etpSecret).toBe('cs-9');

    // Sealed under another key: kept, flagged, and dropped once replaced; the password is untouched.
    const foreign = openSecretBox(join(tmp(), 'secret.key'), { protection: 'file' }).seal('old');
    state.replaceRecords('connection', [{ id: 'b', value: { id: 'b', name: 'B', url: 'http://y', password: box.seal('pw'), etpAuth: 'bearer', etpSecret: foreign, createdAt: '', updatedAt: '' } }]);
    const again = new ConnectionStore(state, box);
    expect(again.get('b')).toMatchObject({ password: 'pw' });
    expect(again.get('b')?.etpSecret).toBeUndefined();
    expect(again.list()[0]).toMatchObject({ hasPassword: true, hasEtpSecret: true, etpSecretUnreadable: true });
    expect(again.list()[0].passwordUnreadable).toBeUndefined();
    again.update('b', { name: 'B2' });
    expect(state.records<{ etpSecret: string }>('connection')[0].etpSecret).toBe(foreign);
    again.update('b', { etpSecret: 'fresh' });
    expect(again.list()[0].etpSecretUnreadable).toBeUndefined();
    expect(new ConnectionStore(state, box).get('b')?.etpSecret).toBe('fresh');
  });
});
