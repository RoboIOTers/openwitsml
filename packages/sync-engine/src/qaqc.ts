/**
 * QA/QC job catalogue for logs: analyse a log's
 * coverage, compare two logs (rig vs town), trim a log to a window, offset its index, splice several
 * logs into one, and prune empty curves. Every operation works on any WITSML 1.3.1.1 / 1.4.1.1 store
 * through the same client the sync engine uses, reads in bounded pages, and reports exactly what it
 * found or changed. The three that write (trim, offset, splice, prune) have a `dryRun` that only
 * reports, and the daemon audits the real runs.
 */
import { rootElement, serializeXml, x, type IndexType, type Log, type LogDataBlock, type WitsmlClient, type WitsmlVersion, type XmlNode } from '@openwitsml/core';
import { compareIndex, endIndexOf, indexKey, indexKind, startIndexOf, type IndexKind } from './indexes.js';
import { addCurvesXml, logDataXml, planChannels, targetLogHeaderXml, type ColumnPlan, type TargetLogIdentity } from './mapping.js';
import type { StoreRef } from './types.js';
import { converter } from './units.js';

export interface LogIds {
  uidWell: string;
  uidWellbore: string;
  uid: string;
}

/** An index window: ISO times for time logs, index values as text for depth logs. Either end may be open. */
export interface LogWindow {
  from?: string;
  to?: string;
}

export interface QaqcDeps {
  clientFor(ref: StoreRef): WitsmlClient;
}

interface ReadOptions {
  /** Rows per request (default 5000). */
  pageSize?: number;
  /** Rows an operation holds in memory at most (default 500,000); beyond it the operation stops and says so. */
  maxRows?: number;
}

/** Rows of one log over a window, keyed by their numeric index key, in index order. */
export interface LogRows {
  log: Log;
  ik: IndexKind;
  indexMnemonic: string;
  /** Data columns (index excluded), in the order the store returned them. */
  mnemonics: string[];
  units: string[];
  keys: number[];
  /** index text first, then one cell per data column ('' = null). */
  rows: Map<number, string[]>;
  truncated: boolean;
  /** Index values the store returned more than once (the inclusive page start not counted). */
  duplicates: number;
}

const DEFAULT_PAGE = 5000;
const DEFAULT_MAX_ROWS = 500_000;

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

async function headerOf(client: WitsmlClient, ids: LogIds): Promise<Log> {
  const [log] = await client.getLogHeaders(ids);
  if (!log) throw new Error(`Log ${ids.uid} not found on ${client.url}`);
  return log;
}

/** Reads a log's rows over a window in pages; every page's inclusive start is deduplicated. */
export async function readRows(client: WitsmlClient, ids: LogIds, header: Log, window: LogWindow = {}, mnemonics?: string[], opts: ReadOptions = {}): Promise<LogRows> {
  const ik = indexKind(header.indexType);
  const indexMnemonic = header.indexCurve ?? header.curves[0]?.mnemonic ?? '';
  const pageSize = opts.pageSize ?? DEFAULT_PAGE;
  const maxRows = opts.maxRows ?? DEFAULT_MAX_ROWS;
  const dir: 1 | -1 = header.direction === 'decreasing' ? -1 : 1;
  const out: LogRows = { log: header, ik, indexMnemonic, mnemonics: [], units: [], keys: [], rows: new Map(), truncated: false, duplicates: 0 };
  const filtered = mnemonics?.filter((m) => m !== indexMnemonic);
  const wanted = filtered?.length ? filtered : undefined;
  let start = window.from;
  const colIndex = new Map<string, number>();
  for (let page = 0; page < 1_000_000; page++) {
    const res = await client.getLogData({
      ...ids,
      indexType: header.indexType as IndexType,
      mnemonics: wanted,
      maxReturnNodes: pageSize,
      ...(ik === 'time' ? { startDateTimeIndex: start, endDateTimeIndex: window.to } : { startIndex: start, endIndex: window.to }),
    });
    let last: string | undefined;
    let added = 0;
    for (const b of res.log?.data ?? []) {
      const ix = b.mnemonics.indexOf(indexMnemonic);
      if (ix < 0) continue;
      // Column layout is fixed by the first block; later blocks map by name.
      for (let i = 0; i < b.mnemonics.length; i++) {
        if (i === ix) continue;
        if (!colIndex.has(b.mnemonics[i])) {
          colIndex.set(b.mnemonics[i], out.mnemonics.length);
          out.mnemonics.push(b.mnemonics[i]);
          out.units.push(b.units[i] ?? '');
        }
      }
      const map = b.mnemonics.map((m, i) => (i === ix ? -1 : colIndex.get(m)!));
      for (const r of b.rows) {
        const key = indexKey(ik, r[ix]);
        last = r[ix];
        if (out.rows.has(key)) {
          if (r[ix] !== start) out.duplicates++;
          continue;
        }
        const row = new Array<string>(out.mnemonics.length + 1).fill('');
        row[0] = r[ix];
        for (let i = 0; i < r.length; i++) if (map[i] >= 0) row[map[i] + 1] = r[i] ?? '';
        out.rows.set(key, row);
        out.keys.push(key);
        added++;
        if (out.rows.size >= maxRows) {
          out.truncated = true;
          break;
        }
      }
      if (out.truncated) break;
    }
    // Stop at the head, at the cap, or when a page brought nothing new (a store repeating its last row).
    if (out.truncated || !last || !res.partial || added === 0) break;
    start = last;
  }
  // Rows arrive in store order; keep them in index order whatever the store did.
  out.keys.sort((a, b) => (a - b) * dir);
  // Pad rows written before later columns appeared.
  const width = out.mnemonics.length + 1;
  for (const r of out.rows.values()) while (r.length < width) r.push('');
  return out;
}

