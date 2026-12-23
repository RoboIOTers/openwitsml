/**
 * Log rows as an Apache Parquet file. The index is a TIMESTAMP (UTC, milliseconds) for a time log
 * and a DOUBLE for a depth log; a curve is DOUBLE when every value is a number, otherwise STRING.
 * Empty cells are nulls. Units and log identity travel in the file's key-value metadata.
 */
import type { Log } from '@openwitsml/core';
import { parquetMetadata, parquetReadObjects } from 'hyparquet';
import { parquetWriteBuffer } from 'hyparquet-writer';
import { tabulate } from './index.js';

export type ParquetCell = string | number | Date | null | undefined;

export interface ParquetTableOptions {
  isTime: boolean;
  /** Extra key-value metadata; keys get the `openwitsml.` prefix. */
  meta?: Record<string, string | undefined>;
}

export interface ParquetTable {
  mnemonics: string[];
  units: string[];
  /** Index first: a Date for a time log, a number for a depth log. */
  rows: ParquetCell[][];
  isTime: boolean;
}

const COLUMNS_KEY = 'openwitsml.columns';
const NUMBER = /^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/;

const isEmpty = (v: ParquetCell) => v === null || v === undefined || v === '';
const numeric = (v: ParquetCell) => typeof v === 'number' || (typeof v === 'string' && NUMBER.test(v.trim()));

/** Column names must differ in a Parquet file: a repeated mnemonic gets `_2`, `_3`, ... */
function uniqueNames(mnemonics: string[]): string[] {
  const seen = new Map<string, number>();
  return mnemonics.map((m) => {
    const n = (seen.get(m) ?? 0) + 1;
    seen.set(m, n);
    return n === 1 ? m : `${m}_${n}`;
  });
}

export function tableToParquet(mnemonics: string[], units: string[], rows: ParquetCell[][], opts: ParquetTableOptions): ArrayBuffer {
  const names = uniqueNames(mnemonics);
  const columnData = names.map((name, c) => {
    if (c === 0) {
      return opts.isTime
        ? { name, type: 'TIMESTAMP' as const, nullable: false, data: rows.map((r) => (r[0] instanceof Date ? r[0] : new Date(Date.parse(String(r[0]))))) }
        : { name, type: 'DOUBLE' as const, nullable: false, data: rows.map((r) => Number(r[0])) };
    }
    const asNumber = rows.every((r) => isEmpty(r[c]) || numeric(r[c]));
    return asNumber
      ? { name, type: 'DOUBLE' as const, data: rows.map((r) => (isEmpty(r[c]) ? null : Number(r[c]))) }
      : { name, type: 'STRING' as const, data: rows.map((r) => (isEmpty(r[c]) ? null : r[c] instanceof Date ? (r[c] as Date).toISOString() : String(r[c]))) };
  });
  const kvMetadata = [
    { key: COLUMNS_KEY, value: JSON.stringify({ mnemonics, units: mnemonics.map((_, i) => units[i] ?? ''), indexType: opts.isTime ? 'date time' : 'measured depth' }) },
    ...Object.entries(opts.meta ?? {})
      .filter((e): e is [string, string] => e[1] !== undefined && e[1] !== '')
      .map(([k, value]) => ({ key: `openwitsml.${k}`, value })),
  ];
  return parquetWriteBuffer({ columnData, kvMetadata, createdBy: 'OpenWITSML' });
}

/** What a file holds without reading its rows: the columns as written, and how many rows. */
export function parquetInfo(file: ArrayBuffer): { mnemonics: string[]; units: string[]; isTime: boolean; rows: number } | undefined {
  const md = parquetMetadata(file);
  const raw = md.key_value_metadata?.find((k) => k.key === COLUMNS_KEY)?.value;
  if (!raw) return undefined;
  const c = JSON.parse(raw) as { mnemonics: string[]; units: string[]; indexType: string };
  return { mnemonics: c.mnemonics, units: c.units, isTime: c.indexType === 'date time', rows: Number(md.num_rows) };
}

/** Reads back a file made by `tableToParquet`. */
export async function readParquetTable(file: ArrayBuffer): Promise<ParquetTable | undefined> {
  const info = parquetInfo(file);
  if (!info) return undefined;
  const names = uniqueNames(info.mnemonics);
  const objects = (await parquetReadObjects({ file })) as Array<Record<string, unknown>>;
  const rows = objects.map((o) => names.map((n) => (o[n] === undefined ? null : (o[n] as ParquetCell))));
  return { mnemonics: info.mnemonics, units: info.units, rows, isTime: info.isTime };
}

/** A fetched log as one Parquet file, rows sorted by index. */
export function toParquet(log: Log, meta: Record<string, string | undefined> = {}): ArrayBuffer {
  const t = tabulate(log);
  const units = t.units.map((u, i) => u || log.curves?.find((c) => c.mnemonic === t.mnemonics[i])?.unit || '');
  return tableToParquet(t.mnemonics, units, t.rows, { isTime: t.isTime, meta: { logUid: log.uid, logName: log.name, well: log.nameWell, wellbore: log.nameWellbore, ...meta } });
}
