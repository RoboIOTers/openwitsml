import { useEffect, useMemo, useState } from 'react';
import type { ObjectRef, Well, WellLocation, Wellbore } from '@openwitsml/core';
import { clearance, clearanceSummary, DEFAULT_COLORS, separationFactor, surveyPoints, toFrame, wellheadOffset, type ClearanceSample, type Link3D, type SurveyPoint, type Well3D, type WellheadLocation } from '@openwitsml/log-viewer';
import { api } from '../api';
import { Trajectory3D } from './Trajectory3D';

interface Props {
  connectionId: string;
  well: Well;
  wellbore: Wellbore;
  objectRef: ObjectRef;
  points: SurveyPoint[];
  onError: (e: unknown) => void;
}

interface Offset {
  key: string;
  label: string;
  points: SurveyPoint[];
  shift?: { dn: number; de: number; method: string };
  note?: string;
  color: string;
}

/** WITSML location → plain metres/degrees for wellheadOffset. */
function plain(loc: WellLocation | null | undefined): WellheadLocation | undefined {
  if (!loc) return undefined;
  const n = (m?: { value: string; uom?: string }) => (m && Number.isFinite(Number(m.value)) ? Number(m.value) * (m.uom === 'ft' ? 0.3048 : m.uom === 'ftUS' || m.uom === 'ft[US]' ? 1200 / 3937 : 1) : undefined);
  const deg = (m?: { value: string }) => (m && Number.isFinite(Number(m.value)) ? Number(m.value) : undefined);
  return { northing: n(loc.northing), easting: n(loc.easting), latitude: deg(loc.latitude), longitude: deg(loc.longitude) };
}

