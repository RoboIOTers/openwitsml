import { LIGHT_THEME, type Theme } from './renderer.js';
import { formatNumber, niceStep, ticks } from './scale.js';
import type { SurveyPoint } from './survey.js';

export interface TrajectoryPlotOptions {
  theme?: Theme;
  /** Path colour. */
  color?: string;
  /** Same metres-per-pixel on both axes of each panel (default true). False stretches each axis to fit. */
  trueScale?: boolean;
}

interface Panel {
  title: string;
  xLabel: string;
  yLabel: string;
  x: number;
  y: number;
  w: number;
  h: number;
  /** Data → pixel. */
  px: (v: number) => number;
  py: (v: number) => number;
  xr: [number, number];
  yr: [number, number];
  /** Accessors for this panel's coordinates. */
  gx: (p: SurveyPoint) => number;
  gy: (p: SurveyPoint) => number;
  /** y grows downward in data (TVD) — affects tick labelling only. */
}

const PAD = { left: 56, right: 16, top: 30, bottom: 40 };
const GAP = 28;
const READOUT_H = 22;

/**
 * Canvas plan view (E vs N) and vertical section (VS vs TVD) side by side, with a shared hover
 * highlight. Framework-agnostic like LogTrackRenderer.
 */
export class TrajectoryPlotRenderer {
  private ctx: CanvasRenderingContext2D;
  private theme: Theme;
  private color: string;
  private trueScale: boolean;
  private points: SurveyPoint[] = [];
  private sectionAzi = 0;
  private width = 600;
  private height = 400;
  private dpr = 1;
  private panels: Panel[] = [];
  private hover: number | null = null;

  constructor(private canvas: HTMLCanvasElement, opts: TrajectoryPlotOptions = {}) {
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('2D canvas context unavailable');
    this.ctx = ctx;
    this.theme = opts.theme ?? LIGHT_THEME;
    this.color = opts.color ?? '#d62728';
    this.trueScale = opts.trueScale ?? true;
  }

  setTheme(theme: Theme): void {
    this.theme = theme;
  }

  setTrueScale(on: boolean): void {
    this.trueScale = on;
    this.layout();
  }

  setPoints(points: SurveyPoint[], sectionAzimuth: number): void {
    this.points = points;
    this.sectionAzi = sectionAzimuth;
    if (this.hover !== null && this.hover >= points.length) this.hover = null;
    this.layout();
  }

  resize(width: number, height: number): void {
    this.dpr = globalThis.devicePixelRatio || 1;
    this.width = width;
    this.height = height;
    this.canvas.width = Math.round(width * this.dpr);
    this.canvas.height = Math.round(height * this.dpr);
    this.canvas.style.width = `${width}px`;
    this.canvas.style.height = `${height}px`;
    this.layout();
  }

  /** Station index nearest to a canvas point (CSS pixels) in either panel, or null if none within 24 px. */
  stationAt(x: number, y: number): number | null {
    const panel = this.panels.find((p) => x >= p.x && x <= p.x + p.w && y >= p.y && y <= p.y + p.h);
    if (!panel) return null;
    let best: number | null = null;
    let bestD = 24 * 24;
    this.points.forEach((pt, i) => {
      const dx = panel.px(panel.gx(pt)) - x;
      const dy = panel.py(panel.gy(pt)) - y;
      const d = dx * dx + dy * dy;
      if (d < bestD) {
        bestD = d;
        best = i;
      }
    });
    return best;
  }

  setHover(i: number | null): void {
    this.hover = i;
  }

  getHover(): number | null {
    return this.hover;
  }

  private layout(): void {
    const pts = this.points;
    const innerH = this.height - PAD.top - PAD.bottom - READOUT_H;
    const half = (this.width - GAP) / 2;
    const boxes = [
      { x: PAD.left, w: half - PAD.left - PAD.right },
      { x: half + GAP + PAD.left, w: half - PAD.left - PAD.right },
    ];
    const vsLabel = `Vertical section @ ${formatNumber(this.sectionAzi, 0.1)}° (m)`;
    const defs = [
      { title: 'Plan view', xLabel: 'East (m)', yLabel: 'North (m)', gx: (p: SurveyPoint) => p.ew, gy: (p: SurveyPoint) => p.ns, down: false },
      { title: 'Vertical section', xLabel: vsLabel, yLabel: 'TVD (m)', gx: (p: SurveyPoint) => p.vs, gy: (p: SurveyPoint) => p.tvd, down: true },
    ];
    this.panels = defs.map((d, k) => {
      const box = boxes[k];
      const xs = pts.map(d.gx);
      const ys = pts.map(d.gy);
      let xr = span(xs);
      let yr = span(ys);
      if (this.trueScale) [xr, yr] = equalAspect(xr, yr, box.w, innerH);
      xr = pad(xr);
      yr = pad(yr);
      const px = (v: number) => box.x + ((v - xr[0]) / (xr[1] - xr[0])) * box.w;
      const py = d.down
        ? (v: number) => PAD.top + ((v - yr[0]) / (yr[1] - yr[0])) * innerH
        : (v: number) => PAD.top + innerH - ((v - yr[0]) / (yr[1] - yr[0])) * innerH;
      return { title: d.title, xLabel: d.xLabel, yLabel: d.yLabel, x: box.x, y: PAD.top, w: box.w, h: innerH, px, py, xr, yr, gx: d.gx, gy: d.gy };
    });
  }

  render(): void {
    const { ctx, theme } = this;
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.fillStyle = theme.background;
    ctx.fillRect(0, 0, this.width, this.height);
    ctx.font = theme.font;
    for (const p of this.panels) this.drawPanel(p);
    this.drawReadout();
  }

