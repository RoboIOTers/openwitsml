import { useCallback, useEffect, useState } from 'react';
import { usePolling } from '../usePolling';
import { canConvert, compatibleUnits, knownUnit, quantityOf, type Log, type ObjectRef } from '@openwitsml/core';
import type { ChannelMapping, DictionaryEntry, LogSyncSpec, ObjectSyncSpec, StoreRef, SyncEvent, SyncJobConfig, SyncTarget, SyncTargetStatus } from '@openwitsml/sync-engine';
import { api, type ConnectionProfile, type DeliveryRow, type DictionaryInfo, type JobView, type MappingPreviewResult, type RepairRequest, type RepairResult } from '../api';
import type { Selection } from './StoreTree';

interface Props {
  connections: ConnectionProfile[];
  activeConnectionId: string | null;
  selection: Selection | null;
  onError: (e: unknown) => void;
}

const refLabel = (ref: StoreRef, connections: ConnectionProfile[]) =>
  'connectionId' in ref ? connections.find((c) => c.id === ref.connectionId)?.name ?? ref.connectionId : ref.url;

const connId = (ref: StoreRef | undefined) => (ref && 'connectionId' in ref ? ref.connectionId : '');

/** Where a target sends: the store's name, or the folder it writes files to. */
const targetLabel = (t: SyncTarget, connections: ConnectionProfile[]) => (t.store ? refLabel(t.store, connections) : `folder ${t.folder?.path ?? ''}`);

/** What a saved connection can do, for the pickers: a job reads and writes over WITSML, ETP only speeds it up. */
const connKind = (c: ConnectionProfile) => (c.url ? (c.etpUrl ? 'WITSML + ETP' : 'WITSML') : 'ETP only, no WITSML address');

function newJobTemplate(activeConnectionId: string | null, selection: Selection | null): SyncJobConfig {
  const uidWell = selection && selection.kind !== 'well' ? selection.well.uid : selection?.well.uid ?? '';
  const uidWellbore = selection && 'wellbore' in selection ? selection.wellbore.uid : '';
  return {
    id: '',
    name: uidWell ? `${uidWell} rig → town` : 'New sync job',
    enabled: false,
    source: { connectionId: activeConnectionId ?? '', uidWell, uidWellbore },
    targets: [
      {
        id: 'town',
        name: 'Town',
        // The target is another store (or a folder): never proposed as the source itself.
        store: { connectionId: '' },
        well: { uid: uidWell ? `${uidWell}-TOWN` : '' },
        wellbore: { uid: uidWellbore ? `${uidWellbore}-TOWN` : '' },
      },
    ],
    intervals: { timeLog: 5000, depthLog: 15000 },
  };
}

