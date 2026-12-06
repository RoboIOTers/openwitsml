import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Agent, EnvHttpProxyAgent } from 'undici';
import { describeNetwork, nodeDispatcher, resetNetwork } from './transport-node.js';

const VARS = ['OPENWITSML_PROXY', 'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY', 'OPENWITSML_CA_FILE'];
const saved = Object.fromEntries(VARS.map((v) => [v, process.env[v]]));

function env(vars: Record<string, string | undefined>): void {
  for (const v of VARS) delete process.env[v];
  for (const [k, val] of Object.entries(vars)) if (val !== undefined) process.env[k] = val;
  resetNetwork();
}

afterEach(() => {
  env(saved);
});

describe('rig network settings', () => {
  it('uses the global dispatcher when nothing is configured', () => {
    env({});
    expect(nodeDispatcher()).toBeUndefined();
    expect(describeNetwork()).toBe('direct');
    expect(nodeDispatcher({ insecureTls: true })).toBeInstanceOf(Agent);
  });

  it('routes through OPENWITSML_PROXY, or the usual proxy variables', () => {
    env({ OPENWITSML_PROXY: 'http://user:secret@proxy.rig:3128', NO_PROXY: 'localhost,127.0.0.1' });
    expect(nodeDispatcher()).toBeInstanceOf(EnvHttpProxyAgent);
    expect(nodeDispatcher()).toBe(nodeDispatcher());
    expect(describeNetwork()).toBe('proxy http://***@proxy.rig:3128 (direct for localhost,127.0.0.1)');
    env({ HTTPS_PROXY: 'http://proxy.rig:3128' });
    expect(nodeDispatcher()).toBeInstanceOf(EnvHttpProxyAgent);
    expect(describeNetwork()).toBe('proxy http://proxy.rig:3128');
  });

  it('trusts the company CA file and names it when it cannot be read', () => {
    const dir = mkdtempSync(join(tmpdir(), 'owml-ca-'));
    const ca = join(dir, 'company-ca.pem');
    writeFileSync(ca, '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n');
    env({ OPENWITSML_CA_FILE: ca });
    expect(nodeDispatcher()).toBeInstanceOf(Agent);
    expect(describeNetwork()).toBe(`CA file ${ca}`);
    env({ OPENWITSML_CA_FILE: join(dir, 'missing.pem') });
    expect(() => nodeDispatcher()).toThrow(/OPENWITSML_CA_FILE: cannot read .*missing\.pem/);
  });
});