// ------------------------------------------------------------------ analyse

export interface AnalyseRequest extends ReadOptions {
  store: StoreRef;
  log: LogIds;
  window?: LogWindow;
  /** Curves to look at; default all. */
  mnemonics?: string[];
  /** A run of nulls this long or longer is listed (default 60 rows). */
  nullRun?: number;
}

export interface CurveCoverage {
  mnemonic: string;
  unit?: string;
  values: number;
  nulls: number;
  /** 0..1 over the window's rows. */
  nullShare: number;
  firstValueAt?: string;
  lastValueAt?: string;
  /** The longest stretch of consecutive null rows. */
  longestNullRun: { rows: number; from?: string; to?: string };
  /** Null runs at least `nullRun` rows long, oldest first (at most 50). */
  nullRuns: Array<{ rows: number; from: string; to: string }>;
  /** Every value in the window is the same. */
  constant?: boolean;
  /** The header gives the curve no unit. */
  noUnit?: boolean;
}

export interface AnalyseReport {
  log: { uid: string; name?: string; indexType?: string; indexCurve?: string; start?: string; end?: string; curves: number };
  window: LogWindow;
  rows: number;
  truncated: boolean;
  /** Index values that occur more than once in what the store returned. */
  duplicateIndexes: number;
  /** Typical step between rows (median), and the largest gap between consecutive rows. Seconds for time logs. */
  step?: { typical: number; largestGap: { size: number; from: string; to: string } };
  curves: CurveCoverage[];
  /** Curves whose header limits are empty: no value anywhere in the log. */
  emptyCurves: string[];
  /** Things wrong with the header itself. */
  headerIssues: string[];
  elapsedMs: number;
}

