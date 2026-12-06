import { describe, expect, it } from 'vitest';
import type { MudLog, Trajectory } from '@openwitsml/core';
import { dogleg, equalAspect, lithologyAt, lithologyIntervals, lithologyStyle, minCurvatureStep, sectionAzimuth, surveyPoints } from './index.js';

const m = (value: number, uom: string) => ({ value: String(value), uom });

function traj(stations: Trajectory['stations'], extra: Partial<Trajectory> = {}): Trajectory {
  return { uid: 'T', uidWell: 'W', uidWellbore: 'B', stations, raw: null, ...extra };
}

describe('minimum curvature', () => {
  it('is exact on a constant build arc', () => {
    // Kick off at 1000 m, build 3°/30 m due east to 60°. Radius R = 30·180/(3π).
    const R = (30 * 180) / (3 * Math.PI);
    const stations = [{ md: m(0, 'm'), incl: m(0, 'dega'), azi: m(90, 'dega') }, { md: m(1000, 'm'), incl: m(0, 'dega'), azi: m(90, 'dega') }];
    for (let inc = 3; inc <= 60; inc += 3) stations.push({ md: m(1000 + inc * 10, 'm'), incl: m(inc, 'dega'), azi: m(90, 'dega') });
    const pts = surveyPoints(traj(stations));
    const last = pts[pts.length - 1];
    const th = (60 * Math.PI) / 180;
    expect(last.tvd).toBeCloseTo(1000 + R * Math.sin(th), 6);
    expect(last.ew).toBeCloseTo(R * (1 - Math.cos(th)), 6);
    expect(last.ns).toBeCloseTo(0, 9);
    expect(last.dls).toBeCloseTo(3, 9);
    expect(last.computed).toBe(true);
    // No aziVertSect: the section follows the bearing to the last station (east).
    expect(sectionAzimuth(traj(stations), pts)).toBeCloseTo(90, 6);
    expect(last.vs).toBeCloseTo(last.ew, 6);
  });

  it('handles straight hold and azimuth wrap-around', () => {
    const s = minCurvatureStep(100, 30, 359, 30, 1);
    expect(s.dl).toBeCloseTo(dogleg(30, -1, 30, 1), 12);
    expect(s.dEw).toBeCloseTo(0, 6);
    expect(s.dNs).toBeCloseTo(100 * Math.sin(Math.PI / 6) * Math.cos(Math.PI / 180), 2);
    expect(minCurvatureStep(50, 10, 45, 10, 45).dTvd).toBeCloseTo(50 * Math.cos(Math.PI / 18), 9);
  });

  it('prefers store positions, converts feet, sorts by MD and projects VS on aziVertSect', () => {
    const pts = surveyPoints(
      traj(
        [
          { md: m(1000, 'ft'), incl: m(10, 'dega'), azi: m(0, 'dega'), tvd: m(990, 'ft'), dispNs: m(100, 'ft'), dispEw: m(0, 'ft') },
          { md: m(0, 'ft'), incl: m(0, 'dega'), azi: m(0, 'dega'), tvd: m(0, 'ft'), dispNs: m(0, 'ft'), dispEw: m(0, 'ft') },
        ],
        { aziVertSect: m(180, 'dega') },
      ),
    );
    expect(pts.map((p) => p.md)).toEqual([0, 304.8]);
    expect(pts[1].tvd).toBeCloseTo(301.752, 6);
    expect(pts[1].computed).toBe(false);
    expect(pts[1].vs).toBeCloseTo(-30.48, 6);
  });
});

describe('equalAspect', () => {
  it('shares metres-per-pixel between axes', () => {
    const [xr, yr] = equalAspect([0, 10], [0, 1000], 200, 400);
    expect((xr[1] - xr[0]) / 200).toBeCloseTo((yr[1] - yr[0]) / 400, 9);
    expect((xr[0] + xr[1]) / 2).toBeCloseTo(5, 9);
  });
});

describe('lithology', () => {
  const mud: MudLog = {
    uid: 'M',
    uidWell: 'W',
    uidWellbore: 'B',
    raw: null,
    intervals: [
      { uid: 'B', mdTop: m(1225, 'm'), mdBottom: m(1250, 'm'), lithologies: [{ type: 'shale', lithPc: m(80, '%') }, { type: 'sandstone' }] },
      { uid: 'A', mdTop: m(1200, 'm'), mdBottom: m(1225, 'm'), lithologies: [{ type: 'sandstone', lithPc: m(35, '%') }, { type: 'shale', lithPc: m(35, '%') }] },
      { uid: 'bad', mdTop: m(5, 'm'), lithologies: [] },
    ],
  };

  it('sorts, drops incomplete intervals and normalises percentages', () => {
    const ivs = lithologyIntervals(mud);
    expect(ivs.map((i) => i.uid)).toEqual(['A', 'B']);
    expect(ivs[0].components.map((c) => c.pct)).toEqual([50, 50]);
    expect(ivs[1].components.map((c) => Math.round(c.pct))).toEqual([80, 20]);
  });

  it('finds the interval and component under a point', () => {
    const ivs = lithologyIntervals(mud);
    expect(lithologyAt(ivs, 1230, 0.9)?.component?.type).toBe('sandstone');
    expect(lithologyAt(ivs, 1230, 0.1)?.component?.type).toBe('shale');
    expect(lithologyAt(ivs, 1300)).toBeNull();
  });

  it('maps lithology names to conventional styles', () => {
    expect(lithologyStyle('sandstone').pattern).toBe('dots');
    expect(lithologyStyle('limestone').pattern).toBe('bricks');
    expect(lithologyStyle('something odd').pattern).toBe('solid');
  });
});
