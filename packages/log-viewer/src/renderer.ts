import { extent, lowerBound, nearestRow, type LogSeries } from './model.js';
import { formatNumber, formatTime, niceRange, niceStep, ticks, timeTicks } from './scale.js';
import { drawLithologyColumn, lithologyAt, type LithologyInterval } from './lithology.js';

export interface TrackCurveSpec {
  mnemonic: string;
  color?: string;
  width?: number;
  /** Fixed scale; auto from visible data when omitted. */
  min?: number;
  max?: number;
  log?: boolean;
}

export interface TrackSpec {
  id: string;
  title?: string;
  /** Pixels. Default 170. */
  width?: number;
  curves: TrackCurveSpec[];
  /** Mud-log lithology column (depth logs only; interval depths in the series' index unit). */
  lithology?: LithologyInterval[];
}

export interface Theme {
  background: string;
  header: string;
  grid: string;
  gridMinor: string;
  border: string;
  text: string;
  textMuted: string;
  crosshair: string;
  font: string;
}

export interface Viewport {
  /** Index value at the top of the plot. */
  from: number;
  /** Index value at the bottom of the plot. */
  to: number;
}

export const DEFAULT_COLORS = ['#1f77b4', '#d62728', '#2ca02c', '#ff7f0e', '#9467bd', '#8c564b', '#e377c2', '#17becf', '#bcbd22', '#7f7f7f'];

export const LIGHT_THEME: Theme = {
  background: '#ffffff',
  header: '#f3f5f8',
  grid: '#d9dee6',
  gridMinor: '#eceff3',
  border: '#b8c0cc',
  text: '#16202c',
  textMuted: '#667085',
  crosshair: '#0b6e99',
  font: '12px system-ui, "Segoe UI", Roboto, sans-serif',
};

export const DARK_THEME: Theme = {
  background: '#161c24',
  header: '#1c2430',
  grid: '#2a3441',
  gridMinor: '#1f2834',
  border: '#3a4656',
  text: '#e6ebf1',
  textMuted: '#8a97a8',
  crosshair: '#4fb3e8',
  font: '12px system-ui, "Segoe UI", Roboto, sans-serif',
};

interface TrackLayout {
  spec: TrackSpec;
  x: number;
  w: number;
}

export interface Layout {
  width: number;
  height: number;
  headerHeight: number;
  plotTop: number;
  plotBottom: number;
  indexTrack: { x: number; w: number };
  tracks: TrackLayout[];
}

export interface CurveScale {
  min: number;
  max: number;
  log: boolean;
}

/** Builds a default layout: one track per curve, in order. */
export function defaultTracks(series: LogSeries, max = 8): TrackSpec[] {
  return series.curves.slice(0, max).map((c, i) => ({ id: c.mnemonic, curves: [{ mnemonic: c.mnemonic, color: DEFAULT_COLORS[i % DEFAULT_COLORS.length] }] }));
}

/**
 * Draws a well-log display onto a canvas: index track on the left, one or more curve tracks to the
 * right, index increasing downward. Pure drawing; interaction lives in interaction.ts.
 */
export class LogTrackRenderer {
  readonly canvas: HTMLCanvasElement;
  theme: Theme;
  indexTrackWidth = 84;
  private series: LogSeries | null = null;
  private tracks: TrackSpec[] = [];
  private viewport: Viewport | null = null;
  private fitExtent: [number, number] | null = null;
  private hoverY: number | null = null;
  private dpr = 1;

  constructor(canvas: HTMLCanvasElement, opts: { theme?: Partial<Theme> } = {}) {
    this.canvas = canvas;
    this.theme = { ...LIGHT_THEME, ...opts.theme };
  }

  setTheme(theme: Partial<Theme>): void {
    this.theme = { ...LIGHT_THEME, ...theme };
  }

  setSeries(series: LogSeries | null, keepViewport = false): void {
    this.series = series;
    if (!keepViewport || !this.viewport) this.fit();
  }

  getSeries(): LogSeries | null {
    return this.series;
  }

