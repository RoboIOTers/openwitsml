import { connect } from 'node:net';
import { describe, expect, it } from 'vitest';
import { StateDb } from '@openwitsml/state';
import { encodeWits0 } from '@openwitsml/wits';
import type { ConnectionStore } from './connections.js';
import { WitsManager } from './wits.js';

/** A WITSML store stand-in: remembers created objects and the data rows written; can be "down". */
function fakeStore() {
  const objects = new Set<string>();
  const rows: string[] = [];
  const store = { down: false, objects, rows, adds: [] as string[] };
  const client = {
    version: '1.4.1.1',
    capabilities: undefined,
    async connect() {},
    async listObjects(type: string, ids: Record<string, string>) {
      return objects.has(`${type}:${ids.uid ?? ids.uidWellbore ?? ids.uidWell}`) ? [{}] : [];
    },
    async addToStore(type: string, xml: string) {
      if (store.down) throw new Error('link down');
      const uid = /<\w+ [^>]*\buid="([^"]+)"/.exec(xml)?.[1] ?? '';
      objects.add(`${type}:${uid}`);
      store.adds.push(type);
      return { result: 1 };
    },
    async updateInStore(_type: string, xml: string) {
      if (store.down) throw new Error('link down');
      for (const m of xml.matchAll(/<data>([^<]*)<\/data>/g)) rows.push(m[1]);
      return { result: 1 };
    },
  };
  const connections = { get: (id: string) => (id === 'c1' ? { id, name: 'fake', url: 'http://fake' } : undefined), client: () => client } as unknown as ConnectionStore;
  return { store, connections };
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('WitsManager feed', () => {
  it('creates well, wellbore and log, writes rows, and keeps rows through a store outage', async () => {
    const state = new StateDb(':memory:');
    const { store, connections } = fakeStore();
    const wits = new WitsManager(state, connections, () => {});
    const port = 47000 + Math.floor(Math.random() * 1000);
    const feed = wits.saveFeed({
      name: 'test feed',
      enabled: false,
      transport: { kind: 'tcp-server', port, host: '127.0.0.1' },
      // The mud logger sends ROP in ft/h; the curve is m/h, so each value is converted on the way in.
      mapping: { channels: [{ code: '0110', mnemonic: 'DMEA', unit: 'm', description: 'Hole depth' }, { code: '0113', mnemonic: 'ROPA', unit: 'm/h', description: 'ROP', sourceUnit: 'ft/h' }] },
      target: { connectionId: 'c1', uidWell: 'W', uidWellbore: 'B', uidLog: 'L' },
      flushMs: 100,
    });
    await wits.startFeed(feed.id);
    const sock = connect(port, '127.0.0.1');
    await new Promise((r) => sock.once('connect', r));
    const send = (depth: number) => sock.write(encodeWits0([['0110', depth], ['0113', 18.5]]));

    send(1250.1);
    send(1250.2);
    await wait(400);
    expect(store.adds).toEqual(['well', 'wellbore', 'log']);
    expect(store.rows.map((r) => r.split(',')[1])).toEqual(['1250.1', '1250.2']);
    expect(Number(store.rows[0].split(',')[2])).toBeCloseTo(5.6388, 3); // 18.5 ft/h → m/h

    store.down = true;
    send(1250.3);
    send(1250.4);
    await wait(400);
    let st = wits.listFeeds()[0].status;
    expect(st.rowsSpooled).toBe(2);
    expect(st.lastError).toMatch(/link down/);

    store.down = false;
    send(1250.5);
    await wait(500);
    st = wits.listFeeds()[0].status;
    expect(st.rowsSpooled).toBe(0);
    expect(store.rows.map((r) => r.split(',')[1])).toEqual(['1250.1', '1250.2', '1250.3', '1250.4', '1250.5']);
    expect(st).toMatchObject({ running: true, peers: 1, records: 5, rowsWritten: 5 });

    sock.destroy();
    await wits.shutdown();
    expect(state.auditEntries({ origin: 'wits' }).map((a) => a.objectType)).toEqual(['log', 'wellbore', 'well']);
  });

  it('refuses incomplete configurations', () => {
    const { connections } = fakeStore();
    const wits = new WitsManager(new StateDb(':memory:'), connections, () => {});
    const base = { name: 'x', enabled: false, mapping: { channels: [] }, target: { connectionId: 'c1', uidWell: 'W', uidWellbore: 'B', uidLog: 'L' } };
    expect(() => wits.saveFeed({ ...base, transport: { kind: 'tcp-client', host: '', port: 7400 } })).toThrow(/host is required/);
    expect(() => wits.saveFeed({ ...base, transport: { kind: 'serial', path: '' } })).toThrow(/path is required/);
    expect(() => wits.saveFeed({ ...base, transport: { kind: 'udp', port: 7400 }, target: { ...base.target, connectionId: 'nope' } })).toThrow(/Unknown connectionId/);
    const psiIntoDepth = { channels: [{ code: '0110', mnemonic: 'DMEA', unit: 'm', description: 'Hole depth', sourceUnit: 'psi' }] };
    expect(() => wits.saveFeed({ ...base, transport: { kind: 'udp', port: 7400 }, mapping: psiIntoDepth })).toThrow(/channel 0110 \(DMEA\): sender unit psi does not convert to m/);
    const unknown = { channels: [{ code: '0110', mnemonic: 'DMEA', unit: 'm', description: 'Hole depth', sourceUnit: 'furlongs' }] };
    expect(() => wits.saveFeed({ ...base, transport: { kind: 'udp', port: 7400 }, mapping: unknown })).toThrow(/"furlongs" is not a known unit/);
    // an empty channel list falls back to record 1
    expect(wits.saveFeed({ ...base, transport: { kind: 'udp', port: 7400 } }).mapping.channels.length).toBeGreaterThan(20);
  });
});
