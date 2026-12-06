import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const cli = join(dirname(fileURLToPath(import.meta.url)), '..', 'dist', 'index.js');
const run = (...args: string[]) => spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8', env: { ...process.env, WITSML_URL: undefined } });

describe.skipIf(!existsSync(cli))('openwitsml CLI (built)', () => {
  it('prints help and exits 1 without a command', () => {
    const r = run();
    expect(r.status).toBe(1);
    expect(r.stdout).toContain('Usage: openwitsml <command>');
    expect(run('--help').status).toBe(0);
  });

  it('refuses a bad schema version and a missing url before touching the network', () => {
    expect(run('wells', '--url', 'http://x', '--version', '9.9').stderr).toContain('--version must be 1.3.1.1 or 1.4.1.1');
    const r = run('wells');
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('Missing --url');
  });

  it('prints a template without a store', () => {
    const r = run('template', '--type', 'well', '--uid', 'W-1', '--name', 'Test well');
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('<well uid="W-1">');
    expect(r.stdout).toContain('<name>Test well</name>');
  });
});