export function SyncPanel({ connections, activeConnectionId, selection, onError }: Props) {
  const [jobs, setJobs] = useState<JobView[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [editing, setEditing] = useState<SyncJobConfig | null>(null);
  const [events, setEvents] = useState<SyncEvent[]>([]);
  const [repairing, setRepairing] = useState<SyncTarget | null>(null);

  const refresh = useCallback(async () => {
    try {
      setJobs(await api.jobs.list());
    } catch (e) {
      onError(e);
    }
  }, [onError]);

  usePolling(refresh, 3000);
  usePolling(() => (selectedId ? api.jobs.events(selectedId, 100).then(setEvents).catch(() => undefined) : undefined), 3000, { enabled: Boolean(selectedId), key: selectedId });

  const selected = jobs.find((j) => j.config.id === selectedId) ?? null;
  const act = async (fn: () => Promise<unknown>) => {
    try {
      await fn();
      await refresh();
    } catch (e) {
      onError(e);
    }
  };

  const save = async (cfg: SyncJobConfig) => {
    try {
      const { id, ...rest } = cfg;
      const saved = id ? await api.jobs.update(id, rest) : await api.jobs.create(rest);
      setEditing(null);
      setSelectedId(saved.config.id);
      await refresh();
    } catch (e) {
      onError(e);
    }
  };

  if (editing) {
    return <JobEditor initial={editing} connections={connections} jobs={jobs} onSave={save} onCancel={() => setEditing(null)} onError={onError} />;
  }

  return (
    <div className="sync">
      <div className="pane-title">
        <h2>Sync jobs</h2>
        <button className="small" onClick={() => setEditing(newJobTemplate(connections.find((c) => c.id === activeConnectionId)?.url ? activeConnectionId : null, selection))}>
          + New job
        </button>
      </div>
      {jobs.length === 0 && <div className="empty">No replication jobs yet. Select a wellbore in the tree, then “New job”.</div>}
      <table className="grid jobs">
        <thead>
          <tr>
            <th>Job</th>
            <th>Source → target</th>
            <th>State</th>
            <th>Time log</th>
            <th>Depth log</th>
            <th></th>
          </tr>
        </thead>
        <tbody>
          {jobs.map((j) => {
            const ts = j.status?.targets[0];
            return (
              <tr key={j.config.id} className={j.config.id === selectedId ? 'selected' : ''} onClick={() => setSelectedId(j.config.id)}>
                <td>
                  <div className="name">{j.config.name}</div>
                  <div className="muted small mono">{j.config.id}</div>
                </td>
                <td className="small">
                  {refLabel(j.config.source, connections)} · {j.config.source.uidWell}/{j.config.source.uidWellbore}
                  <br />→ {j.config.targets.map((t) => targetLabel(t, connections)).join(', ')}
                </td>
                <td>
                  <PhasePill phase={j.status?.phase ?? 'idle'} running={j.running} />
                  {ts?.lastError && (
                    <div className="bad small" title={ts.lastError.message}>
                      {ts.lastError.message.slice(0, 60)}
                    </div>
                  )}
                </td>
                <td className="small">
                  <ObjectCell s={ts} kind="timeLog" />
                </td>
                <td className="small">
                  <ObjectCell s={ts} kind="depthLog" />
                </td>
                <td className="actions" onClick={(e) => e.stopPropagation()}>
                  {j.running ? (
                    <button className="small" onClick={() => act(() => api.jobs.stop(j.config.id))}>
                      Stop
                    </button>
                  ) : (
                    <>
                      <button className="small" onClick={() => act(() => api.jobs.start(j.config.id))}>
                        Start
                      </button>
                      <button className="small ghost" onClick={() => act(() => api.jobs.runOnce(j.config.id))}>
                        Run once
                      </button>
                    </>
                  )}
                  <button className="small ghost" onClick={() => setEditing(j.config)}>
                    Edit
                  </button>
                  <button className="icon" title="Delete job" onClick={() => act(() => api.jobs.remove(j.config.id))}>
                    ×
                  </button>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>

      {selected && (
        <>
          <h3>
            Targets — {selected.config.name} <span className="muted small">runs: {selected.status?.runs ?? 0}</span>
          </h3>
          <table className="grid">
            <thead>
              <tr>
                <th>Target</th>
                <th>Phase</th>
                <th>Time log head (source → target)</th>
                <th>Depth log head (source → target)</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {selected.config.targets.map((t) => {
                const s = selected.status?.targets.find((x) => x.targetId === t.id);
                const extra = (s?.timeLog?.extraOnTarget ?? 0) + (s?.depthLog?.extraOnTarget ?? 0);
                return (
                  <tr key={t.id}>
                    <td>
                      {t.name} <span className="muted small">{targetLabel(t, connections)}</span>
                      {extra > 0 && (
                        <div className="unit-warn small" title="Rows the target has in the scanned window that the source does not: deleted or re-indexed on the rig, or added in town. Left in place.">
                          {extra} row(s) in town not on the rig
                        </div>
                      )}
                    </td>
                    <td>
                      <PhasePill phase={s?.phase ?? 'idle'} running={selected.running} />
                    </td>
                    <td className="mono small">{s?.timeLog ? `${s.timeLog.lastSourceIndex ?? '—'} → ${s.timeLog.lastTargetIndex ?? '—'}` : t.timeLog ? 'not run yet' : '—'}</td>
                    <td className="mono small">{s?.depthLog ? `${s.depthLog.lastSourceIndex ?? '—'} → ${s.depthLog.lastTargetIndex ?? '—'}` : t.depthLog ? 'not run yet' : '—'}</td>
                    <td className="actions">
                      <button className="small ghost" onClick={() => setRepairing(repairing?.id === t.id ? null : t)} title="Re-send a window, refill gaps, or rebuild this target copy">
                        Repair…
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          {repairing && selected.config.targets.some((t) => t.id === repairing.id) && (
            <RepairForm
              job={selected}
              target={repairing}
              onDone={() => {
                void refresh();
              }}
              onClose={() => setRepairing(null)}
              onError={onError}
            />
          )}
          <DeliveryTable jobId={selected.config.id} targets={selected.config.targets} />
          <h3>Events</h3>
          <div className="events">
            {events.length === 0 && <div className="muted small">No events yet (run the job).</div>}
            {[...events].reverse().map((e, i) => (
              <div key={i} className={`event ${e.level}`}>
                <span className="mono small muted">{e.at.replace('T', ' ').slice(0, 19)}</span> <span className={`lvl ${e.level}`}>{e.level}</span>{' '}
                {e.targetId && <span className="muted">[{e.targetId}]</span>} {e.message}
              </div>
            ))}
          </div>
        </>
      )}

      <DictionaryEditor onError={onError} />
    </div>
  );
}

/** Repair one target object of a stopped job: rescan or resend a window, or replace the target copy. */
function RepairForm({ job, target, onDone, onClose, onError }: { job: JobView; target: SyncTarget; onDone: () => void; onClose: () => void; onError: (e: unknown) => void }) {
  const kinds = (['timeLog', 'depthLog', 'trajectory', 'mudLog', 'objects'] as const).filter((k) => (k === 'objects' ? Boolean(target.objects?.types.length) : Boolean(target[k])));
  const [kind, setKind] = useState<RepairRequest['kind']>(kinds[0] ?? 'timeLog');
  const [mode, setMode] = useState<RepairRequest['mode']>('rescan');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<RepairResult | null>(null);
  const isLog = kind === 'timeLog' || kind === 'depthLog';
  const run = async () => {
    setBusy(true);
    setResult(null);
    try {
      setResult(await api.jobs.repair(job.config.id, { targetId: target.id, kind, mode, from: from.trim() || undefined, to: to.trim() || undefined }));
      onDone();
    } catch (e) {
      onError(e);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="wits-card editing">
      <div className="row-between">
        <b>Repair {target.name}</b>
        <button className="ghost small" onClick={onClose}>
          Close
        </button>
      </div>
      <div className="form-grid">
        <label>
          What
          <select value={kind} onChange={(e) => setKind(e.target.value as RepairRequest['kind'])}>
            {kinds.map((k) => (
              <option key={k} value={k}>
                {{ timeLog: 'Time log', depthLog: 'Depth log', trajectory: 'Trajectory (survey)', mudLog: 'Mud log', objects: 'Other objects' }[k]}
              </option>
            ))}
          </select>
        </label>
        <label>
          How
          <select value={mode} onChange={(e) => setMode(e.target.value as RepairRequest['mode'])}>
            <option value="rescan">{isLog ? 'Rescan: refill rows town is missing' : 'Send it again now'}</option>
            <option value="resend">{isLog ? 'Resend: send every rig row in the window again (overwrites town values)' : 'Send it again now'}</option>
            <option value="replace">{isLog ? 'Replace: delete the town log and rebuild it from the start' : kind === 'objects' ? 'Send them all again now' : 'Replace: delete the town copy and send it again'}</option>
          </select>
        </label>
        {isLog && mode !== 'replace' && (
          <>
            <label>
              From {kind === 'timeLog' ? '(ISO time, UTC)' : '(depth)'}
              <input className="mono" value={from} onChange={(e) => setFrom(e.target.value)} placeholder={kind === 'timeLog' ? '2026-10-28T00:00:00Z · blank = gap-scan look-back' : '1200 · blank = look-back'} />
            </label>
            <label>
              To
              <input className="mono" value={to} onChange={(e) => setTo(e.target.value)} placeholder="blank = town head" />
            </label>
          </>
        )}
        {mode === 'replace' && kind !== 'objects' && (
          <label className="check">
            <input type="checkbox" checked={confirm} onChange={(e) => setConfirm(e.target.checked)} /> I understand the town copy is deleted first
          </label>
        )}
      </div>
      <div className="toolbar">
        <button disabled={busy || (mode === 'replace' && kind !== 'objects' && !confirm)} onClick={() => void run()}>
          {busy ? 'Repairing…' : job.running ? 'Stop, repair, restart' : 'Run repair'}
        </button>
        <span className="muted small">Runs while the job is stopped; every deletion and re-send is audited.</span>
      </div>
      {result && (
        <div className="small">
          {result.replaced ? 'Town copy deleted; ' : ''}
          {result.rowsSent.toLocaleString()} sent, {result.gapsFound} gap row(s) found, {result.gapsFilled} filled, {result.extraOnTarget} row(s) in town not on the rig
          {result.window ? ` (window ${result.window.from} → ${result.window.to})` : ''}
          {result.notes.map((n) => (
            <div key={n} className="muted">
              {n}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/** Rows delivered per day per target per object: the proof of delivery, with a CSV for the contract file. */
function DeliveryTable({ jobId, targets }: { jobId: string; targets: SyncTarget[] }) {
  const [rows, setRows] = useState<DeliveryRow[]>([]);
  const [open, setOpen] = useState(false);
  usePolling(() => api.delivery({ jobId }).then(setRows).catch(() => undefined), 30_000, { enabled: open, key: jobId });
  const download = async () => {
    const text = await api.deliveryCsv({ jobId });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([text], { type: 'text/csv' }));
    a.download = `openwitsml-delivery-${jobId}.csv`;
    a.click();
    URL.revokeObjectURL(a.href);
  };
  const name = (id: string) => targets.find((t) => t.id === id)?.name ?? id;
  return (
    <section>
      <h3>
        Delivery ledger{' '}
        <button className="ghost small" onClick={() => setOpen(!open)}>
          {open ? 'Hide' : 'Show'}
        </button>{' '}
        {open && (
          <button className="ghost small" onClick={() => void download().catch(() => undefined)}>
            Download CSV
          </button>
        )}
      </h3>
      {open && (
        <table className="grid">
          <thead>
            <tr>
              <th>Day (UTC)</th>
              <th>Target</th>
              <th>Object</th>
              <th>Rows</th>
              <th>First index</th>
              <th>Last index</th>
            </tr>
          </thead>
          <tbody>
            {rows.length === 0 && (
              <tr>
                <td colSpan={6} className="muted small">
                  Nothing delivered yet.
                </td>
              </tr>
            )}
            {rows.slice(0, 60).map((r) => (
              <tr key={`${r.day}|${r.targetId}|${r.object}`}>
                <td className="mono small">{r.day}</td>
                <td className="small">{name(r.targetId)}</td>
                <td className="small">{r.object}</td>
                <td className="mono small">{r.rows.toLocaleString()}</td>
                <td className="mono small">{r.firstIndex ?? ''}</td>
                <td className="mono small">{r.lastIndex ?? ''}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}

/** Mnemonic dictionaries as editable CSV: the company one and any named ones (an operator's standard, say). */
function DictionaryEditor({ onError }: { onError: (e: unknown) => void }) {
  const [list, setList] = useState<DictionaryInfo[]>([]);
  const [id, setId] = useState('company');
  const [entries, setEntries] = useState<DictionaryEntry[]>([]);
  const [versions, setVersions] = useState<Array<{ version: number; updatedAt?: string; updatedBy?: string; entries: number }>>([]);
  const [text, setText] = useState('');
  const [open, setOpen] = useState(false);
  const [note, setNote] = useState('');
  const [newId, setNewId] = useState('');
  const toCsv = (items: DictionaryEntry[]) => ['mnemonic,aliases,unit,description', ...items.map((e) => [e.mnemonic, e.aliases.join('|'), e.unit ?? '', e.description ?? ''].join(','))].join('\n');

  const loadList = useCallback(() => api.dictionaries().then(setList).catch(onError), [onError]);
  const load = useCallback(
    (which: string) =>
      api
        .dictionaryById(which)
        .then((d) => {
          setEntries(d.entries);
          setVersions(d.versions);
          setText(toCsv(d.entries));
        })
        .catch(onError),
    [onError],
  );
  useEffect(() => {
    void loadList();
  }, [loadList]);
  useEffect(() => {
    void load(id);
  }, [id, load]);

  const save = async () => {
    try {
      const saved = await api.saveDictionaryById(id, { csv: text });
      setEntries(saved);
      setText(toCsv(saved));
      setNote(`Saved ${saved.length} mnemonic(s) to ${id}. Jobs pick the change up on their next pass.`);
      await loadList();
      await load(id);
    } catch (e) {
      onError(e);
    }
  };
  const create = async () => {
    const nid = newId.trim();
    if (!/^[A-Za-z0-9._-]{1,64}$/.test(nid)) return onError(new Error('Dictionary id: letters, digits, . _ -'));
    try {
      await api.saveDictionaryById(nid, { name: nid, entries: [] });
      setNewId('');
      await loadList();
      setId(nid);
    } catch (e) {
      onError(e);
    }
  };
  const remove = async () => {
    try {
      await api.deleteDictionary(id);
      setId('company');
      await loadList();
    } catch (e) {
      onError(e);
    }
  };
  const info = list.find((d) => d.id === id);

  return (
    <section className="dictionary">
      <h3>
        Mnemonic dictionaries{' '}
        <select value={id} onChange={(e) => setId(e.target.value)}>
          {list.map((d) => (
            <option key={d.id} value={d.id}>
              {d.name} ({d.entries}, v{d.version})
            </option>
          ))}
        </select>{' '}
        <button className="ghost small" onClick={() => setOpen(!open)}>
          {open ? 'Close' : 'Edit'}
        </button>
      </h3>
      <p className="muted small">
        One line per standard curve: <span className="mono">mnemonic,aliases,unit,description</span>, aliases separated by <span className="mono">|</span>, for example{' '}
        <span className="mono">ROPA,ROP|ROP_AVG,m/h,Rate of penetration</span>. A log that uses a dictionary gets the standard name, unit and description for every curve you did not rename by hand.
        Named dictionaries hold another standard, an operator's or a contractor's; each save keeps the previous version.
      </p>
      {open && (
        <>
          <textarea className="mono dict-text" rows={Math.min(20, Math.max(6, entries.length + 3))} value={text} onChange={(e) => setText(e.target.value)} spellCheck={false} />
          <div className="toolbar">
            <button onClick={() => void save()}>Save {info?.name ?? id}</button>
            {id !== 'company' && (
              <button className="ghost danger" onClick={() => void remove()} title="Only when no job uses it">
                Delete {id}
              </button>
            )}
            <input className="mono narrow" value={newId} onChange={(e) => setNewId(e.target.value)} placeholder="new id, e.g. operator-x" />
            <button className="ghost" disabled={!newId.trim()} onClick={() => void create()}>
              + New dictionary
            </button>
            {note && <span className="muted small">{note}</span>}
          </div>
          {versions.length > 0 && (
            <div className="muted small">
              Earlier versions: {versions.map((v) => `v${v.version} (${v.entries}${v.updatedBy ? `, ${v.updatedBy}` : ''}${v.updatedAt ? `, ${v.updatedAt.slice(0, 16).replace('T', ' ')}` : ''})`).join(' · ')}
            </div>
          )}
        </>
      )}
    </section>
  );
}

function PhasePill({ phase, running }: { phase: string; running: boolean }) {
  const cls = phase === 'error' ? 'err' : phase === 'realtime' || running ? 'live' : '';
  return <span className={`pill ${cls}`}>{running && phase !== 'error' ? 'realtime' : phase}</span>;
}

function ObjectCell({ s, kind }: { s?: SyncTargetStatus; kind: 'timeLog' | 'depthLog' }) {
  const o = s?.[kind];
  if (!o) return <span className="muted">—</span>;
  const lagText = o.lag === undefined ? '' : kind === 'timeLog' ? `${o.lag} s behind` : `${o.lag} behind`;
  return (
    <>
      <div>
        {o.rowsWrittenTotal.toLocaleString()} rows {o.rowsWrittenLastRun ? <span className="ok">(+{o.rowsWrittenLastRun})</span> : null}
      </div>
      <div className={o.lag ? 'muted' : 'ok'}>
        {o.lag === 0 ? 'in sync' : lagText}
        {o.writeVia === 'etp' && (
          <span className="pill etp" title="Rows go over ETP 1.2 ChannelDataLoad">
            ETP
          </span>
        )}
        {o.writeVia === 'file' && (
          <span className="pill" title={o.lastFile ? `Last file written: ${o.lastFile}` : 'Rows go to files in a folder'}>
            files
          </span>
        )}
      </div>
    </>
  );
}

// ---------------------------------------------------------------------------------------- editor

interface ChannelRow {
  source: string;
  unit: string;
  include: boolean;
  target: string;
  targetUnit: string;
  description: string;
}

interface EditorProps {
  initial: SyncJobConfig;
  connections: ConnectionProfile[];
  /** The other jobs, so a mapping can be copied from one that already maps the same rig curves. */
  jobs: JobView[];
  onSave: (cfg: SyncJobConfig) => Promise<void>;
  onCancel: () => void;
  onError: (e: unknown) => void;
}

/** Rows with the dictionary's name, unit and description filled in wherever a row still carries the rig's own. */
function applyDictionaryToRows(rows: ChannelRow[], dictionary: DictionaryEntry[]): ChannelRow[] {
  const taken = new Set(rows.filter((r) => r.target !== r.source).map((r) => r.target));
  return rows.map((r) => {
    if (r.target !== r.source || r.targetUnit !== r.unit) return r;
    const d = lookupDictionary(dictionary, r.source);
    if (!d || d.mnemonic === r.source || taken.has(d.mnemonic)) return r;
    taken.add(d.mnemonic);
    return { ...r, target: d.mnemonic, targetUnit: d.unit && canConvert(r.unit, d.unit) ? d.unit : r.unit, description: r.description || d.description || '' };
  });
}

/** Rows with target names and units taken from another job's channel list, matched by rig mnemonic. */
function copyMappingToRows(rows: ChannelRow[], from: LogSyncSpec | undefined): ChannelRow[] {
  const theirs = new Map((from?.channels ?? []).map((c) => [c.source, c]));
  return rows.map((r) => {
    const m = theirs.get(r.source);
    if (!m) return r;
    return { ...r, include: m.enabled !== false, target: m.target ?? r.source, targetUnit: m.targetUnit && canConvert(r.unit, m.targetUnit) ? m.targetUnit : r.unit, description: m.targetDescription ?? r.description };
  });
}

function MappingPreviewView({ preview, kind }: { preview: MappingPreviewResult; kind: 'time' | 'depth' }) {
  const via: Record<string, string> = { explicit: 'this job', dictionary: 'dictionary', target: 'town log', none: 'as on the rig' };
  const s = preview.sample;
  return (
    <div className="mapping-preview">
      {preview.error && <div className="unit-warn">The job would stop at start: {preview.error}</div>}
      {preview.target && (
        <div className="muted small">
          Town log <span className="mono">{preview.target.uid}</span>:{' '}
          {preview.target.unchecked ? `not checked (${preview.target.unchecked})` : preview.target.exists ? `exists${preview.wouldAdd?.length ? `; the job would add ${preview.wouldAdd.join(', ')}` : ''}` : 'does not exist yet; the job creates it with these curves'}
        </div>
      )}
      {preview.notes.map((n) => (
        <div key={n} className="unit-warn small">
          {n}
        </div>
      ))}
      {preview.columns.length > 0 && (
        <table className="grid channels preview">
          <thead>
            <tr>
              <th>Rig curve</th>
              <th>Unit</th>
              <th>Town curve</th>
              <th>Unit</th>
              <th>Values</th>
              <th>Name and unit from</th>
            </tr>
          </thead>
          <tbody>
            {preview.columns.map((c) => (
              <tr key={c.source}>
                <td className="mono">{c.source}</td>
                <td className="mono">{c.sourceUnit}</td>
                <td className="mono">{c.target}</td>
                <td className="mono">{c.targetUnit}</td>
                <td>{c.converted ? <span className="ok">converted</span> : <span className="muted">copied</span>}</td>
                <td className="muted">{via[c.via] ?? c.via}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {s && s.mapped.rows.length > 0 && (
        <>
          <div className="muted small">The newest {s.mapped.rows.length} rig row(s) as town would get them:</div>
          <div className="data-scroll">
            <table className="grid data">
              <thead>
                <tr>
                  {s.mapped.mnemonics.map((m, i) => (
                    <th key={m}>
                      {m}
                      <div className="muted small">{s.mapped.units[i] ?? ''}</div>
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {s.mapped.rows.map((r, i) => (
                  <tr key={i}>
                    {r.map((v, j) => {
                      const src = s.source.rows[i]?.[s.source.mnemonics.indexOf(preview.columns[j]?.source ?? '')];
                      return (
                        <td key={j} className="mono" title={src !== undefined && src !== v ? `rig: ${src} ${s.source.units[s.source.mnemonics.indexOf(preview.columns[j]?.source ?? '')] ?? ''}` : undefined}>
                          {v}
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="muted small">Hover a converted value for the rig's. {kind === 'time' ? 'Time' : 'Depth'} index first.</div>
        </>
      )}
    </div>
  );
}

function rowsFromSpec(log: Log, spec?: LogSyncSpec): ChannelRow[] {
  const mapped = new Map((spec?.channels ?? []).map((c) => [c.source, c]));
  const explicit = (spec?.channels?.length ?? 0) > 0 && spec?.selectAllCurves !== true;
  return log.curves.map((c) => {
    const m = mapped.get(c.mnemonic);
    return {
      source: c.mnemonic,
      unit: c.unit ?? '',
      include: explicit ? Boolean(m && m.enabled !== false) || c.mnemonic === log.indexCurve : true,
      target: m?.target ?? c.mnemonic,
      targetUnit: m?.targetUnit ?? c.unit ?? '',
      description: m?.targetDescription ?? '',
    };
  });
}

/** Same match as the engine's lookupDictionary (kept local: the engine module also carries Node-only code). */
function lookupDictionary(dictionary: DictionaryEntry[], mnemonic: string): DictionaryEntry | undefined {
  const m = mnemonic.trim().toLowerCase();
  return dictionary.find((e) => e.mnemonic.toLowerCase() === m || e.aliases.some((a) => a.trim().toLowerCase() === m));
}

function specFromRows(sourceUid: string, rows: ChannelRow[], targetUid: string, targetName: string, prev: LogSyncSpec | undefined, dictionaryId: string): LogSyncSpec | undefined {
  if (!sourceUid) return undefined;
  const useDictionary = dictionaryId !== '';
  const dictionary = useDictionary && dictionaryId !== 'company' ? dictionaryId : undefined;
  const channels: ChannelMapping[] = rows
    .filter((r) => r.include)
    .map((r) => ({
      source: r.source,
      target: r.target !== r.source ? r.target : undefined,
      targetUnit: r.targetUnit !== r.unit ? r.targetUnit : undefined,
      targetDescription: r.description || undefined,
    }));
  return {
    ...prev,
    sourceUid,
    targetUid: targetUid || undefined,
    targetName: targetName || undefined,
    selectAllCurves: rows.length === 0,
    channels: rows.length === 0 ? undefined : channels,
    useDictionary,
    dictionary,
  };
}

/** The dictionary a log spec uses, as the editor's select value: '' (off), 'company' or a named id. */
const dictionaryIdOf = (spec: LogSyncSpec | undefined, fallback: string) => (spec ? (spec.useDictionary ? (spec.dictionary ?? 'company') : '') : fallback);

/** Extra targets get the first target's log and object specs, keeping their own target uids and names when set. */
function mirrorSpecs(first: SyncTarget, extra: SyncTarget): SyncTarget {
  const log = (spec: LogSyncSpec | undefined, own: LogSyncSpec | undefined) => (spec ? { ...spec, targetUid: own?.targetUid ?? spec.targetUid, targetName: own?.targetName ?? spec.targetName } : undefined);
  const obj = (spec: ObjectSyncSpec | undefined, own: ObjectSyncSpec | undefined) => (spec ? { ...spec, targetUid: own?.targetUid ?? spec.targetUid, targetName: own?.targetName ?? spec.targetName } : undefined);
  return { ...extra, timeLog: log(first.timeLog, extra.timeLog), depthLog: log(first.depthLog, extra.depthLog), trajectory: obj(first.trajectory, extra.trajectory), mudLog: obj(first.mudLog, extra.mudLog), objects: first.objects };
}

function JobEditor({ initial, connections, jobs, onSave, onCancel, onError }: EditorProps) {
  const [cfg, setCfg] = useState<SyncJobConfig>(initial);
  const [preview, setPreview] = useState<{ time?: MappingPreviewResult; depth?: MappingPreviewResult; busy?: 'time' | 'depth' }>({});
  const target: SyncTarget = cfg.targets[0];
  const [logs, setLogs] = useState<Log[]>([]);
  const [timeRows, setTimeRows] = useState<ChannelRow[]>([]);
  const [depthRows, setDepthRows] = useState<ChannelRow[]>([]);
  const [timeUid, setTimeUid] = useState(target.timeLog?.sourceUid ?? '');
  const [depthUid, setDepthUid] = useState(target.depthLog?.sourceUid ?? '');
  const [timeTarget, setTimeTarget] = useState({ uid: target.timeLog?.targetUid ?? '', name: target.timeLog?.targetName ?? '' });
  const [depthTarget, setDepthTarget] = useState({ uid: target.depthLog?.targetUid ?? '', name: target.depthLog?.targetName ?? '' });
  // New logs use the company dictionary by default; existing jobs keep what they had.
  const [timeDict, setTimeDict] = useState(dictionaryIdOf(target.timeLog, 'company'));
  const [depthDict, setDepthDict] = useState(dictionaryIdOf(target.depthLog, 'company'));
  const [dictionaries, setDictionaries] = useState<DictionaryInfo[]>([]);
  const [objectTypes, setObjectTypes] = useState<string[]>(target.objects?.types ?? []);
  const [allObjectTypes, setAllObjectTypes] = useState<string[]>([]);
  const [extraTargets, setExtraTargets] = useState<SyncTarget[]>(cfg.targets.slice(1));
  // Whole objects: the survey and the mud log, copied as documents and re-sent when they change.
  const [trajectories, setTrajectories] = useState<ObjectRef[]>([]);
  const [mudLogs, setMudLogs] = useState<ObjectRef[]>([]);
  const [trajUid, setTrajUid] = useState(target.trajectory?.sourceUid ?? '');
  const [mudUid, setMudUid] = useState(target.mudLog?.sourceUid ?? '');
  const [trajTarget, setTrajTarget] = useState({ uid: target.trajectory?.targetUid ?? '', name: target.trajectory?.targetName ?? '' });
  const [mudTarget, setMudTarget] = useState({ uid: target.mudLog?.targetUid ?? '', name: target.mudLog?.targetName ?? '' });
  const [dictionary, setDictionary] = useState<DictionaryEntry[]>([]);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    api.syncObjectTypes().then(setAllObjectTypes).catch(onError);
    api.dictionary().then(setDictionary).catch(onError);
    api.dictionaries().then(setDictionaries).catch(() => setDictionaries([]));
  }, [onError]);

  const sourceConn = connId(cfg.source);
  const setSource = (patch: Partial<SyncJobConfig['source']>) => setCfg((c) => ({ ...c, source: { ...c.source, ...patch } }));
  const setTarget = (patch: Partial<SyncTarget>) => setCfg((c) => ({ ...c, targets: [{ ...c.targets[0], ...patch }, ...c.targets.slice(1)] }));

  const loadLogs = async () => {
    if (!sourceConn || !cfg.source.uidWell || !cfg.source.uidWellbore) return onError(new Error('Pick the source connection, well uid and wellbore uid first'));
    setBusy(true);
    try {
      const list = await api.logs(sourceConn, cfg.source.uidWell, cfg.source.uidWellbore);
      setLogs(list);
      // A store without surveys or mud logs answers with an error or an empty list; either way, nothing to pick.
      api.objects(sourceConn, cfg.source.uidWell, cfg.source.uidWellbore, 'trajectory').then(setTrajectories).catch(() => setTrajectories([]));
      api.objects(sourceConn, cfg.source.uidWell, cfg.source.uidWellbore, 'mudLog').then(setMudLogs).catch(() => setMudLogs([]));
      const t = list.find((l) => l.uid === timeUid) ?? list.find((l) => l.indexType === 'date time');
      const d = list.find((l) => l.uid === depthUid) ?? list.find((l) => l.indexType !== 'date time');
      if (t) await pickLog('time', t.uid, list);
      if (d) await pickLog('depth', d.uid, list);
    } catch (e) {
      onError(e);
    } finally {
      setBusy(false);
    }
  };

  const pickLog = async (kind: 'time' | 'depth', uid: string, list = logs) => {
    if (kind === 'time') setTimeUid(uid);
    else setDepthUid(uid);
    if (!uid) {
      (kind === 'time' ? setTimeRows : setDepthRows)([]);
      return;
    }
    try {
      const header = await api.log(sourceConn, cfg.source.uidWell, cfg.source.uidWellbore, uid);
      const spec = kind === 'time' ? target.timeLog : target.depthLog;
      (kind === 'time' ? setTimeRows : setDepthRows)(rowsFromSpec(header, spec?.sourceUid === uid ? spec : undefined));
      const name = list.find((l) => l.uid === uid)?.name ?? header.name ?? '';
      if (kind === 'time' && !timeTarget.name) setTimeTarget((t) => ({ ...t, name: `${name} (town)` }));
      if (kind === 'depth' && !depthTarget.name) setDepthTarget((t) => ({ ...t, name: `${name} (town)` }));
    } catch (e) {
      onError(e);
    }
  };

  const objectSpec = (uid: string, tgt: { uid: string; name: string }, prev: ObjectSyncSpec | undefined): ObjectSyncSpec | undefined =>
    uid ? { ...prev, sourceUid: uid, targetUid: tgt.uid || undefined, targetName: tgt.name || undefined } : undefined;

  /** The job as the editor holds it now, the shape that is saved and that the preview dry-runs. */
  const assemble = (): SyncJobConfig => {
    const out: SyncJobConfig = {
      ...cfg,
      targets: [
        {
          ...target,
          timeLog: specFromRows(timeUid, timeRows, timeTarget.uid, timeTarget.name, target.timeLog, timeDict),
          depthLog: specFromRows(depthUid, depthRows, depthTarget.uid, depthTarget.name, target.depthLog, depthDict),
          trajectory: objectSpec(trajUid, trajTarget, target.trajectory),
          mudLog: objectSpec(mudUid, mudTarget, target.mudLog),
          objects: objectTypes.length ? { types: objectTypes } : undefined,
        },
      ],
    };
    out.targets.push(...extraTargets.map((t) => mirrorSpecs(out.targets[0], t)));
    return out;
  };

  const runPreview = async (kind: 'time' | 'depth') => {
    setPreview((p) => ({ ...p, busy: kind }));
    try {
      const { id, ...job } = assemble();
      const res = await api.syncPreview(id ? { ...job, id } : job, kind === 'time' ? 'timeLog' : 'depthLog');
      setPreview((p) => ({ ...p, [kind]: res, busy: undefined }));
    } catch (e) {
      setPreview((p) => ({ ...p, busy: undefined }));
      onError(e);
    }
  };

  /** Other jobs that map the same rig log (same uid, any well), newest first by name. */
  const mappingSources = (kind: 'time' | 'depth', uid: string) =>
    jobs
      .filter((j) => j.config.id !== cfg.id)
      .flatMap((j) => j.config.targets.map((t) => ({ job: j.config.name, spec: t[kind === 'time' ? 'timeLog' : 'depthLog'] })))
      .filter((x): x is { job: string; spec: LogSyncSpec } => Boolean(x.spec?.channels?.length))
      .sort((a, b) => Number(b.spec.sourceUid === uid) - Number(a.spec.sourceUid === uid) || a.job.localeCompare(b.job));

  const submit = async () => {
    const out = assemble();
    if (extraTargets.some((t) => !t.id.trim() || (t.folder ? !t.folder.path.trim() : !connId(t.store)))) return onError(new Error('Every additional target needs an id and a connection or a folder'));
    if ('connectionId' in cfg.source && !sourceConn) return onError(new Error('Pick the source connection: the store the data is read from'));
    if (!target.folder && !connId(target.store)) return onError(new Error('Pick the target connection (the store the data is written to), or set "Send to" to files in a folder'));
    if (target.folder && !target.folder.path.trim()) return onError(new Error('Type the folder the files go to'));
    if (new Set(out.targets.map((t) => t.id)).size !== out.targets.length) return onError(new Error('Target ids must be unique within the job'));
    const t0 = out.targets[0];
    if (!t0.timeLog && !t0.depthLog && !t0.trajectory && !t0.mudLog && !t0.objects) return onError(new Error('Select at least one log, survey, mud log or object type to replicate'));
    setBusy(true);
    await onSave(out);
    setBusy(false);
  };

  const connSelect = (value: string, onChange: (id: string) => void) => (
    <select value={value} onChange={(e) => onChange(e.target.value)}>
      <option value="">— connection —</option>
      {connections.map((c) => (
        <option key={c.id} value={c.id} disabled={!c.url && c.id !== value}>
          {c.name} ({connKind(c)})
        </option>
      ))}
    </select>
  );

  return (
    <div className="job-editor">
      <div className="pane-title">
        <h2>{cfg.id ? 'Edit job' : 'New sync job'}</h2>
        <div>
          <button className="small ghost" onClick={onCancel}>
            Cancel
          </button>{' '}
          <button className="small" onClick={submit} disabled={busy}>
            {busy ? 'Saving…' : 'Save job'}
          </button>
        </div>
      </div>

      <div className="form-grid">
        <label>
          Job name
          <input value={cfg.name} onChange={(e) => setCfg({ ...cfg, name: e.target.value })} />
        </label>
        <label className="check">
          <input type="checkbox" checked={cfg.enabled ?? false} onChange={(e) => setCfg({ ...cfg, enabled: e.target.checked })} /> start automatically with the daemon
        </label>
        <label className="check" title="Every 5 minutes the daemon looks for a newer active wellbore on the rig store (the next well, a sidetrack) and moves this job to it, with its first time log, depth log, survey and mud log. Use {uid} in the target uids so the town copies keep apart.">
          <input type="checkbox" checked={cfg.source.followActiveWell ?? false} onChange={(e) => setSource({ followActiveWell: e.target.checked || undefined })} /> follow the rig's active well
        </label>
      </div>

      <h3>Source (rig store)</h3>
      <div className="form-grid">
        <label>
          Connection {'connectionId' in cfg.source ? connSelect(sourceConn, (id) => setSource({ connectionId: id } as never)) : <input value={cfg.source.url} readOnly />}
        </label>
        <label>
          Well uid
          <input className="mono" value={cfg.source.uidWell} onChange={(e) => setSource({ uidWell: e.target.value })} />
        </label>
        <label>
          Wellbore uid
          <input className="mono" value={cfg.source.uidWellbore} onChange={(e) => setSource({ uidWellbore: e.target.value })} />
        </label>
        <button className="small" onClick={loadLogs} disabled={busy}>
          {busy ? 'Loading…' : 'Load logs & curves'}
        </button>
      </div>

      <h3>Target (town store or folder)</h3>
      <div className="form-grid">
        <label title="A store: the logs and objects are written to another WITSML store. A folder: log rows are added to CSV, LAS, WITSML XML or Parquet files as they arrive, and surveys, mud logs and other objects are kept as WITSML XML files.">
          Send to
          <select value={target.folder ? 'folder' : 'store'} onChange={(e) => setTarget(e.target.value === 'folder' ? { store: undefined, folder: { path: '' }, writeVia: undefined, propagateDeletes: undefined } : { folder: undefined, store: { connectionId: '' } })}>
            <option value="store">A WITSML store</option>
            <option value="folder">Files in a folder</option>
          </select>
        </label>
        {target.folder ? (
          <>
            <label title="A full path on the PC that runs OpenWITSML, or a network share its account can write to. Files go to <folder>\<well uid>\<wellbore uid>.">
              Folder
              <input className="mono" value={target.folder.path} onChange={(e) => setTarget({ folder: { ...target.folder, path: e.target.value } })} placeholder="C:\Data\witsml" />
            </label>
            <label title="CSV: a mnemonic line, a unit line, then one line per row. LAS 2.0: time logs get elapsed seconds as the index and the time as a last TIMESTAMP column. WITSML XML: a complete 1.4.1.1 log document with curve descriptions, loadable into a store. Parquet: typed columns for analysis tools, written in parts of about 20,000 rows.">
              File format
              <select value={target.folder.format ?? 'csv'} onChange={(e) => setTarget({ folder: { ...target.folder, path: target.folder?.path ?? '', format: (['las', 'xml', 'parquet'] as const).find((f) => f === e.target.value) } })}>
                <option value="csv">CSV</option>
                <option value="las">LAS 2.0</option>
                <option value="xml">WITSML XML</option>
                <option value="parquet">Parquet</option>
              </select>
            </label>
            <label title="Time logs only. A depth log is always one file.">
              Time log files
              <select value={target.folder.roll ?? 'day'} onChange={(e) => setTarget({ folder: { ...target.folder, path: target.folder?.path ?? '', roll: e.target.value === 'none' ? 'none' : undefined } })}>
                <option value="day">A new file every day (UTC)</option>
                <option value="none">One file that keeps growing</option>
              </select>
            </label>
          </>
        ) : (
          <label>
            Connection {!target.store || 'connectionId' in target.store ? connSelect(connId(target.store), (id) => setTarget({ store: { connectionId: id } })) : <input value={target.store.url} readOnly />}
          </label>
        )}
        <label>
          Well uid on target
          <input className="mono" value={target.well?.uid ?? ''} onChange={(e) => setTarget({ well: { ...target.well, uid: e.target.value || undefined } })} placeholder="same as source" />
        </label>
        <label>
          Well name on target
          <input value={target.well?.name ?? ''} onChange={(e) => setTarget({ well: { ...target.well, name: e.target.value || undefined } })} placeholder="same as source" />
        </label>
        <label>
          Wellbore uid on target
          <input className="mono" value={target.wellbore?.uid ?? ''} onChange={(e) => setTarget({ wellbore: { ...target.wellbore, uid: e.target.value || undefined } })} placeholder="same as source" />
        </label>
        <label>
          Wellbore name on target
          <input value={target.wellbore?.name ?? ''} onChange={(e) => setTarget({ wellbore: { ...target.wellbore, name: e.target.value || undefined } })} placeholder="same as source" />
        </label>
        {!target.folder && (
        <label className="check" title="Trajectory stations removed on the rig are removed in town; objects this job wrote that vanished on the rig are deleted. Log rows are never deleted. Off: deletions are only reported.">
          <input type="checkbox" checked={target.propagateDeletes ?? false} onChange={(e) => setTarget({ propagateDeletes: e.target.checked || undefined })} /> carry deletions to this target
        </label>
        )}
        {!target.folder && (
        <label title="SOAP: one UpdateInStore document per batch (every store). ETP: rows stream over the target connection's ETP 1.2 session with ChannelDataLoad, no XML per batch; headers, parents, surveys, mud logs and repairs stay on SOAP. Needs an ETP URL on the target connection; otherwise the job says so once and uses SOAP.">
          Row writes
          <select value={target.writeVia ?? 'soap'} onChange={(e) => setTarget({ writeVia: e.target.value === 'etp' ? 'etp' : undefined })}>
            <option value="soap">SOAP UpdateInStore (default)</option>
            <option value="etp">ETP 1.2 ChannelDataLoad</option>
          </select>
        </label>
        )}
      </div>
      {target.folder && <p className="muted small">Files are only added to: the job carries on after the last row in the newest file, so a restart or a dropped link never writes a row twice. To write a log again from the beginning, stop the job and use Repair with "replace".</p>}
      <p className="muted small">
        Uids and names may use <span className="mono">{'{uid}'}</span> (the source uid), <span className="mono">{'{rig}'}</span> (the source connection, as a slug) and <span className="mono">{'{job}'}</span>: <span className="mono">{'{uid}-{rig}'}</span> keeps two rigs' wells apart in one
        town store.
      </p>

      <h3>
        Additional targets{' '}
        <button className="small ghost" onClick={() => setExtraTargets([...extraTargets, { id: `town-${extraTargets.length + 2}`, name: `Town ${extraTargets.length + 2}`, store: { connectionId: '' }, well: { uid: target.well?.uid }, wellbore: { uid: target.wellbore?.uid } }])}>
          + Add target
        </button>
      </h3>
      {extraTargets.length === 0 && <p className="muted small">The same logs and objects can go to more town stores at once, each with its own uids and names.</p>}
      {extraTargets.map((t, i) => {
        const upd = (patch: Partial<SyncTarget>) => setExtraTargets(extraTargets.map((x, j) => (j === i ? { ...x, ...patch } : x)));
        return (
          <div key={i} className="form-grid">
            <label>
              Target id
              <input className="mono narrow" value={t.id} onChange={(e) => upd({ id: e.target.value })} />
            </label>
            <label>
              Name
              <input value={t.name} onChange={(e) => upd({ name: e.target.value })} />
            </label>
            <label>
              Send to
              <select value={t.folder ? 'folder' : 'store'} onChange={(e) => upd(e.target.value === 'folder' ? { store: undefined, folder: { path: '' } } : { folder: undefined, store: { connectionId: '' } })}>
                <option value="store">A WITSML store</option>
                <option value="folder">Files in a folder</option>
              </select>
            </label>
            {t.folder ? (
              <>
                <label>
                  Folder
                  <input className="mono" value={t.folder.path} onChange={(e) => upd({ folder: { ...t.folder, path: e.target.value } })} placeholder="C:\Data\witsml" />
                </label>
                <label>
                  File format
                  <select value={t.folder.format ?? 'csv'} onChange={(e) => upd({ folder: { ...t.folder, path: t.folder?.path ?? '', format: (['las', 'xml', 'parquet'] as const).find((f) => f === e.target.value) } })}>
                    <option value="csv">CSV</option>
                    <option value="las">LAS 2.0</option>
                    <option value="xml">WITSML XML</option>
                    <option value="parquet">Parquet</option>
                  </select>
                </label>
              </>
            ) : (
              <label>Connection {connSelect(connId(t.store), (id) => upd({ store: { connectionId: id } }))}</label>
            )}
            <label>
              Well uid
              <input className="mono" value={t.well?.uid ?? ''} onChange={(e) => upd({ well: { ...t.well, uid: e.target.value || undefined } })} placeholder="same as source" />
            </label>
            <label>
              Wellbore uid
              <input className="mono" value={t.wellbore?.uid ?? ''} onChange={(e) => upd({ wellbore: { ...t.wellbore, uid: e.target.value || undefined } })} placeholder="same as source" />
            </label>
            <button className="icon" title="Remove this target" onClick={() => setExtraTargets(extraTargets.filter((_, j) => j !== i))}>
              ×
            </button>
          </div>
        );
      })}

      {(['time', 'depth'] as const).map((kind) => {
        const uid = kind === 'time' ? timeUid : depthUid;
        const rows = kind === 'time' ? timeRows : depthRows;
        const setRows = kind === 'time' ? setTimeRows : setDepthRows;
        const tgt = kind === 'time' ? timeTarget : depthTarget;
        const setTgt = kind === 'time' ? setTimeTarget : setDepthTarget;
        const candidates = logs.filter((l) => (kind === 'time' ? l.indexType === 'date time' : l.indexType !== 'date time'));
        return (
          <section key={kind}>
            <h3>{kind === 'time' ? 'Time log' : 'Depth log'}</h3>
            <div className="form-grid">
              <label>
                Source log
                <select value={uid} onChange={(e) => void pickLog(kind, e.target.value)}>
                  <option value="">— not replicated —</option>
                  {candidates.map((l) => (
                    <option key={l.uid} value={l.uid}>
                      {l.name ?? l.uid} ({l.uid})
                    </option>
                  ))}
                  {uid && !candidates.some((l) => l.uid === uid) && <option value={uid}>{uid}</option>}
                </select>
              </label>
              <label>
                Target log uid
                <input className="mono" value={tgt.uid} onChange={(e) => setTgt({ ...tgt, uid: e.target.value })} placeholder="same as source" />
              </label>
              <label>
                Target log name
                <input value={tgt.name} onChange={(e) => setTgt({ ...tgt, name: e.target.value })} placeholder="same as source" />
              </label>
              <label title="Curves you do not rename here get their standard name, unit and description from the dictionary">
                Dictionary
                <select value={kind === 'time' ? timeDict : depthDict} onChange={(e) => (kind === 'time' ? setTimeDict : setDepthDict)(e.target.value)}>
                  <option value="">none (copy names as they are)</option>
                  <option value="company">Company dictionary ({dictionary.length})</option>
                  {dictionaries
                    .filter((d) => d.id !== 'company')
                    .map((d) => (
                      <option key={d.id} value={d.id}>
                        {d.name} ({d.entries})
                      </option>
                    ))}
                </select>
              </label>
            </div>
            {uid && rows.length > 0 && (
              <div className="toolbar">
                <button className="small ghost" title="Fill the dictionary's name, unit and description into every row that still carries the rig's own" disabled={!dictionary.length} onClick={() => setRows(applyDictionaryToRows(rows, dictionary))}>
                  Apply dictionary to all
                </button>
                <select
                  value=""
                  title="Take target names and units from another job that maps the same rig curves"
                  onChange={(e) => {
                    const src = mappingSources(kind, uid)[Number(e.target.value)];
                    if (src) setRows(copyMappingToRows(rows, src.spec));
                  }}
                >
                  <option value="">copy mapping from job…</option>
                  {mappingSources(kind, uid).map((s, i) => (
                    <option key={i} value={i}>
                      {s.job} ({s.spec.sourceUid}{s.spec.sourceUid === uid ? ', same log' : ''})
                    </option>
                  ))}
                </select>
                <button className="small ghost" title="Back to the rig's names and units, every curve included" onClick={() => setRows(rows.map((r) => ({ ...r, include: true, target: r.source, targetUnit: r.unit, description: '' })))}>
                  Reset
                </button>
                <button className="small" title="Dry run: the plan, the town log's units, and the newest rig rows as town would get them. Writes nothing." disabled={preview.busy !== undefined} onClick={() => void runPreview(kind)}>
                  {preview.busy === kind ? 'Previewing…' : 'Preview'}
                </button>
              </div>
            )}
            {uid && rows.length > 0 && preview[kind] && <MappingPreviewView preview={preview[kind] as MappingPreviewResult} kind={kind} />}
            {uid && rows.length > 0 && (
              <table className="grid channels">
                <thead>
                  <tr>
                    <th></th>
                    <th>Source mnemonic</th>
                    <th>Unit</th>
                    <th>Target mnemonic</th>
                    <th>Target unit</th>
                    <th>Description override</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((r, i) => {
                    const upd = (patch: Partial<ChannelRow>) => setRows(rows.map((x, j) => (j === i ? { ...x, ...patch } : x)));
                    return (
                      <tr key={r.source} className={r.include ? '' : 'muted'}>
                        <td>
                          <input type="checkbox" checked={r.include} onChange={(e) => upd({ include: e.target.checked })} />
                        </td>
                        <td className="mono">{r.source}</td>
                        <td className="mono">{r.unit}</td>
                        <td>
                          <input className="mono" value={r.target} onChange={(e) => upd({ target: e.target.value })} disabled={!r.include} />
                          {(kind === 'time' ? timeDict : depthDict) === 'company' && r.target === r.source && (() => {
                            const d = lookupDictionary(dictionary, r.source);
                            if (!d || d.mnemonic === r.source) return null;
                            const reachable = !d.unit || canConvert(r.unit, d.unit);
                            return (
                              <div className={`${reachable ? 'muted' : 'unit-warn'} small`} title={reachable ? 'The job will write this name (and unit) unless you type one here' : `${d.unit} cannot be reached from ${r.unit || 'no unit'}: the job keeps the rig unit and says so in its events`}>
                                dictionary: {d.mnemonic}
                                {d.unit ? ` [${d.unit}]` : ''}
                                {reachable ? '' : ' — unit kept as on the rig'}
                              </div>
                            );
                          })()}
                        </td>
                        <td>
                          <input
                            className="mono narrow"
                            list={`units-${kind}-${i}`}
                            value={r.targetUnit}
                            onChange={(e) => upd({ targetUnit: e.target.value })}
                            disabled={!r.include}
                            title={knownUnit(r.unit) ? quantityOf(r.unit) : `"${r.unit}" is not in the unit dictionary: it can only be copied as-is`}
                          />
                          <datalist id={`units-${kind}-${i}`}>
                            {compatibleUnits(r.unit).map((u) => (
                              <option key={u} value={u} />
                            ))}
                          </datalist>
                          {r.include && r.targetUnit && !canConvert(r.unit, r.targetUnit) && (
                            <div className="unit-warn small">
                              {knownUnit(r.targetUnit) ? `${quantityOf(r.unit)} → ${quantityOf(r.targetUnit)}: cannot convert` : 'unknown unit'}
                            </div>
                          )}
                        </td>
                        <td>
                          <input value={r.description} onChange={(e) => upd({ description: e.target.value })} disabled={!r.include} />
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )}
            {uid && rows.length === 0 && <div className="muted small">All curves will be replicated 1:1 (load curves to customise).</div>}
          </section>
        );
      })}

      {(
        [
          ['trajectory', 'Trajectory (survey)', trajectories, trajUid, setTrajUid, trajTarget, setTrajTarget, 'Stations added on the rig appear in town on the next check; stations deleted on the rig are left in town on purpose.'],
          ['mudLog', 'Mud log', mudLogs, mudUid, setMudUid, mudTarget, setMudTarget, 'Copied whole and re-sent whenever it changes on the rig.'],
        ] as const
      ).map(([kind, title, list, uid, setUid, tgt, setTgt, note]) => (
        <section key={kind}>
          <h3>{title}</h3>
          <div className="form-grid">
            <label>
              Source {kind === 'trajectory' ? 'trajectory' : 'mud log'}
              <select value={uid} onChange={(e) => setUid(e.target.value)}>
                <option value="">— not replicated —</option>
                {list.map((o) => (
                  <option key={o.uid} value={o.uid}>
                    {o.name ?? o.uid} ({o.uid})
                  </option>
                ))}
                {uid && !list.some((o) => o.uid === uid) && <option value={uid}>{uid}</option>}
              </select>
            </label>
            <label>
              Target uid
              <input className="mono" value={tgt.uid} onChange={(e) => setTgt({ ...tgt, uid: e.target.value })} placeholder="same as source" />
            </label>
            <label>
              Target name
              <input value={tgt.name} onChange={(e) => setTgt({ ...tgt, name: e.target.value })} placeholder="same as source" />
            </label>
          </div>
          {uid && <div className="muted small">{note}</div>}
          {!uid && list.length === 0 && logs.length > 0 && <div className="muted small">None found in the source wellbore (load logs &amp; curves first to look again).</div>}
        </section>
      ))}

      <h3>Other objects</h3>
      <p className="muted small">Every object of these types in the source wellbore is copied whole and re-sent when it changes on the rig (checked every 2 min).</p>
      <div className="form-grid">
        {allObjectTypes.map((t) => (
          <label key={t} className="check">
            <input type="checkbox" checked={objectTypes.includes(t)} onChange={(e) => setObjectTypes(e.target.checked ? [...objectTypes, t] : objectTypes.filter((x) => x !== t))} /> {t}
          </label>
        ))}
      </div>

      <h3>Cadence</h3>
      <div className="form-grid">
        <label>
          Time log poll (ms)
          <input className="mono narrow" type="number" value={cfg.intervals?.timeLog ?? 5000} onChange={(e) => setCfg({ ...cfg, intervals: { ...cfg.intervals, timeLog: Number(e.target.value) } })} />
        </label>
        <label>
          Depth log poll (ms)
          <input className="mono narrow" type="number" value={cfg.intervals?.depthLog ?? 15000} onChange={(e) => setCfg({ ...cfg, intervals: { ...cfg.intervals, depthLog: Number(e.target.value) } })} />
        </label>
        <label>
          Survey check (s)
          <input className="mono narrow" type="number" value={Math.round((cfg.intervals?.trajectory ?? 60000) / 1000)} onChange={(e) => setCfg({ ...cfg, intervals: { ...cfg.intervals, trajectory: Math.max(5, Number(e.target.value)) * 1000 } })} />
        </label>
        <label>
          Mud log check (s)
          <input className="mono narrow" type="number" value={Math.round((cfg.intervals?.mudLog ?? 60000) / 1000)} onChange={(e) => setCfg({ ...cfg, intervals: { ...cfg.intervals, mudLog: Math.max(5, Number(e.target.value)) * 1000 } })} />
        </label>
      </div>

      <h3>Backfill</h3>
      <p className="muted small">Where to start when the town log is still empty (afterwards the job always resumes from town's own end). Blank: from the beginning of the rig log.</p>
      <div className="form-grid">
        <label>
          Time from (ISO, UTC)
          <input className="mono" value={cfg.backfill?.time?.from ?? ''} onChange={(e) => setCfg({ ...cfg, backfill: { ...cfg.backfill, time: e.target.value ? { ...cfg.backfill?.time, from: e.target.value } : undefined } })} placeholder="2026-10-01T00:00:00Z" />
        </label>
        <label>
          Time to
          <input className="mono" value={cfg.backfill?.time?.to ?? ''} onChange={(e) => setCfg({ ...cfg, backfill: { ...cfg.backfill, time: { from: cfg.backfill?.time?.from ?? '', ...cfg.backfill?.time, to: e.target.value || undefined } } })} placeholder="blank = keep following" />
        </label>
        <label>
          Depth from
          <input className="mono narrow" value={cfg.backfill?.depth?.from ?? ''} onChange={(e) => setCfg({ ...cfg, backfill: { ...cfg.backfill, depth: e.target.value ? { ...cfg.backfill?.depth, from: Number(e.target.value) } : undefined } })} placeholder="0" />
        </label>
        <label>
          Depth to
          <input className="mono narrow" value={cfg.backfill?.depth?.to ?? ''} onChange={(e) => setCfg({ ...cfg, backfill: { ...cfg.backfill, depth: { from: cfg.backfill?.depth?.from ?? 0, ...cfg.backfill?.depth, to: e.target.value ? Number(e.target.value) : undefined } } })} />
        </label>
      </div>

      <h3>Gap scan</h3>
      <p className="muted small">An independent audit behind the town head: every rig row must be in town. Re-reads the window from both stores, so keep it to every few minutes.</p>
      <div className="form-grid">
        <label className="check">
          <input type="checkbox" checked={cfg.gapScan?.enabled ?? true} onChange={(e) => setCfg({ ...cfg, gapScan: { ...cfg.gapScan, enabled: e.target.checked } })} /> enabled
        </label>
        <label>
          Look back, time logs (ISO duration)
          <input className="mono narrow" value={cfg.gapScan?.lookbackTime ?? 'PT6H'} onChange={(e) => setCfg({ ...cfg, gapScan: { ...cfg.gapScan, lookbackTime: e.target.value } })} placeholder="PT6H" />
        </label>
        <label>
          Look back, depth logs (index units)
          <input className="mono narrow" type="number" value={cfg.gapScan?.lookbackDepth ?? 500} onChange={(e) => setCfg({ ...cfg, gapScan: { ...cfg.gapScan, lookbackDepth: Number(e.target.value) } })} />
        </label>
        <label>
          Every (minutes)
          <input className="mono narrow" type="number" value={Math.round((cfg.gapScan?.everySeconds ?? 900) / 60)} onChange={(e) => setCfg({ ...cfg, gapScan: { ...cfg.gapScan, everySeconds: Math.max(1, Number(e.target.value)) * 60, everyRuns: undefined } })} />
        </label>
      </div>
    </div>
  );
}
