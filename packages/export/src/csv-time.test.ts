import { describe, expect, it } from 'vitest';
import { formatLocalTime, toCsv } from './index.js';

describe('CSV with a readable time', () => {
  it('writes the index in a zone and keeps the UTC value in a last column', () => {
    expect(formatLocalTime('2026-10-29T10:15:00Z', 330)).toBe('2026-10-29 15:45:00');
    expect(formatLocalTime('2026-10-29T23:30:00.250Z', -300)).toBe('2026-10-29 18:30:00.250');
    expect(formatLocalTime('garbage', 0)).toBe('garbage');
    const log = { indexType: 'date time', indexCurve: 'TIME', data: [{ mnemonics: ['TIME', 'ROP'], units: ['', 'm/h'], rows: [['2026-10-29T10:15:00Z', '12.5']] }] };
    expect(toCsv(log, { localTime: true, offsetMinutes: 330 })).toBe('TIME,ROP,TIME_UTC\r\n,m/h,ISO 8601\r\n2026-10-29 15:45:00,12.5,2026-10-29T10:15:00Z\r\n');
    expect(toCsv(log)).toBe('TIME,ROP\r\n,m/h\r\n2026-10-29T10:15:00Z,12.5\r\n');
    // depth logs are unchanged by the option
    const depth = { indexType: 'measured depth', indexCurve: 'DEPT', data: [{ mnemonics: ['DEPT', 'GR'], units: ['m', 'gAPI'], rows: [['100', '45']] }] };
    expect(toCsv(depth, { localTime: true })).toBe('DEPT,GR\r\nm,gAPI\r\n100,45\r\n');
  });
});