/** Coverage of a log over a window: nulls per curve and where, index steps and gaps, empty curves, header problems. Reads only. */
export async function analyseLog(req: AnalyseRequest, deps: QaqcDeps): Promise<AnalyseReport> {
  const t0 = Date.now();
  const client = deps.clientFor(req.store);
  if (!client.version) await client.connect();
  const header = await headerOf(client, req.log);
  const [limits] = await client.getLogLimits({ ...req.log, includeCurveInfo: true, includeCurveRanges: true });
  const ik = indexKind(header.indexType);
  const data = await readRows(client, req.log, header, req.window, req.mnemonics, req);
  const nullRun = req.nullRun ?? 60;

  const headerIssues: string[] = [];
  if (!header.indexCurve) headerIssues.push('no indexCurve in the header');
  else if (!header.curves.some((c) => c.mnemonic === header.indexCurve)) headerIssues.push(`index curve ${header.indexCurve} is not among the curves`);
  if (!header.indexType) headerIssues.push('no indexType in the header');
  const names = new Map<string, number>();
  for (const c of header.curves) names.set(c.mnemonic, (names.get(c.mnemonic) ?? 0) + 1);
  for (const [m, n] of names) if (n > 1) headerIssues.push(`curve ${m} is declared ${n} times`);
  for (const c of header.curves) if (!c.unit) headerIssues.push(`curve ${c.mnemonic} has no unit`);
  // Only a store that reports per-curve ranges can say which curves are empty everywhere; one that
  // reports none (for a log with rows) is not read as "every curve is empty".
  const hasRange = (c: Log['curves'][number]) => Boolean(c.minIndex?.value || c.maxIndex?.value || c.minDateTimeIndex || c.maxDateTimeIndex);
  const reportsRanges = (limits?.curves ?? []).some(hasRange);
  const emptyCurves = reportsRanges ? (limits?.curves ?? []).filter((c) => c.mnemonic !== header.indexCurve && !hasRange(c)).map((c) => c.mnemonic) : [];
  if (!reportsRanges && limits && (limits.dataRowCount ?? 1) > 0) headerIssues.push('the store reports no per-curve index ranges, so curves empty everywhere cannot be told apart (Analyse a window to see nulls)');

  // Index steps and duplicates, in index order.
  const dir: 1 | -1 = header.direction === 'decreasing' ? -1 : 1;
  const steps: number[] = [];
  let largest: { size: number; from: string; to: string } = { size: 0, from: '', to: '' };
  for (let i = 1; i < data.keys.length; i++) {
    const d = (data.keys[i] - data.keys[i - 1]) * dir;
    const size = ik === 'time' ? d / 1000 : d;
    steps.push(size);
    if (size > largest.size) largest = { size, from: data.rows.get(data.keys[i - 1])![0], to: data.rows.get(data.keys[i])![0] };
  }
  const sorted = [...steps].sort((a, b) => a - b);
  const step = sorted.length ? { typical: sorted[Math.floor(sorted.length / 2)], largestGap: largest } : undefined;

  const curves: CurveCoverage[] = data.mnemonics.map((m, col) => {
    const unit = header.curves.find((c) => c.mnemonic === m)?.unit;
    let values = 0;
    let nulls = 0;
    let first: string | undefined;
    let last: string | undefined;
    let run: { rows: number; from?: string; to?: string } = { rows: 0 };
    let longest: CurveCoverage['longestNullRun'] = { rows: 0 };
    const runs: CurveCoverage['nullRuns'] = [];
    let constant: string | undefined;
    let varied = false;
    const endRun = () => {
      if (run.rows >= nullRun && runs.length < 50) runs.push({ rows: run.rows, from: run.from ?? '', to: run.to ?? '' });
      if (run.rows > longest.rows) longest = run;
      run = { rows: 0 };
    };
    for (const key of data.keys) {
      const r = data.rows.get(key)!;
      const v = r[col + 1];
      if (v === '' || v === undefined) {
        nulls++;
        if (run.rows === 0) run.from = r[0];
        run.rows++;
        run.to = r[0];
      } else {
        values++;
        first ??= r[0];
        last = r[0];
        if (constant === undefined) constant = v;
        else if (constant !== v) varied = true;
        if (run.rows) endRun();
      }
    }
    if (run.rows) endRun();
    const rows = data.keys.length;
    return { mnemonic: m, unit, values, nulls, nullShare: rows ? nulls / rows : 0, firstValueAt: first, lastValueAt: last, longestNullRun: longest, nullRuns: runs, constant: values > 1 && !varied ? true : undefined, noUnit: unit ? undefined : true };
  });

  return {
    log: { uid: header.uid, name: header.name, indexType: header.indexType, indexCurve: header.indexCurve, start: limits ? startIndexOf(limits, ik) : startIndexOf(header, ik), end: limits ? endIndexOf(limits, ik) : endIndexOf(header, ik), curves: header.curves.length },
    window: { from: req.window?.from, to: req.window?.to },
    rows: data.keys.length,
    truncated: data.truncated,
    duplicateIndexes: data.duplicates,
    step,
    curves,
    emptyCurves,
    headerIssues,
    elapsedMs: Date.now() - t0,
  };
}

// ------------------------------------------------------------------ compare

export interface CompareSide {
  store: StoreRef;
  log: LogIds;
}

export interface CompareRequest extends ReadOptions {
  a: CompareSide;
  b: CompareSide;
  window?: LogWindow;
  /** Curves of A to compare; default every curve present on both sides. */
  mnemonics?: string[];
  /** A's mnemonic → B's, when the town copy renamed curves. */
  mapping?: Record<string, string>;
  /** Relative tolerance for numeric values (default 1e-6, enough for a unit conversion round trip); text is compared exactly. */
  tolerance?: number;
  /** Differences listed per curve (default 10). */
  sampleLimit?: number;
}

export interface CurveDifference {
  mnemonic: string;
  bMnemonic: string;
  unitA?: string;
  unitB?: string;
  /** B's values were converted into A's unit before comparing (the units differ but are convertible). */
  converted?: boolean;
  /** Rows present on both sides. */
  compared: number;
  /** Rows where both have a value and they differ beyond the tolerance (or text differs). */
  differing: number;
  nullOnlyInA: number;
  nullOnlyInB: number;
  sample: Array<{ index: string; a: string; b: string }>;
}

export interface CompareReport {
  window: LogWindow;
  indexType?: string;
  a: { uid: string; name?: string; store: string; rows: number; curves: number };
  b: { uid: string; name?: string; store: string; rows: number; curves: number };
  /** Index kinds differ (a time log against a depth log): rows were not compared. */
  indexMismatch?: string;
  curvesOnlyInA: string[];
  curvesOnlyInB: string[];
  unitDifferences: Array<{ mnemonic: string; a?: string; b?: string }>;
  rowsOnlyInA: { count: number; sample: string[] };
  rowsOnlyInB: { count: number; sample: string[] };
  rowsInBoth: number;
  curves: CurveDifference[];
  /** Same rows, same values (within tolerance) for every compared curve. */
  identical: boolean;
  truncated: boolean;
  elapsedMs: number;
}

function sameValue(a: string, b: string, tolerance: number): boolean {
  if (a === b) return true;
  const na = Number(a);
  const nb = Number(b);
  if (!Number.isFinite(na) || !Number.isFinite(nb)) return false;
  const scale = Math.max(Math.abs(na), Math.abs(nb), 1);
  return Math.abs(na - nb) <= tolerance * scale;
}

