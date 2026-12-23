import type { Log, LogDataBlock } from '@openwitsml/core';

export interface ExportOptions {
  /** Written to NULL. and used for empty cells. Default -999.25. */
  nullValue?: string;
  /** Well header fields, when the caller has them. */
  well?: { name?: string; field?: string; country?: string; operator?: string; uwi?: string; location?: string };
}

/** One merged table: union of mnemonics across blocks, index first, rows sorted by index. */
export function tabulate(log: Pick<Log, 'data' | 'indexCurve' | 'indexType'>): { mnemonics: string[]; units: string[]; rows: string[][]; isTime: boolean } {
  const blocks: LogDataBlock[] = log.data;
  const indexMnemonic = log.indexCurve ?? blocks[0]?.mnemonics[0] ?? 'INDEX';
  const isTime = log.indexType === 'date time';
  const mnemonics = [indexMnemonic];
  const units: string[] = [''];
  const col = new Map<string, number>([[indexMnemonic, 0]]);
  for (const b of blocks) {
    b.mnemonics.forEach((m, i) => {
      if (m === indexMnemonic) {
        units[0] ||= b.units[i] ?? '';
        return;
      }
      if (!col.has(m)) {
        col.set(m, mnemonics.length);
        mnemonics.push(m);
        units.push(b.units[i] ?? '');
      }
    });
  }
  const byIndex = new Map<string, string[]>();
  for (const b of blocks) {
    const idxCol = b.mnemonics.indexOf(indexMnemonic);
    if (idxCol < 0) continue;
    for (const r of b.rows) {
      const key = r[idxCol];
      const row = byIndex.get(key) ?? new Array<string>(mnemonics.length).fill('');
      row[0] = key;
      b.mnemonics.forEach((m, i) => {
        const c = col.get(m);
        if (c !== undefined && c > 0 && r[i] !== undefined && r[i] !== '') row[c] = r[i];
      });
      byIndex.set(key, row);
    }
  }
  const keyOf = (k: string) => (isTime ? Date.parse(k) : Number(k));
  const rows = [...byIndex.values()].sort((a, b) => keyOf(a[0]) - keyOf(b[0]));
  return { mnemonics, units, rows, isTime };
}

export interface CsvOptions {
  /**
   * Time logs: write the index as `YYYY-MM-DD HH:MM:SS` in a time zone (Excel reads that as a date
   * without help) and keep the original ISO 8601 UTC value in a last column. `offsetMinutes` is the
   * zone's offset from UTC (330 for IST); omit it for the machine's own zone.
   */
  localTime?: boolean;
  offsetMinutes?: number;
}