  setTracks(tracks: TrackSpec[]): void {
    this.tracks = tracks;
  }

  getTracks(): TrackSpec[] {
    return this.tracks;
  }

  setViewport(v: Viewport): void {
    if (!(v.to > v.from)) return;
    this.viewport = v;
  }

  getViewport(): Viewport | null {
    return this.viewport;
  }

  /** Extra index range fit() must include, e.g. a mud log that extends beyond the curve data. */
  setFitExtent(range: [number, number] | null): void {
    this.fitExtent = range;
  }

  /** Shows the whole series (and the fit extent, if set). */
  fit(): void {
    const s = this.series;
    if (!s || s.length === 0) {
      this.viewport = null;
      return;
    }
    const e = this.fitExtent;
    const from = e ? Math.min(e[0], s.index[0]) : s.index[0];
    const to = e ? Math.max(e[1], s.index[s.length - 1]) : s.index[s.length - 1];
    const pad = (to - from) * 0.02 || 1;
    this.viewport = { from: from - pad, to: to + pad };
  }

  /** Keeps the current span but ends at the latest row (live tail). */
  tail(): void {
    const s = this.series;
    if (!s || s.length === 0 || !this.viewport) return this.fit();
    const span = this.viewport.to - this.viewport.from;
    const end = s.index[s.length - 1];
    const pad = span * 0.02;
    this.viewport = { from: end + pad - span, to: end + pad };
  }

  setHover(y: number | null): void {
    this.hoverY = y;
  }

  /** Resizes the backing store for the CSS size and device pixel ratio. */
  resize(cssWidth: number, cssHeight: number, dpr = window.devicePixelRatio || 1): void {
    this.dpr = dpr;
    this.canvas.width = Math.max(1, Math.round(cssWidth * dpr));
    this.canvas.height = Math.max(1, Math.round(cssHeight * dpr));
    this.canvas.style.width = `${cssWidth}px`;
    this.canvas.style.height = `${cssHeight}px`;
  }

  // ----------------------------------------------------------------- geometry

  layout(): Layout {
    const width = this.canvas.width / this.dpr;
    const height = this.canvas.height / this.dpr;
    const maxCurves = Math.max(1, ...this.tracks.map((t) => (t.lithology ? 1 : t.curves.length)));
    const headerHeight = 8 + maxCurves * 30;
    const plotTop = headerHeight;
    const plotBottom = height - 6;
    let x = this.indexTrackWidth;
    const avail = Math.max(0, width - this.indexTrackWidth);
    const requested = this.tracks.reduce((s, t) => s + (t.width ?? 170), 0);
    const scale = requested > avail && requested > 0 ? avail / requested : 1;
    const tracks: TrackLayout[] = this.tracks.map((spec) => {
      const w = Math.floor((spec.width ?? 170) * scale);
      const tl = { spec, x, w };
      x += w;
      return tl;
    });
    return { width, height, headerHeight, plotTop, plotBottom, indexTrack: { x: 0, w: this.indexTrackWidth }, tracks };
  }

  yAtIndex(idx: number, L = this.layout()): number {
    const v = this.viewport;
    if (!v) return L.plotTop;
    return L.plotTop + ((idx - v.from) / (v.to - v.from)) * (L.plotBottom - L.plotTop);
  }

  indexAtY(y: number, L = this.layout()): number | null {
    const v = this.viewport;
    if (!v) return null;
    return v.from + ((y - L.plotTop) / (L.plotBottom - L.plotTop)) * (v.to - v.from);
  }

  /** Nearest row's values for a given index, for readouts. */
  valuesAt(idx: number): { row: number; index: number; values: Array<{ mnemonic: string; unit: string; value: number }> } | null {
    const s = this.series;
    if (!s || s.length === 0) return null;
    // Outside the data (beyond one average row step) there is no value to read out.
    const step = s.length > 1 ? (s.index[s.length - 1] - s.index[0]) / (s.length - 1) : 0;
    if (idx < s.index[0] - step || idx > s.index[s.length - 1] + step) return null;
    const row = nearestRow(s.index, idx);
    return { row, index: s.index[row], values: s.curves.map((c, i) => ({ mnemonic: c.mnemonic, unit: c.unit, value: s.values[i][row] })) };
  }