/** Two logs side by side: curve sets and units, rows only on one side, values that differ. Reads only. */
export async function compareLogs(req: CompareRequest, deps: QaqcDeps): Promise<CompareReport> {
  const t0 = Date.now();
  const ca = deps.clientFor(req.a.store);
  const cb = deps.clientFor(req.b.store);
  if (!ca.version) await ca.connect();
  if (!cb.version) await cb.connect();
  const [ha, hb] = await Promise.all([headerOf(ca, req.a.log), headerOf(cb, req.b.log)]);
  const mapping = req.mapping ?? {};
  const nameB = (m: string) => mapping[m] ?? m;
  const curvesA = ha.curves.filter((c) => c.mnemonic !== ha.indexCurve).map((c) => c.mnemonic);
  const curvesB = hb.curves.filter((c) => c.mnemonic !== hb.indexCurve).map((c) => c.mnemonic);
  const setB = new Set(curvesB);
  const common = curvesA.filter((m) => setB.has(nameB(m)) && (!req.mnemonics || req.mnemonics.includes(m)));
  const curvesOnlyInA = curvesA.filter((m) => !setB.has(nameB(m)));
  const mappedB = new Set(curvesA.map(nameB));
  const curvesOnlyInB = curvesB.filter((m) => !mappedB.has(m));
  const unitDifferences = common
    .map((m) => ({ mnemonic: m, a: ha.curves.find((c) => c.mnemonic === m)?.unit, b: hb.curves.find((c) => c.mnemonic === nameB(m))?.unit }))
    .filter((u) => (u.a ?? '') !== (u.b ?? ''));
  const base = (rows: number) => ({ window: { from: req.window?.from, to: req.window?.to }, indexType: ha.indexType, a: { uid: ha.uid, name: ha.name, store: ca.url, rows, curves: ha.curves.length }, b: { uid: hb.uid, name: hb.name, store: cb.url, rows: 0, curves: hb.curves.length }, curvesOnlyInA, curvesOnlyInB, unitDifferences });
  if (indexKind(ha.indexType) !== indexKind(hb.indexType)) {
    return { ...base(0), indexMismatch: `${ha.indexType ?? '?'} vs ${hb.indexType ?? '?'}`, rowsOnlyInA: { count: 0, sample: [] }, rowsOnlyInB: { count: 0, sample: [] }, rowsInBoth: 0, curves: [], identical: false, truncated: false, elapsedMs: Date.now() - t0 };
  }
  const [da, db] = await Promise.all([readRows(ca, req.a.log, ha, req.window, common.length ? common : undefined, req), readRows(cb, req.b.log, hb, req.window, common.length ? common.map(nameB) : undefined, req)]);
  const tolerance = req.tolerance ?? 1e-6;
  const sampleLimit = req.sampleLimit ?? 10;
  const onlyA: string[] = [];
  const onlyB: string[] = [];
  let onlyACount = 0;
  let onlyBCount = 0;
  let both = 0;
  const colA = new Map(da.mnemonics.map((m, i) => [m, i + 1]));
  const colB = new Map(db.mnemonics.map((m, i) => [m, i + 1]));
  const diffs: CurveDifference[] = common.map((m) => ({ mnemonic: m, bMnemonic: nameB(m), unitA: ha.curves.find((c) => c.mnemonic === m)?.unit, unitB: hb.curves.find((c) => c.mnemonic === nameB(m))?.unit, compared: 0, differing: 0, nullOnlyInA: 0, nullOnlyInB: 0, sample: [] }));
  // A town curve kept in another unit is compared in the rig's unit, as the sync engine wrote it.
  const convert = new Map<string, (v: number) => number>();
  for (const d of diffs) {
    if (!d.unitA || !d.unitB || d.unitA === d.unitB) continue;
    const f = converter(d.unitB, d.unitA);
    if (f) {
      convert.set(d.mnemonic, f);
      d.converted = true;
    }
  }
  for (const key of da.keys) {
    const ra = da.rows.get(key)!;
    const rb = db.rows.get(key);
    if (!rb) {
      onlyACount++;
      if (onlyA.length < sampleLimit) onlyA.push(ra[0]);
      continue;
    }
    both++;
    for (const d of diffs) {
      const va = ra[colA.get(d.mnemonic) ?? -1] ?? '';
      let vb = rb[colB.get(d.bMnemonic) ?? -1] ?? '';
      const f = convert.get(d.mnemonic);
      if (f && vb !== '' && Number.isFinite(Number(vb))) vb = String(f(Number(vb)));
      d.compared++;
      if (va === '' && vb === '') continue;
      if (va === '') {
        d.nullOnlyInA++;
        continue;
      }
      if (vb === '') {
        d.nullOnlyInB++;
        continue;
      }
      if (!sameValue(va, vb, tolerance)) {
        d.differing++;
        if (d.sample.length < sampleLimit) d.sample.push({ index: ra[0], a: va, b: vb });
      }
    }
  }
  for (const key of db.keys) {
    if (da.rows.has(key)) continue;
    onlyBCount++;
    if (onlyB.length < sampleLimit) onlyB.push(db.rows.get(key)![0]);
  }
  const identical = onlyACount === 0 && onlyBCount === 0 && diffs.every((d) => d.differing === 0 && d.nullOnlyInA === 0 && d.nullOnlyInB === 0) && curvesOnlyInA.length === 0 && curvesOnlyInB.length === 0;
  const out = base(da.keys.length);
  out.b.rows = db.keys.length;
  return { ...out, rowsOnlyInA: { count: onlyACount, sample: onlyA }, rowsOnlyInB: { count: onlyBCount, sample: onlyB }, rowsInBoth: both, curves: diffs, identical, truncated: da.truncated || db.truncated, elapsedMs: Date.now() - t0 };
}

