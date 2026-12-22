import { describe, expect, it } from 'vitest';
import { WitsmlError, type WitsmlClient } from '@openwitsml/core';
import { latestRows } from './latest.js';

const ids = { uidWell: 'W', uidWellbore: 'B', uid: 'L' };
const t0 = Date.parse('2026-10-24T08:00:00Z');
const iso = (i: number) => new Date(t0 + i * 1000).toISOString();

function stub(o: { version: string; cap?: number; refuse?: boolean }) {
  const calls: Array<Record<string, unknown>> = [];
  const all = Array.from({ length: 2000 }, (_, i) => [iso(i), String(i)]);
  const client = {
    version: o.version,
    capabilities: { maxRequestLatestValues: o.cap },
    async connect() {},
    async getLogLimits() {
      return [{ uid: 'L', indexType: 'date time', endDateTimeIndex: iso(1999), curves: [] }];
    },
    async getLogData(q: Record<string, unknown>) {
      calls.push(q);
      if (q.requestLatestValues) {
        if (o.refuse) throw new WitsmlError('WMLS_GetFromStore', -1, 'Internal Server Error');
        return { log: { data: [{ mnemonics: ['TIME', 'A'], units: ['', 'm'], rows: all.slice(-(q.requestLatestValues as number)) }] }, partial: false, elapsedMs: 1 };
      }
      const from = q.startDateTimeIndex ? Date.parse(q.startDateTimeIndex as string) : 0;
      return { log: { data: [{ mnemonics: ['TIME', 'A'], units: ['', 'm'], rows: all.filter((r) => Date.parse(r[0]) >= from) }] }, partial: false, elapsedMs: 1 };
    },
  };
  return { client: client as unknown as WitsmlClient, calls };
}

describe('latestRows', () => {
  it('asks for no more than the store allows', async () => {
    const s = stub({ version: '1.4.1.1', cap: 100 });
    const res = await latestRows(s.client, ids, 'date time', undefined, 500);
    expect(s.calls[0].requestLatestValues).toBe(100);
    expect(res.log?.data[0].rows).toHaveLength(100);
  });

  it('reads a window behind the end index when the store refuses the option', async () => {
    const s = stub({ version: '1.4.1.1', refuse: true });
    const notes: string[] = [];
    const res = await latestRows(s.client, ids, 'date time', undefined, 500, (w) => notes.push(w));
    expect(notes).toHaveLength(1);
    const rows = res.log?.data[0].rows ?? [];
    expect(rows).toHaveLength(500);
    expect(rows[rows.length - 1][0]).toBe(iso(1999));
  });

  it('never sends the option to a 1.3.1.1 store', async () => {
    const s = stub({ version: '1.3.1.1' });
    const res = await latestRows(s.client, ids, 'date time', undefined, 50);
    expect(s.calls.every((c) => !c.requestLatestValues)).toBe(true);
    expect(res.log?.data[0].rows).toHaveLength(50);
  });
});

describe('resource11', () => {
  it('shows an ETP 1.1 resource the way the 1.2 tree expects', async () => {
    const { resource11 } = await import('./etp.js');
    const base = { channelSubscribable: false, resourceType: 'DataObject', uuid: null, lastChanged: 5, objectNotifiable: false, customData: {} };
    expect(resource11({ ...base, uri: 'eml://witsml14/well(W1)', contentType: 'application/x-witsml+xml;version=1.4.1.1;type=well', name: 'Noor-01', hasChildren: 2 })).toMatchObject({ dataObjectType: 'witsml14.well', targetCount: 2, name: 'Noor-01' });
    expect(resource11({ ...base, uri: 'eml://witsml14', contentType: 'application/x-witsml+xml;version=1.4.1.1', name: 'Store', hasChildren: -1 })).toMatchObject({ dataObjectType: undefined, targetCount: null });
  });
});
