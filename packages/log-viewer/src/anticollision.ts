import type { SurveyPoint } from './survey.js';

/**
 * Indicative anti-collision: centre-to-centre distance from a reference well path to offset paths,
 * sampled along the reference, and a separation factor from a simple linear uncertainty cone.
 *
 * This is a screening aid. It does not apply an ISCWSA error model, survey-tool codes or
 * casing/hole sizes, so it does not replace a certified anti-collision study.
 */

/** A position in a common frame: metres north and east of the reference wellhead, TVD down. */
export interface Vec3 {
  n: number;
  e: number;
  tvd: number;
}

/** Wellhead position, as the store gives it. Projected coordinates win when both wells have them. */
export interface WellheadLocation {
  /** Metres, in the same projected CRS for both wells. */
  northing?: number;
  easting?: number;
  latitude?: number;
  longitude?: number;
}

/**
 * Where an offset wellhead sits relative to the reference one, in metres. Projected
 * northing/easting are differenced directly; latitude/longitude use a local tangent plane (accurate
 * to well under a metre over the few kilometres between wells on one pad or field). Undefined when
 * the two wells do not share a usable kind of location.
 */
export function wellheadOffset(ref: WellheadLocation | undefined, off: WellheadLocation | undefined): { dn: number; de: number; method: 'projected' | 'geographic' } | undefined {
  if (!ref || !off) return undefined;
  if (isNum(ref.northing) && isNum(ref.easting) && isNum(off.northing) && isNum(off.easting)) {
    return { dn: off.northing - ref.northing, de: off.easting - ref.easting, method: 'projected' };
  }
  if (isNum(ref.latitude) && isNum(ref.longitude) && isNum(off.latitude) && isNum(off.longitude)) {
    // WGS84 meridional and prime-vertical radii at the mean latitude.
    const a = 6378137;
    const e2 = 0.00669437999014;
    const lat = (((ref.latitude + off.latitude) / 2) * Math.PI) / 180;
    const s = 1 - e2 * Math.sin(lat) ** 2;
    const m = (a * (1 - e2)) / s ** 1.5;
    const n = a / Math.sqrt(s);
    return { dn: (((off.latitude - ref.latitude) * Math.PI) / 180) * m, de: (((off.longitude - ref.longitude) * Math.PI) / 180) * n * Math.cos(lat), method: 'geographic' };
  }
  return undefined;
}

function isNum(v: number | undefined): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

/** Survey points in the reference well's frame (offset wells shifted by their wellhead offset). */
export function toFrame(points: SurveyPoint[], offset = { dn: 0, de: 0 }): Array<Vec3 & { md: number }> {
  return points.map((p) => ({ md: p.md, n: p.ns + offset.dn, e: p.ew + offset.de, tvd: p.tvd }));
}

export interface ClearanceSample {
  /** Reference measured depth. */
  md: number;
  tvd: number;
  /** Centre-to-centre distance to the nearest point of the offset path (m). */
  distance: number;
  /** Offset measured depth at that nearest point. */
  offsetMd: number;
  /** The two closest points, for drawing. */
  at: Vec3;
  to: Vec3;
}

/**
 * Nearest distance from the reference path to the offset path, every `stepM` of reference MD
 * (positions interpolated linearly between stations, which is close to the minimum-curvature arc at
 * survey spacing). The offset path is treated as straight segments between its stations.
 */
export function clearance(reference: Array<Vec3 & { md: number }>, offset: Array<Vec3 & { md: number }>, stepM = 10): ClearanceSample[] {
  if (reference.length < 1 || offset.length < 1) return [];
  const out: ClearanceSample[] = [];
  const start = reference[0].md;
  const end = reference[reference.length - 1].md;
  let seg = 0;
  for (let md = start; ; md = Math.min(md + stepM, end)) {
    while (seg < reference.length - 2 && reference[seg + 1].md < md) seg++;
    const p = interpolate(reference[seg], reference[Math.min(seg + 1, reference.length - 1)], md);
    let best = { d: Infinity, md: offset[0].md, q: offset[0] as Vec3 };
    if (offset.length === 1) best = { d: dist(p, offset[0]), md: offset[0].md, q: offset[0] };
    for (let i = 0; i < offset.length - 1; i++) {
      const a = offset[i];
      const b = offset[i + 1];
      const { t, q } = nearestOnSegment(p, a, b);
      const d = dist(p, q);
      if (d < best.d) best = { d, md: a.md + t * (b.md - a.md), q };
    }
    out.push({ md, tvd: p.tvd, distance: best.d, offsetMd: best.md, at: p, to: best.q });
    if (md >= end) break;
  }
  return out;
}

/**
 * Indicative separation factor: centre-to-centre distance over the sum of the two uncertainty radii,
 * each `coneRate` metres per metre of MD (e.g. 0.005 = 5 m per 1000 m). SF < 1 means the cones overlap;
 * common screening thresholds are 1.5 (minor risk) and 1.0 (stop-drilling), per company policy.
 */
export function separationFactor(s: ClearanceSample, coneRate: number): number {
  const r = coneRate * (s.md + s.offsetMd);
  return r > 0 ? s.distance / r : Infinity;
}

/** The closest sample and, with a cone, the lowest separation factor. */
export function clearanceSummary(samples: ClearanceSample[], coneRate = 0): { closest?: ClearanceSample; minSf?: { sf: number; at: ClearanceSample } } {
  if (!samples.length) return {};
  let closest = samples[0];
  let minSf: { sf: number; at: ClearanceSample } | undefined;
  for (const s of samples) {
    if (s.distance < closest.distance) closest = s;
    if (coneRate > 0) {
      const sf = separationFactor(s, coneRate);
      if (!minSf || sf < minSf.sf) minSf = { sf, at: s };
    }
  }
  return { closest, minSf };
}

function interpolate(a: Vec3 & { md: number }, b: Vec3 & { md: number }, md: number): Vec3 {
  const span = b.md - a.md;
  const t = span > 0 ? Math.min(1, Math.max(0, (md - a.md) / span)) : 0;
  return { n: a.n + t * (b.n - a.n), e: a.e + t * (b.e - a.e), tvd: a.tvd + t * (b.tvd - a.tvd) };
}

function nearestOnSegment(p: Vec3, a: Vec3, b: Vec3): { t: number; q: Vec3 } {
  const ab = { n: b.n - a.n, e: b.e - a.e, tvd: b.tvd - a.tvd };
  const len2 = ab.n ** 2 + ab.e ** 2 + ab.tvd ** 2;
  const t = len2 > 0 ? Math.min(1, Math.max(0, ((p.n - a.n) * ab.n + (p.e - a.e) * ab.e + (p.tvd - a.tvd) * ab.tvd) / len2)) : 0;
  return { t, q: { n: a.n + t * ab.n, e: a.e + t * ab.e, tvd: a.tvd + t * ab.tvd } };
}

function dist(p: Vec3, q: Vec3): number {
  return Math.sqrt((p.n - q.n) ** 2 + (p.e - q.e) ** 2 + (p.tvd - q.tvd) ** 2);
}