/** `2026-10-29T10:15:00.000Z` as `2026-10-29 15:45:00` at UTC+330. */
export function formatLocalTime(iso: string, offsetMinutes?: number): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso;
  const off = offsetMinutes ?? -new Date(ms).getTimezoneOffset();
  const d = new Date(ms + off * 60_000);
  const p = (n: number) => String(n).padStart(2, '0');
  const frac = d.getUTCMilliseconds() ? `.${String(d.getUTCMilliseconds()).padStart(3, '0')}` : '';
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}${frac}`;
}

export function toCsv(log: Pick<Log, 'data' | 'indexCurve' | 'indexType'>, opts: CsvOptions = {}): string {
  const t = tabulate(log);
  const local = Boolean(opts.localTime && t.isTime);
  const head = local ? [...t.mnemonics, `${t.mnemonics[0]}_UTC`] : t.mnemonics;
  const units = local ? [...t.units, 'ISO 8601'] : t.units;
  const rows = local ? t.rows.map((r) => [formatLocalTime(r[0], opts.offsetMinutes), ...r.slice(1), r[0]]) : t.rows;
  const lines = [head.join(','), units.join(','), ...rows.map((r) => r.join(','))];
  return `${lines.join('\r\n')}\r\n`;
}

const pad = (s: string, n: number) => (s.length >= n ? s : s + ' '.repeat(n - s.length));

/**
 * LAS 2.0 (CWLS), unwrapped. Time-indexed logs get an elapsed-seconds index (LAS 2 requires a numeric
 * index) with the origin recorded in the parameter block and the original ISO time kept as an extra curve.
 */
export function toLas(log: Log, opts: ExportOptions = {}): string {
  const nullValue = opts.nullValue ?? log.nullValue ?? '-999.25';
  const t = tabulate(log);
  const w = opts.well ?? {};
  const origin = t.isTime && t.rows.length ? Date.parse(t.rows[0][0]) : 0;

  const indexValue = (raw: string) => (t.isTime ? ((Date.parse(raw) - origin) / 1000).toFixed(3) : raw);
  const numericRows = t.rows.map((r) => [indexValue(r[0]), ...r.slice(1).map((v) => (v === '' ? nullValue : v)), ...(t.isTime ? [r[0]] : [])]);
  const strt = numericRows[0]?.[0] ?? '';
  const stop = numericRows[numericRows.length - 1]?.[0] ?? '';
  const stepVals = numericRows.slice(0, Math.min(50, numericRows.length)).map((r) => Number(r[0]));
  const diffs = stepVals.slice(1).map((v, i) => v - stepVals[i]);
  const regular = diffs.length > 0 && diffs.every((d) => Math.abs(d - diffs[0]) < 1e-9);
  const step = regular ? String(Number(diffs[0].toFixed(6))) : '0';
  const indexUnit = t.isTime ? 'S' : (t.units[0] || log.startIndex?.uom || 'M').toUpperCase();

  const line = (mnem: string, unit: string, value: string, desc: string) => `${pad(mnem, 5)}.${pad(unit, 6)} ${pad(value, 24)} : ${desc}`;
  const out: string[] = [];
  out.push('~VERSION INFORMATION');
  out.push(line('VERS', '', '2.0', 'CWLS LOG ASCII STANDARD - VERSION 2.0'));
  out.push(line('WRAP', '', 'NO', 'ONE LINE PER DEPTH STEP'));
  out.push('~WELL INFORMATION');
  out.push(line('STRT', indexUnit, strt, t.isTime ? 'START (seconds since TIME_ORIGIN)' : 'START DEPTH'));
  out.push(line('STOP', indexUnit, stop, t.isTime ? 'STOP (seconds since TIME_ORIGIN)' : 'STOP DEPTH'));
  out.push(line('STEP', indexUnit, step, regular ? 'STEP' : 'STEP (0 = irregular)'));
  out.push(line('NULL', '', nullValue, 'NULL VALUE'));
  out.push(line('COMP', '', w.operator ?? '', 'COMPANY'));
  out.push(line('WELL', '', w.name ?? log.nameWell ?? '', 'WELL'));
  out.push(line('FLD', '', w.field ?? '', 'FIELD'));
  out.push(line('LOC', '', w.location ?? '', 'LOCATION'));
  out.push(line('CTRY', '', w.country ?? '', 'COUNTRY'));
  out.push(line('SRVC', '', log.serviceCompany ?? '', 'SERVICE COMPANY'));
  out.push(line('DATE', '', new Date().toISOString().slice(0, 10), 'EXPORT DATE'));
  out.push(line('UWI', '', w.uwi ?? log.uidWell, 'UNIQUE WELL ID'));
  out.push('~CURVE INFORMATION');
  out.push(line(t.mnemonics[0], indexUnit, '', t.isTime ? 'Elapsed time index' : 'Index'));
  for (let i = 1; i < t.mnemonics.length; i++) {
    const info = log.curves.find((c) => c.mnemonic === t.mnemonics[i]);
    out.push(line(t.mnemonics[i], t.units[i], '', info?.curveDescription ?? info?.classWitsml ?? ''));
  }
  if (t.isTime) out.push(line('TIMESTAMP', '', '', 'Original ISO 8601 timestamp'));
  out.push('~PARAMETER INFORMATION');
  out.push(line('LOGID', '', log.uid, 'WITSML log uid'));
  out.push(line('WBORE', '', log.nameWellbore ?? log.uidWellbore, 'Wellbore'));
  out.push(line('IDXTP', '', log.indexType ?? '', 'WITSML index type'));
  if (t.isTime) out.push(line('TORIG', '', new Date(origin).toISOString(), 'TIME_ORIGIN for the elapsed index'));
  out.push('~ASCII');
  for (const r of numericRows) out.push(r.map((v) => pad(v, 12)).join(' '));
  return `${out.join('\r\n')}\r\n`;
}

export * from './las.js';
export * from './witsml-xml.js';
export * from './parquet.js';
