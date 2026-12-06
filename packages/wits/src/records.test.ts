import { describe, expect, it } from 'vitest';
import { isHousekeeping, recordToRow, WITS_RECORD_12, WITS_RECORD_2, WITS_RECORD_8, WITS_RECORDS, Wits0Decoder } from './index.js';

describe('WITS records beyond record 1', () => {
  it('tables are well formed: four-digit codes of their own record, unique, housekeeping first', () => {
    for (const t of WITS_RECORDS) {
      const codes = t.channels.map((c) => c.code);
      expect(new Set(codes).size).toBe(codes.length);
      for (const c of codes) expect(c).toMatch(new RegExp(`^${t.record}\\d\\d$`));
      expect(codes.slice(0, 7)).toEqual([1, 2, 3, 4, 5, 6, 7].map((i) => `${t.record}0${i}`));
      for (const c of t.channels) expect(c.mnemonic).toMatch(/^[A-Z0-9]+$/);
    }
    expect(WITS_RECORD_2.at(-1)?.code).toBe('0227');
    expect(WITS_RECORD_8.at(-1)?.code).toBe('0846');
    expect(WITS_RECORD_12.find((c) => c.mnemonic === 'C1')?.code).toBe('1212');
    expect(isHousekeeping('1205')).toBe(true);
    expect(isHousekeeping('1207')).toBe(false);
    expect(isHousekeeping('0140')).toBe(false);
  });

  it('a feed can take items from records 1 and 12 on the same line', () => {
    const rows: string[] = [];
    const mapping = {
      channels: [
        { code: '0110', mnemonic: 'DMEA', unit: 'm', description: '' },
        { code: '0140', mnemonic: 'GASA', unit: '%', description: '' },
        { code: '1212', mnemonic: 'C1', unit: 'ppm', description: '' },
        { code: '1213', mnemonic: 'C2', unit: 'ppm', description: '' },
      ],
    };
    const d = new Wits0Decoder(
      (r) => {
        const row = recordToRow(r, mapping);
        rows.push(row ? row.values.join('|') : 'dropped');
      },
      () => new Date('2026-10-28T10:00:00Z'),
    );
    d.feed('&&\r\n01101250.5\r\n0140 2.1\r\n!!\r\n&&\r\n12081248.0\r\n1212 1450\r\n1213 120\r\n!!\r\n&&\r\n0801 1\r\n0823 85\r\n!!\r\n');
    expect(rows).toEqual(['1250.5|2.1||', '||1450|120', 'dropped']);
  });
});
