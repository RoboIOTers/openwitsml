import { describe, expect, it } from 'vitest';
import { MemoryCheckpointStore } from './checkpoints.js';
import { SyncJobRunner } from './job.js';
import type { SyncJobConfig } from './types.js';
import { fakeStore } from '../test/fake-store.js';

const trajXml = (lastChange: string, stations: number) =>
  `<trajectorys xmlns="http://www.witsml.org/schemas/1series" version="1.4.1.1"><trajectory uidWell="W" uidWellbore="B" uid="TRAJ-1"><nameWell>Rig Well</nameWell><nameWellbore>Rig WB</nameWellbore><name>Def Survey</name><objectGrowing>true</objectGrowing><aziRef>true north</aziRef>` +
  Array.from({ length: stations }, (_, i) => `<trajectoryStation uid="S${i}"><typeTrajStation>magnetic MWD</typeTrajStation><md uom="m">${i * 100}</md></trajectoryStation>`).join('') +
  `<commonData><dTimCreation>2026-10-20T00:00:00Z</dTimCreation><dTimLastChange>${lastChange}</dTimLastChange></commonData></trajectory></trajectorys>`;

const t0 = Date.parse('2026-10-24T08:00:00Z');
const iso = (i: number) => new Date(t0 + i * 1000).toISOString();

const config: SyncJobConfig = {
  id: 'job1',
  name: 'rig to town',
  source: { url: 'rig', uidWell: 'W', uidWellbore: 'B' },
  targets: [
    {
      id: 'town',
      name: 'town',
      store: { url: 'town' },
      well: { uid: 'TW', name: 'Town Well' },
      wellbore: { uid: 'TB' },
      timeLog: { sourceUid: 'TIME-1', targetUid: 'TIME-T', channels: [{ source: 'ROP', targetUnit: 'ft/h' }, { source: 'SPP', target: 'SPPA', targetUnit: 'psi' }], batch: { maxRows: 4 } },
    },
  ],
};

