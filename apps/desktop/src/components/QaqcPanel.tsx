import { useEffect, useState } from 'react';
import type { AnalyseReport, CompareReport, OffsetReport, PruneCurvesReport, SpliceReport, StoreRef, TrimReport } from '@openwitsml/sync-engine';
import type { Log, Well, Wellbore } from '@openwitsml/core';
import { api, type ConnectionProfile } from '../api';

interface LogIds {
  uidWell: string;
  uidWellbore: string;
  uid: string;
}

interface Props {
  connectionId: string;
  log: LogIds;
  indexType?: string;
  /** The town copy a sync job keeps of this log, when there is one: compared with one click. */
  town?: { jobName: string; store: StoreRef; log: LogIds; mapping: Record<string, string> };
  /** The current user may change the store (editor or above). */
  canWrite: boolean;
  onError: (e: unknown) => void;
  onChanged?: () => void;
}

const pct = (v: number) => `${Math.round(v * 100)}%`;

/**
 * The QA/QC catalogue for one log: analyse its coverage, compare it with its town copy, trim it to a
 * window, move its index, and drop empty curves. Every change is previewed as a dry run first and
 * applied with a second click; the daemon audits the real runs.
 */
export function QaqcPanel({ connectionId, log, indexType, town, canWrite, onError, onChanged }: Props) {
  const store: StoreRef = { connectionId };
  const isTime = indexType === 'date time';
  const [busy, setBusy] = useState<string | null>(null);
  const [analysis, setAnalysis] = useState<AnalyseReport | null>(null);
  const [comparison, setComparison] = useState<CompareReport | null>(null);
  const [prune, setPrune] = useState<PruneCurvesReport | null>(null);
  const [trim, setTrim] = useState<TrimReport | null>(null);
  const [offset, setOffset] = useState<OffsetReport | null>(null);
  const [keepFrom, setKeepFrom] = useState('');
  const [keepTo, setKeepTo] = useState('');
  const [delta, setDelta] = useState('');
  const [offsetFrom, setOffsetFrom] = useState('');
  const [offsetTo, setOffsetTo] = useState('');
  const [open, setOpen] = useState<'trim' | 'offset' | 'compare' | 'splice' | null>(null);

  // Pickers: any log on any store to compare with; logs of this wellbore to splice.
  const [connections, setConnections] = useState<ConnectionProfile[]>([]);
  const [pick, setPick] = useState({ connectionId, uidWell: log.uidWell, uidWellbore: log.uidWellbore, uid: '' });
  const [pickWells, setPickWells] = useState<Well[]>([]);
  const [pickWellbores, setPickWellbores] = useState<Wellbore[]>([]);
  const [pickLogs, setPickLogs] = useState<Log[]>([]);
  const [windowFrom, setWindowFrom] = useState('');
  const [windowTo, setWindowTo] = useState('');
  const [siblings, setSiblings] = useState<Log[]>([]);
  const [spliceUids, setSpliceUids] = useState<string[]>([]);
  const [spliceUid, setSpliceUid] = useState('');
  const [spliceName, setSpliceName] = useState('');
  const [splice, setSplice] = useState<SpliceReport | null>(null);
  useEffect(() => {
    if (open !== 'compare' && open !== 'splice') return;
    api.listConnections().then(setConnections).catch(onError);
    api.logs(connectionId, log.uidWell, log.uidWellbore).then((l) => setSiblings(l.filter((x) => x.uid !== log.uid))).catch(onError);
  }, [open, connectionId, log.uidWell, log.uidWellbore, log.uid, onError]);
  useEffect(() => {
    if (open !== 'compare') return;
    api.wells(pick.connectionId).then(setPickWells).catch(onError);
  }, [open, pick.connectionId, onError]);
  useEffect(() => {
    if (open !== 'compare' || !pick.uidWell) return;
    api.wellbores(pick.connectionId, pick.uidWell).then(setPickWellbores).catch(onError);
  }, [open, pick.connectionId, pick.uidWell, onError]);
  useEffect(() => {
    if (open !== 'compare' || !pick.uidWell || !pick.uidWellbore) return;
    api.logs(pick.connectionId, pick.uidWell, pick.uidWellbore).then(setPickLogs).catch(onError);
  }, [open, pick.connectionId, pick.uidWell, pick.uidWellbore, onError]);
  const pickWindow = { from: windowFrom || undefined, to: windowTo || undefined };

  const run = async <T,>(what: string, fn: () => Promise<T>, done: (r: T) => void) => {
    setBusy(what);
    try {
      done(await fn());
    } catch (e) {
      onError(e);
    } finally {
      setBusy(null);
    }
  };

  const keep = { from: keepFrom || undefined, to: keepTo || undefined };
  const offsetWindow = { from: offsetFrom || undefined, to: offsetTo || undefined };
  const placeholder = isTime ? '2026-10-31T08:00:00Z' : '1200';

  return (
    <div className="qaqc">
      <h3>QA/QC</h3>
      <div className="toolbar">
        <button className="small" disabled={busy !== null} onClick={() => void run('analyse', () => api.qaqc<AnalyseReport>('analyse', { store, log, nullRun: 60 }), setAnalysis)}>
          {busy === 'analyse' ? 'Analysing…' : 'Analyse'}
        </button>
        {town && (
          <button className="small" disabled={busy !== null} title={`Rig log against its town copy kept by ${town.jobName}`} onClick={() => void run('compare', () => api.qaqc<CompareReport>('compare', { a: { store, log }, b: { store: town.store, log: town.log }, mapping: town.mapping }), setComparison)}>
            {busy === 'compare' ? 'Comparing…' : 'Compare with town copy'}
          </button>
        )}
        <button className="small ghost" onClick={() => setOpen(open === 'compare' ? null : 'compare')}>
          Compare with…
        </button>
        {canWrite && (
          <>
            <button className="small ghost" onClick={() => setOpen(open === 'splice' ? null : 'splice')}>
              Splice…
            </button>
            <button className="small" disabled={busy !== null} onClick={() => void run('prune', () => api.qaqc<PruneCurvesReport>('prune-curves', { store, log, dryRun: true }), setPrune)}>
              {busy === 'prune' ? 'Checking…' : 'Empty curves…'}
            </button>
            <button className="small ghost" onClick={() => setOpen(open === 'trim' ? null : 'trim')}>
              Trim…
            </button>
            <button className="small ghost" onClick={() => setOpen(open === 'offset' ? null : 'offset')}>
              Offset…
            </button>
          </>
        )}
      </div>

      {open === 'compare' && (
        <div className="form inline qaqc-form">
          <label>
            Store
            <select value={pick.connectionId} onChange={(e) => setPick({ connectionId: e.target.value, uidWell: '', uidWellbore: '', uid: '' })}>
              {connections.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
          </label>
          <label>
            Well
            <select value={pick.uidWell} onChange={(e) => setPick({ ...pick, uidWell: e.target.value, uidWellbore: '', uid: '' })}>
              <option value="">…</option>
              {pickWells.map((w) => (
                <option key={w.uid} value={w.uid}>
                  {w.name ?? w.uid}
                </option>
              ))}
            </select>
          </label>
          <label>
            Wellbore
            <select value={pick.uidWellbore} onChange={(e) => setPick({ ...pick, uidWellbore: e.target.value, uid: '' })}>
              <option value="">…</option>
              {pickWellbores.map((w) => (
                <option key={w.uid} value={w.uid}>
                  {w.name ?? w.uid}
                </option>
              ))}
            </select>
          </label>
          <label>
            Log
            <select value={pick.uid} onChange={(e) => setPick({ ...pick, uid: e.target.value })}>
              <option value="">…</option>
              {pickLogs.map((l) => (
                <option key={l.uid} value={l.uid}>
                  {l.name ?? l.uid}
                </option>
              ))}
            </select>
          </label>
          <label>
            From
            <input className="mono" value={windowFrom} onChange={(e) => setWindowFrom(e.target.value)} placeholder="start" />
          </label>
          <label>
            To
            <input className="mono" value={windowTo} onChange={(e) => setWindowTo(e.target.value)} placeholder="end" />
          </label>
          <button
            className="small"
            disabled={busy !== null || !pick.uid}
            onClick={() => void run('compare', () => api.qaqc<CompareReport>('compare', { a: { store, log }, b: { store: { connectionId: pick.connectionId }, log: { uidWell: pick.uidWell, uidWellbore: pick.uidWellbore, uid: pick.uid } }, window: pickWindow }), setComparison)}
          >
            {busy === 'compare' ? 'Comparing…' : 'Compare'}
          </button>
        </div>
      )}

      {open === 'splice' && canWrite && (
        <div className="form inline qaqc-form">
          <span className="small">
            Merge this log with other logs of the wellbore into a new log; where two have a value, this log wins, then the others in the order ticked.
          </span>
          <div className="check-list">
            {siblings.length === 0 && <span className="muted small">No other logs in this wellbore.</span>}
            {siblings.map((l) => (
              <label key={l.uid} className="check">
                <input type="checkbox" checked={spliceUids.includes(l.uid)} onChange={(e) => setSpliceUids(e.target.checked ? [...spliceUids, l.uid] : spliceUids.filter((u) => u !== l.uid))} /> {l.name ?? l.uid}
                <span className="muted small"> {l.indexType}</span>
              </label>
            ))}
          </div>
          <label>
            New log uid
            <input className="mono" value={spliceUid} onChange={(e) => setSpliceUid(e.target.value)} placeholder="SPLICED-1" />
          </label>
          <label>
            Name
            <input value={spliceName} onChange={(e) => setSpliceName(e.target.value)} placeholder="Spliced run" />
          </label>
          <label>
            From
            <input className="mono" value={windowFrom} onChange={(e) => setWindowFrom(e.target.value)} placeholder="start" />
          </label>
          <label>
            To
            <input className="mono" value={windowTo} onChange={(e) => setWindowTo(e.target.value)} placeholder="end" />
          </label>
          <button
            className="small"
            disabled={busy !== null || !spliceUids.length || !spliceUid}
            onClick={() =>
              void run('splice', () => api.qaqc<SpliceReport>('splice', { sources: [{ store, log }, ...spliceUids.map((uid) => ({ store, log: { ...log, uid } }))], target: { store, log: { uidWell: log.uidWell, uidWellbore: log.uidWellbore, uid: spliceUid, name: spliceName || undefined } }, window: pickWindow, dryRun: true }), setSplice)
            }
          >
            Preview
          </button>
          {splice?.dryRun && splice.rows > 0 && (
            <button
              className="small danger"
              disabled={busy !== null}
              onClick={() =>
                void run(
                  'splice',
                  () => api.qaqc<SpliceReport>('splice', { sources: [{ store, log }, ...spliceUids.map((uid) => ({ store, log: { ...log, uid } }))], target: { store, log: { uidWell: log.uidWell, uidWellbore: log.uidWellbore, uid: spliceUid, name: spliceName || undefined } }, window: pickWindow }),
                  (r) => (setSplice(r), onChanged?.()),
                )
              }
            >
              Write {splice.rows.toLocaleString()} rows into {spliceUid}
            </button>
          )}
          {splice && (
            <span className="small">
              {splice.dryRun ? 'Would write' : 'Wrote'} {splice.rows.toLocaleString()} row(s), curves {splice.curves.join(', ')}{splice.created ? ' (new log)' : splice.curvesAdded.length ? ` (adding ${splice.curvesAdded.join(', ')})` : ''}; {splice.perSource.map((p) => `${p.uid}: ${p.valuesUsed.toLocaleString()} values`).join(', ')}
              {splice.notes.length ? ` (${splice.notes.join('; ')})` : ''}
            </span>
          )}
        </div>
      )}

      {analysis && (
        <div className="qaqc-report">
          <div className="small">
            <b>{analysis.rows.toLocaleString()} rows</b> {analysis.window.from || analysis.window.to ? `in ${analysis.window.from ?? 'start'}..${analysis.window.to ?? 'end'}` : 'in the whole log'}
            {analysis.truncated ? ' (capped; narrow the window)' : ''}
            {analysis.step ? ` · typical step ${analysis.step.typical}${isTime ? ' s' : ''}, largest gap ${analysis.step.largestGap.size}${isTime ? ' s' : ''} at ${analysis.step.largestGap.from}` : ''}
            {analysis.duplicateIndexes ? ` · ${analysis.duplicateIndexes} repeated index value(s)` : ''}
            {` · ${analysis.elapsedMs} ms`}
          </div>
          {analysis.headerIssues.length > 0 && <div className="warn small">Header: {analysis.headerIssues.join('; ')}</div>}
          {analysis.emptyCurves.length > 0 && <div className="warn small">No value anywhere: {analysis.emptyCurves.join(', ')}</div>}
          <table className="grid small">
            <thead>
              <tr>
                <th>Curve</th>
                <th>Values</th>
                <th>Null</th>
                <th>Longest null run</th>
                <th>Null runs</th>
                <th>Notes</th>
              </tr>
            </thead>
            <tbody>
              {analysis.curves.map((c) => (
                <tr key={c.mnemonic} className={c.nullShare > 0.5 || c.constant ? 'warn' : ''}>
                  <td className="mono">{c.mnemonic}</td>
                  <td>{c.values.toLocaleString()}</td>
                  <td>{pct(c.nullShare)}</td>
                  <td>{c.longestNullRun.rows ? `${c.longestNullRun.rows} rows from ${c.longestNullRun.from}` : ''}</td>
                  <td>{c.nullRuns.length ? c.nullRuns.map((r) => `${r.rows} @ ${r.from}`).join('; ') : ''}</td>
                  <td>{[c.constant ? 'constant' : '', c.noUnit ? 'no unit' : ''].filter(Boolean).join(', ')}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {comparison && (
        <div className="qaqc-report">
          <div className="small">
            {comparison.indexMismatch ? (
              <span className="warn">Index kinds differ ({comparison.indexMismatch}); rows not compared.</span>
            ) : comparison.identical ? (
              <span className="ok">Identical: {comparison.rowsInBoth.toLocaleString()} rows, same values on every compared curve.</span>
            ) : (
              <>
                <b>{comparison.rowsInBoth.toLocaleString()} rows on both</b> · {comparison.rowsOnlyInA.count.toLocaleString()} only on the rig{comparison.rowsOnlyInA.sample.length ? ` (e.g. ${comparison.rowsOnlyInA.sample.slice(0, 3).join(', ')})` : ''} ·{' '}
                {comparison.rowsOnlyInB.count.toLocaleString()} only in town{comparison.rowsOnlyInB.sample.length ? ` (e.g. ${comparison.rowsOnlyInB.sample.slice(0, 3).join(', ')})` : ''}
              </>
            )}
            {comparison.truncated ? ' (capped; narrow the window)' : ''} · {comparison.elapsedMs} ms
            <span className="muted"> · {comparison.a.uid} vs {comparison.b.name ?? comparison.b.uid}</span>
          </div>
          {comparison.curvesOnlyInA.length > 0 && <div className="small">Only on the rig: {comparison.curvesOnlyInA.join(', ')}</div>}
          {comparison.curvesOnlyInB.length > 0 && <div className="small">Only in town: {comparison.curvesOnlyInB.join(', ')}</div>}
          {comparison.unitDifferences.length > 0 && <div className="small">Units differ: {comparison.unitDifferences.map((u) => `${u.mnemonic} ${u.a ?? '?'} vs ${u.b ?? '?'}`).join(', ')}</div>}
          {comparison.curves.some((c) => c.differing || c.nullOnlyInA || c.nullOnlyInB) && (
            <table className="grid small">
              <thead>
                <tr>
                  <th>Curve</th>
                  <th>In town as</th>
                  <th>Compared</th>
                  <th>Differ</th>
                  <th>Null only rig</th>
                  <th>Null only town</th>
                  <th>Examples</th>
                </tr>
              </thead>
              <tbody>
                {comparison.curves
                  .filter((c) => c.differing || c.nullOnlyInA || c.nullOnlyInB)
                  .map((c) => (
                    <tr key={c.mnemonic}>
                      <td className="mono">{c.mnemonic}</td>
                      <td className="mono">
                        {c.bMnemonic}
                        {c.converted ? <span className="muted"> ({c.unitB} → {c.unitA})</span> : ''}
                      </td>
                      <td>{c.compared.toLocaleString()}</td>
                      <td>{c.differing.toLocaleString()}</td>
                      <td>{c.nullOnlyInA.toLocaleString()}</td>
                      <td>{c.nullOnlyInB.toLocaleString()}</td>
                      <td>{c.sample.map((s) => `${s.index}: ${s.a} vs ${s.b}`).join('; ')}</td>
                    </tr>
                  ))}
              </tbody>
            </table>
          )}
        </div>
      )}

      {prune && (
        <div className="qaqc-report small">
          {prune.removed.length ? (
            <span className="ok">Removed {prune.removed.join(', ')}.</span>
          ) : prune.empty.length ? (
            <>
              Curves with no value anywhere: <b>{prune.empty.join(', ')}</b>.{' '}
              <button className="small danger" disabled={busy !== null} onClick={() => void run('prune', () => api.qaqc<PruneCurvesReport>('prune-curves', { store, log }), (r) => (setPrune(r), onChanged?.()))}>
                Delete them
              </button>
            </>
          ) : (
            'Every curve holds at least one value.'
          )}
        </div>
      )}

      {open === 'trim' && canWrite && (
        <div className="form inline qaqc-form">
          <label>
            Keep from
            <input className="mono" value={keepFrom} onChange={(e) => setKeepFrom(e.target.value)} placeholder={placeholder} />
          </label>
          <label>
            Keep to
            <input className="mono" value={keepTo} onChange={(e) => setKeepTo(e.target.value)} placeholder={placeholder} />
          </label>
          <button className="small" disabled={busy !== null || (!keepFrom && !keepTo)} onClick={() => void run('trim', () => api.qaqc<TrimReport>('trim', { store, log, keep, dryRun: true }), setTrim)}>
            Preview
          </button>
          {trim?.dryRun && trim.rowsRemoved > 0 && (
            <button className="small danger" disabled={busy !== null} onClick={() => void run('trim', () => api.qaqc<TrimReport>('trim', { store, log, keep }), (r) => (setTrim(r), onChanged?.()))}>
              Delete {trim.rowsRemoved.toLocaleString()} rows outside
            </button>
          )}
          {trim && (
            <span className="small">
              {trim.dryRun ? 'Would remove' : 'Removed'} {trim.rowsRemoved.toLocaleString()} row(s)
              {trim.removeBefore ? `; ${trim.removeBefore.rows.toLocaleString()} before ${trim.removeBefore.to}` : ''}
              {trim.removeAfter ? `; ${trim.removeAfter.rows.toLocaleString()} after ${trim.removeAfter.from}` : ''}
              {trim.after ? `; now ${trim.after.start}..${trim.after.end}` : ''}
              {trim.notes.length ? ` (${trim.notes.join('; ')})` : ''}
            </span>
          )}
        </div>
      )}

      {open === 'offset' && canWrite && (
        <div className="form inline qaqc-form">
          <label>
            Move by {isTime ? '(seconds)' : '(index units)'}
            <input className="mono narrow" value={delta} onChange={(e) => setDelta(e.target.value)} placeholder={isTime ? '-3600' : '2.5'} />
          </label>
          <label>
            From
            <input className="mono" value={offsetFrom} onChange={(e) => setOffsetFrom(e.target.value)} placeholder="start" />
          </label>
          <label>
            To
            <input className="mono" value={offsetTo} onChange={(e) => setOffsetTo(e.target.value)} placeholder="end" />
          </label>
          <button className="small" disabled={busy !== null || !Number(delta)} onClick={() => void run('offset', () => api.qaqc<OffsetReport>('offset', { store, log, delta: Number(delta), window: offsetWindow, dryRun: true }), setOffset)}>
            Preview
          </button>
          {offset?.dryRun && offset.rows > 0 && (
            <button className="small danger" disabled={busy !== null} onClick={() => void run('offset', () => api.qaqc<OffsetReport>('offset', { store, log, delta: Number(delta), window: offsetWindow }), (r) => (setOffset(r), onChanged?.()))}>
              Move {offset.rows.toLocaleString()} rows
            </button>
          )}
          {offset && (
            <span className={offset.restored ? 'warn small' : 'small'}>
              {offset.dryRun ? 'Would move' : offset.restored ? 'Failed and put back' : 'Moved'} {offset.rows.toLocaleString()} row(s)
              {offset.shifted ? ` to ${offset.shifted.from}..${offset.shifted.to}` : ''}
              {offset.notes.length ? ` (${offset.notes.join('; ')})` : ''}
            </span>
          )}
        </div>
      )}
    </div>
  );
}
