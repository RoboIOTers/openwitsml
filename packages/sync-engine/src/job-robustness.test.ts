import { describe, expect, it } from 'vitest';
import { TransportError, type WitsmlClient } from '@openwitsml/core';
import { MemoryCheckpointStore } from './checkpoints.js';
import { SyncJobRunner, rowCap } from './job.js';
import type { StoreRef, SyncJobConfig } from './types.js';
import { fakeStore } from '../test/fake-store.js';

const t0 = Date.parse('2026-10-24T08:00:00Z');
const iso = (i: number) => new Date(t0 + i * 1000).toISOString();
const rows = (n: number) => Array.from({ length: n }, (_, i) => [iso(i), String(10 + i), '17850', '18']);

const config: SyncJobConfig = {
  id: 'job1',
  name: 'rig to town',
  source: { url: 'rig', uidWell: 'W', uidWellbore: 'B' },
  targets: [{ id: 'town', name: 'town', store: { url: 'town' }, well: { uid: 'TW' }, wellbore: { uid: 'TB' }, timeLog: { sourceUid: 'TIME-1', targetUid: 'TIME-T', channels: [{ source: 'ROP' }, { source: 'SPP' }] } }],
};

function stores(n = 10) {
  const rig = fakeStore('rig');
  const town = fakeStore('town');
  rig.logs.set('TIME-1', { curves: ['TIME', 'ROP', 'SPP', 'WOB'], units: ['unitless', 'm/h', 'kPa', 'klbf'], rows: rows(n) });
  const clientFor = (ref: StoreRef) => ('url' in ref && ref.url === 'rig' ? rig.client : town.client);
  return { rig, town, clientFor };
}