// --------------------------------------------------------------------- trim

export interface TrimRequest extends ReadOptions {
  store: StoreRef;
  log: LogIds;
  /** Rows outside this window are deleted; an open end keeps that side. */
  keep: LogWindow;
  dryRun?: boolean;
}

export interface TrimReport {
  log: LogIds & { name?: string; indexType?: string };
  before: { start?: string; end?: string; rows?: number };
  /** The index range deleted ahead of `keep.from`, with how many rows it held. */
  removeBefore?: { from: string; to: string; rows: number };
  /** The index range deleted behind `keep.to`. */
  removeAfter?: { from: string; to: string; rows: number };
  rowsRemoved: number;
  after?: { start?: string; end?: string };
  dryRun: boolean;
  notes: string[];
}

function rangeDeleteXml(version: WitsmlVersion, ids: LogIds, ik: IndexKind, from: string, to: string, uom: string | undefined): string {
  const children: XmlNode[] = ik === 'time' ? [x('startDateTimeIndex', {}, from), x('endDateTimeIndex', {}, to)] : [x('startIndex', { uom: uom ?? '' }, from), x('endIndex', { uom: uom ?? '' }, to)];
  return serializeXml(rootElement(version, 'log', x('log', { uidWell: ids.uidWell, uidWellbore: ids.uidWellbore, uid: ids.uid }, ...children)));
}

function curveDeleteXml(version: WitsmlVersion, ids: LogIds, curves: Array<{ uid?: string; mnemonic: string }>): string {
  const is141 = version === '1.4.1.1';
  return serializeXml(rootElement(version, 'log', x('log', { uidWell: ids.uidWell, uidWellbore: ids.uidWellbore, uid: ids.uid }, ...curves.map((c) => x('logCurveInfo', is141 ? { uid: c.uid ?? c.mnemonic } : {}, x('mnemonic', {}, c.mnemonic))))));
}

/**
 * Keeps the rows inside `keep` and deletes the rest with the store's own range delete (one
 * DeleteFromStore per side). Rows in the ranges are counted first, so the report says what went.
 */
export async function trimLog(req: TrimRequest, deps: QaqcDeps): Promise<TrimReport> {
  const client = deps.clientFor(req.store);
  if (!client.version) await client.connect();
  const version = client.version as WitsmlVersion;
  const header = await headerOf(client, req.log);
  const [limits] = await client.getLogLimits({ ...req.log, includeCurveInfo: false });
  const ik = indexKind(header.indexType);
  const start = limits ? startIndexOf(limits, ik) : undefined;
  const end = limits ? endIndexOf(limits, ik) : undefined;
  const uom = limits?.startIndex?.uom ?? header.startIndex?.uom;
  const notes: string[] = [];
  const report: TrimReport = { log: { ...req.log, name: header.name, indexType: header.indexType }, before: { start, end, rows: limits?.dataRowCount }, rowsRemoved: 0, dryRun: Boolean(req.dryRun), notes };
  if (!req.keep.from && !req.keep.to) throw new Error('trim needs keep.from and/or keep.to');
  if (start === undefined || end === undefined) {
    notes.push('the log has no rows');
    return report;
  }
  const dir: 1 | -1 = header.direction === 'decreasing' ? -1 : 1;
  const lo = dir === 1 ? start : end;
  const hi = dir === 1 ? end : start;
  const count = async (from: string, to: string) => (await readRows(client, req.log, header, { from, to }, undefined, req)).keys.length;
  if (req.keep.from && compareIndex(ik, req.keep.from, lo) > 0) {
    const to = req.keep.from;
    const rows = await count(lo, to);
    // The range delete is inclusive at both ends; the boundary row is kept by re-sending it after.
    report.removeBefore = { from: lo, to, rows: Math.max(0, rows - 1) };
  }
  if (req.keep.to && compareIndex(ik, req.keep.to, hi) < 0) {
    const from = req.keep.to;
    const rows = await count(from, hi);
    report.removeAfter = { from, to: hi, rows: Math.max(0, rows - 1) };
  }
  report.rowsRemoved = (report.removeBefore?.rows ?? 0) + (report.removeAfter?.rows ?? 0);
  if (req.dryRun || report.rowsRemoved === 0) {
    if (report.rowsRemoved === 0) notes.push('nothing outside the window');
    return report;
  }
  for (const side of [report.removeBefore, report.removeAfter]) {
    if (!side || side.rows === 0) continue;
    const boundary = side === report.removeBefore ? side.to : side.from;
    const kept = await readRows(client, req.log, header, { from: boundary, to: boundary }, undefined, req);
    await client.deleteFromStore('log', rangeDeleteXml(version, req.log, ik, side.from, side.to, uom));
    // Put the boundary row back: the store's range delete took it with the rest.
    const row = kept.keys.length ? kept.rows.get(kept.keys[0]) : undefined;
    if (row) {
      const block: LogDataBlock = { mnemonics: [kept.indexMnemonic, ...kept.mnemonics], units: [header.curves.find((c) => c.mnemonic === kept.indexMnemonic)?.unit ?? '', ...kept.units], rows: [row] };
      await client.updateInStore('log', logDataXml(version, identityOf(req.log, header), [block], header.indexType));
    }
  }
  const [after] = await client.getLogLimits({ ...req.log, includeCurveInfo: false });
  report.after = { start: after ? startIndexOf(after, ik) : undefined, end: after ? endIndexOf(after, ik) : undefined };
  return report;
}