describe('SyncJobRunner', () => {
  it('creates parents and the mapped log, then replicates in batches and resumes from the target', async () => {
    const rig = fakeStore('rig');
    const town = fakeStore('town');
    rig.wells.set('W', '');
    rig.wellbores.set('B', '');
    rig.logs.set('TIME-1', { curves: ['TIME', 'ROP', 'SPP', 'WOB'], units: ['unitless', 'm/h', 'kPa', 'klbf'], rows: Array.from({ length: 10 }, (_, i) => [iso(i), String(10 + i), '17850', '18']) });

    const checkpoints = new MemoryCheckpointStore();
    const events: string[] = [];
    const runner = new SyncJobRunner(config, {
      clientFor: (ref) => ('url' in ref && ref.url === 'rig' ? rig.client : town.client),
      checkpoints,
      onEvent: (e) => events.push(`${e.level}: ${e.message}`),
    });

    await runner.runOnce();

    expect(town.wells.get('TW')).toContain('<name>Town Well</name>');
    expect(town.wellbores.get('TB')).toContain('<wellbore uidWell="TW" uid="TB">');
    const townLog = town.logs.get('TIME-T');
    expect(townLog?.curves).toEqual(['TIME', 'ROP', 'SPPA']);
    expect(townLog?.units).toEqual(['unitless', 'ft/h', 'psi']);
    expect(townLog?.rows).toHaveLength(10);
    expect(Number(townLog?.rows[0][1])).toBeCloseTo(32.8084, 3); // 10 m/h → ft/h
    expect(Number(townLog?.rows[0][2])).toBeCloseTo(2588.92, 2); // kPa → psi
    expect(townLog?.rows.map((r) => r[0])).toEqual(Array.from({ length: 10 }, (_, i) => iso(i)));

    // batches of 4 with the inclusive-start row deduped: 4 + 3 + 3 → three writes, no duplicates
    expect(town.calls.filter((c) => c === 'update log')).toHaveLength(3);
    const cp = checkpoints.get('job1', 'town', 'timeLog');
    expect(cp?.lastTargetIndex).toBe(iso(9));
    expect(cp?.rowsWrittenTotal).toBe(10);
    expect(runner.status.targets[0].timeLog?.lag).toBe(0);
    expect(runner.status.targets[0].phase).toBe('idle');
    expect(events.some((e) => e.startsWith('info: created well TW'))).toBe(true);

    // Second pass: nothing new → no writes. Then new rows arrive on the rig → only those are written.
    const before = town.calls.length;
    await runner.runOnce();
    expect(town.calls.slice(before).filter((c) => c === 'update log')).toHaveLength(0);
    rig.logs.get('TIME-1')?.rows.push([iso(10), '25', '18000', '19'], [iso(11), '26', '18010', '19']);
    await runner.runOnce();
    expect(town.logs.get('TIME-T')?.rows).toHaveLength(12);
    expect(runner.status.targets[0].timeLog?.rowsWrittenLastRun).toBe(2);
    expect(runner.status.targets[0].timeLog?.rowsWrittenTotal).toBe(12);
  });

  it('gap scan refills rows deleted in town and rows back-inserted on the rig', async () => {
    const rig = fakeStore('rig');
    const town = fakeStore('town');
    rig.logs.set('TIME-1', { curves: ['TIME', 'ROP', 'SPP', 'WOB'], units: ['unitless', 'm/h', 'kPa', 'klbf'], rows: Array.from({ length: 10 }, (_, i) => [iso(i), String(10 + i), '17850', '18']) });
    const cfg: SyncJobConfig = { ...config, gapScan: { everyRuns: 1, lookbackTime: 'PT1H' } };
    const events: string[] = [];
    const runner = new SyncJobRunner(cfg, { clientFor: (ref) => ('url' in ref && ref.url === 'rig' ? rig.client : town.client), checkpoints: new MemoryCheckpointStore(), onEvent: (e) => events.push(`${e.level}: ${e.message}`) });
    await runner.runOnce();
    const townLog = town.logs.get('TIME-T')!;
    expect(townLog.rows).toHaveLength(10);
    expect(events.some((e) => e.includes('gap scan clean'))).toBe(true);

    // Someone deletes two rows in town; the EDR back-inserts a row at i=2.5 on the rig (behind the head).
    townLog.rows.splice(3, 2);
    rig.logs.get('TIME-1')!.rows.push([new Date(t0 + 2500).toISOString(), '99', '1', '1']);
    await runner.runOnce();
    const times = townLog.rows.map((r) => r[0]).sort();
    expect(times).toHaveLength(11);
    expect(times).toContain(iso(3));
    expect(times).toContain(iso(4));
    expect(times).toContain(new Date(t0 + 2500).toISOString());
    expect(new Set(times).size).toBe(11);
    const ts = runner.status.targets[0].timeLog!;
    expect(ts.gapsFound).toBe(3);
    expect(ts.gapsFilled).toBe(3);
    expect(events.some((e) => e.startsWith('warn: timeLog: gap scan found 3 missing'))).toBe(true);
  });

  it('copies a trajectory whole, re-identified, and only re-sends when the source changes', async () => {
    const rig = fakeStore('rig');
    const town = fakeStore('town');
    rig.objects.set('trajectory:TRAJ-1', trajXml('2026-10-24T06:00:00Z', 3));
    const cfg: SyncJobConfig = { ...config, targets: [{ ...config.targets[0], timeLog: undefined, trajectory: { sourceUid: 'TRAJ-1', targetUid: 'TRAJ-T', targetName: 'Town Survey' } }] };
    const runner = new SyncJobRunner(cfg, { clientFor: (ref) => ('url' in ref && ref.url === 'rig' ? rig.client : town.client), checkpoints: new MemoryCheckpointStore() });

    await runner.runOnce();
    const copied = town.objects.get('trajectory:TRAJ-T');
    expect(copied).toContain('<trajectory uidWell="TW" uidWellbore="TB" uid="TRAJ-T">');
    expect(copied).toContain('<nameWell>Town Well</nameWell>');
    expect(copied).toContain('<name>Town Survey</name>');
    expect(copied).not.toContain('objectGrowing');
    expect(copied).not.toContain('dTimLastChange');
    expect((copied?.match(/<trajectoryStation /g) ?? []).length).toBe(3);
    expect(runner.status.targets[0].trajectory?.rowsWrittenLastRun).toBe(3);

    // Unchanged source → nothing sent. Changed source (new station, new dTimLastChange) → one update.
    await runner.runOnce();
    expect(town.calls.filter((c) => c.startsWith('update trajectory') || c === 'add trajectory')).toHaveLength(1);
    rig.objects.set('trajectory:TRAJ-1', trajXml('2026-10-24T09:00:00Z', 4));
    await runner.runOnce();
    expect(town.calls.filter((c) => c === 'update trajectory')).toHaveLength(1);
    expect((town.objects.get('trajectory:TRAJ-T')?.match(/<trajectoryStation /g) ?? []).length).toBe(4);
    expect(runner.status.targets[0].trajectory?.lastSourceIndex).toBe('2026-10-24T09:00:00Z');
  });

  it('refuses a mapping that references a missing curve, before touching the target', async () => {
    const rig = fakeStore('rig');
    const town = fakeStore('town');
    rig.logs.set('TIME-1', { curves: ['TIME', 'ROP'], units: ['unitless', 'm/h'], rows: [[iso(0), '1']] });
    const bad: SyncJobConfig = { ...config, targets: [{ ...config.targets[0], timeLog: { sourceUid: 'TIME-1', channels: [{ source: 'HKLD' }] } }] };
    const runner = new SyncJobRunner(bad, { clientFor: (ref) => ('url' in ref && ref.url === 'rig' ? rig.client : town.client), checkpoints: new MemoryCheckpointStore() });
    await expect(runner.runOnce()).rejects.toThrow(/HKLD/);
    expect(town.logs.size).toBe(0);
    expect(runner.status.targets[0].phase).toBe('error');
    expect(runner.status.targets[0].lastError?.message).toMatch(/HKLD/);
  });
});