  /** Scale actually used for a curve: fixed, else nice bounds of the visible data (else all data). */
  curveScale(spec: TrackCurveSpec, visible: [number, number] | null): CurveScale {
    const s = this.series;
    const ci = s ? s.curves.findIndex((c) => c.mnemonic === spec.mnemonic) : -1;
    let min = spec.min;
    let max = spec.max;
    if ((min === undefined || max === undefined) && s && ci >= 0) {
      const [a, b] = visible ?? [0, s.length];
      const e = extent(s.values[ci], a, b) ?? extent(s.values[ci]);
      if (e) {
        let [lo, hi] = spec.log ? [Math.max(e[0], 1e-9), Math.max(e[1], 1e-9)] : niceRange(e[0], e[1]);
        if (spec.log) {
          lo = 10 ** Math.floor(Math.log10(lo));
          hi = 10 ** Math.ceil(Math.log10(hi));
        }
        min ??= lo;
        max ??= hi;
      }
    }
    min ??= 0;
    max ??= 1;
    if (max <= min) max = min + 1;
    return { min, max, log: Boolean(spec.log) };
  }

  // ------------------------------------------------------------------ drawing

  render(): void {
    const ctx = this.canvas.getContext('2d');
    if (!ctx) return;
    const L = this.layout();
    const t = this.theme;
    ctx.save();
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.fillStyle = t.background;
    ctx.fillRect(0, 0, L.width, L.height);
    ctx.font = t.font;

    const s = this.series;
    const v = this.viewport;
    if (!s || !v || s.length === 0) {
      ctx.fillStyle = t.textMuted;
      ctx.textAlign = 'center';
      ctx.fillText('No data', L.width / 2, L.height / 2);
      ctx.restore();
      return;
    }

    const i0 = Math.max(0, lowerBound(s.index, v.from) - 1);
    const i1 = Math.min(s.length, lowerBound(s.index, v.to) + 1);
    const visible: [number, number] = [i0, i1];

    this.drawIndexTrack(ctx, L, s, v);
    for (const tl of L.tracks) this.drawTrack(ctx, L, tl, s, visible);
    this.drawHover(ctx, L, s);
    ctx.restore();
  }

  private indexTicks(s: LogSeries, v: Viewport): number[] {
    return s.indexKind === 'time' ? timeTicks(v.from, v.to, 8) : ticks(v.from, v.to, 8);
  }

  /** `precise` adds a decimal (depth) / seconds (time) for the hover readout, which sits between ticks. */
  private formatIndex(s: LogSeries, idx: number, v: Viewport, precise = false): string {
    const span = v.to - v.from;
    if (s.indexKind === 'time') return formatTime(idx, precise ? Math.min(span, 3600e3) : span);
    return formatNumber(idx, niceStep(span, 8) / (precise ? 10 : 1));
  }

  private drawIndexTrack(ctx: CanvasRenderingContext2D, L: Layout, s: LogSeries, v: Viewport): void {
    const t = this.theme;
    const { x, w } = L.indexTrack;
    // The tick labels below clip to this column; save/restore keeps that clip off the curve tracks.
    ctx.save();
    ctx.fillStyle = t.header;
    ctx.fillRect(x, 0, w, L.headerHeight);
    ctx.strokeStyle = t.border;
    ctx.lineWidth = 1;
    ctx.strokeRect(x + 0.5, 0.5, w - 1, L.height - 1);
    ctx.fillStyle = t.text;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(s.indexMnemonic, x + w / 2, 16);
    ctx.fillStyle = t.textMuted;
    ctx.fillText(s.indexKind === 'time' ? 'UTC' : s.indexUnit || '', x + w / 2, 34);

    ctx.beginPath();
    ctx.rect(x, L.plotTop, w, L.plotBottom - L.plotTop);
    ctx.clip();
    for (const tick of this.indexTicks(s, v)) {
      const y = Math.round(this.yAtIndex(tick, L)) + 0.5;
      ctx.strokeStyle = t.grid;
      ctx.beginPath();
      ctx.moveTo(x + w - 8, y);
      ctx.lineTo(x + w, y);
      ctx.stroke();
      ctx.fillStyle = t.text;
      ctx.textAlign = 'right';
      ctx.fillText(this.formatIndex(s, tick, v), x + w - 11, y);
    }
    ctx.restore();
  }