  private drawPanel(p: Panel): void {
    const { ctx, theme, points } = this;
    // Frame and grid.
    ctx.save();
    ctx.strokeStyle = theme.border;
    ctx.lineWidth = 1;
    ctx.strokeRect(p.x + 0.5, p.y + 0.5, p.w, p.h);
    ctx.fillStyle = theme.textMuted;
    ctx.textBaseline = 'middle';
    const xt = ticks(p.xr[0], p.xr[1], Math.max(2, Math.floor(p.w / 70)));
    const yt = ticks(p.yr[0], p.yr[1], Math.max(2, Math.floor(p.h / 50)));
    const xStep = niceStep(p.xr[1] - p.xr[0], Math.max(2, Math.floor(p.w / 70)));
    const yStep = niceStep(p.yr[1] - p.yr[0], Math.max(2, Math.floor(p.h / 50)));
    ctx.strokeStyle = theme.grid;
    ctx.textAlign = 'center';
    for (const v of xt) {
      const x = Math.round(p.px(v)) + 0.5;
      ctx.beginPath();
      ctx.moveTo(x, p.y);
      ctx.lineTo(x, p.y + p.h);
      ctx.stroke();
      ctx.fillText(formatNumber(v, xStep), x, p.y + p.h + 12);
    }
    ctx.textAlign = 'right';
    for (const v of yt) {
      const y = Math.round(p.py(v)) + 0.5;
      ctx.beginPath();
      ctx.moveTo(p.x, y);
      ctx.lineTo(p.x + p.w, y);
      ctx.stroke();
      ctx.fillText(formatNumber(v, yStep), p.x - 6, y);
    }
    // Titles and axis labels.
    ctx.fillStyle = theme.text;
    ctx.textAlign = 'left';
    ctx.fillText(p.title, p.x, p.y - 16);
    ctx.fillStyle = theme.textMuted;
    ctx.textAlign = 'center';
    ctx.fillText(p.xLabel, p.x + p.w / 2, p.y + p.h + 28);
    ctx.save();
    ctx.translate(p.x - 44, p.y + p.h / 2);
    ctx.rotate(-Math.PI / 2);
    ctx.fillText(p.yLabel, 0, 0);
    ctx.restore();

    // Path.
    ctx.beginPath();
    ctx.rect(p.x, p.y, p.w, p.h);
    ctx.clip();
    if (points.length) {
      ctx.strokeStyle = this.color;
      ctx.lineWidth = 2;
      ctx.lineJoin = 'round';
      ctx.beginPath();
      points.forEach((pt, i) => {
        const x = p.px(p.gx(pt));
        const y = p.py(p.gy(pt));
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      });
      ctx.stroke();
      ctx.fillStyle = this.color;
      for (const pt of points) {
        ctx.beginPath();
        ctx.arc(p.px(p.gx(pt)), p.py(p.gy(pt)), 2.5, 0, Math.PI * 2);
        ctx.fill();
      }
      // Tie-in and last station markers.
      const first = points[0];
      const last = points[points.length - 1];
      ctx.strokeStyle = theme.text;
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.arc(p.px(p.gx(first)), p.py(p.gy(first)), 5, 0, Math.PI * 2);
      ctx.stroke();
      ctx.fillStyle = theme.text;
      ctx.beginPath();
      ctx.rect(p.px(p.gx(last)) - 4, p.py(p.gy(last)) - 4, 8, 8);
      ctx.fill();
    }
    if (this.hover !== null && points[this.hover]) {
      const pt = points[this.hover];
      const x = p.px(p.gx(pt));
      const y = p.py(p.gy(pt));
      ctx.strokeStyle = theme.crosshair;
      ctx.setLineDash([4, 3]);
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(p.x, y);
      ctx.lineTo(p.x + p.w, y);
      ctx.moveTo(x, p.y);
      ctx.lineTo(x, p.y + p.h);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(x, y, 6, 0, Math.PI * 2);
      ctx.stroke();
    }
    ctx.restore();
  }

  private drawReadout(): void {
    const { ctx, theme } = this;
    const pt = this.hover !== null ? this.points[this.hover] : this.points[this.points.length - 1];
    if (!pt) return;
    const label = this.hover !== null ? 'Station' : 'Last station';
    const f = (v: number, d = 2) => v.toFixed(d);
    const text =
      `${label}: MD ${f(pt.md, 1)} m · Inc ${f(pt.incl)}° · Az ${f(pt.azi)}° · TVD ${f(pt.tvd, 1)} m · ` +
      `N ${f(pt.ns)} m · E ${f(pt.ew)} m · VS ${f(pt.vs)} m · DLS ${f(pt.dls)}°/30m${pt.computed ? ' · (min. curvature)' : ''}`;
    ctx.fillStyle = theme.text;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillText(text, PAD.left, this.height - READOUT_H / 2);
  }
}

function span(vs: number[]): [number, number] {
  if (!vs.length) return [0, 1];
  let lo = Math.min(...vs);
  let hi = Math.max(...vs);
  if (hi - lo < 1e-6) {
    lo -= 1;
    hi += 1;
  }
  return [lo, hi];
}

function pad([lo, hi]: [number, number]): [number, number] {
  const p = (hi - lo) * 0.06;
  return [lo - p, hi + p];
}

/** Widens the tighter axis so both share metres-per-pixel, keeping each centred. */
export function equalAspect(xr: [number, number], yr: [number, number], w: number, h: number): [[number, number], [number, number]] {
  const sx = (xr[1] - xr[0]) / w;
  const sy = (yr[1] - yr[0]) / h;
  const s = Math.max(sx, sy);
  const grow = (r: [number, number], px: number): [number, number] => {
    const c = (r[0] + r[1]) / 2;
    return [c - (s * px) / 2, c + (s * px) / 2];
  };
  return [grow(xr, w), grow(yr, h)];
}