/** Offset wells beside the reference survey: 3D view, closest approach, and an indicative separation factor. */
export function AntiCollision({ connectionId, well, wellbore, objectRef, points, onError }: Props) {
  const [refLoc, setRefLoc] = useState<WellheadLocation | undefined>();
  const [offsets, setOffsets] = useState<Offset[]>([]);
  const [wells, setWells] = useState<Well[]>([]);
  const [pick, setPick] = useState<{ well: string; wellbore: string; traj: string }>({ well: '', wellbore: '', traj: '' });
  const [wbs, setWbs] = useState<Wellbore[]>([]);
  const [trajs, setTrajs] = useState<ObjectRef[]>([]);
  const [cone, setCone] = useState('0'); // metres per 1000 m of MD, per well
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    setOffsets([]);
    api.wellLocation(connectionId, well.uid).then((w) => setRefLoc(plain(w.location))).catch(() => setRefLoc(undefined));
    api.wells(connectionId).then(setWells).catch(onError);
  }, [connectionId, well.uid, objectRef.uid, onError]);

  useEffect(() => {
    setWbs([]);
    setTrajs([]);
    if (pick.well) api.wellbores(connectionId, pick.well).then(setWbs).catch(onError);
  }, [connectionId, pick.well, onError]);

  useEffect(() => {
    setTrajs([]);
    if (pick.well && pick.wellbore) api.objects(connectionId, pick.well, pick.wellbore, 'trajectory').then(setTrajs).catch(onError);
  }, [connectionId, pick.well, pick.wellbore, onError]);

  const add = async () => {
    setBusy(true);
    try {
      const t = await api.trajectory(connectionId, pick.well, pick.wellbore, pick.traj);
      const pts = surveyPoints(t);
      let shift: Offset['shift'];
      let note: string | undefined;
      if (pick.well === well.uid) shift = { dn: 0, de: 0, method: 'same well' };
      else {
        const loc = plain((await api.wellLocation(connectionId, pick.well)).location);
        shift = wellheadOffset(refLoc, loc);
        if (!shift) note = 'No usable surface location on one of the wells: drawn from the same wellhead, distances not meaningful';
      }
      const wName = wells.find((w) => w.uid === pick.well)?.name ?? pick.well;
      setOffsets((o) => [...o.filter((x) => x.key !== `${pick.well}/${pick.wellbore}/${pick.traj}`), { key: `${pick.well}/${pick.wellbore}/${pick.traj}`, label: `${wName} · ${t.name ?? t.uid}`, points: pts, shift, note, color: DEFAULT_COLORS[(o.length + 1) % DEFAULT_COLORS.length] }]);
    } catch (e) {
      onError(e);
    } finally {
      setBusy(false);
    }
  };

  const ref = useMemo(() => toFrame(points), [points]);
  const coneRate = Math.max(0, Number(cone) || 0) / 1000;
  const results = useMemo(
    () =>
      offsets.map((o) => {
        const samples = o.shift ? clearance(ref, toFrame(o.points, o.shift), 10) : [];
        return { o, samples, ...clearanceSummary(samples, coneRate) };
      }),
    [offsets, ref, coneRate],
  );

  const wells3d: Well3D[] = useMemo(
    () => [{ id: 'ref', name: `${well.name ?? well.uid} (reference)`, color: DEFAULT_COLORS[0], points: ref, primary: true }, ...offsets.map((o) => ({ id: o.key, name: o.label, color: o.color, points: toFrame(o.points, o.shift ?? { dn: 0, de: 0 }) }))],
    [ref, offsets, well],
  );
  const links: Link3D[] = useMemo(() => results.filter((r) => r.closest).map((r) => ({ a: r.closest!.at, b: r.closest!.to, color: r.o.color, label: `${r.closest!.distance.toFixed(1)} m` })), [results]);

  return (
    <div className="anticollision">
      <div className="form-grid">
        <label>
          Offset well
          <select value={pick.well} onChange={(e) => setPick({ well: e.target.value, wellbore: '', traj: '' })}>
            <option value="">— pick a well —</option>
            {wells.map((w) => (
              <option key={w.uid} value={w.uid}>
                {w.name ?? w.uid}
              </option>
            ))}
          </select>
        </label>
        <label>
          Wellbore
          <select value={pick.wellbore} onChange={(e) => setPick({ ...pick, wellbore: e.target.value, traj: '' })} disabled={!wbs.length}>
            <option value="">—</option>
            {wbs.map((b) => (
              <option key={b.uid} value={b.uid}>
                {b.name ?? b.uid}
              </option>
            ))}
          </select>
        </label>
        <label>
          Trajectory
          <select value={pick.traj} onChange={(e) => setPick({ ...pick, traj: e.target.value })} disabled={!trajs.length}>
            <option value="">—</option>
            {trajs
              .filter((t) => !(pick.well === well.uid && pick.wellbore === wellbore.uid && t.uid === objectRef.uid))
              .map((t) => (
                <option key={t.uid} value={t.uid}>
                  {t.name ?? t.uid}
                </option>
              ))}
          </select>
        </label>
        <button disabled={busy || !pick.traj} onClick={() => void add()}>
          Add offset
        </button>
        <label title="Uncertainty radius grows by this many metres per 1000 m of MD on each well; 0 shows distances only">
          Error cone (m per 1000 m)
          <input className="mono narrow" value={cone} onChange={(e) => setCone(e.target.value)} />
        </label>
      </div>
      {!refLoc && <div className="muted small">This well has no surface location in the store: offsets from other wells cannot be placed (sidetracks of this well still can).</div>}

      <Trajectory3D wells={wells3d} links={links} />

      {results.length > 0 && (
        <>
          <h3>Closest approach</h3>
          <table className="grid">
            <thead>
              <tr>
                <th>Offset</th>
                <th>Wellhead offset</th>
                <th>Min centre-to-centre</th>
                <th>at reference MD / TVD</th>
                <th>offset MD</th>
                {coneRate > 0 && <th>Lowest SF (indicative)</th>}
                <th></th>
              </tr>
            </thead>
            <tbody>
              {results.map(({ o, closest, minSf }) => (
                <tr key={o.key}>
                  <td>
                    <span className="swatch" style={{ background: o.color }} /> {o.label}
                  </td>
                  <td className="mono small">{o.shift ? `${o.shift.dn.toFixed(1)} m N, ${o.shift.de.toFixed(1)} m E (${o.shift.method})` : '—'}</td>
                  <td className={`mono ${closest && closest.distance < 10 ? 'audit-fail' : ''}`}>{closest ? `${closest.distance.toFixed(1)} m` : '—'}</td>
                  <td className="mono">{closest ? `${closest.md.toFixed(0)} / ${closest.tvd.toFixed(0)} m` : '—'}</td>
                  <td className="mono">{closest ? `${closest.offsetMd.toFixed(0)} m` : '—'}</td>
                  {coneRate > 0 && <td className={`mono ${minSf && minSf.sf < 1.5 ? 'audit-fail' : ''}`}>{minSf ? `${minSf.sf.toFixed(2)} at ${minSf.at.md.toFixed(0)} m` : '—'}</td>}
                  <td>
                    {o.note && <span className="unit-warn small">{o.note}</span>}{' '}
                    <button className="icon" title="Remove" onClick={() => setOffsets(offsets.filter((x) => x.key !== o.key))}>
                      ×
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <Ladder results={results.map((r) => ({ color: r.o.color, label: r.o.label, samples: r.samples }))} coneRate={coneRate} />
          <p className="muted small">
            Indicative screening only: centre-to-centre distances from minimum-curvature positions, every 10 m of reference MD. The separation factor uses a simple linear error cone, not an
            ISCWSA error model, survey tool codes or hole sizes. Use certified anti-collision software for planning and drilling decisions.
          </p>
        </>
      )}
    </div>
  );
}

/** Ladder plot: centre-to-centre distance (or SF) against reference MD. */
function Ladder({ results, coneRate }: { results: Array<{ color: string; label: string; samples: ClearanceSample[] }>; coneRate: number }) {
  const W = 760;
  const H = 240;
  const pad = { l: 56, r: 16, t: 28, b: 36 };
  const all = results.flatMap((r) => r.samples);
  if (!all.length) return null;
  const mdMax = Math.max(...all.map((s) => s.md));
  const yv = (s: ClearanceSample) => (coneRate > 0 ? Math.min(separationFactor(s, coneRate), 10) : s.distance);
  const yMax = Math.max(...all.map(yv), coneRate > 0 ? 2 : 1);
  const X = (md: number) => pad.l + (md / (mdMax || 1)) * (W - pad.l - pad.r);
  const Y = (v: number) => H - pad.b - (v / yMax) * (H - pad.t - pad.b);
  const ticks = Array.from({ length: 5 }, (_, i) => (yMax * i) / 4);
  return (
    <svg viewBox={`0 0 ${W} ${H}`} className="ladder" role="img" aria-label="Separation against reference measured depth">
      {ticks.map((v) => (
        <g key={v}>
          <line x1={pad.l} x2={W - pad.r} y1={Y(v)} y2={Y(v)} className="ladder-grid" />
          <text x={pad.l - 6} y={Y(v) + 4} textAnchor="end" className="ladder-text">
            {coneRate > 0 ? v.toFixed(1) : v.toFixed(0)}
          </text>
        </g>
      ))}
      {coneRate > 0 && <line x1={pad.l} x2={W - pad.r} y1={Y(1)} y2={Y(1)} className="ladder-limit" />}
      {results.map((r) => (
        <polyline key={r.label} fill="none" stroke={r.color} strokeWidth="2" points={r.samples.map((s) => `${X(s.md).toFixed(1)},${Y(yv(s)).toFixed(1)}`).join(' ')} />
      ))}
      <text x={pad.l} y={H - 8} className="ladder-text">
        0
      </text>
      <text x={W - pad.r} y={H - 8} textAnchor="end" className="ladder-text">
        {mdMax.toFixed(0)} m reference MD
      </text>
      <text x={pad.l} y={14} className="ladder-text">
        {coneRate > 0 ? 'Separation factor (indicative, capped at 10; dashed line = 1.0)' : 'Centre-to-centre distance, m'}
      </text>
    </svg>
  );
}
