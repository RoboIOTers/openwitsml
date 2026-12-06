import { describe, expect, it } from 'vitest';
import { extent, lowerBound, mergeSeries, nearestRow, seriesFromBlocks, appendBlocks } from './model.js';
import { formatTime, niceRange, niceStep, ticks, timeTicks } from './scale.js';

const t = (s: number) => `2026-10-24T08:00:${String(s).padStart(2, '0')}Z`;

describe('seriesFromBlocks', () => {
  it('builds sorted numeric columns from mixed blocks and treats blanks/sentinels as null', () => {
    const s = seriesFromBlocks(
      [
        { mnemonics: ['TIME', 'ROP', 'WOB'], units: ['unitless', 'm/h', 'klbf'], rows: [[t(2), '12.5', '18'], [t(0), '', '17'], [t(1), '-999.25', '17.5']] },
        { mnemonics: ['TIME', 'SPP'], units: ['unitless', 'kPa'], rows: [[t(3), '17850']] },
      ],
      { indexKind: 'time', nullValue: '-999.25' },
    );
    expect(s.curves.map((c) => c.mnemonic)).toEqual(['ROP', 'WOB', 'SPP']);
    expect(s.length).toBe(4);
    expect(s.index.map((v) => new Date(v).toISOString().slice(17, 19))).toEqual(['00', '01', '02', '03']);
    expect(s.values[0]).toEqual([Number.NaN, Number.NaN, 12.5, Number.NaN]);
    expect(s.values[1]).toEqual([17, 17.5, 18, Number.NaN]);
    expect(s.values[2][3]).toBe(17850);
  });

  it('merges new rows in order and lets later values win without nulling existing ones', () => {
    const a = seriesFromBlocks([{ mnemonics: ['DEPT', 'GR'], units: ['m', 'gAPI'], rows: [['100', '50'], ['101', '55']] }], { indexKind: 'depth' });
    const b = seriesFromBlocks([{ mnemonics: ['DEPT', 'GR', 'ROP'], units: ['m', 'gAPI', 'm/h'], rows: [['101', '', '9'], ['100.5', '52', '8'], ['102', '60', '10']] }], { indexKind: 'depth' });
    const m = mergeSeries(a, b);
    expect(m.index).toEqual([100, 100.5, 101, 102]);
    expect(m.curves.map((c) => c.mnemonic)).toEqual(['GR', 'ROP']);
    expect(m.values[0]).toEqual([50, 52, 55, 60]); // GR at 101 kept (incoming was null)
    expect(m.values[1]).toEqual([Number.NaN, 8, 9, 10]);
  });

  it('searches and measures', () => {
    const idx = [1, 2, 4, 8];
    expect(lowerBound(idx, 3)).toBe(2);
    expect(lowerBound(idx, 9)).toBe(4);
    expect(nearestRow(idx, 3.1)).toBe(2);
    expect(nearestRow(idx, 2.9)).toBe(1);
    expect(extent([Number.NaN, 3, 1, Number.NaN, 2])).toEqual([1, 3]);
    expect(extent([Number.NaN])).toBeUndefined();
  });
});

describe('scales', () => {
  it('picks nice steps and ranges', () => {
    expect(niceStep(100, 5)).toBe(20);
    expect(niceStep(7, 5)).toBe(2);
    expect(niceStep(0.37, 4)).toBe(0.1);
    expect(niceRange(12.3, 47.9)).toEqual([10, 50]);
    expect(niceRange(5, 5)).toEqual([4.5, 5.5]);
    expect(ticks(0, 100, 5)).toEqual([0, 20, 40, 60, 80, 100]);
  });

  it('snaps time ticks to clock boundaries and formats by span', () => {
    const from = Date.parse('2026-10-24T08:00:03Z');
    const to = Date.parse('2026-10-24T08:00:33Z');
    const tt = timeTicks(from, to, 6);
    expect(tt[0]).toBe(Date.parse('2026-10-24T08:00:05Z'));
    expect(tt).toHaveLength(6);
    expect(formatTime(from, to - from)).toBe('08:00:03');
    expect(formatTime(from, 3 * 86400e3)).toBe('10-24 08:00');
  });
});

describe('appendBlocks', () => {
  it('drops the boundary row a follow-mode poll returns again', () => {
    const held = [{ mnemonics: ['TIME', 'ROP'], units: ['', 'm/h'], rows: [['2026-10-25T08:00:00Z', '10'], ['2026-10-25T08:00:01Z', '11']] }];
    const poll = [{ mnemonics: ['TIME', 'ROP'], units: ['', 'm/h'], rows: [['2026-10-25T08:00:01.000Z', '11'], ['2026-10-25T08:00:02Z', '12']] }];
    const out = appendBlocks(held, poll, 'time', 'TIME');
    expect(out.flatMap((b) => b.rows).map((r) => r[1])).toEqual(['10', '11', '12']);
    expect(appendBlocks(out, [{ mnemonics: ['TIME', 'ROP'], units: [], rows: [['2026-10-25T08:00:02Z', '12']] }], 'time', 'TIME')).toBe(out);
  });

  it('works on depth logs whose index is not the first column', () => {
    const held = [{ mnemonics: ['GR', 'DEPT'], units: [], rows: [['60', '1000'], ['61', '1000.5']] }];
    const out = appendBlocks(held, [{ mnemonics: ['GR', 'DEPT'], units: [], rows: [['61', '1000.5'], ['62', '1001']] }], 'depth', 'DEPT');
    expect(out.flatMap((b) => b.rows).map((r) => r[1])).toEqual(['1000', '1000.5', '1001']);
  });
});

describe('mergeSeries append fast path', () => {
  const block = (t0: number, n: number) => [{ mnemonics: ['TIME', 'A', 'B'], units: [], rows: Array.from({ length: n }, (_, i) => [new Date(t0 + i * 1000).toISOString(), String(i), String(100 + i)]) }];
  const T = Date.parse('2026-10-25T08:00:00Z');

  it('appends in place, merges the boundary row, and is idempotent for the same base', () => {
    const base = seriesFromBlocks(block(T, 5), { indexKind: 'time' });
    const poll = seriesFromBlocks([{ mnemonics: ['TIME', 'B'], units: [], rows: [[new Date(T + 4000).toISOString(), '999'], [new Date(T + 5000).toISOString(), '105']] }], { indexKind: 'time' });
    const once = mergeSeries(base, poll);
    const twice = mergeSeries(base, poll); // StrictMode calls an updater twice with the same state
    for (const s of [once, twice]) {
      expect(s.length).toBe(6);
      expect(s.index.length).toBe(6);
      expect(s.values[1].slice(3)).toEqual([103, 999, 105]); // boundary row updated, new row appended
      expect(Number.isNaN(s.values[0][5])).toBe(true); // curve A absent from the poll
    }
  });

  it('falls back to a full merge for new curves or older rows', () => {
    const base = seriesFromBlocks(block(T + 10_000, 3), { indexKind: 'time' });
    const older = mergeSeries(base, seriesFromBlocks(block(T, 2), { indexKind: 'time' }));
    expect(older.length).toBe(5);
    expect(older.index[0]).toBe(T);
    const extra = mergeSeries(older, seriesFromBlocks([{ mnemonics: ['TIME', 'C'], units: [], rows: [[new Date(T + 20_000).toISOString(), '7']] }], { indexKind: 'time' }));
    expect(extra.curves.map((c) => c.mnemonic)).toEqual(['A', 'B', 'C']);
    expect(extra.length).toBe(6);
  });
});