function identityOf(ids: LogIds, header: Log): TargetLogIdentity {
  return { ...ids, nameWell: header.nameWell ?? '', nameWellbore: header.nameWellbore ?? '', name: header.name ?? ids.uid };
}

// ------------------------------------------------------------------- offset

export interface OffsetRequest extends ReadOptions {
  store: StoreRef;
  log: LogIds;
  /** Seconds for time logs, index units for depth logs; negative moves rows earlier / shallower. */
  delta: number;
  /** Only rows in this window move (default the whole log). */
  window?: LogWindow;
  dryRun?: boolean;
}

export interface OffsetReport {
  log: LogIds & { name?: string; indexType?: string };
  delta: number;
  rows: number;
  window: { from?: string; to?: string };
  shifted?: { from?: string; to?: string };
  dryRun: boolean;
  /** The shifted rows could not be written and the originals were put back. */
  restored?: boolean;
  truncated: boolean;
  notes: string[];
}

function shiftIndex(ik: IndexKind, value: string, delta: number): string {
  if (ik === 'time') return new Date(indexKey('time', value) + delta * 1000).toISOString();
  const n = Number(value) + delta;
  return Number.isInteger(n) ? String(n) : String(Number(n.toFixed(6)));
}

/**
 * Moves the index of every row in the window by `delta`: the rows are read into memory, the window
 * is deleted with a range delete, and the rows are written back at their new index. If the write
 * fails the original rows are written back, so the log is never left without them.
 */
export async function offsetLog(req: OffsetRequest, deps: QaqcDeps): Promise<OffsetReport> {
  if (!Number.isFinite(req.delta) || req.delta === 0) throw new Error('offset needs a non-zero delta');
  const client = deps.clientFor(req.store);
  if (!client.version) await client.connect();
  const version = client.version as WitsmlVersion;
  const header = await headerOf(client, req.log);
  const ik = indexKind(header.indexType);
  const [limits] = await client.getLogLimits({ ...req.log, includeCurveInfo: false });
  const uom = limits?.startIndex?.uom ?? header.startIndex?.uom;
  const data = await readRows(client, req.log, header, req.window, undefined, req);
  const notes: string[] = [];
  const report: OffsetReport = { log: { ...req.log, name: header.name, indexType: header.indexType }, delta: req.delta, rows: data.keys.length, window: { from: req.window?.from, to: req.window?.to }, dryRun: Boolean(req.dryRun), truncated: data.truncated, notes };
  if (data.truncated) throw new Error(`the window holds more than ${req.maxRows ?? DEFAULT_MAX_ROWS} rows; offset it in parts`);
  if (!data.keys.length) {
    notes.push('no rows in the window');
    return report;
  }
  const first = data.rows.get(data.keys[0])![0];
  const last = data.rows.get(data.keys[data.keys.length - 1])![0];
  report.shifted = { from: shiftIndex(ik, first, req.delta), to: shiftIndex(ik, last, req.delta) };
  if (req.dryRun) return report;

  const ids = identityOf(req.log, header);
  const indexUnit = header.curves.find((c) => c.mnemonic === data.indexMnemonic)?.unit ?? '';
  const blockOf = (rows: string[][]): LogDataBlock => ({ mnemonics: [data.indexMnemonic, ...data.mnemonics], units: [indexUnit, ...data.units], rows });
  const original = data.keys.map((k) => data.rows.get(k)!);
  const shifted = original.map((r) => [shiftIndex(ik, r[0], req.delta), ...r.slice(1)]);
  const pageSize = req.pageSize ?? DEFAULT_PAGE;
  const dir: 1 | -1 = header.direction === 'decreasing' ? -1 : 1;
  const lo = dir === 1 ? first : last;
  const hi = dir === 1 ? last : first;
  await client.deleteFromStore('log', rangeDeleteXml(version, req.log, ik, lo, hi, uom));
  try {
    for (let i = 0; i < shifted.length; i += pageSize) await client.updateInStore('log', logDataXml(version, ids, [blockOf(shifted.slice(i, i + pageSize))], header.indexType));
  } catch (e) {
    notes.push(`writing the shifted rows failed (${errorMessage(e)}); the original rows were written back`);
    for (let i = 0; i < original.length; i += pageSize) await client.updateInStore('log', logDataXml(version, ids, [blockOf(original.slice(i, i + pageSize))], header.indexType));
    report.restored = true;
    return report;
  }
  return report;
}

