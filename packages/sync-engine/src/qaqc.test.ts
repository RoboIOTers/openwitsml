import { describe, expect, it } from 'vitest';
import { analyseLog, compareLogs, offsetLog, pruneEmptyCurves, readRows, spliceLogs, trimLog } from './qaqc.js';
import { fakeStore } from '../test/fake-store.js';

const t0 = Date.parse('2026-10-31T08:00:00Z');
const iso = (i: number) => new Date(t0 + i * 1000).toISOString();
const LOG = { uidWell: 'W', uidWellbore: 'B', uid: 'TIME-1' };

/** 20 rows a second apart: ROP everywhere, WOB null for rows 5..9, GAS never, TQA constant. */
function rigStore() {
  const rig = fakeStore('rig');
  rig.logs.set('TIME-1', {
    curves: ['TIME', 'ROP', 'WOB', 'GAS', 'TQA'],
    units: ['unitless', 'm/h', 'kN', '%', 'kN.m'],
    rows: Array.from({ length: 20 }, (_, i) => [iso(i), String(10 + i), i >= 5 && i <= 9 ? '' : String(40 + i), '', '7']),
  });
  return rig;
}

describe('QA/QC: readRows', () => {
  it('pages through a window, deduplicates the inclusive page start and keeps index order', async () => {
    const rig = rigStore();
    const [header] = await rig.client.getLogHeaders(LOG);
    const rows = await readRows(rig.client, LOG, header, { from: iso(3), to: iso(12) }, ['ROP', 'WOB'], { pageSize: 4 });
    expect(rows.keys.length).toBe(10);
    expect(rows.mnemonics).toEqual(['ROP', 'WOB']);
    expect(rows.rows.get(rows.keys[0])).toEqual([iso(3), '13', '43']);
    expect(rows.rows.get(rows.keys[4])).toEqual([iso(7), '17', '']);
    expect(rows.duplicates).toBe(0);
    expect(rows.truncated).toBe(false);
    const capped = await readRows(rig.client, LOG, header, {}, undefined, { pageSize: 4, maxRows: 6 });
    expect(capped.keys.length).toBe(6);
    expect(capped.truncated).toBe(true);
  });
});

describe('QA/QC: analyse', () => {
  it('reports nulls per curve with their runs, steps and gaps, empty curves and header problems', async () => {
    const rig = rigStore();
    rig.logs.get('TIME-1')!.rows.splice(15, 2); // a 3-second gap after row 14
    rig.logs.get('TIME-1')!.units[4] = '';
    const r = await analyseLog({ store: { url: 'rig' }, log: LOG, nullRun: 3, pageSize: 7 }, { clientFor: () => rig.client });
    expect(r.rows).toBe(18);
    expect(r.log).toMatchObject({ uid: 'TIME-1', indexType: 'date time', indexCurve: 'TIME', start: iso(0), end: iso(19), curves: 5 });
    expect(r.step).toEqual({ typical: 1, largestGap: { size: 3, from: iso(14), to: iso(17) } });
    const wob = r.curves.find((c) => c.mnemonic === 'WOB')!;
    expect(wob).toMatchObject({ values: 13, nulls: 5, firstValueAt: iso(0), lastValueAt: iso(19), longestNullRun: { rows: 5, from: iso(5), to: iso(9) } });
    expect(wob.nullRuns).toEqual([{ rows: 5, from: iso(5), to: iso(9) }]);
    expect(wob.nullShare).toBeCloseTo(5 / 18, 5);
    expect(r.curves.find((c) => c.mnemonic === 'GAS')).toMatchObject({ values: 0, nulls: 18, nullShare: 1 });
    expect(r.curves.find((c) => c.mnemonic === 'TQA')).toMatchObject({ constant: true, noUnit: true });
    expect(r.curves.find((c) => c.mnemonic === 'ROP')?.constant).toBeUndefined();
    expect(r.emptyCurves).toEqual(['GAS']);
    expect(r.headerIssues).toEqual(['curve TQA has no unit']);
    expect(r.truncated).toBe(false);
  });
});

