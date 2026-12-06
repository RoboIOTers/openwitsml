import { useEffect, useMemo, useState } from 'react';
import type { Log, MudLog, ObjectRef, Well, Wellbore } from '@openwitsml/core';
import { DEFAULT_COLORS, depthSeriesForIntervals, intervalsInUnit, lithologyIntervals, lithologyStyle, seriesFromBlocks, type LogSeries, type TrackSpec } from '@openwitsml/log-viewer';
import { api } from '../api';
import { LogTracks } from './LogTracks';

interface Props {
  connectionId: string;
  well: Well;
  wellbore: Wellbore;
  objectRef: ObjectRef;
  onError: (e: unknown) => void;
}

export function MudLogDetail({ connectionId, well, wellbore, objectRef, onError }: Props) {
  const [mud, setMud] = useState<MudLog | null>(null);
  const [depthLogs, setDepthLogs] = useState<Log[]>([]);
  const [logUid, setLogUid] = useState('');
  const [curves, setCurves] = useState<LogSeries | null>(null);

  useEffect(() => {
    setMud(null);
    setCurves(null);
    setLogUid('');
    api.mudLog(connectionId, well.uid, wellbore.uid, objectRef.uid).then(setMud).catch(onError);
    api
      .logs(connectionId, well.uid, wellbore.uid)
      .then((logs) => setDepthLogs(logs.filter((l) => l.indexType !== 'date time')))
      .catch(() => setDepthLogs([]));
  }, [connectionId, well.uid, wellbore.uid, objectRef.uid, onError]);

  const metreIntervals = useMemo(() => (mud ? lithologyIntervals(mud) : []), [mud]);
  // With curves alongside, intervals are drawn (and the log is queried) in that log's depth unit.
  const depthLog = depthLogs.find((l) => l.uid === logUid);
  const depthUnit = depthLog ? (depthLog.startIndex?.uom ?? depthLog.curves.find((c) => c.mnemonic === depthLog.indexCurve)?.unit) : undefined;
  const intervals = useMemo(() => intervalsInUnit(metreIntervals, depthUnit), [metreIntervals, depthUnit]);
  const shownUnit = intervals === metreIntervals ? 'm' : (depthUnit as string);
  const extent = useMemo<[number, number] | null>(() => (intervals.length ? [intervals[0].top, Math.max(...intervals.map((i) => i.bottom))] : null), [intervals]);

  // Optional curves beside the lithology column, fetched over the mud log's depth range.
  useEffect(() => {
    setCurves(null);
    const log = depthLogs.find((l) => l.uid === logUid);
    if (!log || !extent) return;
    api
      .logData(connectionId, well.uid, wellbore.uid, log.uid, { indexType: log.indexType, start: String(extent[0]), end: String(extent[1]) })
      .then((res) => setCurves(res.log ? seriesFromBlocks(res.log.data, { indexKind: 'depth', nullValue: log.nullValue }) : null))
      .catch(onError);
  }, [logUid, depthLogs, extent, connectionId, well.uid, wellbore.uid, onError]);

  const series = useMemo(() => (curves && curves.length ? curves : depthSeriesForIntervals(intervals, 'MD', shownUnit)), [curves, intervals, shownUnit]);
  const tracks: TrackSpec[] = useMemo(
    () => [
      { id: '__lith', title: 'Lithology', width: 150, curves: [], lithology: intervals },
      ...(curves?.curves ?? []).slice(0, 5).map((c, i) => ({ id: c.mnemonic, curves: [{ mnemonic: c.mnemonic, color: DEFAULT_COLORS[i % DEFAULT_COLORS.length] }] })),
    ],
    [intervals, curves],
  );

  if (!mud) return <div className="empty">Loading mud log…</div>;

  const types = [...new Set(intervals.flatMap((iv) => iv.components.map((c) => c.type)))];

  return (
    <div className="log-detail">
      <h2>
        {mud.name ?? mud.uid} <span className="muted small mono">{mud.uid}</span>
      </h2>
      <dl className="compact">
        <dt>Well / wellbore</dt>
        <dd>
          {well.name ?? well.uid} / {wellbore.name ?? wellbore.uid}
        </dd>
        <dt>Company</dt>
        <dd>{[mud.mudLogCompany, mud.mudLogEngineers].filter(Boolean).join(' · ') || '—'}</dd>
        <dt>Range</dt>
        <dd className="mono">
          {mud.startMd?.value ?? '—'} → {mud.endMd?.value ?? '—'} {mud.endMd?.uom ?? ''} · {intervals.length} intervals
        </dd>
      </dl>

      <div className="toolbar">
        <label>
          Curves from{' '}
          <select value={logUid} onChange={(e) => setLogUid(e.target.value)}>
            <option value="">(lithology only)</option>
            {depthLogs.map((l) => (
              <option key={l.uid} value={l.uid}>
                {l.name ?? l.uid}
              </option>
            ))}
          </select>
        </label>
        <span className="legend">
          {types.map((t) => {
            const st = lithologyStyle(t);
            return (
              <span key={t} className="legend-item">
                <span className="swatch" style={{ background: st.fill, borderColor: st.ink }} />
                {t}
              </span>
            );
          })}
        </span>
      </div>
      {intervals.length ? (
        <>
          <LogTracks series={series} tracks={tracks} follow={false} fitExtent={extent} />
          <div className="muted small">Wheel to zoom, drag to pan, double-click to fit. Hover shows the interval's composition in the column header.</div>
        </>
      ) : (
        <div className="empty">This mud log has no geology intervals with top and bottom depths.</div>
      )}

      {mud.intervals.some((g) => g.mudGas || g.chromatograph || g.show) && (
        <>
          <h3>Gas and shows</h3>
          <div className="data-scroll">
            <table className="grid data">
              <thead>
                <tr>
                  <th>Top</th>
                  <th>Bottom</th>
                  <th>Gas avg</th>
                  <th>Gas peak</th>
                  <th>Background</th>
                  <th>C1</th>
                  <th>C2</th>
                  <th>C3</th>
                  <th>iC4</th>
                  <th>nC4</th>
                  <th>C5+</th>
                  <th>CO₂ · H₂S</th>
                  <th>Show</th>
                </tr>
              </thead>
              <tbody>
                {mud.intervals
                  .filter((g) => g.mudGas || g.chromatograph || g.show)
                  .map((g, i) => {
                    const m = (x?: { value: string; uom?: string }) => (x && x.value !== '' ? `${x.value}${x.uom ? ` ${x.uom}` : ''}` : '—');
                    const c = g.chromatograph;
                    const c5 = [c?.ipentAv, c?.npentAv, c?.epentAv, c?.ihexAv, c?.nhexAv].filter((v) => v && v.value !== '');
                    const c5Sum = c5.length ? `${c5.reduce((s, v) => s + Number(v!.value), 0)} ${c5[0]!.uom ?? ''}` : '—';
                    const show = g.show ? [g.show.showRat, g.show.natFlorLevel && `fluor ${g.show.natFlorLevel}`, g.show.cutSpeed && `cut ${g.show.cutSpeed}`, g.show.showDesc].filter(Boolean).join(', ') : '';
                    return (
                      <tr key={g.uid ?? i}>
                        <td className="mono">{m(g.mdTop)}</td>
                        <td className="mono">{m(g.mdBottom)}</td>
                        <td className="mono">{m(g.mudGas?.gasAv)}</td>
                        <td className="mono">{m(g.mudGas?.gasPeak)}</td>
                        <td className="mono">{m(g.mudGas?.gasBackgnd)}</td>
                        <td className="mono">{m(c?.methAv)}</td>
                        <td className="mono">{m(c?.ethAv)}</td>
                        <td className="mono">{m(c?.propAv)}</td>
                        <td className="mono">{m(c?.ibutAv)}</td>
                        <td className="mono">{m(c?.nbutAv)}</td>
                        <td className="mono">{c5Sum}</td>
                        <td className="mono small">
                          {m(c?.co2Av)} · {m(c?.h2sAv)}
                        </td>
                        <td className="small">{show || '—'}</td>
                      </tr>
                    );
                  })}
              </tbody>
            </table>
          </div>
        </>
      )}

      <h3>Geology intervals</h3>
      <table className="grid">
        <thead>
          <tr>
            <th>Top {shownUnit}</th>
            <th>Bottom {shownUnit}</th>
            <th>Type</th>
            <th>Composition</th>
            <th>Description</th>
          </tr>
        </thead>
        <tbody>
          {intervals.map((iv, i) => (
            <tr key={iv.uid ?? i}>
              <td className="mono">{iv.top.toFixed(1)}</td>
              <td className="mono">{iv.bottom.toFixed(1)}</td>
              <td>{iv.kind ?? ''}</td>
              <td>{iv.components.map((c) => `${c.type} ${Math.round(c.pct)}%`).join(', ')}</td>
              <td className="muted">{iv.components.map((c) => [c.color, c.description].filter(Boolean).join(', ')).filter(Boolean).join(' / ')}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
