import { LIGHT_THEME, type Theme } from './renderer.js';
import { niceStep } from './scale.js';
import type { Vec3 } from './anticollision.js';

/**
 * 3D view of well paths on a 2D canvas (no WebGL): an orthographic camera turned by drag (yaw about
 * the vertical, pitch about the horizontal), zoomed by the wheel. North and east are metres from the
 * reference wellhead, TVD grows downward. A box with N/E/TVD labels gives scale; closest-approach
 * lines can be drawn between wells.
 */

export interface Well3D {
  id: string;
  name: string;
  color: string;
  points: Vec3[];
  /** Thicker line: the reference well. */
  primary?: boolean;
}

export interface Link3D {
  a: Vec3;
  b: Vec3;
  color: string;
  label?: string;
}

export class Trajectory3DRenderer {
  private ctx: CanvasRenderingContext2D;
  private theme: Theme;
  private wells: Well3D[] = [];
  private links: Link3D[] = [];
  private width = 700;
  private height = 460;
  private dpr = 1;
  private yaw = (-35 * Math.PI) / 180;
  private pitch = (25 * Math.PI) / 180;
  private zoom = 1;

  constructor(
    private canvas: HTMLCanvasElement,
    opts: { theme?: Theme } = {},
  ) {
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('2D canvas context unavailable');
    this.ctx = ctx;
    this.theme = opts.theme ?? LIGHT_THEME;
  }

  setTheme(t: Theme): void {
    this.theme = t;
  }

  setData(wells: Well3D[], links: Link3D[] = []): void {
    this.wells = wells;
    this.links = links;
  }

  resize(width: number, height: number): void {
    this.dpr = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1;
    this.width = width;
    this.height = height;
    this.canvas.width = Math.round(width * this.dpr);
    this.canvas.height = Math.round(height * this.dpr);
    this.canvas.style.width = `${width}px`;
    this.canvas.style.height = `${height}px`;
  }

  /** Drag: dx turns about the vertical, dy tilts (clamped so TVD never flips upward). */
  rotate(dxPx: number, dyPx: number): void {
    this.yaw += dxPx * 0.008;
    this.pitch = Math.min(Math.PI / 2, Math.max(-0.05, this.pitch + dyPx * 0.008));
  }

  zoomBy(factor: number): void {
    this.zoom = Math.min(50, Math.max(0.2, this.zoom * factor));
  }

  /** Back to the default view; `plan` looks straight down, `section` looks along north. */
  view(kind: 'default' | 'plan' | 'section' = 'default'): void {
    this.zoom = 1;
    if (kind === 'plan') ((this.yaw = 0), (this.pitch = Math.PI / 2));
    else if (kind === 'section') ((this.yaw = 0), (this.pitch = 0));
    else ((this.yaw = (-35 * Math.PI) / 180), (this.pitch = (25 * Math.PI) / 180));
  }

