import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import { registerUi } from './ui.js';

describe('registerUi', () => {
  it('serves index.html and fingerprinted assets, never files outside the build', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'owml-ui-'));
    mkdirSync(join(dir, 'assets'));
    writeFileSync(join(dir, 'index.html'), '<!doctype html><title>OpenWITSML</title>');
    writeFileSync(join(dir, 'assets', 'index-abc.js'), 'console.log(1)');
    writeFileSync(join(dir, '..', 'secret.txt'), 'no');
    const app = Fastify();
    expect(registerUi(app, dir)).toBe(true);
    const root = await app.inject({ url: '/' });
    expect(root.statusCode).toBe(200);
    expect(root.headers['content-type']).toMatch(/text\/html/);
    const js = await app.inject({ url: '/assets/index-abc.js' });
    expect(js.headers['content-type']).toMatch(/javascript/);
    expect(js.headers['cache-control']).toMatch(/immutable/);
    expect((await app.inject({ url: '/assets/..%2f..%2fsecret.txt' })).statusCode).toBe(404);
    expect((await app.inject({ url: '/assets/missing.js' })).statusCode).toBe(404);
    expect((await app.inject({ url: '/tutorial.html' })).statusCode).toBe(404);
    writeFileSync(join(dir, 'tutorial.html'), '<!doctype html><title>Tutorial</title>');
    const tut = await app.inject({ url: '/tutorial.html' });
    expect(tut.statusCode).toBe(200);
    expect(tut.headers['content-security-policy']).toMatch(/default-src 'none'/);
    expect(registerUi(Fastify(), join(dir, 'nope'))).toBe(false);
  });
});
