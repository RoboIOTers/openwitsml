import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { labPicture } from './layout.js';

const dirs: string[] = [];
const appData = (): string => {
  const d = mkdtempSync(join(tmpdir(), 'ow-layout-'));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('labPicture', () => {
  it('reads nothing as running on a PC with no lab programs', async () => {
    const p = await labPicture({ appData: appData(), answers: async () => false, installed: () => false });
    expect(p.etp).toEqual({ running: false });
    expect(p.wits).toEqual({ running: false });
    expect(p.rig).toEqual({ state: 'absent', soapUrl: 'http://localhost:8085/WitsmlStore.svc', etpUrl: 'ws://localhost:8085/api/etp' });
    expect(p.town.state).toBe('absent');
  });

  it('uses the ports the Practice Store saved and tells stopped from running', async () => {
    const dir = appData();
    mkdirSync(join(dir, 'org.openwitsml.practicestore'));
    writeFileSync(join(dir, 'org.openwitsml.practicestore', 'settings.json'), JSON.stringify({ rig: 9085, town: 9086 }));
    const p = await labPicture({ appData: dir, answers: async (url) => url.includes(':9085/'), installed: () => true });
    expect(p.rig).toMatchObject({ state: 'running', soapUrl: 'http://localhost:9085/WitsmlStore.svc' });
    expect(p.town).toMatchObject({ state: 'stopped', etpUrl: 'ws://localhost:9086/api/etp' });
  });

  it('believes the simulator only while the process that wrote now.json is alive', async () => {
    const dir = appData();
    const sim = join(dir, 'org.openwitsml.rigsimulator');
    mkdirSync(sim);
    const feeds = { etp: { running: true, url: 'ws://127.0.0.1:7412/', well: 'Noor-SIM-1', mirror: true }, wits: { running: true, mode: 'server', address: '127.0.0.1:7400' } };
    const quiet = { appData: dir, answers: async () => false, installed: () => false };

    writeFileSync(join(sim, 'now.json'), JSON.stringify({ pid: process.pid, ...feeds }));
    const live = await labPicture(quiet);
    expect(live.etp).toEqual(feeds.etp);
    expect(live.wits).toEqual(feeds.wits);

    // A pid no process has: the simulator was closed hard and left its file behind.
    writeFileSync(join(sim, 'now.json'), JSON.stringify({ pid: 2 ** 30, ...feeds }));
    const stale = await labPicture(quiet);
    expect(stale.etp).toEqual({ running: false });
    expect(stale.wits).toEqual({ running: false });
  });
});
