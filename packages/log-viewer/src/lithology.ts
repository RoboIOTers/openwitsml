import { canConvert, convertValue, quantityOf, type Measure, type MudLog } from '@openwitsml/core';
import type { LogSeries } from './model.js';

export interface LithologyComponent {
  type: string;
  /** Percent of the interval, 0–100. Components of one interval sum to 100 after normalisation. */
  pct: number;
  code?: string;
  color?: string;
  description?: string;
}

/** One geology interval in metres MD, top < bottom. */
export interface LithologyInterval {
  uid?: string;
  top: number;
  bottom: number;
  kind?: string;
  components: LithologyComponent[];
}

export type LithPattern = 'dots' | 'dashes' | 'bricks' | 'blocks' | 'diag' | 'cross' | 'carets' | 'solid';

export interface LithStyle {
  fill: string;
  ink: string;
  pattern: LithPattern;
}

function metres(m: Measure | undefined): number | undefined {
  if (!m) return undefined;
  const v = Number(m.value);
  const uom = m.uom ?? 'm';
  return Number.isFinite(v) && canConvert(uom, 'm') ? convertValue(v, uom, 'm') : undefined;
}

/**
 * Intervals re-expressed in a log's depth unit, so a mud log in metres lines up with curves indexed
 * in feet (and vice versa). Returns the input when the unit is metres or not a length.
 */
export function intervalsInUnit(intervals: LithologyInterval[], unit: string | undefined): LithologyInterval[] {
  if (!unit || unit === 'm' || !canConvert('m', unit) || quantityOf(unit) !== 'length') return intervals;
  const c = (v: number) => convertValue(v, 'm', unit);
  return intervals.map((iv) => ({ ...iv, top: c(iv.top), bottom: c(iv.bottom) }));
}

/**
 * Conventional mud-log colours/patterns, keyed by the 1.4.1.1 `LithologyType` enumeration (and the
 * common free-text names 1.3.1.1 stores use). Unknown types fall back to a neutral grey.
 */
const STYLES: Array<[RegExp, LithStyle]> = [
  [/sand|arenite|grainstone/i, { fill: '#f4dc6b', ink: '#8a6d00', pattern: 'dots' }],
  [/silt/i, { fill: '#e8d9a8', ink: '#7a6a3a', pattern: 'dashes' }],
  [/shale|mudstone|claystone|clay/i, { fill: '#9fb39a', ink: '#3d5238', pattern: 'dashes' }],
  [/dolo/i, { fill: '#c7a6d9', ink: '#5b3a70', pattern: 'diag' }],
  [/lime|chalk|calc|marl/i, { fill: '#8fc3e6', ink: '#1f5d87', pattern: 'bricks' }],
  [/coal|lignite/i, { fill: '#2b2b2b', ink: '#000000', pattern: 'solid' }],
  [/anhydrite|gypsum/i, { fill: '#e6b8c8', ink: '#7d3550', pattern: 'cross' }],
  [/salt|halite|evaporite/i, { fill: '#d9f1f2', ink: '#3a7f86', pattern: 'blocks' }],
  [/conglom|breccia|gravel/i, { fill: '#e9b36a', ink: '#7a4a10', pattern: 'blocks' }],
  [/igneous|basalt|granite|volcan|tuff|metamorph/i, { fill: '#d98c8c', ink: '#6e2323', pattern: 'carets' }],
  [/cement/i, { fill: '#b0b0b0', ink: '#555555', pattern: 'solid' }],
];
const UNKNOWN: LithStyle = { fill: '#cfd4da', ink: '#6b7280', pattern: 'solid' };

export function lithologyStyle(type: string): LithStyle {
  return STYLES.find(([re]) => re.test(type))?.[1] ?? UNKNOWN;
}

/** Normalises a mudLog's geology intervals: metres, sorted by top, percentages summing to 100. */
export function lithologyIntervals(mudLog: MudLog): LithologyInterval[] {
  const out: LithologyInterval[] = [];
  for (const gi of mudLog.intervals) {
    const top = metres(gi.mdTop);
    const bottom = metres(gi.mdBottom);
    if (top === undefined || bottom === undefined || bottom <= top) continue;
    const comps = gi.lithologies.map((l) => ({
      type: l.type ?? l.codeLith ?? 'unknown',
      pct: Number(l.lithPc?.value),
      code: l.codeLith,
      color: l.color,
      description: l.description,
    }));
    const known = comps.filter((c) => Number.isFinite(c.pct) && c.pct > 0);
    const sum = known.reduce((s, c) => s + c.pct, 0);
    // Missing percentages share whatever the stated ones leave (equal split if none stated).
    const missing = comps.length - known.length;
    const rest = Math.max(0, 100 - sum);
    for (const c of comps) if (!(Number.isFinite(c.pct) && c.pct > 0)) c.pct = missing ? rest / missing : 0;
    const total = comps.reduce((s, c) => s + c.pct, 0);
    out.push({
      uid: gi.uid,
      top,
      bottom,
      kind: gi.typeLithology,
      components: comps.filter((c) => c.pct > 0).map((c) => ({ ...c, pct: total > 0 ? (c.pct / total) * 100 : 0 })),
    });
  }
  return out.sort((a, b) => a.top - b.top);
}

