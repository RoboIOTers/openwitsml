import { describe, expect, it } from 'vitest';
import { importLas } from './las-import.js';
import { fakeStore } from '../test/fake-store.js';

const timeLas = `~VERSION INFORMATION
VERS.  2.0 :
WRAP.  NO :
~WELL INFORMATION
NULL.  -999.25 :
WELL.  Rig Well : WELL
SRVC.  Mud Co : SERVICE COMPANY
~CURVE INFORMATION
TIME.S     : Elapsed time index
ROP .M/HR  : Rate of penetration
WOB .KN    : Weight on bit
GAS .%     : Total gas
~PARAMETER INFORMATION
TORIG.  2026-10-31T08:00:00.000Z : TIME_ORIGIN for the elapsed index
LOGID.  LAS-1 : WITSML log uid
~ASCII
0.000   12.5   40   -999.25
1.000   12.6   41   0.3
2.000   -999.25 42  0.4
-999.25 1 1 1
`;

describe('importLas', () => {
  it('creates a time log from a toLas-style file under an existing wellbore, with WITSML units', async () => {
    const town = fakeStore('town');
    town.wells.set('W', '');
    town.wellbores.set('B', '');
    const dry = await importLas(town.client, { las: timeLas, uidWell: 'W', uidWellbore: 'B', dryRun: true });
    expect(dry).toMatchObject({ log: { uid: 'LAS-1', name: 'Rig Well ROP +2' }, created: true, indexType: 'date time', rows: 3, dryRun: true, curvesAdded: [] });
    expect(dry.curves).toEqual([
      { mnemonic: 'ROP', unit: 'm/h', description: 'Rate of penetration' },
      { mnemonic: 'WOB', unit: 'kN', description: 'Weight on bit' },
      { mnemonic: 'GAS', unit: '%', description: 'Total gas' },
    ]);
    expect(dry.warnings).toEqual(['1 row(s) without an index value were skipped']);
    expect(town.logs.has('LAS-1')).toBe(false);

    const r = await importLas(town.client, { las: timeLas, uidWell: 'W', uidWellbore: 'B', batchRows: 2 });
    expect(r.created).toBe(true);
    expect(r.rows).toBe(3);
    expect(r.endIndex).toBe('2026-10-31T08:00:02.000Z');
    const log = town.logs.get('LAS-1')!;
    expect(log.curves).toEqual(['TIME', 'ROP', 'WOB', 'GAS']);
    expect(log.units).toEqual(['unitless', 'm/h', 'kN', '%']);
    expect(log.rows).toEqual([
      ['2026-10-31T08:00:00.000Z', '12.5', '40', ''],
      ['2026-10-31T08:00:01.000Z', '12.6', '41', '0.3'],
      ['2026-10-31T08:00:02.000Z', '', '42', '0.4'],
    ]);
    expect(town.calls.filter((c) => c === 'update log')).toHaveLength(2); // two pages

    await expect(importLas(town.client, { las: timeLas, uidWell: 'W', uidWellbore: 'B' })).rejects.toThrow(/already exists/);
    await expect(importLas(town.client, { las: timeLas, uidWell: 'NOPE', uidWellbore: 'B' })).rejects.toThrow(/Well NOPE not found/);
    await expect(importLas(town.client, { las: '', uidWell: 'W', uidWellbore: 'B' })).rejects.toThrow(/empty/);
  });

  it('appends to an existing log: new curves are added, rows upserted, only chosen curves taken', async () => {
    const town = fakeStore('town');
    town.wells.set('W', '');
    town.wellbores.set('B', '');
    town.logs.set('LAS-1', { curves: ['TIME', 'ROP'], units: ['unitless', 'ft/h'], rows: [['2026-10-31T08:00:00.000Z', '41']] });
    const r = await importLas(town.client, { las: timeLas, uidWell: 'W', uidWellbore: 'B', existing: 'append', mnemonics: ['rop', 'GAS'] });
    expect(r.created).toBe(false);
    expect(r.curvesAdded).toEqual(['GAS']);
    expect(r.curves.map((c) => c.mnemonic)).toEqual(['ROP', 'GAS']);
    expect(r.warnings).toContain('curve ROP is in ft/h on the store but m/h in the file; values are written as they are');
    const log = town.logs.get('LAS-1')!;
    expect(log.curves).toEqual(['TIME', 'ROP', 'GAS']);
    expect(log.rows.find((x) => x[0] === '2026-10-31T08:00:00.000Z')).toEqual(['2026-10-31T08:00:00.000Z', '12.5', '']);
    expect(log.rows).toHaveLength(3);
  });

  it('refuses a depth file forced to date time, and names an unnamed depth log from its curves', async () => {
    const town = fakeStore('town');
    town.wells.set('W', '');
    town.wellbores.set('B', '');
    const depth = '~V\nVERS. 2.0 :\n~W\nNULL. -999.25 :\n~C\nDEPT.M :\nGR.GAPI :\n~A\n1000 45\n1000.5 46\n';
    await expect(importLas(town.client, { las: depth, uidWell: 'W', uidWellbore: 'B', indexType: 'date time', dryRun: true })).rejects.toThrow(/ISO 8601/);
    const dry = await importLas(town.client, { las: depth, uidWell: 'W', uidWellbore: 'B', dryRun: true });
    expect(dry).toMatchObject({ log: { uid: 'DEPT-GR', name: 'Rig Well GR' }, indexType: 'measured depth', rows: 2 });
    expect(dry.curves).toEqual([{ mnemonic: 'GR', unit: 'gAPI', description: undefined }]);
  });
});