describe('SyncJobRunner robustness', () => {
  it('bounds batches by the target store\'s maxDataNodes and maxDataPoints', () => {
    const caps = (maxDataNodes?: number, maxDataPoints?: number) => ({ schemaVersions: ['1.4.1.1'], functions: [{ name: 'WMLS_UpdateInStore', dataObjects: [{ name: 'log', maxDataNodes, maxDataPoints }] }] }) as never;
    expect(rowCap(5000, undefined, 12)).toBe(5000);
    expect(rowCap(5000, caps(1000), 12)).toBe(1000);
    expect(rowCap(5000, caps(undefined, 12_000), 12)).toBe(1000);
    expect(rowCap(5000, caps(3000, 24_000), 12)).toBe(2000);
    expect(rowCap(5000, caps(undefined, 5), 12)).toBe(1);
  });

  it('writes within the target store\'s declared limits', async () => {
    const { town, clientFor } = stores(10);
    (town.client as { capabilities?: unknown }).capabilities = { schemaVersions: ['1.4.1.1'], functions: [{ name: 'WMLS_UpdateInStore', dataObjects: [{ name: 'log', maxDataNodes: 3 }] }] };
    const runner = new SyncJobRunner(config, { clientFor, checkpoints: new MemoryCheckpointStore() });
    await runner.runOnce();
    expect(town.logs.get('TIME-T')?.rows).toHaveLength(10);
    // 3-row pages with the inclusive-start row deduped: 3 + 2 + 2 + 2 + 1
    expect(town.calls.filter((c) => c === 'update log')).toHaveLength(5);
    expect(runner.status.targets[0].timeLog?.batchRows).toBe(3);
  });

  it('halves the batch after a timeout and grows it back after clean passes', async () => {
    const { town, clientFor } = stores(10);
    const real = town.client.updateInStore.bind(town.client);
    let failures = 1;
    town.client.updateInStore = (async (type: string, xml: string) => {
      if (type === 'log' && failures-- > 0) throw new TransportError('timeout after 60000 ms');
      return real(type, xml);
    }) as WitsmlClient['updateInStore'];
    const cfg: SyncJobConfig = { ...config, targets: [{ ...config.targets[0], timeLog: { ...config.targets[0].timeLog!, batch: { maxRows: 400 } } }] };
    const events: string[] = [];
    const runner = new SyncJobRunner(cfg, { clientFor, checkpoints: new MemoryCheckpointStore(), onEvent: (e) => events.push(`${e.level}: ${e.message}`) });

    await expect(runner.runOnce()).rejects.toThrow(/timeout/);
    expect(events.some((e) => e.includes('next pass sends batches of 200 rows'))).toBe(true);
    await runner.runOnce();
    expect(runner.status.targets[0].timeLog?.batchRows).toBe(200);
    for (let i = 0; i < 3; i++) await runner.runOnce();
    expect(runner.status.targets[0].timeLog?.batchRows).toBe(200);
    for (let i = 0; i < 3; i++) await runner.runOnce();
    expect(runner.status.targets[0].timeLog?.batchRows).toBe(400);
  });

  it('logs a repeating failure once, backs off between attempts, and reports the recovery', async () => {
    const { clientFor } = stores(5);
    let down = true;
    const sleeps: number[] = [];
    const events: string[] = [];
    const runner = new SyncJobRunner(
      { ...config, intervals: { timeLog: 1000 } },
      {
        clientFor: (ref) => {
          if ('url' in ref && ref.url === 'town' && down) throw new TransportError('ECONNREFUSED town');
          return clientFor(ref);
        },
        checkpoints: new MemoryCheckpointStore(),
        onEvent: (e) => events.push(`${e.level}: ${e.message}`),
        sleep: (ms, signal) => {
          sleeps.push(ms);
          if (sleeps.length === 6) down = false;
          if (sleeps.length < 8) return Promise.resolve();
          return new Promise((r) => signal.addEventListener('abort', () => r(), { once: true }));
        },
      },
    );
    runner.start();
    while (sleeps.length < 8) await new Promise((r) => setTimeout(r, 5));
    expect(runner.status.backoffMs).toBeUndefined();
    await runner.stop();

    // 1 s poll: failed passes wait ~2, 4, 8, 16, 32, 64 s (±10 %), then the poll interval again.
    expect(sleeps[0]).toBeGreaterThanOrEqual(1800);
    expect(sleeps[0]).toBeLessThanOrEqual(2200);
    expect(sleeps[5]).toBeGreaterThanOrEqual(57_600);
    expect(sleeps[5]).toBeLessThanOrEqual(70_400);
    expect(sleeps[6]).toBe(1000);
    expect(events.filter((e) => e.startsWith('error:'))).toEqual(['error: ECONNREFUSED town']);
    expect(events.filter((e) => e.startsWith('debug: still failing'))).toHaveLength(5);
    expect(events.some((e) => e === 'info: recovered after 6 failed attempt(s): ECONNREFUSED town')).toBe(true);
  });

  it('pages the gap-scan window when the store truncates it', async () => {
    const { rig, clientFor } = stores(10);
    const cfg: SyncJobConfig = { ...config, gapScan: { everyRuns: 1, lookbackTime: 'PT1H' }, targets: [{ ...config.targets[0], timeLog: { ...config.targets[0].timeLog!, batch: { maxRows: 4 } } }] };
    const events: string[] = [];
    const runner = new SyncJobRunner(cfg, { clientFor, checkpoints: new MemoryCheckpointStore(), onEvent: (e) => events.push(`${e.level}: ${e.message}`) });
    await runner.runOnce();
    // Without paging a 4-row cap would make the scan see 4 of 10 rows and the rest look missing.
    expect(events.some((e) => e.includes('gap scan clean over 10 rows'))).toBe(true);
    expect(rig.calls.filter((c) => c.startsWith('data from')).length).toBeGreaterThanOrEqual(6);
  });

  it('reports data-quality issues on the rows it moves, once per change', async () => {
    const { rig, clientFor } = stores(0);
    // 100 rows: WOB stuck, SPP dead
    rig.logs.get('TIME-1')!.rows.push(...Array.from({ length: 100 }, (_, i) => [iso(i), String(10 + (i % 7)), '', '18']));
    const cfg: SyncJobConfig = { ...config, targets: [{ ...config.targets[0], timeLog: { sourceUid: 'TIME-1', targetUid: 'TIME-T', channels: [{ source: 'ROP' }, { source: 'SPP' }, { source: 'WOB' }], batch: { maxRows: 40 } } }] };
    const events: string[] = [];
    const runner = new SyncJobRunner(cfg, { clientFor, checkpoints: new MemoryCheckpointStore(), onEvent: (e) => events.push(`${e.level}: ${e.message}`) });
    await runner.runOnce();
    const q = runner.status.targets[0].timeLog?.quality;
    expect(q?.rows).toBe(100);
    expect(q?.mostlyNull).toEqual(['SPP']);
    expect(q?.frozen).toEqual(['WOB']);
    expect(events.filter((e) => e.includes('data quality:'))).toEqual(['warn: timeLog: data quality: SPP: 100% null; WOB: frozen for 100 samples']);
    // Same picture next pass: nothing new said. Healthy rows: "back to normal" once.
    rig.logs.get('TIME-1')!.rows.push(...Array.from({ length: 30 }, (_, i) => [iso(100 + i), '12', '', '18']));
    await runner.runOnce();
    expect(events.filter((e) => e.includes('data quality')).length).toBe(1);
    rig.logs.get('TIME-1')!.rows.push(...Array.from({ length: 50 }, (_, i) => [iso(130 + i), String(12 + Math.sin(i)), String(17000 + i), String(18 + (i % 3))]));
    await runner.runOnce();
    expect(events.filter((e) => e.includes('data quality back to normal')).length).toBe(1);
  });

  it('scans for gaps on a time cadence by default, not every pass', async () => {
    const { clientFor } = stores(5);
    let now = t0;
    const events: string[] = [];
    const runner = new SyncJobRunner(config, { clientFor, checkpoints: new MemoryCheckpointStore(), now: () => new Date(now), onEvent: (e) => events.push(e.message) });
    const scans = () => events.filter((e) => e.includes('gap scan')).length;
    await runner.runOnce();
    expect(scans()).toBe(1);
    now += 5 * 60_000;
    await runner.runOnce();
    expect(scans()).toBe(1);
    now += 10 * 60_000;
    await runner.runOnce();
    expect(scans()).toBe(2);
  });
});