  private drawTrack(ctx: CanvasRenderingContext2D, L: Layout, tl: TrackLayout, s: LogSeries, visible: [number, number]): void {
    const t = this.theme;
    const v = this.viewport as Viewport;
    const { x, w, spec } = tl;
    const plotH = L.plotBottom - L.plotTop;

    // header
    ctx.save();
    ctx.fillStyle = t.header;
    ctx.fillRect(x, 0, w, L.headerHeight);
    ctx.strokeStyle = t.border;
    ctx.strokeRect(x + 0.5, 0.5, w - 1, L.height - 1);

    const hover = this.hoverY === null ? null : this.indexAtY(this.hoverY, L);
    const at = hover === null ? null : this.valuesAt(hover);

    if (spec.lithology) {
      const hit = hover === null ? null : lithologyAt(spec.lithology, hover);
      ctx.fillStyle = t.text;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(spec.title ?? 'Lithology', x + w / 2, 16, w - 8);
      ctx.fillStyle = t.textMuted;
      const summary = hit ? hit.interval.components.map((c) => `${c.code ?? c.type} ${Math.round(c.pct)}%`).join(' · ') : '%';
      ctx.fillText(summary, x + w / 2, 34, w - 8);
      ctx.beginPath();
      ctx.rect(x, L.plotTop, w, plotH);
      ctx.clip();
      drawLithologyColumn(ctx, spec.lithology, x + 1, w - 2, (d) => this.yAtIndex(d, L), t.border);
      ctx.restore();
      return;
    }

    spec.curves.forEach((c, i) => {
      const color = c.color ?? DEFAULT_COLORS[i % DEFAULT_COLORS.length];
      const sc = this.curveScale(c, visible);
      const yTop = 8 + i * 30;
      const ci = s.curves.findIndex((cc) => cc.mnemonic === c.mnemonic);
      const unit = ci >= 0 ? s.curves[ci].unit : '';
      ctx.strokeStyle = color;
      ctx.lineWidth = c.width ?? 1.5;
      ctx.beginPath();
      ctx.moveTo(x + 6, yTop + 22);
      ctx.lineTo(x + w - 6, yTop + 22);
      ctx.stroke();
      ctx.fillStyle = t.text;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      const live = at && ci >= 0 ? at.values[ci].value : Number.NaN;
      const label = at && !Number.isNaN(live) ? `${c.mnemonic} = ${formatNumber(live)} ${unit}` : `${c.mnemonic}${unit ? ` (${unit})` : ''}`;
      ctx.fillText(label, x + w / 2, yTop + 8, w - 8);
      ctx.fillStyle = t.textMuted;
      ctx.textAlign = 'left';
      ctx.fillText(formatNumber(sc.min), x + 6, yTop + 22 + 8);
      ctx.textAlign = 'right';
      ctx.fillText(formatNumber(sc.max), x + w - 6, yTop + 22 + 8);
    });

    // grid
    ctx.beginPath();
    ctx.rect(x, L.plotTop, w, plotH);
    ctx.clip();
    ctx.lineWidth = 1;
    for (let g = 1; g < 4; g++) {
      const gx = Math.round(x + (w * g) / 4) + 0.5;
      ctx.strokeStyle = g === 2 ? t.grid : t.gridMinor;
      ctx.beginPath();
      ctx.moveTo(gx, L.plotTop);
      ctx.lineTo(gx, L.plotBottom);
      ctx.stroke();
    }
    for (const tick of this.indexTicks(s, v)) {
      const y = Math.round(this.yAtIndex(tick, L)) + 0.5;
      ctx.strokeStyle = t.grid;
      ctx.beginPath();
      ctx.moveTo(x, y);
      ctx.lineTo(x + w, y);
      ctx.stroke();
    }

    // curves
    spec.curves.forEach((c, i) => {
      const ci = s.curves.findIndex((cc) => cc.mnemonic === c.mnemonic);
      if (ci < 0) return;
      const sc = this.curveScale(c, visible);
      const toX = (val: number) => {
        const f = sc.log ? (Math.log10(Math.max(val, 1e-12)) - Math.log10(sc.min)) / (Math.log10(sc.max) - Math.log10(sc.min)) : (val - sc.min) / (sc.max - sc.min);
        return x + 2 + Math.max(-0.05, Math.min(1.05, f)) * (w - 4);
      };
      ctx.strokeStyle = c.color ?? DEFAULT_COLORS[i % DEFAULT_COLORS.length];
      ctx.lineWidth = c.width ?? 1.5;
      ctx.lineJoin = 'round';
      this.tracePath(ctx, s.index, s.values[ci], visible, toX, L, plotH);
      ctx.stroke();
    });
    ctx.restore();
  }

