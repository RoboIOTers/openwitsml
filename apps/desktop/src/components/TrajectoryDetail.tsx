import { useEffect, useMemo, useState } from 'react';
import type { ObjectRef, Trajectory, Well, Wellbore } from '@openwitsml/core';
import { sectionAzimuth, surveyPoints } from '@openwitsml/log-viewer';
import { api } from '../api';
import { AntiCollision } from './AntiCollision';
import { TrajectoryPlot } from './TrajectoryPlot';

interface Props {
  connectionId: string;
  well: Well;
  wellbore: Wellbore;
  objectRef: ObjectRef;
  onError: (e: unknown) => void;
}

function download(filename: string, text: string): void {
  const url = URL.createObjectURL(new Blob([text], { type: 'text/csv' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function TrajectoryDetail({ connectionId, well, wellbore, objectRef, onError }: Props) {
  const [traj, setTraj] = useState<Trajectory | null>(null);
  const [trueScale, setTrueScale] = useState(true);
  const [hover, setHover] = useState<number | null>(null);
  const [mode, setMode] = useState<'plot' | '3d'>('plot');
  // Lengths are computed in metres; US crews read the table and the CSV in feet (DLS per 100 ft).
  const [unit, setUnit] = useState<'m' | 'ft'>('m');

  useEffect(() => {
    setTraj(null);
    setHover(null);
    api
      .trajectory(connectionId, well.uid, wellbore.uid, objectRef.uid)
      .then((t) => {
        setTraj(t);
        setUnit(t.stations.some((s) => /ft/.test(s.md?.uom ?? '')) ? 'ft' : 'm');
      })
      .catch(onError);
  }, [connectionId, well.uid, wellbore.uid, objectRef.uid, onError]);

  const points = useMemo(() => (traj ? surveyPoints(traj) : []), [traj]);
  const vsAzi = useMemo(() => (traj ? sectionAzimuth(traj, points) : 0), [traj, points]);

  if (!traj) return <div className="empty">Loading trajectory…</div>;

  const L = unit === 'ft' ? 1 / 0.3048 : 1;
  const dlsUnit = unit === 'ft' ? '°/100ft' : '°/30m';
  const dlsF = unit === 'ft' ? (100 * 0.3048) / 30 : 1;
  const computed = points.filter((p) => p.computed).length;
  const maxDls = points.reduce((m, p) => Math.max(m, p.dls), 0) * dlsF;
  const maxInc = points.reduce((m, p) => Math.max(m, p.incl), 0);
  const last = points[points.length - 1];
  const hasQc = points.some((p) => p.gTotal !== undefined || p.bTotal !== undefined || p.dip !== undefined);
  const hasStatus = points.some((p) => p.status || p.tool);
  const csv = () =>
    [`MD_${unit},Incl_deg,Azi_deg,TVD_${unit},NS_${unit},EW_${unit},VS_${unit},DLS_${unit === 'ft' ? 'deg100ft' : 'deg30m'},Computed,Status,Tool,Gtotal_ms2,Btotal_nT,Dip_deg`]
      .concat(
        points.map((p) =>
          [p.md * L, p.incl, p.azi, p.tvd * L, p.ns * L, p.ew * L, p.vs * L, p.dls * dlsF]
            .map((v) => v.toFixed(3))
            .concat(p.computed ? 'Y' : 'N', p.status ?? '', p.tool ?? '', p.gTotal?.toFixed(4) ?? '', p.bTotal?.toFixed(0) ?? '', p.dip?.toFixed(2) ?? '')
            .join(','),
        ),
      )
      .join('\n');

  return (
    <div className="log-detail">
      <h2>
        {traj.name ?? traj.uid} <span className="muted small mono">{traj.uid}</span>
      </h2>
      <dl className="compact">
        <dt>Well / wellbore</dt>
        <dd>
          {well.name ?? well.uid} / {wellbore.name ?? wellbore.uid}
        </dd>
        <dt>Stations</dt>
        <dd>
          {points.length}
          {traj.serviceCompany ? ` · ${traj.serviceCompany}` : ''}
          {traj.aziRef ? ` · azimuths ${traj.aziRef}` : ''}
        </dd>
        <dt>Final station</dt>
        <dd className="mono">{last ? `MD ${(last.md * L).toFixed(1)} ${unit} · TVD ${(last.tvd * L).toFixed(1)} ${unit} · VS ${(last.vs * L).toFixed(1)} ${unit}` : '—'}</dd>
        <dt>Max inc / DLS</dt>
        <dd className="mono">
          {maxInc.toFixed(2)}° · {maxDls.toFixed(2)}
          {dlsUnit}
        </dd>
        <dt>Units</dt>
        <dd>
          <label className="check">
            <input type="radio" name="survey-unit" checked={unit === 'm'} onChange={() => setUnit('m')} /> metres
          </label>{' '}
          <label className="check">
            <input type="radio" name="survey-unit" checked={unit === 'ft'} onChange={() => setUnit('ft')} /> feet
          </label>
        </dd>
      </dl>
      {computed > 0 && (
        <div className="muted small">
          {computed} of {points.length} stations had no TVD/N/E from the store; positions computed by minimum curvature from MD, inclination and azimuth.
        </div>
      )}

      <div className="toolbar view-switch">
        <button className={mode === 'plot' ? '' : 'ghost'} onClick={() => setMode('plot')}>
          Plan and section
        </button>
        <button className={mode === '3d' ? '' : 'ghost'} onClick={() => setMode('3d')}>
          3D and anti-collision
        </button>
      </div>
      {mode === '3d' ? (
        <AntiCollision connectionId={connectionId} well={well} wellbore={wellbore} objectRef={objectRef} points={points} onError={onError} />
      ) : (
        <>
      <div className="toolbar">
        <label className="check">
          <input type="checkbox" checked={trueScale} onChange={(e) => setTrueScale(e.target.checked)} /> True scale
        </label>
        <span className="muted small">Hover a station for its values. Vertical section on {vsAzi.toFixed(1)}°.</span>
        <span className="export">
          <button className="small ghost" onClick={() => download(`${(traj.name ?? traj.uid).replace(/[^\w.-]+/g, '_')}_stations.csv`, csv())}>
            CSV
          </button>
        </span>
      </div>
      <TrajectoryPlot points={points} sectionAzimuth={vsAzi} trueScale={trueScale} hover={hover} onHover={setHover} />
        </>
      )}

      <h3>Stations</h3>
      <div className="data-scroll">
        <table className="grid data">
          <thead>
            <tr>
              <th>MD {unit}</th>
              <th>Inc °</th>
              <th>Azi °</th>
              <th>TVD {unit}</th>
              <th>N {unit}</th>
              <th>E {unit}</th>
              <th>VS {unit}</th>
              <th>DLS {dlsUnit}</th>
              <th>Type</th>
              {hasStatus && <th>Status / tool</th>}
              {hasQc && <th title="Total gravity the tool measured (m/s²), total magnetic field (nT) and dip (°): compare with the reference model for the location">G · B · dip</th>}
            </tr>
          </thead>
          <tbody>
            {points.map((p, i) => (
              <tr key={p.uid ?? i} className={`${hover === i ? 'hl' : ''} ${p.status && /reject|invalid|bad/i.test(p.status) ? 'bad' : ''}`} onMouseEnter={() => setHover(i)} onMouseLeave={() => setHover(null)}>
                <td className="mono">{(p.md * L).toFixed(2)}</td>
                <td className="mono">{p.incl.toFixed(2)}</td>
                <td className="mono">{p.azi.toFixed(2)}</td>
                <td className={`mono ${p.computed ? 'computed' : ''}`}>{(p.tvd * L).toFixed(2)}</td>
                <td className={`mono ${p.computed ? 'computed' : ''}`}>{(p.ns * L).toFixed(2)}</td>
                <td className={`mono ${p.computed ? 'computed' : ''}`}>{(p.ew * L).toFixed(2)}</td>
                <td className="mono">{(p.vs * L).toFixed(2)}</td>
                <td className="mono">{(p.dls * dlsF).toFixed(2)}</td>
                <td className="muted">{p.type ?? ''}</td>
                {hasStatus && <td className="muted small">{[p.status, p.tool].filter(Boolean).join(' · ')}</td>}
                {hasQc && (
                  <td className="mono small">
                    {p.gTotal !== undefined ? p.gTotal.toFixed(4) : '—'} · {p.bTotal !== undefined ? p.bTotal.toFixed(0) : '—'} · {p.dip !== undefined ? p.dip.toFixed(2) : '—'}
                  </td>
                )}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