// ------------------------------------------------------------------- splice

export interface SpliceSource {
  store: StoreRef;
  log: LogIds;
  /** Curves taken from this source; default all of them. */
  mnemonics?: string[];
}

export interface SpliceRequest extends ReadOptions {
  /** In priority order: where two sources have a value for the same row and curve, the earlier one wins. */
  sources: SpliceSource[];
  target: { store: StoreRef; log: LogIds & { name?: string } };
  window?: LogWindow;
  dryRun?: boolean;
}

export interface SpliceReport {
  target: LogIds & { name?: string };
  /** The target log was created from the first source's header. */
  created: boolean;
  curves: string[];
  /** Curves added to an existing target log. */
  curvesAdded: string[];
  rows: number;
  perSource: Array<{ uid: string; store: string; rows: number; valuesUsed: number }>;
  dryRun: boolean;
  truncated: boolean;
  notes: string[];
}

/**
 * Merges several logs into one: every index row of any source, and for each curve the first source
 * (in request order) that has a value. The target is created from the first source's header when
 * absent (curves from every source, in order of first appearance); an existing target gets the
 * curves it lacks. Rows are written in pages.
 */
export async function spliceLogs(req: SpliceRequest, deps: QaqcDeps): Promise<SpliceReport> {
  if (!req.sources?.length) throw new Error('splice needs at least one source');
  const notes: string[] = [];
  const headers: Array<{ client: WitsmlClient; header: Log; src: SpliceSource }> = [];
  for (const src of req.sources) {
    const client = deps.clientFor(src.store);
    if (!client.version) await client.connect();
    headers.push({ client, header: await headerOf(client, src.log), src });
  }
  const ik = indexKind(headers[0].header.indexType);
  for (const h of headers.slice(1)) if (indexKind(h.header.indexType) !== ik) throw new Error(`source ${h.header.uid} is a ${h.header.indexType} log; the first source is ${headers[0].header.indexType}`);
  const tgt = deps.clientFor(req.target.store);
  if (!tgt.version) await tgt.connect();
  const tgtVersion = tgt.version as WitsmlVersion;
  const indexMnemonic = headers[0].header.indexCurve ?? headers[0].header.curves[0]?.mnemonic ?? '';

  // Read everything in the window from every source.
  const reads: LogRows[] = [];
  for (const h of headers) reads.push(await readRows(h.client, h.src.log, h.header, req.window, h.src.mnemonics, req));
  const truncated = reads.some((r) => r.truncated);
  if (truncated) throw new Error(`a source holds more than ${req.maxRows ?? DEFAULT_MAX_ROWS} rows in the window; splice it in parts`);

  // Curves in order of first appearance; units from the first source that has the curve.
  const curves: string[] = [];
  const units = new Map<string, string>();
  const curveInfo = new Map<string, Log['curves'][number]>();
  for (let s = 0; s < reads.length; s++) {
    reads[s].mnemonics.forEach((m, i) => {
      if (!curves.includes(m)) {
        curves.push(m);
        units.set(m, reads[s].units[i]);
        const info = headers[s].header.curves.find((c) => c.mnemonic === m);
        if (info) curveInfo.set(m, info);
      }
    });
  }
  // Merge rows: union of index keys; first source with a value wins per curve.
  const merged = new Map<number, string[]>();
  const used = reads.map(() => 0);
  const keys = new Set<number>();
  for (const r of reads) for (const k of r.keys) keys.add(k);
  const dir: 1 | -1 = headers[0].header.direction === 'decreasing' ? -1 : 1;
  const ordered = [...keys].sort((a, b) => (a - b) * dir);
  for (const k of ordered) {
    const row = new Array<string>(curves.length + 1).fill('');
    for (let s = 0; s < reads.length; s++) {
      const r = reads[s].rows.get(k);
      if (!r) continue;
      if (!row[0]) row[0] = r[0];
      reads[s].mnemonics.forEach((m, i) => {
        const col = curves.indexOf(m) + 1;
        if (row[col] === '' && r[i + 1] !== '') {
          row[col] = r[i + 1];
          used[s]++;
        }
      });
    }
    merged.set(k, row);
  }
  const report: SpliceReport = {
    target: req.target.log,
    created: false,
    curves: [indexMnemonic, ...curves],
    curvesAdded: [],
    rows: merged.size,
    perSource: reads.map((r, s) => ({ uid: r.log.uid, store: headers[s].client.url, rows: r.keys.length, valuesUsed: used[s] })),
    dryRun: Boolean(req.dryRun),
    truncated,
    notes,
  };

  // The target log: created from the first source's header, or extended with the curves it lacks.
  const [existing] = await tgt.getLogLimits({ ...req.target.log, includeCurveInfo: true });
  const ids: TargetLogIdentity = { uidWell: req.target.log.uidWell, uidWellbore: req.target.log.uidWellbore, uid: req.target.log.uid, nameWell: headers[0].header.nameWell ?? '', nameWellbore: headers[0].header.nameWellbore ?? '', name: req.target.log.name ?? existing?.name ?? headers[0].header.name ?? req.target.log.uid };
  const column = (m: string, i: number): ColumnPlan => {
    const info = curveInfo.get(m);
    return { source: m, target: m, sourceUnit: units.get(m) ?? '', targetUnit: units.get(m) ?? '', description: info?.curveDescription, classWitsml: info?.classWitsml, typeLogData: info?.typeLogData, nullValue: info?.nullValue, isIndex: i === 0, via: 'none' };
  };
  if (!existing) {
    report.created = true;
    if (!req.dryRun) {
      const first = headers[0].header;
      const plan = planChannels({ ...first, curves: [first.curves.find((c) => c.mnemonic === indexMnemonic) ?? { mnemonic: indexMnemonic, unit: '' }, ...curves.map((m) => curveInfo.get(m) ?? { mnemonic: m, unit: units.get(m) })] }, { sourceUid: first.uid, selectAllCurves: true });
      await tgt.addToStore('log', targetLogHeaderXml(tgtVersion, first, plan, ids));
    }
  } else {
    const have = new Set(existing.curves.map((c) => c.mnemonic));
    report.curvesAdded = curves.filter((m) => !have.has(m));
    if (report.curvesAdded.length && !req.dryRun) await tgt.updateInStore('log', addCurvesXml(tgtVersion, report.curvesAdded.map((m) => column(m, curves.indexOf(m) + 1)), ids, existing.curves.length + 1));
    if (existing.indexCurve && existing.indexCurve !== indexMnemonic) notes.push(`the target's index curve is ${existing.indexCurve}; rows are written with it`);
  }
  if (req.dryRun || merged.size === 0) return report;
  const pageSize = req.pageSize ?? DEFAULT_PAGE;
  const indexName = existing?.indexCurve ?? indexMnemonic;
  const indexUnit = headers[0].header.curves.find((c) => c.mnemonic === indexMnemonic)?.unit ?? '';
  const rows = ordered.map((k) => merged.get(k)!);
  for (let i = 0; i < rows.length; i += pageSize) {
    const block: LogDataBlock = { mnemonics: [indexName, ...curves], units: [indexUnit, ...curves.map((m) => units.get(m) ?? '')], rows: rows.slice(i, i + pageSize) };
    await tgt.updateInStore('log', logDataXml(tgtVersion, ids, [block], headers[0].header.indexType));
  }
  return report;
}

