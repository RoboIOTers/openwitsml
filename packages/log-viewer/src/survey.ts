import type { Measure, Trajectory } from '@openwitsml/core';

/** One survey station in plot units: lengths in metres, angles in degrees, DLS in deg/30 m. */
export interface SurveyPoint {
  md: number;
  incl: number;
  azi: number;
  tvd: number;
  ns: number;
  ew: number;
  vs: number;
  dls: number;
  /** True where N/E/TVD came from the minimum-curvature calculation rather than the store. */
  computed: boolean;
  uid?: string;
  type?: string;
  time?: string;
  /** Survey QC as the store holds it: station status, tool, measured total gravity (m/s2), total magnetic field (nT), dip (deg). */
  status?: string;
  tool?: string;
  gTotal?: number;
  bTotal?: number;
  dip?: number;
}

const GRAV_TO_MS2: Record<string, number> = { 'm/s2': 1, 'ft/s2': 0.3048, gn: 9.80665, mgn: 0.00980665, Gal: 0.01, mGal: 0.00001 };
const MAG_TO_NT: Record<string, number> = { nT: 1, uT: 1000, mT: 1e6, T: 1e9, gamma: 1 };

const LENGTH_TO_M: Record<string, number> = { m: 1, ft: 0.3048, 'ft[US]': 1200 / 3937, usft: 1200 / 3937, km: 1000, cm: 0.01, mm: 0.001, in: 0.0254 };
const ANGLE_TO_DEG: Record<string, number> = { dega: 1, deg: 1, rad: 180 / Math.PI, gon: 0.9, mrad: 0.18 / Math.PI };
const DEG = Math.PI / 180;

function num(m: Measure | undefined, table: Record<string, number>, fallbackUom: string): number | undefined {
  if (!m || m.value === '') return undefined;
  const v = Number(m.value);
  if (!Number.isFinite(v)) return undefined;
  const f = table[m.uom ?? fallbackUom];
  return f === undefined ? undefined : v * f;
}

const len = (m?: Measure) => num(m, LENGTH_TO_M, 'm');
const ang = (m?: Measure) => num(m, ANGLE_TO_DEG, 'dega');

/** Dogleg (radians) between two inclination/azimuth pairs given in degrees. */
export function dogleg(i1: number, a1: number, i2: number, a2: number): number {
  const c = Math.cos((i2 - i1) * DEG) - Math.sin(i1 * DEG) * Math.sin(i2 * DEG) * (1 - Math.cos((a2 - a1) * DEG));
  return Math.acos(Math.min(1, Math.max(-1, c)));
}

/**
 * Minimum-curvature step from one station to the next.
 * Returns the TVD, north and east increments for a course length `dmd`.
 */
export function minCurvatureStep(dmd: number, i1: number, a1: number, i2: number, a2: number): { dTvd: number; dNs: number; dEw: number; dl: number } {
  const dl = dogleg(i1, a1, i2, a2);
  const rf = dl < 1e-9 ? 1 : (2 / dl) * Math.tan(dl / 2);
  const h = (dmd / 2) * rf;
  const [s1, s2, c1, c2] = [Math.sin(i1 * DEG), Math.sin(i2 * DEG), Math.cos(i1 * DEG), Math.cos(i2 * DEG)];
  return {
    dTvd: h * (c1 + c2),
    dNs: h * (s1 * Math.cos(a1 * DEG) + s2 * Math.cos(a2 * DEG)),
    dEw: h * (s1 * Math.sin(a1 * DEG) + s2 * Math.sin(a2 * DEG)),
    dl,
  };
}

/**
 * Normalises a trajectory's stations for plotting. Stations are sorted by MD; store-supplied
 * TVD/N/E are used where present, otherwise positions are integrated by minimum curvature from the
 * previous station (the first station is the tie-in: missing values default to 0 / vertical).
 * Vertical section is recomputed on the trajectory's aziVertSect so all points share one plane.
 */
export function surveyPoints(traj: Trajectory): SurveyPoint[] {
  const ns0 = len(traj.dispNsVertSectOrig) ?? 0;
  const ew0 = len(traj.dispEwVertSectOrig) ?? 0;
  const raw = traj.stations
    .map((s) => ({ s, md: len(s.md), incl: ang(s.incl), azi: ang(s.azi) }))
    .filter((r): r is typeof r & { md: number } => r.md !== undefined)
    .sort((a, b) => a.md - b.md);

  const out: SurveyPoint[] = [];
  for (const r of raw) {
    const incl = r.incl ?? 0;
    const azi = r.azi ?? 0;
    const prev = out[out.length - 1];
    let tvd = len(r.s.tvd);
    let ns = len(r.s.dispNs);
    let ew = len(r.s.dispEw);
    let dls = 0;
    let computed = false;
    if (prev) {
      const step = minCurvatureStep(r.md - prev.md, prev.incl, prev.azi, incl, azi);
      const dmd = r.md - prev.md;
      dls = dmd > 0 ? (step.dl / DEG) * (30 / dmd) : 0;
      if (tvd === undefined || ns === undefined || ew === undefined) computed = true;
      tvd ??= prev.tvd + step.dTvd;
      ns ??= prev.ns + step.dNs;
      ew ??= prev.ew + step.dEw;
    } else {
      if (tvd === undefined || ns === undefined || ew === undefined) computed = true;
      tvd ??= r.md;
      ns ??= 0;
      ew ??= 0;
    }
    out.push({
      md: r.md,
      incl,
      azi,
      tvd,
      ns,
      ew,
      vs: 0,
      dls,
      computed,
      uid: r.s.uid,
      type: r.s.typeTrajStation,
      time: r.s.dTimStn,
      status: r.s.statusTrajStation,
      tool: r.s.typeSurveyTool,
      gTotal: num(r.s.valid?.gravTotalFieldCalc, GRAV_TO_MS2, 'm/s2'),
      bTotal: num(r.s.valid?.magTotalFieldCalc, MAG_TO_NT, 'nT'),
      dip: ang(r.s.valid?.dipAngleCalc),
    });
  }
  const vsAzi = sectionAzimuth(traj, out);
  for (const p of out) p.vs = (p.ns - ns0) * Math.cos(vsAzi * DEG) + (p.ew - ew0) * Math.sin(vsAzi * DEG);
  return out;
}

/** Vertical-section azimuth (degrees) the plot uses: the trajectory's own, else the bearing to the last station. */
export function sectionAzimuth(traj: Trajectory, points: SurveyPoint[]): number {
  const own = ang(traj.aziVertSect);
  if (own !== undefined) return own;
  const last = points[points.length - 1];
  if (!last || (last.ns === 0 && last.ew === 0)) return 0;
  return ((Math.atan2(last.ew, last.ns) / DEG) + 360) % 360;
}
