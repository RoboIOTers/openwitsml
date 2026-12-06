/**
 * Data-quality checks on the rows a pass moves: a stuck sensor, a dead channel or a duplicated index
 * is worth knowing about in town long before anyone opens the log. Pure functions over the mapped
 * rows of one pass; the runner keeps a little state between batches so a frozen run that spans
 * batches still counts.
 */

export interface CurveQuality {
  mnemonic: string;
  rows: number;
  /** Empty cells (nulls after mapping). */
  nulls: number;
  /** Longest run of the same non-null value in a row. */
  frozenRun: number;
  /** Steps more than 20x the typical step between samples (and bigger than a rounding jitter). */
  spikes: number;
}

export interface QualityReport {
  rows: number;
  /** Index values that appeared more than once (within the pass, or repeating the previous batch's last index). */
  duplicateIndices: number;
  curves: CurveQuality[];
  /** Curves that are null on more than half their rows (20 rows or more). */
  mostlyNull: string[];
  /** Curves frozen for at least `frozenRows` samples. */
  frozen: string[];
  /** Curves with at least one spike. */
  spiky: string[];
  /** Human-readable issues, one per flagged curve; empty when the data looks fine. */
  issues: string[];
}

/** What a runner keeps between batches so runs and duplicates carry over. */
export interface QualityState {
  lastIndex?: string;
  /** Per curve: last non-null value and how long it has stayed the same. */
  last: Map<string, { value: string; run: number }>;
}

export interface QualityOptions {
  /** Samples of one unchanged value that count as frozen. Default 60 (a minute at 1 Hz). */
  frozenRows?: number;
  /** Null share above which a curve is "mostly null". Default 0.5. */
  nullShare?: number;
  /** Rows a curve must have before null share is judged. Default 20. */
  minRows?: number;
}

export function newQualityState(): QualityState {
  return { last: new Map() };
}

/** Flags and issue lines for a set of curve figures (shared by one batch and a whole pass). */
function summarize(curves: CurveQuality[], duplicateIndices: number, rows: number, opts: QualityOptions): QualityReport {
  const frozenRows = opts.frozenRows ?? 60;
  const nullShare = opts.nullShare ?? 0.5;
  const minRows = opts.minRows ?? 20;
  const mostlyNull = curves.filter((q) => q.rows >= minRows && q.nulls / q.rows > nullShare).map((q) => q.mnemonic);
  const frozen = curves.filter((q) => q.frozenRun >= frozenRows && q.rows - q.nulls > 0).map((q) => q.mnemonic);
  const spiky = curves.filter((q) => q.spikes > 0).map((q) => q.mnemonic);
  const issues: string[] = [];
  for (const q of curves) {
    const parts: string[] = [];
    if (mostlyNull.includes(q.mnemonic)) parts.push(`${Math.round((100 * q.nulls) / q.rows)}% null`);
    if (frozen.includes(q.mnemonic)) parts.push(`frozen for ${q.frozenRun} samples`);
    if (spiky.includes(q.mnemonic)) parts.push(`${q.spikes} spike(s)`);
    if (parts.length) issues.push(`${q.mnemonic}: ${parts.join(', ')}`);
  }
  if (duplicateIndices) issues.push(`${duplicateIndices} duplicate index value(s)`);
  return { rows, duplicateIndices, curves, mostlyNull, frozen, spiky, issues };
}

/** Folds a batch report into a pass report: rows and nulls add up, the longest frozen run wins, spikes add up. */
export function foldQuality(acc: QualityReport | undefined, r: QualityReport, opts: QualityOptions = {}): QualityReport {
  if (!acc) return r;
  const byName = new Map(acc.curves.map((c) => [c.mnemonic, { ...c }]));
  for (const c of r.curves) {
    const a = byName.get(c.mnemonic);
    if (!a) byName.set(c.mnemonic, { ...c });
    else {
      a.rows += c.rows;
      a.nulls += c.nulls;
      a.frozenRun = Math.max(a.frozenRun, c.frozenRun);
      a.spikes += c.spikes;
    }
  }
  return summarize([...byName.values()], acc.duplicateIndices + r.duplicateIndices, acc.rows + r.rows, opts);
}

/** What a job keeps on its status: the figures a town screen shows, without the per-curve table. */
export function qualitySummary(r: QualityReport): { rows: number; issues: string[]; mostlyNull: string[]; frozen: string[]; spiky: string[]; duplicateIndices: number } {
  return { rows: r.rows, issues: r.issues, mostlyNull: r.mostlyNull, frozen: r.frozen, spiky: r.spiky, duplicateIndices: r.duplicateIndices };
}

/** Assesses the rows of one batch (index column first) and folds them into `state`. */
export function assessRows(mnemonics: string[], rows: string[][], indexCol: number, state: QualityState, opts: QualityOptions = {}): QualityReport {
  const curves: CurveQuality[] = [];
  let duplicateIndices = 0;
  const seen = new Set<string>();
  if (state.lastIndex !== undefined) seen.add(state.lastIndex);
  for (const r of rows) {
    const ix = r[indexCol];
    if (seen.has(ix)) duplicateIndices++;
    seen.add(ix);
  }
  if (rows.length) state.lastIndex = rows[rows.length - 1][indexCol];

  for (let c = 0; c < mnemonics.length; c++) {
    if (c === indexCol) continue;
    const m = mnemonics[c];
    let nulls = 0;
    let longest = 0;
    let spikes = 0;
    const prev = state.last.get(m);
    let value = prev?.value;
    let run = prev?.run ?? 0;
    // A run carried over from earlier batches counts only while it is still unbroken at the end of
    // this one (the sensor is stuck now); a run that ended in this batch counts just its samples here.
    let carriedUnbroken = prev !== undefined;
    let runHere = 0;
    const deltas: number[] = [];
    let lastNum: number | undefined = value !== undefined ? Number(value) : undefined;
    const steps: Array<{ i: number; d: number }> = [];
    for (let i = 0; i < rows.length; i++) {
      const v = rows[i][c];
      if (v === undefined || v === '') {
        nulls++;
        continue;
      }
      if (v === value) {
        run++;
        runHere++;
      } else {
        value = v;
        run = 1;
        runHere = 1;
        carriedUnbroken = false;
      }
      if (runHere > longest) longest = runHere;
      const n = Number(v);
      if (Number.isFinite(n)) {
        if (lastNum !== undefined && Number.isFinite(lastNum)) {
          const d = Math.abs(n - lastNum);
          deltas.push(d);
          steps.push({ i, d });
        }
        lastNum = n;
      }
    }
    if (value !== undefined) state.last.set(m, { value, run });
    // Spikes: a step far beyond the typical step. The median step guards against noisy channels; a
    // channel that only ever steps by 0 (constant) has no spikes by definition.
    if (deltas.length >= 10) {
      const sorted = [...deltas].sort((a, b) => a - b);
      const median = sorted[Math.floor(sorted.length / 2)];
      const scale = Math.max(median, 1e-9);
      if (median > 0) for (const s of steps) if (s.d > 20 * scale) spikes++;
    }
    curves.push({ mnemonic: m, rows: rows.length, nulls, frozenRun: carriedUnbroken && runHere > 0 ? run : longest, spikes });
  }

  return summarize(curves, duplicateIndices, rows.length, opts);
}