// ------------------------------------------------------------- prune curves

export interface PruneCurvesRequest {
  store: StoreRef;
  log: LogIds;
  dryRun?: boolean;
}

export interface PruneCurvesReport {
  log: LogIds & { name?: string };
  /** Curves whose limits are empty: no value anywhere in the log. */
  empty: string[];
  removed: string[];
  dryRun: boolean;
}

/** Deletes the curves that hold no value at all (empty min/max in the log limits), index curve excepted. */
export async function pruneEmptyCurves(req: PruneCurvesRequest, deps: QaqcDeps): Promise<PruneCurvesReport> {
  const client = deps.clientFor(req.store);
  if (!client.version) await client.connect();
  const version = client.version as WitsmlVersion;
  const [limits] = await client.getLogLimits({ ...req.log, includeCurveInfo: true, includeCurveRanges: true });
  if (!limits) throw new Error(`Log ${req.log.uid} not found on ${client.url}`);
  const hasRange = (c: Log['curves'][number]) => Boolean(c.minIndex?.value || c.maxIndex?.value || c.minDateTimeIndex || c.maxDateTimeIndex);
  if (!limits.curves.some(hasRange) && (limits.dataRowCount ?? 1) > 0) throw new Error(`${client.url} reports no per-curve index ranges for ${req.log.uid}, so empty curves cannot be told from full ones; nothing deleted`);
  const empty = limits.curves.filter((c) => c.mnemonic !== limits.indexCurve && !hasRange(c));
  const report: PruneCurvesReport = { log: { ...req.log, name: limits.name }, empty: empty.map((c) => c.mnemonic), removed: [], dryRun: Boolean(req.dryRun) };
  if (req.dryRun || !empty.length) return report;
  await client.deleteFromStore('log', curveDeleteXml(version, req.log, empty));
  report.removed = empty.map((c) => c.mnemonic);
  return report;
}

export const QAQC_OPERATIONS = ['analyse', 'compare', 'trim', 'offset', 'splice', 'prune-curves'] as const;
export type QaqcOperation = (typeof QAQC_OPERATIONS)[number];