describe('QA/QC: compare', () => {
  it('finds curve set and unit differences, rows only on one side and differing values within a tolerance', async () => {
    const rig = rigStore();
    const town = fakeStore('town');
    // Town: ROP renamed ROPA, WOB in klbf, no GAS, an extra curve HKLD, rows 2..21 (two missing at the start, two extra at the end), one value changed.
    town.logs.set('TIME-T', {
      curves: ['TIME', 'ROPA', 'WOB', 'TQA', 'HKLD'],
      units: ['unitless', 'm/h', 'klbf', 'kN.m', 'kN'],
      rows: Array.from({ length: 20 }, (_, k) => {
        const i = k + 2;
        return [iso(i), i === 7 ? '99' : String(10 + i), i >= 5 && i <= 9 ? '' : String(40 + i), i === 11 ? '7.0000000001' : '7', '120'];
      }),
    });
    const r = await compareLogs(
      { a: { store: { url: 'rig' }, log: LOG }, b: { store: { url: 'town' }, log: { uidWell: 'W', uidWellbore: 'B', uid: 'TIME-T' } }, mapping: { ROP: 'ROPA' }, pageSize: 6, sampleLimit: 2 },
      { clientFor: (ref) => ('url' in ref && ref.url === 'rig' ? rig.client : town.client) },
    );
    expect(r.indexType).toBe('date time');
    expect(r.a).toMatchObject({ uid: 'TIME-1', store: 'rig', rows: 20, curves: 5 });
    expect(r.b).toMatchObject({ uid: 'TIME-T', store: 'town', rows: 20, curves: 5 });
    expect(r.curvesOnlyInA).toEqual(['GAS']);
    expect(r.curvesOnlyInB).toEqual(['HKLD']);
    expect(r.unitDifferences).toEqual([{ mnemonic: 'WOB', a: 'kN', b: 'klbf' }]);
    expect(r.curves.find((c) => c.mnemonic === 'WOB')).toMatchObject({ converted: true, differing: 13 }); // town holds kN numbers labelled klbf: every non-null value differs once converted
    expect(r.rowsOnlyInA).toEqual({ count: 2, sample: [iso(0), iso(1)] });
    expect(r.rowsOnlyInB).toEqual({ count: 2, sample: [iso(20), iso(21)] });
    expect(r.rowsInBoth).toBe(18);
    const rop = r.curves.find((c) => c.mnemonic === 'ROP')!;
    expect(rop).toMatchObject({ bMnemonic: 'ROPA', compared: 18, differing: 1, sample: [{ index: iso(7), a: '17', b: '99' }] });
    expect(r.curves.find((c) => c.mnemonic === 'TQA')).toMatchObject({ differing: 0 }); // 7 vs 7.0000000001 is within 1e-9
    expect(r.curves.find((c) => c.mnemonic === 'WOB')).toMatchObject({ compared: 18, nullOnlyInA: 0, nullOnlyInB: 0 });

    // A town copy converted by the sync engine (kN -> klbf, 10 significant digits) compares equal in the rig's unit.
    const klbf = (kN: number) => String(Number((kN / 4.4482216152605).toPrecision(10)));
    for (const row of town.logs.get('TIME-T')!.rows) row[2] = row[2] === '' ? '' : klbf(Number(row[2]));
    const again = await compareLogs({ a: { store: { url: 'rig' }, log: LOG }, b: { store: { url: 'town' }, log: { uidWell: 'W', uidWellbore: 'B', uid: 'TIME-T' } }, mapping: { ROP: 'ROPA' }, mnemonics: ['WOB'] }, { clientFor: (ref) => ('url' in ref && ref.url === 'rig' ? rig.client : town.client) });
    expect(again.curves).toHaveLength(1);
    expect(again.curves[0]).toMatchObject({ mnemonic: 'WOB', converted: true, compared: 18, differing: 0 });
    expect(r.identical).toBe(false);

    const same = await compareLogs({ a: { store: { url: 'rig' }, log: LOG }, b: { store: { url: 'rig' }, log: LOG } }, { clientFor: () => rig.client });
    expect(same.identical).toBe(true);
    expect(same.rowsInBoth).toBe(20);
  });

  it('refuses to compare rows of a time log against a depth log but still reports the curves', async () => {
    const rig = rigStore();
    const depth = fakeStore('depth');
    depth.logs.set('D-1', { curves: ['DEPTH', 'ROP'], units: ['m', 'm/h'], rows: [] });
    const client = { ...depth.client, getLogHeaders: async () => [{ uid: 'D-1', uidWell: 'W', uidWellbore: 'B', indexType: 'measured depth', indexCurve: 'DEPTH', curves: [{ mnemonic: 'DEPTH', unit: 'm' }, { mnemonic: 'ROP', unit: 'm/h' }], data: [], raw: undefined }] } as unknown as typeof depth.client;
    const r = await compareLogs({ a: { store: { url: 'rig' }, log: LOG }, b: { store: { url: 'depth' }, log: { uidWell: 'W', uidWellbore: 'B', uid: 'D-1' } } }, { clientFor: (ref) => ('url' in ref && ref.url === 'rig' ? rig.client : client) });
    expect(r.indexMismatch).toBe('date time vs measured depth');
    expect(r.curvesOnlyInA).toEqual(['WOB', 'GAS', 'TQA']);
    expect(r.rowsInBoth).toBe(0);
    expect(r.identical).toBe(false);
  });
});

