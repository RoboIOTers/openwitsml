import { describe, expect, it } from 'vitest';
import { MemoryCheckpointStore } from './checkpoints.js';
import { SyncJobRunner } from './job.js';
import type { StoreRef, SyncJobConfig } from './types.js';
import { fakeStore } from '../test/fake-store.js';

const t0 = Date.parse('2026-10-24T08:00:00Z');
const iso = (i: number) => new Date(t0 + i * 1000).toISOString();
const rows = (n: number) => Array.from({ length: n }, (_, i) => [iso(i), String(10 + i), '17850', '18']);

const config: SyncJobConfig = {
  id: 'job1',
  name: 'rig to town',
  source: { url: 'rig', uidWell: 'W', uidWellbore: 'B' },
  targets: [{ id: 'town', name: 'town', store: { url: 'town' }, well: { uid: 'TW' }, wellbore: { uid: 'TB' }, timeLog: { sourceUid: 'TIME-1', targetUid: 'TIME-T', channels: [{ source: 'ROP' }, { source: 'SPP' }], batch: { maxRows: 4 } } }],
  gapScan: { enabled: false },
};

const trajXml = (stations: string[]) =>
  `<trajectorys xmlns="http://www.witsml.org/schemas/1series" version="1.4.1.1"><trajectory uidWell="W" uidWellbore="B" uid="TRAJ-1"><name>Survey</name>` +
  stations.map((s, i) => `<trajectoryStation uid="${s}"><typeTrajStation>magnetic MWD</typeTrajStation><md uom="m">${i * 100}</md></trajectoryStation>`).join('') +
  `<commonData><dTimLastChange>2026-10-24T0${stations.length}:00:00Z</dTimLastChange></commonData></trajectory></trajectorys>`;

function setup(n = 10) {
  const rig = fakeStore('rig');
  const town = fakeStore('town');
  rig.logs.set('TIME-1', { curves: ['TIME', 'ROP', 'SPP', 'WOB'], units: ['unitless', 'm/h', 'kPa', 'klbf'], rows: rows(n) });
  const clientFor = (ref: StoreRef) => ('url' in ref && ref.url === 'rig' ? rig.client : town.client);
  const events: string[] = [];
  const checkpoints = new MemoryCheckpointStore();
  const runner = (cfg: SyncJobConfig = config) => new SyncJobRunner(cfg, { clientFor, checkpoints, onEvent: (e) => events.push(`${e.level}: ${e.message}`) });
  return { rig, town, events, checkpoints, runner };
}

describe('repairs', () => {
  it('resend overwrites values changed in town and reports rows the rig no longer has', async () => {
    const { town, runner, events } = setup();
    const r = runner();
    await r.runOnce();
    const log = town.logs.get('TIME-T')!;
    expect(log.rows).toHaveLength(10);
    // Town row 3 is corrupted and a stray row was added in town.
    log.rows[3][1] = '-999';
    log.rows.push([new Date(t0 + 4500).toISOString(), '1', '1']);

    const res = await r.repair({ targetId: 'town', kind: 'timeLog', mode: 'resend', from: iso(0) });
    expect(res.rowsSent).toBe(10);
    expect(res.gapsFound).toBe(0);
    expect(res.extraOnTarget).toBe(1);
    // The fake store appends on update; the last write of each index wins when read back in order.
    const latest = new Map(log.rows.map((row) => [row[0], row[1]]));
    expect(latest.get(iso(3))).toBe('13');
    expect(events.some((e) => e.includes('1 row(s) on the target between') && e.includes('not on the source'))).toBe(true);
    expect(r.status.targets[0].timeLog?.extraOnTarget).toBe(1);
  });

  it('rescan with a window refills what town lost there', async () => {
    const { town, runner } = setup();
    const r = runner();
    await r.runOnce();
    const log = town.logs.get('TIME-T')!;
    log.rows.splice(2, 3);
    const res = await r.repair({ targetId: 'town', kind: 'timeLog', mode: 'rescan', from: iso(0), to: iso(9) });
    expect(res.gapsFound).toBe(3);
    expect(res.gapsFilled).toBe(3);
    expect(new Set(log.rows.map((row) => row[0])).size).toBe(10);
  });

  it('replace deletes the target log and the next pass rebuilds it', async () => {
    const { town, runner, checkpoints } = setup();
    const r = runner();
    await r.runOnce();
    expect(checkpoints.get('job1', 'town', 'timeLog')).toBeDefined();
    const res = await r.repair({ targetId: 'town', kind: 'timeLog', mode: 'replace' });
    expect(res.replaced).toBe(true);
    expect(town.logs.has('TIME-T')).toBe(false);
    expect(checkpoints.get('job1', 'town', 'timeLog')).toBeUndefined();
    expect(town.calls).toContain('delete log');
    await r.runOnce();
    expect(town.logs.get('TIME-T')?.rows).toHaveLength(10);
  });

  it('refuses while the job runs, and re-sends a whole object on demand', async () => {
    const { rig, town, runner, events } = setup();
    rig.objects.set('trajectory:TRAJ-1', trajXml(['S0', 'S1', 'S2']));
    const cfg: SyncJobConfig = { ...config, targets: [{ ...config.targets[0], timeLog: undefined, trajectory: { sourceUid: 'TRAJ-1', targetUid: 'TRAJ-T' } }] };
    const r = runner(cfg);
    await r.runOnce();
    expect(town.objects.get('trajectory:TRAJ-T')).toContain('uid="S2"');
    // A second pass sends nothing (unchanged); a repair sends it again.
    const before = town.calls.filter((c) => c === 'update trajectory').length;
    await r.runOnce();
    expect(town.calls.filter((c) => c === 'update trajectory').length).toBe(before);
    const res = await r.repair({ targetId: 'town', kind: 'trajectory', mode: 'resend' });
    expect(res.rowsSent).toBe(3);
    expect(town.calls.filter((c) => c === 'update trajectory').length).toBe(before + 1);
    r.start();
    await expect(r.repair({ targetId: 'town', kind: 'trajectory', mode: 'resend' })).rejects.toThrow(/Stop the job/);
    await r.stop();
    expect(events.some((e) => e.startsWith('info: repair resend trajectory done'))).toBe(true);
  });

  it('carries station deletions to town only when asked', async () => {
    const { rig, town, runner, events } = setup();
    rig.objects.set('trajectory:TRAJ-1', trajXml(['S0', 'S1', 'S2']));
    const base = { ...config.targets[0], timeLog: undefined, trajectory: { sourceUid: 'TRAJ-1', targetUid: 'TRAJ-T' } };
    const quiet = runner({ ...config, targets: [base] });
    await quiet.runOnce();
    rig.objects.set('trajectory:TRAJ-1', trajXml(['S0', 'S2']).replace('T02:00', 'T05:00'));
    await quiet.runOnce();
    expect(town.objects.get('trajectory:TRAJ-T')).toContain('uid="S1"'); // left in place by default

    const carrying = runner({ ...config, id: 'job2', targets: [{ ...base, propagateDeletes: true }] });
    await carrying.runOnce();
    expect(town.objects.get('trajectory:TRAJ-T')).not.toContain('uid="S1"');
    expect(town.objects.get('trajectory:TRAJ-T')).toContain('uid="S2"');
    expect(events.some((e) => e.includes('removed 1 station(s) deleted on the rig: S1'))).toBe(true);
  });
});
