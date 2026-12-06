import { describe, expect, it } from 'vitest';
import { clearance, clearanceSummary, separationFactor, toFrame, wellheadOffset } from './anticollision.js';
import type { SurveyPoint } from './survey.js';

const vertical = (n0: number, e0: number, to = 1000, step = 100): SurveyPoint[] =>
  Array.from({ length: to / step + 1 }, (_, i) => ({ md: i * step, incl: 0, azi: 0, tvd: i * step, ns: n0, ew: e0, vs: 0, dls: 0, computed: true }));

describe('wellheadOffset', () => {
  it('differences projected coordinates and converts lat/long locally', () => {
    expect(wellheadOffset({ northing: 1000, easting: 500 }, { northing: 1010, easting: 480 })).toEqual({ dn: 10, de: -20, method: 'projected' });
    const g = wellheadOffset({ latitude: 26.75, longitude: 94.2 }, { latitude: 26.751, longitude: 94.201 });
    expect(g?.method).toBe('geographic');
    expect(g?.dn).toBeCloseTo(110.7, 0); // 0.001° of latitude ≈ 110.7 m at 26.75° N
    expect(g?.de).toBeCloseTo(99.5, 0); // 0.001° of longitude × cos(26.75°)
    expect(wellheadOffset({ northing: 1 }, { latitude: 1, longitude: 1 })).toBeUndefined();
  });
});

describe('clearance', () => {
  it('finds a constant separation between two parallel verticals', () => {
    const ref = toFrame(vertical(0, 0));
    const off = toFrame(vertical(0, 0), { dn: 30, de: 40 }); // 50 m away
    const s = clearance(ref, off, 50);
    expect(s).toHaveLength(21);
    expect(s.every((x) => Math.abs(x.distance - 50) < 1e-9)).toBe(true);
    expect(s[10]).toMatchObject({ md: 500, offsetMd: 500 });
  });

  it('finds the closest approach of a well building toward an offset', () => {
    // reference drills vertically then steps 1 m north per 10 m below 500 m; offset sits 60 m north
    const ref: SurveyPoint[] = vertical(0, 0, 1000).map((p) => (p.md > 500 ? { ...p, ns: (p.md - 500) / 10 } : p));
    const off = vertical(60, 0, 1000);
    const s = clearance(toFrame(ref), toFrame(off), 10);
    const { closest } = clearanceSummary(s);
    expect(closest?.md).toBe(1000);
    expect(closest?.distance).toBeCloseTo(10, 6);
  });

  it('gives an indicative separation factor from a linear cone', () => {
    const [sample] = clearance(toFrame(vertical(0, 0)), toFrame(vertical(0, 0), { dn: 10, de: 0 }), 1000).slice(-1);
    expect(sample.md).toBe(1000);
    // radii 0.005 × 1000 m on each well = 10 m in all; 10 m apart → SF 1.0
    expect(separationFactor(sample, 0.005)).toBeCloseTo(1, 9);
    const sum = clearanceSummary(clearance(toFrame(vertical(0, 0)), toFrame(vertical(0, 0), { dn: 10, de: 0 }), 100), 0.005);
    expect(sum.minSf?.at.md).toBe(1000);
    expect(separationFactor({ ...sample, md: 0, offsetMd: 0 }, 0.005)).toBe(Infinity);
  });
});