describe('QA/QC: trim', () => {
  it('reports what a trim would remove, then removes it and keeps the boundary rows', async () => {
    const rig = rigStore();
    const deps = { clientFor: () => rig.client };
    const dry = await trimLog({ store: { url: 'rig' }, log: LOG, keep: { from: iso(5), to: iso(14) }, dryRun: true, pageSize: 4 }, deps);
    expect(dry.before).toMatchObject({ start: iso(0), end: iso(19), rows: 20 });
    expect(dry.removeBefore).toEqual({ from: iso(0), to: iso(5), rows: 5 });
    expect(dry.removeAfter).toEqual({ from: iso(14), to: iso(19), rows: 5 });
    expect(dry.rowsRemoved).toBe(10);
    expect(dry.dryRun).toBe(true);
    expect(rig.logs.get('TIME-1')!.rows).toHaveLength(20);

    const real = await trimLog({ store: { url: 'rig' }, log: LOG, keep: { from: iso(5), to: iso(14) }, pageSize: 4 }, deps);
    expect(real.rowsRemoved).toBe(10);
    expect(real.after).toEqual({ start: iso(5), end: iso(14) });
    const rows = rig.logs.get('TIME-1')!.rows.map((r) => r[0]).sort();
    expect(rows).toEqual(Array.from({ length: 10 }, (_, i) => iso(5 + i)));
    expect(rig.logs.get('TIME-1')!.rows.find((r) => r[0] === iso(5))).toEqual([iso(5), '15', '', '', '7']);

    const nothing = await trimLog({ store: { url: 'rig' }, log: LOG, keep: { from: iso(0) } }, deps);
    expect(nothing.rowsRemoved).toBe(0);
    expect(nothing.notes).toContain('nothing outside the window');
    await expect(trimLog({ store: { url: 'rig' }, log: LOG, keep: {} }, deps)).rejects.toThrow(/keep.from/);
  });
});

describe('QA/QC: offset', () => {
  it('moves a window of rows by a delta, in place', async () => {
    const rig = rigStore();
    const deps = { clientFor: () => rig.client };
    const dry = await offsetLog({ store: { url: 'rig' }, log: LOG, delta: 3600, window: { from: iso(10) }, dryRun: true }, deps);
    expect(dry).toMatchObject({ rows: 10, shifted: { from: new Date(t0 + 3600_000 + 10_000).toISOString(), to: new Date(t0 + 3600_000 + 19_000).toISOString() }, dryRun: true });
    expect(rig.logs.get('TIME-1')!.rows).toHaveLength(20);

    const real = await offsetLog({ store: { url: 'rig' }, log: LOG, delta: 3600, window: { from: iso(10) }, pageSize: 4 }, deps);
    expect(real.rows).toBe(10);
    expect(real.restored).toBeUndefined();
    const times = rig.logs.get('TIME-1')!.rows.map((r) => r[0]).sort();
    expect(times.slice(0, 10)).toEqual(Array.from({ length: 10 }, (_, i) => iso(i)));
    expect(times[10]).toBe(new Date(t0 + 3600_000 + 10_000).toISOString());
    expect(rig.logs.get('TIME-1')!.rows.find((r) => r[0] === times[10])).toEqual([times[10], '20', '50', '', '7']);
    await expect(offsetLog({ store: { url: 'rig' }, log: LOG, delta: 0 }, deps)).rejects.toThrow(/non-zero/);
  });

  it('writes the original rows back when the shifted rows cannot be written', async () => {
    const rig = rigStore();
    let writes = 0;
    const client = { ...rig.client, updateInStore: async (type: string, xml: string) => (++writes === 1 ? Promise.reject(new Error('store down')) : rig.client.updateInStore(type, xml)) } as unknown as typeof rig.client;
    const r = await offsetLog({ store: { url: 'rig' }, log: LOG, delta: -60, window: { from: iso(15) } }, { clientFor: () => client });
    expect(r.restored).toBe(true);
    expect(r.notes[0]).toContain('store down');
    expect(rig.logs.get('TIME-1')!.rows.map((x) => x[0]).sort()).toEqual(Array.from({ length: 20 }, (_, i) => iso(i)));
  });
});