  /** Polyline through the visible points; breaks on nulls; buckets to one min/max segment per pixel row when dense. */
  private tracePath(ctx: CanvasRenderingContext2D, index: number[], values: number[], [i0, i1]: [number, number], toX: (v: number) => number, L: Layout, plotH: number): void {
    ctx.beginPath();
    const n = i1 - i0;
    if (n <= plotH * 2) {
      let pen = false;
      for (let i = i0; i < i1; i++) {
        const val = values[i];
        if (Number.isNaN(val)) {
          pen = false;
          continue;
        }
        const y = this.yAtIndex(index[i], L);
        const px = toX(val);
        if (pen) ctx.lineTo(px, y);
        else ctx.moveTo(px, y);
        pen = true;
      }
      return;
    }
    // Dense: one bucket per pixel row, draw min→max of each bucket and connect buckets.
    const v = this.viewport as Viewport;
    const perPx = (v.to - v.from) / plotH;
    let pen = false;
    let i = i0;
    while (i < i1) {
      const bucketEnd = index[i] + perPx;
      let min = Number.POSITIVE_INFINITY;
      let max = Number.NEGATIVE_INFINITY;
      let any = false;
      const y = this.yAtIndex(index[i], L);
      while (i < i1 && index[i] < bucketEnd) {
        const val = values[i++];
        if (Number.isNaN(val)) continue;
        any = true;
        if (val < min) min = val;
        if (val > max) max = val;
      }
      if (!any) {
        pen = false;
        continue;
      }
      if (pen) ctx.lineTo(toX(min), y);
      else ctx.moveTo(toX(min), y);
      ctx.lineTo(toX(max), y);
      pen = true;
    }
  }

  private drawHover(ctx: CanvasRenderingContext2D, L: Layout, s: LogSeries): void {
    if (this.hoverY === null || this.hoverY < L.plotTop || this.hoverY > L.plotBottom) return;
    const v = this.viewport as Viewport;
    const idx = this.indexAtY(this.hoverY, L);
    if (idx === null) return;
    const t = this.theme;
    const y = Math.round(this.hoverY) + 0.5;
    ctx.strokeStyle = t.crosshair;
    ctx.lineWidth = 1;
    ctx.setLineDash([4, 3]);
    ctx.beginPath();
    ctx.moveTo(0, y);
    ctx.lineTo(L.width, y);
    ctx.stroke();
    ctx.setLineDash([]);
    const label = this.formatIndex(s, idx, v, true);
    ctx.font = t.font;
    const tw = ctx.measureText(label).width + 10;
    ctx.fillStyle = t.crosshair;
    ctx.fillRect(L.indexTrack.x + 2, y - 9, Math.min(tw, L.indexTrack.w - 4), 18);
    ctx.fillStyle = '#fff';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillText(label, L.indexTrack.x + 7, y, L.indexTrack.w - 10);
  }
}