  render(): void {
    const { ctx, theme: t, width: W, height: H } = this;
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.fillStyle = t.background;
    ctx.fillRect(0, 0, W, H);
    ctx.font = t.font;
    const all = [...this.wells.flatMap((w) => w.points), { n: 0, e: 0, tvd: 0 }];
    if (this.wells.every((w) => w.points.length === 0)) {
      ctx.fillStyle = t.textMuted;
      ctx.fillText('No stations to draw', 16, 24);
      return;
    }
    const lo = { n: Math.min(...all.map((p) => p.n)), e: Math.min(...all.map((p) => p.e)), tvd: Math.min(0, ...all.map((p) => p.tvd)) };
    const hi = { n: Math.max(...all.map((p) => p.n)), e: Math.max(...all.map((p) => p.e)), tvd: Math.max(...all.map((p) => p.tvd)) };
    // A cube-ish box: horizontal extent padded so a near-vertical well still has room around it.
    const span = Math.max(hi.n - lo.n, hi.e - lo.e, (hi.tvd - lo.tvd) * 0.35, 50);
    const mid = { n: (lo.n + hi.n) / 2, e: (lo.e + hi.e) / 2 };
    const box = { n0: mid.n - span / 2, n1: mid.n + span / 2, e0: mid.e - span / 2, e1: mid.e + span / 2, t0: lo.tvd, t1: hi.tvd };
    const centre = { n: mid.n, e: mid.e, tvd: (box.t0 + box.t1) / 2 };

    const cy = Math.cos(this.yaw);
    const sy = Math.sin(this.yaw);
    const cp = Math.cos(this.pitch);
    const sp = Math.sin(this.pitch);
    const rot = (p: Vec3) => {
      // world: x = east, y = north, z = up (−TVD)
      const x = p.e - centre.e;
      const y = p.n - centre.n;
      const z = -(p.tvd - centre.tvd);
      const x1 = x * cy - y * sy;
      const y1 = x * sy + y * cy; // depth into the screen before tilt
      return { x: x1, y: z * cp - y1 * sp, depth: y1 * cp + z * sp };
    };
    const corners: Vec3[] = [];
    for (const n of [box.n0, box.n1]) for (const e of [box.e0, box.e1]) for (const tv of [box.t0, box.t1]) corners.push({ n, e, tvd: tv });
    const rc = corners.map(rot);
    const fitX = Math.max(...rc.map((p) => Math.abs(p.x))) || 1;
    const fitY = Math.max(...rc.map((p) => Math.abs(p.y))) || 1;
    const scale = Math.min((W - 80) / (2 * fitX), (H - 60) / (2 * fitY)) * this.zoom;
    const proj = (p: Vec3) => {
      const r = rot(p);
      return { x: W / 2 + r.x * scale, y: H / 2 - r.y * scale, depth: r.depth };
    };

    // Box edges.
    ctx.strokeStyle = t.grid;
    ctx.lineWidth = 1;
    const edge = (a: Vec3, b: Vec3) => {
      const pa = proj(a);
      const pb = proj(b);
      ctx.beginPath();
      ctx.moveTo(pa.x, pa.y);
      ctx.lineTo(pb.x, pb.y);
      ctx.stroke();
    };
    for (let i = 0; i < 8; i++)
      for (let j = i + 1; j < 8; j++) {
        const a = corners[i];
        const b = corners[j];
        const same = Number(a.n === b.n) + Number(a.e === b.e) + Number(a.tvd === b.tvd);
        if (same === 2) edge(a, b);
      }

    // TVD ticks down the near-left vertical edge.
    const tickEdge = corners.filter((c) => c.tvd === box.t0).map((c) => ({ c, p: proj(c) })).sort((a, b) => a.p.x - b.p.x)[0].c;
    const step = niceStep(box.t1 - box.t0, 6);
    ctx.fillStyle = t.textMuted;
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    for (let v = Math.ceil(box.t0 / step) * step; v <= box.t1 + 1e-9; v += step) {
      const p = proj({ ...tickEdge, tvd: v });
      ctx.fillText(`${Math.round(v)}`, p.x - 6, p.y);
    }
    const tl = proj({ ...tickEdge, tvd: box.t1 });
    ctx.textAlign = 'right';
    ctx.fillText('TVD m', tl.x - 6, tl.y + 16);

    // North and east arrows on the surface plane.
    const arrow = (to: Vec3, label: string) => {
      const a = proj({ n: centre.n, e: centre.e, tvd: box.t0 });
      const b = proj(to);
      ctx.strokeStyle = t.textMuted;
      ctx.lineWidth = 1.25;
      ctx.beginPath();
      ctx.moveTo(a.x, a.y);
      ctx.lineTo(b.x, b.y);
      ctx.stroke();
      ctx.fillStyle = t.text;
      ctx.textAlign = 'center';
      ctx.fillText(label, b.x + (b.x - a.x) * 0.12, b.y + (b.y - a.y) * 0.12);
    };
    arrow({ n: box.n1, e: centre.e, tvd: box.t0 }, 'N');
    arrow({ n: centre.n, e: box.e1, tvd: box.t0 }, 'E');
    const scaleLabel = `box ${Math.round(span)} m across`;
    ctx.textAlign = 'left';
    ctx.fillStyle = t.textMuted;
    ctx.fillText(scaleLabel, 12, H - 12);

    // Well paths, the primary drawn last (on top). End labels are nudged down so they never overlap.
    const order = [...this.wells].sort((a, b) => Number(Boolean(a.primary)) - Number(Boolean(b.primary)));
    const placed: Array<{ x: number; y: number; w: number }> = [];
    const labelAt = (x: number, y: number, text: string) => {
      const w = ctx.measureText(text).width;
      let yy = y;
      for (let guard = 0; guard < 20 && placed.some((p) => Math.abs(p.y - yy) < 14 && x < p.x + p.w + 6 && p.x < x + w + 6); guard++) yy += 14;
      placed.push({ x, y: yy, w });
      ctx.fillText(text, x, yy);
    };
    for (const w of order) {
      if (!w.points.length) continue;
      ctx.strokeStyle = w.color;
      ctx.lineWidth = w.primary ? 3 : 2;
      ctx.beginPath();
      w.points.forEach((p, i) => {
        const q = proj(p);
        if (i) ctx.lineTo(q.x, q.y);
        else ctx.moveTo(q.x, q.y);
      });
      ctx.stroke();
      const head = proj(w.points[0]);
      ctx.fillStyle = w.color;
      ctx.beginPath();
      ctx.arc(head.x, head.y, 3.5, 0, Math.PI * 2);
      ctx.fill();
      const end = proj(w.points[w.points.length - 1]);
      ctx.fillStyle = w.primary ? t.text : w.color;
      ctx.textAlign = 'left';
      labelAt(end.x + 6, end.y, w.name);
    }

    // Closest-approach lines.
    for (const l of this.links) {
      const a = proj(l.a);
      const b = proj(l.b);
      ctx.strokeStyle = l.color;
      ctx.setLineDash([4, 3]);
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(a.x, a.y);
      ctx.lineTo(b.x, b.y);
      ctx.stroke();
      ctx.setLineDash([]);
      if (l.label) {
        ctx.fillStyle = l.color;
        ctx.textAlign = 'left';
        ctx.fillText(l.label, (a.x + b.x) / 2 + 6, (a.y + b.y) / 2);
      }
    }
  }
}