describe('QA/QC: splice', () => {
  it('merges two logs by index with the first source winning, creating the target with the union of curves', async () => {
    const rig = rigStore();
    // Second source: rows 15..24, ROP everywhere (different values), WOB filled, plus HKLD.
    rig.logs.set('TIME-2', { curves: ['TIME', 'ROP', 'WOB', 'HKLD'], units: ['unitless', 'm/h', 'kN', 'kN'], rows: Array.from({ length: 10 }, (_, k) => [iso(15 + k), '0', String(100 + k), '120']) });
    const deps = { clientFor: () => rig.client };
    const req = { sources: [{ store: { url: 'rig' }, log: LOG }, { store: { url: 'rig' }, log: { ...LOG, uid: 'TIME-2' } }], target: { store: { url: 'rig' }, log: { ...LOG, uid: 'SPLICED', name: 'Spliced run' } }, pageSize: 6 };
    const dry = await spliceLogs({ ...req, dryRun: true }, deps);
    expect(dry).toMatchObject({ created: true, curves: ['TIME', 'ROP', 'WOB', 'GAS', 'TQA', 'HKLD'], rows: 25, dryRun: true });
    expect(dry.perSource).toEqual([
      { uid: 'TIME-1', store: 'rig', rows: 20, valuesUsed: 20 + 15 + 0 + 20 },
      { uid: 'TIME-2', store: 'rig', rows: 10, valuesUsed: 5 + 5 + 10 },
    ]);
    expect(rig.logs.has('SPLICED')).toBe(false);

    const real = await spliceLogs(req, deps);
    expect(real.created).toBe(true);
    const out = rig.logs.get('SPLICED')!;
    expect(out.curves).toEqual(['TIME', 'ROP', 'WOB', 'GAS', 'TQA', 'HKLD']);
    expect(out.rows).toHaveLength(25);
    const at = (i: number) => out.rows.find((r) => r[0] === iso(i));
    expect(at(7)).toEqual([iso(7), '17', '', '', '7', '']); // only the first source has row 7; WOB null there stays null
    expect(at(16)).toEqual([iso(16), '26', '56', '', '7', '120']); // both: ROP and WOB from the first, HKLD from the second
    expect(at(22)).toEqual([iso(22), '0', '107', '', '', '120']); // only the second

    // Splicing again into the existing target adds nothing new and reports no created log.
    const again = await spliceLogs({ ...req, sources: [{ store: { url: 'rig' }, log: { ...LOG, uid: 'TIME-2' }, mnemonics: ['HKLD'] }] }, deps);
    expect(again).toMatchObject({ created: false, curvesAdded: [], rows: 10, curves: ['TIME', 'HKLD'] });
    expect(rig.logs.get('SPLICED')!.rows).toHaveLength(25);
  });
});

describe('QA/QC: prune empty curves', () => {
  it('lists the curves with no value and removes them when asked', async () => {
    const rig = rigStore();
    const deps = { clientFor: () => rig.client };
    const dry = await pruneEmptyCurves({ store: { url: 'rig' }, log: LOG, dryRun: true }, deps);
    expect(dry).toEqual({ log: { ...LOG, name: 'rig log' }, empty: ['GAS'], removed: [], dryRun: true });
    const real = await pruneEmptyCurves({ store: { url: 'rig' }, log: LOG }, deps);
    expect(real.removed).toEqual(['GAS']);
    expect(rig.logs.get('TIME-1')!.curves).toEqual(['TIME', 'ROP', 'WOB', 'TQA']);
    expect(rig.logs.get('TIME-1')!.rows[0]).toHaveLength(4);
    expect((await pruneEmptyCurves({ store: { url: 'rig' }, log: LOG }, deps)).empty).toEqual([]);
  });
});
