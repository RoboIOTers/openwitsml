import type { LogDataBlock } from '@openwitsml/core';

export type IndexKind = 'time' | 'depth';

export interface CurveMeta {
  mnemonic: string;
  unit: string;
}

/** Column-oriented numeric view of a log: one sorted index array, one value array per curve (NaN = null). */
export interface LogSeries {
  indexKind: IndexKind;
  indexMnemonic: string;
  indexUnit: string;
  curves: CurveMeta[];
  index: number[];
  values: number[][];
  readonly length: number;
}

export interface SeriesOptions {
  indexKind: IndexKind;
  /** Defaults to the first column of the first block. */
  indexMnemonic?: string;
  /** Sentinel treated as null, e.g. "-999.25". */
  nullValue?: string;
}

function parseIndex(kind: IndexKind, raw: string): number {
  return kind === 'time' ? Date.parse(raw) : Number(raw);
}

function parseValue(raw: string | undefined, nullValue?: string): number {
  if (raw === undefined || raw === '' || raw === nullValue) return Number.NaN;
  const n = Number(raw);
  return Number.isFinite(n) ? n : Number.NaN;
}

/** Converts WITSML logData blocks (strings) into a numeric series, merging blocks with different mnemonic lists. */
export function seriesFromBlocks(blocks: LogDataBlock[], opts: SeriesOptions): LogSeries {
  const first = blocks.find((b) => b.mnemonics.length > 0);
  const indexMnemonic = opts.indexMnemonic ?? first?.mnemonics[0] ?? 'INDEX';
  const curves: CurveMeta[] = [];
  const col = new Map<string, number>();
  let indexUnit = '';
  for (const b of blocks) {
    b.mnemonics.forEach((m, i) => {
      if (m === indexMnemonic) {
        indexUnit ||= b.units[i] ?? '';
        return;
      }
      if (!col.has(m)) {
        col.set(m, curves.length);
        curves.push({ mnemonic: m, unit: b.units[i] ?? '' });
      }
    });
  }

  const rows: Array<{ idx: number; vals: number[] }> = [];
  for (const b of blocks) {
    const idxCol = b.mnemonics.indexOf(indexMnemonic);
    if (idxCol < 0) continue;
    const map = b.mnemonics.map((m) => (m === indexMnemonic ? -1 : (col.get(m) as number)));
    for (const r of b.rows) {
      const idx = parseIndex(opts.indexKind, r[idxCol]);
      if (!Number.isFinite(idx)) continue;
      const vals = new Array<number>(curves.length).fill(Number.NaN);
      map.forEach((c, i) => {
        if (c >= 0) vals[c] = parseValue(r[i], opts.nullValue);
      });
      rows.push({ idx, vals });
    }
  }
  rows.sort((a, b) => a.idx - b.idx);

  const series: LogSeries = { indexKind: opts.indexKind, indexMnemonic, indexUnit, curves, index: [], values: curves.map(() => []), length: 0 };
  for (const r of rows) pushRow(series, r.idx, r.vals);
  return series;
}

function pushRow(s: LogSeries, idx: number, vals: number[]): void {
  const last = s.index.length - 1;
  if (last >= 0 && s.index[last] === idx) {
    // Same index: later values win, but a null never overwrites a value.
    vals.forEach((v, c) => {
      if (!Number.isNaN(v)) s.values[c][last] = v;
    });
    return;
  }
  s.index.push(idx);
  vals.forEach((v, c) => s.values[c].push(v));
  (s as { length: number }).length = s.index.length;
}

/**
 * Merges `incoming` into `base`. Rows beyond base's end are appended; older ones are inserted in order.
 *
 * Follow mode calls this every poll with a row or two past the end. That case extends base's arrays in
 * place (O(new rows) instead of rebuilding a month of data every poll); the arrays are first cut back
 * to base.length, so calling it twice with the same base (React StrictMode) gives the same result.
 * Treat `base` as consumed afterwards.
 */