/** Interval (and component, by horizontal fraction 0–1) at a depth. */
export function lithologyAt(intervals: LithologyInterval[], depth: number, fraction?: number): { interval: LithologyInterval; component?: LithologyComponent } | null {
  const interval = intervals.find((iv) => depth >= iv.top && depth < iv.bottom);
  if (!interval) return null;
  if (fraction === undefined) return { interval };
  let acc = 0;
  for (const c of interval.components) {
    acc += c.pct / 100;
    if (fraction <= acc) return { interval, component: c };
  }
  return { interval, component: interval.components[interval.components.length - 1] };
}

/** A curve-less depth series spanning the intervals, so a lithology-only display has an index axis. */
export function depthSeriesForIntervals(intervals: LithologyInterval[], indexMnemonic = 'MD', indexUnit = 'm'): LogSeries {
  const index = [...new Set(intervals.flatMap((iv) => [iv.top, iv.bottom]))].sort((a, b) => a - b);
  return { indexKind: 'depth', indexMnemonic, indexUnit, curves: [], index, values: [], length: index.length };
}

// ------------------------------------------------------------------ drawing

const patternCache = new WeakMap<CanvasRenderingContext2D, Map<string, CanvasPattern | null>>();

function makeTile(size: number): HTMLCanvasElement | OffscreenCanvas | null {
  if (typeof OffscreenCanvas !== 'undefined') return new OffscreenCanvas(size, size);
  if (typeof document !== 'undefined') {
    const c = document.createElement('canvas');
    c.width = c.height = size;
    return c;
  }
  return null;
}

function patternFor(ctx: CanvasRenderingContext2D, style: LithStyle): CanvasPattern | string {
  if (style.pattern === 'solid') return style.fill;
  let cache = patternCache.get(ctx);
  if (!cache) patternCache.set(ctx, (cache = new Map()));
  const key = `${style.fill}|${style.ink}|${style.pattern}`;
  if (!cache.has(key)) {
    const size = 12;
    const tile = makeTile(size);
    const t = tile?.getContext('2d') as CanvasRenderingContext2D | null | undefined;
    if (!tile || !t) {
      cache.set(key, null);
    } else {
      t.fillStyle = style.fill;
      t.fillRect(0, 0, size, size);
      t.fillStyle = style.ink;
      t.strokeStyle = style.ink;
      t.lineWidth = 1;
      t.beginPath();
      switch (style.pattern) {
        case 'dots':
          t.fillRect(2, 2, 1.5, 1.5);
          t.fillRect(8, 8, 1.5, 1.5);
          break;
        case 'dashes':
          t.moveTo(1, 3.5);
          t.lineTo(6, 3.5);
          t.moveTo(7, 9.5);
          t.lineTo(12, 9.5);
          break;
        case 'bricks':
          t.moveTo(0, 0.5);
          t.lineTo(12, 0.5);
          t.moveTo(0, 6.5);
          t.lineTo(12, 6.5);
          t.moveTo(0.5, 0);
          t.lineTo(0.5, 6);
          t.moveTo(6.5, 6);
          t.lineTo(6.5, 12);
          break;
        case 'blocks':
          t.rect(2.5, 2.5, 5, 4);
          break;
        case 'diag':
          t.moveTo(0, 12);
          t.lineTo(12, 0);
          break;
        case 'cross':
          t.moveTo(3, 3);
          t.lineTo(9, 9);
          t.moveTo(9, 3);
          t.lineTo(3, 9);
          break;
        case 'carets':
          t.moveTo(2, 9);
          t.lineTo(6, 3);
          t.lineTo(10, 9);
          break;
      }
      t.stroke();
      cache.set(key, ctx.createPattern(tile as CanvasImageSource, 'repeat'));
    }
  }
  return cache.get(key) ?? style.fill;
}

/**
 * Fills a lithology column: each interval is a row, its components laid left→right by percentage.
 * `yAt` maps depth (m) to canvas y; the caller sets any clip.
 */
export function drawLithologyColumn(
  ctx: CanvasRenderingContext2D,
  intervals: LithologyInterval[],
  x: number,
  w: number,
  yAt: (depth: number) => number,
  border: string,
): void {
  ctx.save();
  for (const iv of intervals) {
    const y0 = yAt(iv.top);
    const y1 = yAt(iv.bottom);
    if (y1 - y0 <= 0) continue;
    let cx = x;
    for (const c of iv.components) {
      const cw = (w * c.pct) / 100;
      ctx.fillStyle = patternFor(ctx, lithologyStyle(c.type));
      ctx.fillRect(cx, y0, cw, y1 - y0);
      cx += cw;
    }
    ctx.strokeStyle = border;
    ctx.lineWidth = 1;
    ctx.strokeRect(Math.round(x) + 0.5, Math.round(y0) + 0.5, Math.round(w) - 1, Math.round(y1 - y0));
  }
  ctx.restore();
}
