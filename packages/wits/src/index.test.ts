import { describe, expect, it } from 'vitest';
import { defaultRecord1Mapping, encodeWits0, recordToRow, rowToWits0, Wits0Decoder, WITS_RECORD_1, witsDateTime, type Wits0Record } from './index.js';

const at = new Date('2026-10-25T08:00:00Z');

describe('Wits0Decoder', () => {
  it('decodes records split across reads, with CRLF, LF and stray lines', () => {
    const got: Wits0Record[] = [];
    const d = new Wits0Decoder((r) => got.push(r), () => at);
    d.feed('noise before\r\n&&\r\n01081249.8\r\n0110125');
    d.feed('0.5\r\n0113  18.4\r\n!!\r\n&&\n0121 17850\n!!\n');
    expect(got).toHaveLength(2);
    expect([...got[0].items]).toEqual([
      ['0108', '1249.8'],
      ['0110', '1250.5'],
      ['0113', '18.4'],
    ]);
    expect(got[0].record).toBe('01');
    expect(got[1].items.get('0121')).toBe('17850');
    expect(d.stats).toMatchObject({ records: 2, items: 4, strayLines: 1, badLines: 0 });
  });

  it('counts malformed lines and ignores empty records', () => {
    const got: Wits0Record[] = [];
    const d = new Wits0Decoder((r) => got.push(r));
    d.feed('&&\r\nXX12abc\r\n!!\r\n&&\r\n!!\r\n');
    expect(got).toHaveLength(0);
    expect(d.stats.badLines).toBe(1);
  });

  it('round-trips what encodeWits0 writes', () => {
    const got: Wits0Record[] = [];
    const d = new Wits0Decoder((r) => got.push(r));
    d.feed(encodeWits0([['0110', 1250.5], ['0113', 18.4]]));
    expect(got[0].items.get('0110')).toBe('1250.5');
    expect(() => encodeWits0([['110', 1]])).toThrow(/four digits/);
  });
});

describe('record ↔ row mapping', () => {
  it('maps record 1 to a received-time row with nulls emptied', () => {
    const m = defaultRecord1Mapping();
    expect(m.channels[0].code).toBe('0107');
    const items = new Map([
      ['0110', '1250.5'],
      ['0113', '-999.25'],
      ['0121', '17850'],
    ]);
    const row = recordToRow({ record: '01', items, receivedAt: at }, m) as { time: string; values: string[] };
    expect(row.time).toBe('2026-10-25T08:00:00.000Z');
    const col = (mn: string) => row.values[m.channels.findIndex((c) => c.mnemonic === mn)];
    expect([col('DMEA'), col('ROPA'), col('SPPA'), col('WOBA')]).toEqual(['1250.5', '', '17850', '']);
    expect(recordToRow({ record: '01', items: new Map([['0110', '-999.25']]), receivedAt: at }, m)).toBeUndefined();
  });

  it('converts a value when the host supplies a converter for its column, and leaves nulls alone', () => {
    const m = defaultRecord1Mapping();
    const spp = m.channels.findIndex((c) => c.code === '0121');
    const converters = m.channels.map((_, i) => (i === spp ? (psi: number) => psi * 6.894757293168 : undefined));
    const row = recordToRow({ record: '01', items: new Map([['0121', '2588.92'], ['0110', '1250.5']]), receivedAt: at }, m, converters);
    expect(Number(row?.values[spp])).toBeCloseTo(17850, 0);
    expect(row?.values[m.channels.findIndex((c) => c.code === '0110')]).toBe('1250.5');
    const nul = recordToRow({ record: '01', items: new Map([['0121', '-999.25'], ['0110', '1']]), receivedAt: at }, m, converters);
    expect(nul?.values[spp]).toBe('');
  });

  it('can index by the record clock in a stated offset', () => {
    expect(witsDateTime('261025', '133000', '+05:30')).toBe('2026-10-25T08:00:00.000Z');
    expect(witsDateTime('51025', '90500')).toBe('2005-10-25T09:05:00.000Z'); // leading zeros lost as numbers
    expect(witsDateTime('bad', '1')).toBeUndefined();
    const m = { ...defaultRecord1Mapping(), timeSource: 'record' as const, utcOffset: '+05:30' };
    const row = recordToRow({ record: '01', items: new Map([['0105', '261025'], ['0106', '133001'], ['0110', '1251']]), receivedAt: at }, m);
    expect(row?.time).toBe('2026-10-25T08:00:01.000Z');
  });

  it('builds outgoing records from log rows, with UTC date and time items', () => {
    const txt = rowToWits0(['TIME', 'DEPT', 'ROP', 'SPP'], ['2026-10-25T08:00:05Z', '1250.5', '', '17850'], [
      { mnemonic: 'DEPT', code: '0110' },
      { mnemonic: 'ROP', code: '0113' },
      { mnemonic: 'SPP', code: '0121' },
    ], { dateTime: '2026-10-25T08:00:05Z' });
    expect(txt).toBe('&&\r\n0105261025\r\n0106080005\r\n01101250.5\r\n012117850\r\n!!\r\n');
    expect(rowToWits0(['DEPT'], [''], [{ mnemonic: 'DEPT', code: '0110' }])).toBeUndefined();
  });

  it('ships a record 1 table with unique codes and mnemonics', () => {
    expect(new Set(WITS_RECORD_1.map((c) => c.code)).size).toBe(WITS_RECORD_1.length);
    expect(new Set(WITS_RECORD_1.map((c) => c.mnemonic)).size).toBe(WITS_RECORD_1.length);
  });
});