export function mergeSeries(base: LogSeries, incoming: LogSeries): LogSeries {
  const baseCol = new Map(base.curves.map((c, i) => [c.mnemonic, i]));
  if (base.length && incoming.length && incoming.index[0] >= base.index[base.length - 1] && incoming.curves.every((c) => baseCol.has(c.mnemonic))) {
    base.index.length = base.length;
    for (const v of base.values) v.length = base.length;
    const out: LogSeries = { ...base, length: base.length };
    const map = incoming.curves.map((c) => baseCol.get(c.mnemonic) as number);
    for (let j = 0; j < incoming.length; j++) {
      const vals = new Array<number>(base.curves.length).fill(Number.NaN);
      map.forEach((bc, ic) => (vals[bc] = incoming.values[ic][j]));
      pushRow(out, incoming.index[j], vals);
    }
    return out;
  }
  const curves = [...base.curves];
  const col = new Map(curves.map((c, i) => [c.mnemonic, i]));
  for (const c of incoming.curves) {
    if (!col.has(c.mnemonic)) {
      col.set(c.mnemonic, curves.length);
      curves.push(c);
    }
  }
  const out: LogSeries = { ...base, curves, index: [], values: curves.map(() => []), length: 0 };
  const incCol = new Map(incoming.curves.map((c, i) => [c.mnemonic, i]));
  const baseVals = (i: number) => curves.map((_, c) => (c < base.curves.length ? base.values[c][i] : Number.NaN));
  const incVals = (j: number) =>
    curves.map((c) => {
      const ic = incCol.get(c.mnemonic);
      return ic === undefined ? Number.NaN : incoming.values[ic][j];
    });
  let i = 0;
  let j = 0;
  while (i < base.length || j < incoming.length) {
    if (j >= incoming.length || (i < base.length && base.index[i] < incoming.index[j])) {
      pushRow(out, base.index[i], baseVals(i));
      i++;
    } else if (i >= base.length || base.index[i] > incoming.index[j]) {
      pushRow(out, incoming.index[j], incVals(j));
      j++;
    } else {
      // Same index: incoming values win, nulls never overwrite.
      const b = baseVals(i);
      const n = incVals(j);
      pushRow(
        out,
        base.index[i],
        b.map((v, c) => (Number.isNaN(n[c]) ? v : n[c])),
      );
      i++;
      j++;
    }
  }
  return out;
}

/** Index of the first row with index >= value (binary search). */
export function lowerBound(index: number[], value: number): number {
  let lo = 0;
  let hi = index.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (index[mid] < value) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** Nearest row to an index value. */
export function nearestRow(index: number[], value: number): number {
  if (index.length === 0) return -1;
  const i = lowerBound(index, value);
  if (i <= 0) return 0;
  if (i >= index.length) return index.length - 1;
  return value - index[i - 1] <= index[i] - value ? i - 1 : i;
}

/** Finite min/max of a slice of values; undefined when all null. */
export function extent(values: number[], from = 0, to = values.length): [number, number] | undefined {
  let min = Number.POSITIVE_INFINITY;
  let max = Number.NEGATIVE_INFINITY;
  for (let i = from; i < to; i++) {
    const v = values[i];
    if (Number.isNaN(v)) continue;
    if (v < min) min = v;
    if (v > max) max = v;
  }
  return min <= max ? [min, max] : undefined;
}

/**
 * Appends polled blocks to the blocks already held, keeping only rows past the last index held.
 * Range queries start inclusive, so each follow-mode poll returns the boundary row again; without
 * this the table and exports repeat it on every poll.
 */
export function appendBlocks(held: LogDataBlock[], incoming: LogDataBlock[], indexKind: 'time' | 'depth', indexMnemonic?: string): LogDataBlock[] {
  const key = (v: string | undefined) => (v === undefined || v === '' ? NaN : indexKind === 'time' ? Date.parse(v) : Number(v));
  const col = (b: LogDataBlock) => Math.max(0, indexMnemonic ? b.mnemonics.indexOf(indexMnemonic) : 0);
  // Rows within a block are in index order (either direction), so its first and last rows bound it.
  let last = -Infinity;
  for (const b of held) {
    if (!b.rows.length) continue;
    const i = col(b);
    last = Math.max(last, key(b.rows[0][i]), key(b.rows[b.rows.length - 1][i]));
  }
  const fresh = incoming
    .map((b) => {
      const i = col(b);
      return { ...b, rows: b.rows.filter((r) => key(r[i]) > last) };
    })
    .filter((b) => b.rows.length > 0);
  return fresh.length ? [...held, ...fresh] : held;
}
