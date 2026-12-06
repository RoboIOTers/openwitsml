import { describe, expect, it } from 'vitest';
import type { Log } from '@openwitsml/core';
import { toLas } from './index.js';
import { lasWellInfo, parseLas } from './las.js';

const depthLas = `~VERSION INFORMATION
VERS.                 2.0 : CWLS LOG ASCII STANDARD - VERSION 2.0
WRAP.                  NO : ONE LINE PER DEPTH STEP
~WELL INFORMATION
STRT.M              1000.0 : START DEPTH
STOP.M              1002.0 : STOP DEPTH
STEP.M                 0.5 : STEP
NULL.              -999.25 : NULL VALUE
COMP.           Example Op : COMPANY
WELL.           Noor-01     : WELL
FLD .           Jorhat     : FIELD
UWI .           Noor-01-UWI : UNIQUE WELL ID
~CURVE INFORMATION
DEPT.M                     : Measured depth
GR  .GAPI        12 310 01 : Gamma ray
RHOB.G/CM3                 : Bulk density
# a comment line
~PARAMETER INFORMATION
MUD .           KCl polymer: Mud type
~OTHER
Free text here.
~ASCII
1000.0   45.2   2.45
1000.5  -999.25 2.47
1001.0   47.9
1001.5   48.1   -999.25
1002.0   50.0   2.50
`;

describe('parseLas', () => {
  it('reads a LAS 2.0 depth file: sections, curves with API codes, nulls, short lines', () => {
    const las = parseLas(depthLas);
    expect(las.version).toBe('2.0');
    expect(las.wrap).toBe(false);
    expect(las.well.WELL).toEqual({ mnemonic: 'WELL', unit: '', value: 'Noor-01', description: 'WELL' });
    expect(las.well.STRT).toMatchObject({ unit: 'M', value: '1000.0' });
    expect(las.parameters.MUD?.value).toBe('KCl polymer');
    expect(las.other).toBe('Free text here.');
    expect(las.curves).toEqual([
      { mnemonic: 'DEPT', unit: 'M', description: 'Measured depth', value: '' },
      { mnemonic: 'GR', unit: 'GAPI', description: 'Gamma ray', value: '12 310 01' },
      { mnemonic: 'RHOB', unit: 'G/CM3', description: 'Bulk density', value: '' },
    ]);
    expect(las.nullValue).toBe('-999.25');
    expect(las.rows).toEqual([
      ['1000.0', '45.2', '2.45'],
      ['1000.5', '', '2.47'],
      ['1001.0', '47.9', ''],
      ['1001.5', '48.1', ''],
      ['1002.0', '50.0', '2.50'],
    ]);
    expect(las.index).toEqual({ mnemonic: 'DEPT', unit: 'M', kind: 'depth', start: '1000.0', stop: '1002.0', step: '0.5' });
    expect(las.warnings).toEqual(['1 data line(s) had fewer values than curves; missing cells read as null']);
    expect(lasWellInfo(las)).toMatchObject({ name: 'Noor-01', field: 'Jorhat', operator: 'Example Op', uwi: 'Noor-01-UWI' });
  });

  it('reads a wrapped file and a 3.0 comma-delimited file', () => {
    const wrapped = `~V
VERS. 2.0 :
WRAP. YES :
~W
NULL. -999.25 :
~C
DEPT.M :
A.   :
B.   :
C.   :
~A
1000
1 2
3
1001
4 5 6
`;
    const w = parseLas(wrapped);
    expect(w.wrap).toBe(true);
    expect(w.rows).toEqual([
      ['1000', '1', '2', '3'],
      ['1001', '4', '5', '6'],
    ]);
    const v3 = `~Version
VERS. 3.0 : CWLS LAS 3.0
WRAP. NO :
DLM . COMMA : delimiter
~Well
NULL. -9999 :
~Curve
DEPT.FT : depth
ROP .FT/H : rate
~Ascii
100.0,12.5
100.5,-9999
101.0,13
`;
    const t = parseLas(v3);
    expect(t.version).toBe('3.0');
    expect(t.delimiter).toBe('comma');
    expect(t.rows).toEqual([
      ['100.0', '12.5'],
      ['100.5', ''],
      ['101.0', '13'],
    ]);
    expect(t.index).toMatchObject({ mnemonic: 'DEPT', unit: 'FT', kind: 'depth' });
    expect(() => parseLas('~V\nVERS. 2.0 :\n~A\n1 2\n')).toThrow(/Curve/);
  });

  it('reads back a time log written by toLas (elapsed index, TORIG, TIMESTAMP curve) as ISO times', () => {
    const log: Log = {
      uid: 'TIME-1',
      uidWell: 'W',
      uidWellbore: 'B',
      name: 'Time log',
      indexType: 'date time',
      indexCurve: 'TIME',
      curves: [{ mnemonic: 'TIME', unit: 'unitless', typeLogData: 'date time' }, { mnemonic: 'ROP', unit: 'm/h', curveDescription: 'Rate of penetration' }, { mnemonic: 'WOB', unit: 'kN' }],
      data: [{ mnemonics: ['TIME', 'ROP', 'WOB'], units: ['unitless', 'm/h', 'kN'], rows: [['2026-10-31T08:00:00.000Z', '12.5', '40'], ['2026-10-31T08:00:01.000Z', '', '41'], ['2026-10-31T08:00:02.500Z', '12.7', '']] }],
      raw: undefined,
    };
    const text = toLas(log);
    const las = parseLas(text);
    expect(las.index).toMatchObject({ mnemonic: 'TIME', kind: 'time', start: '2026-10-31T08:00:00.000Z', stop: '2026-10-31T08:00:02.500Z' });
    expect(las.timeOrigin).toBe('2026-10-31T08:00:00.000Z');
    expect(las.curves.map((c) => c.mnemonic)).toEqual(['TIME', 'ROP', 'WOB']);
    expect(las.curves[1]).toMatchObject({ unit: 'm/h', description: 'Rate of penetration' });
    expect(las.rows).toEqual([
      ['2026-10-31T08:00:00.000Z', '12.5', '40'],
      ['2026-10-31T08:00:01.000Z', '', '41'],
      ['2026-10-31T08:00:02.500Z', '12.7', ''],
    ]);
    expect(las.parameters.LOGID?.value).toBe('TIME-1');

    // An elapsed-seconds index with TORIG but no TIMESTAMP curve is a time log too.
    // Drop the TIMESTAMP curve line and the trailing ISO column of the data rows (which start with a digit); TORIG stays.
    const noStamp = text.replace(/^TIMESTAMP.*\r?\n/m, '').replace(/^(\d[^\r\n]*?) +2026-10-31T[^\r\n]*$/gm, '$1');
    const again = parseLas(noStamp);
    expect(again.index.kind).toBe('time');
    expect(again.rows[2][0]).toBe('2026-10-31T08:00:02.500Z');
    // An index column of ISO text is a time log without any parameter.
    const iso = parseLas('~V\nVERS. 2.0 :\n~C\nTIME. :\nROP.m/h :\n~A\n2026-10-31T08:00:00Z 1\n2026-10-31T08:00:01Z 2\n');
    expect(iso.index.kind).toBe('time');
  });
});