describe('poke', () => {
  it('runs the next pass at once instead of waiting out the interval', async () => {
    const rig = fakeStore('rig');
    const town = fakeStore('town');
    rig.wells.set('W', '');
    rig.wellbores.set('B', '');
    rig.logs.set('TIME-1', { curves: ['TIME', 'ROP'], units: ['unitless', 'm/h'], rows: [['2026-10-24T08:00:00Z', '10']] });
    const cfg = { id: 'j', name: 'poke', source: { url: 'rig', uidWell: 'W', uidWellbore: 'B' }, targets: [{ id: 't', name: 'town', store: { url: 'town' }, timeLog: { sourceUid: 'TIME-1' } }], gapScan: { enabled: false }, intervals: { timeLog: 60_000 } };
    // a "sleep" that never ends on its own: only a poke (or stop) can move the loop on
    const sleep = (_ms: number, signal: AbortSignal) => new Promise<void>((r) => signal.addEventListener('abort', () => r(), { once: true }));
    const runner = new SyncJobRunner(cfg, { clientFor: (ref) => ('url' in ref && ref.url === 'rig' ? rig.client : town.client), checkpoints: new MemoryCheckpointStore(), sleep });
    runner.start();
    await new Promise((r) => setTimeout(r, 50));
    expect(town.logs.get('TIME-1')?.rows).toHaveLength(1);
    rig.logs.get('TIME-1')?.rows.push(['2026-10-24T08:00:01Z', '11']);
    runner.poke();
    await new Promise((r) => setTimeout(r, 50));
    expect(town.logs.get('TIME-1')?.rows).toHaveLength(2);
    await runner.stop();
  });
});
