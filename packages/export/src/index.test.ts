import type { Log } from '@openwitsml/core';
import { describe, expect, it } from 'vitest';
import { tabulate, toCsv, toLas } from './index.js';

const depthLog: Log = {
  uid: 'DEPTH-1',
  uidWell: 'W',
  uidWellbore: 'B',
  nameWell: 'Noor-01',
  name: 'Depth Log',
  indexType: 'measured depth',
  indexCurve: 'DEPT',
  nullValue: '-999.25',
  startIndex: { value: '1245', uom: 'm' },
  curves: [
    { mnemonic: 'DEPT', unit: 'm' },
    { mnemonic: 'ROP', unit: 'm/h', curveDescription: 'Rate of penetration' },
    { mnemonic: 'GR', unit: 'gAPI' },
  ],
  data: [
    { mnemonics: ['DEPT', 'ROP', 'GR'], units: ['m', 'm/h', 'gAPI'], rows: [['1245.5', '14', ''], ['1245', '14.2', '68.1']] },
    { mnemonics: ['DEPT', 'GR'], units: ['m', 'gAPI'], rows: [['1246', '74.9'], ['1245.5', '70.4']] },
  ],
  raw: undefined,
};

const timeLog: Log = {
  ...depthLog,
  uid: 'TIME-1',
  indexType: 'date time',
  indexCurve: 'TIME',
  startIndex: undefined,
  curves: [{ mnemonic: 'TIME', unit: 'unitless' }, { mnemonic: 'ROP', unit: 'm/h' }],
  data: [{ mnemonics: ['TIME', 'ROP'], units: ['unitless', 'm/h'], rows: [['2026-10-24T08:00:00Z', '12.4'], ['2026-10-24T08:00:01Z', ''], ['2026-10-24T08:00:02Z', '12.9']] }],
};

describe('tabulate / toCsv', () => {
  it('merges blocks into one sorted table with the index first', () => {
    const t = tabulate(depthLog);
    expect(t.mnemonics).toEqual(['DEPT', 'ROP', 'GR']);
    expect(t.rows).toEqual([['1245', '14.2', '68.1'], ['1245.5', '14', '70.4'], ['1246', '', '74.9']]);
    expect(toCsv(depthLog).split('\r\n')[0]).toBe('DEPT,ROP,GR');
    expect(toCsv(depthLog).split('\r\n')[1]).toBe('m,m/h,gAPI');
  });
});

describe('toLas', () => {
  it('writes a depth log as LAS 2.0 with a regular step and null fill', () => {
    const las = toLas(depthLog, { well: { field: 'Example', operator: 'Op' } });
    expect(las).toContain('~VERSION INFORMATION');
    expect(las).toMatch(/VERS\s*\.\s+2\.0/);
    expect(las).toMatch(/STRT\s*\.M\s+1245\s/);
    expect(las).toMatch(/STOP\s*\.M\s+1246\s/);
    expect(las).toMatch(/STEP\s*\.M\s+0\.5\s/);
    expect(las).toMatch(/NULL\s*\.\s+-999\.25/);
    expect(las).toMatch(/WELL\s*\.\s+Noor-01/);
    expect(las).toMatch(/ROP\s*\.m\/h\s+: Rate of penetration/);
    const ascii = las.split('~ASCII')[1].trim().split('\r\n');
    expect(ascii).toHaveLength(3);
    expect(ascii[2].trim().split(/\s+/)).toEqual(['1246', '-999.25', '74.9']);
  });

  it('writes a time log with an elapsed-seconds index and the ISO timestamp as a trailing curve', () => {
    const las = toLas(timeLog);
    expect(las).toMatch(/STRT\s*\.S\s+0\.000/);
    expect(las).toMatch(/STOP\s*\.S\s+2\.000/);
    expect(las).toMatch(/STEP\s*\.S\s+1\s/);
    expect(las).toMatch(/TORIG\s*\.\s+2026-10-24T08:00:00\.000Z/);
    expect(las).toContain('TIMESTAMP.');
    const ascii = las.split('~ASCII')[1].trim().split('\r\n');
    expect(ascii[1].trim().split(/\s+/)).toEqual(['1.000', '-999.25', '2026-10-24T08:00:01Z']);
  });
});
