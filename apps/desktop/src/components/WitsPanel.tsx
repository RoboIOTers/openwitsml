import { useCallback, useEffect, useState } from 'react';
import { usePolling } from '../usePolling';
import { canConvert, compatibleUnits, knownUnit } from '@openwitsml/core';
import type { WitsChannel } from '@openwitsml/wits';
import { api, type ConnectionProfile, type SerialPortInfo, type WitsFeed, type WitsOutput, type WitsRecordTable, type WitsStatus, type WitsTransport } from '../api';
import type { Selection } from './StoreTree';

interface Props {
  connections: ConnectionProfile[];
  activeConnectionId: string | null;
  selection: Selection | null;
  onError: (e: unknown) => void;
}

/** Items 01–06 of every record (well id, sequence, date, time) describe the record; they are not curves. */
const isHousekeeping = (code: string) => /^\d\d0[1-6]$/.test(code);

/** The feed's channel table: one section per pre-defined record, plus custom items by code. */
function ChannelEditor({ records, value, onChange }: { records: WitsRecordTable[]; value: WitsChannel[]; onChange: (channels: WitsChannel[]) => void }) {
  const known = new Set(records.flatMap((r) => r.channels.map((c) => c.code)));
  const custom = value.filter((c) => !known.has(c.code));
  const [draft, setDraft] = useState({ code: '', mnemonic: '', unit: '' });
  const set = (base: WitsChannel, patch: Partial<WitsChannel> | null) => {
    const cur = value.find((c) => c.code === base.code);
    const others = value.filter((c) => c.code !== base.code);
    const next = patch === null ? others : [...others, { ...(cur ?? base), ...patch }];
    next.sort((a, b) => a.code.localeCompare(b.code));
    onChange(next);
  };
  const table = (channels: WitsChannel[]) => (
    <table className="grid channels">
      <thead>
        <tr>
          <th></th>
          <th>Code</th>
          <th>Description</th>
          <th>Mnemonic</th>
          <th>Unit</th>
          <th title="What the sending system's numbers are in, when that is not the curve unit: each value is converted on the way in">Sender unit</th>
        </tr>
      </thead>
      <tbody>
        {channels.map((base) => {
          const cur = value.find((c) => c.code === base.code);
          const unit = cur?.unit ?? base.unit;
          const from = cur?.sourceUnit ?? '';
          const bad = Boolean(cur && from && from !== unit && !canConvert(from, unit));
          return (
            <tr key={base.code} className={cur ? '' : 'muted'}>
              <td>
                <input type="checkbox" checked={Boolean(cur)} onChange={(e) => set(base, e.target.checked ? {} : null)} />
              </td>
              <td className="mono">{base.code}</td>
              <td>{base.description}</td>
              <td>
                <input className="mono narrow" value={cur?.mnemonic ?? base.mnemonic} disabled={!cur} onChange={(e) => set(base, { mnemonic: e.target.value })} />
              </td>
              <td>
                <input className="mono narrow" value={unit} disabled={!cur} onChange={(e) => set(base, { unit: e.target.value })} />
              </td>
              <td>
                <input
                  className="mono narrow"
                  list={`sender-units-${base.code}`}
                  value={from}
                  placeholder="same"
                  disabled={!cur}
                  onChange={(e) => set(base, { sourceUnit: e.target.value.trim() || undefined })}
                  title={from ? (bad ? 'The feed cannot be saved with this' : `${from} → ${unit}: converted on the way in`) : 'Leave empty when the sender already sends the curve unit'}
                />
                <datalist id={`sender-units-${base.code}`}>
                  {compatibleUnits(unit).map((u) => (
                    <option key={u} value={u} />
                  ))}
                </datalist>
                {bad && <div className="unit-warn small">{knownUnit(from) ? `does not convert to ${unit}` : 'unknown unit'}</div>}
              </td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
  const canAdd = /^\d{4}$/.test(draft.code) && draft.mnemonic.trim() !== '' && !value.some((c) => c.code === draft.code);
  return (
    <details>
      <summary>Channels ({value.length}) — WITS0 carries no names or units, so set them to match the sending system; a sender unit converts values the sender has in another unit</summary>
      {records.map((r) => {
        const n = r.channels.filter((c) => value.some((v) => v.code === c.code)).length;
        return (
          <details key={r.record} open={r.record === '01'}>
            <summary>
              Record {r.record}: {r.name} ({n} of {r.channels.length})
            </summary>
            {table(r.channels)}
          </details>
        );
      })}
      <details open={custom.length > 0}>
        <summary>Custom items ({custom.length}) — spare items, or records not listed above</summary>
        {custom.length > 0 && table(custom)}
        <div className="form-grid">
          <label>
            Code
            <input className="mono narrow" value={draft.code} onChange={(e) => setDraft({ ...draft, code: e.target.value.trim() })} placeholder="0228" />
          </label>
          <label>
            Mnemonic
            <input className="mono narrow" value={draft.mnemonic} onChange={(e) => setDraft({ ...draft, mnemonic: e.target.value })} placeholder="SPARE1" />
          </label>
          <label>
            Unit
            <input className="mono narrow" value={draft.unit} onChange={(e) => setDraft({ ...draft, unit: e.target.value })} placeholder="unitless" />
          </label>
          <button
            className="ghost"
            disabled={!canAdd}
            onClick={() => {
              set({ code: draft.code, mnemonic: draft.mnemonic.trim(), unit: draft.unit.trim() || 'unitless', description: `custom item ${draft.code}` }, {});
              setDraft({ code: '', mnemonic: '', unit: '' });
            }}
          >
            + Add item
          </button>
        </div>
      </details>
    </details>
  );
}

function describe(t: WitsTransport): string {
  switch (t.kind) {
    case 'tcp-server':
      return `listens on TCP :${t.port}`;
    case 'tcp-client':
      return `connects to ${t.host}:${t.port}`;
    case 'udp':
      return t.host ? `UDP to ${t.host}:${t.port}` : `UDP :${t.port}`;
    case 'serial':
      return `serial ${t.path} @ ${t.baudRate ?? 9600}`;
  }
}

function ago(iso?: string): string {
  if (!iso) return '—';
  const s = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 1000));
  return s < 60 ? `${s} s ago` : s < 3600 ? `${Math.round(s / 60)} min ago` : new Date(iso).toLocaleString();
}

function StatusLine({ s, kind }: { s?: WitsStatus; kind: 'feed' | 'output' }) {
  if (!s) return null;
  return (
    <div className="small">
      <span className={`pill ${s.lastError ? 'err' : s.running ? 'live' : ''}`}>{s.lastError ? 'store unreachable' : s.running ? 'running' : 'stopped'}</span>{' '}
      {kind === 'feed' ? (
        <>
          {s.peers} sender(s) · {s.records} records · {s.rowsWritten} rows written · <b>{s.rowsSpooled}</b> waiting in spool · last record {ago(s.lastRecordAt)}
          {s.badLines ? ` · ${s.badLines} bad lines` : ''}
        </>
      ) : (
        <>
          {s.peers} receiver(s) · {s.records} records sent · last {ago(s.lastRecordAt)}
        </>
      )}
      {s.lastError && <div className="unit-warn">{s.lastError}</div>}
    </div>
  );
}

function TransportFields({ value, onChange, mode }: { value: WitsTransport; onChange: (t: WitsTransport) => void; mode: 'feed' | 'output' }) {
  const kinds: Array<[WitsTransport['kind'], string]> =
    mode === 'feed'
      ? [
          ['tcp-client', 'TCP: connect to the rig system'],
          ['tcp-server', 'TCP: the rig system connects here'],
          ['udp', 'UDP: listen for datagrams'],
          ['serial', 'Serial port (RS-232)'],
        ]
      : [
          ['tcp-server', 'TCP: receivers connect here'],
          ['tcp-client', 'TCP: connect to the receiver'],
          ['udp', 'UDP: send datagrams'],
          ['serial', 'Serial port (RS-232)'],
        ];
  const set = (patch: Record<string, unknown>) => onChange({ ...value, ...patch } as WitsTransport);
  const [ports, setPorts] = useState<SerialPortInfo[]>([]);
  useEffect(() => {
    if (value.kind === 'serial') api.serialPorts().then(setPorts).catch(() => undefined);
  }, [value.kind]);
  return (
    <>
      <label>
        Transport
        <select value={value.kind} onChange={(e) => onChange(e.target.value === 'serial' ? { kind: 'serial', path: 'COM1', baudRate: 9600 } : ({ kind: e.target.value, port: 'port' in value ? value.port : 7400, host: 'host' in value ? value.host : undefined } as WitsTransport))}>
          {kinds.map(([k, label]) => (
            <option key={k} value={k}>
              {label}
            </option>
          ))}
        </select>
      </label>
      {value.kind === 'serial' ? (
        <>
          <label>
            Port {ports.length ? <span className="muted small">({ports.length} found on this PC)</span> : null}
            <input className="mono" list="serial-ports" value={value.path} onChange={(e) => set({ path: e.target.value })} placeholder="COM1" />
            <datalist id="serial-ports">
              {ports.map((p) => (
                <option key={p.path} value={p.path}>
                  {p.friendlyName ?? p.manufacturer ?? ''}
                </option>
              ))}
            </datalist>
          </label>
          <label>
            Baud rate
            <input className="mono narrow" value={value.baudRate ?? 9600} onChange={(e) => set({ baudRate: Number(e.target.value) || 9600 })} />
          </label>
          <label>
            Data bits
            <select value={value.dataBits ?? 8} onChange={(e) => set({ dataBits: Number(e.target.value) })}>
              <option value={8}>8</option>
              <option value={7}>7</option>
            </select>
          </label>
          <label>
            Parity
            <select value={value.parity ?? 'none'} onChange={(e) => set({ parity: e.target.value })}>
              {['none', 'even', 'odd', 'mark', 'space'].map((p) => (
                <option key={p} value={p}>
                  {p}
                </option>
              ))}
            </select>
          </label>
          <label>
            Stop bits
            <select value={value.stopBits ?? 1} onChange={(e) => set({ stopBits: Number(e.target.value) })}>
              <option value={1}>1</option>
              <option value={2}>2</option>
            </select>
          </label>
          <label className="check" title="Hardware flow control; most WITS0 links run without it">
            <input type="checkbox" checked={value.rtscts ?? false} onChange={(e) => set({ rtscts: e.target.checked })} /> RTS/CTS
          </label>
        </>
      ) : (
        <>
          {(value.kind === 'tcp-client' || (value.kind === 'udp' && mode === 'output')) && (
            <label>
              Host
              <input className="mono" value={value.host ?? ''} onChange={(e) => set({ host: e.target.value })} placeholder="192.168.1.20" />
            </label>
          )}
          {mode === 'feed' && (value.kind === 'tcp-server' || value.kind === 'udp') && (
            <label title="127.0.0.1 accepts only programs on this PC. 0.0.0.0 accepts other machines: anyone who can reach the port can feed data, so add a Windows Firewall rule for the sender only.">
              Listen on
              <input
                className="mono"
                value={(value.kind === 'tcp-server' ? value.host : value.listen) ?? ''}
                onChange={(e) => set(value.kind === 'tcp-server' ? { host: e.target.value || undefined } : { listen: e.target.value || undefined })}
                placeholder="127.0.0.1 (this PC only) or 0.0.0.0"
              />
            </label>
          )}
          <label>
            Port
            <input className="mono narrow" value={value.port} onChange={(e) => set({ port: Number(e.target.value) || 0 })} />
          </label>
        </>
      )}
    </>
  );
}

/** WITS0 in (feeds into a WITSML log) and out (a WITSML log sent as WITS0). */
export function WitsPanel({ connections, activeConnectionId, selection, onError }: Props) {
  const [feeds, setFeeds] = useState<WitsFeed[]>([]);
  const [outputs, setOutputs] = useState<WitsOutput[]>([]);
  const [records, setRecords] = useState<WitsRecordTable[]>([]);
  const [editFeed, setEditFeed] = useState<(Omit<WitsFeed, 'id'> & { id?: string }) | null>(null);
  const [editOut, setEditOut] = useState<(Omit<WitsOutput, 'id'> & { id?: string }) | null>(null);
  const [busy, setBusy] = useState(false);

  const refresh = useCallback(async () => {
    try {
      const [f, o] = await Promise.all([api.witsFeeds(), api.witsOutputs()]);
      setFeeds(f);
      setOutputs(o);
    } catch (e) {
      onError(e);
    }
  }, [onError]);

  useEffect(() => {
    api.witsRecords().then(setRecords).catch(onError);
  }, [onError]);
  usePolling(refresh, 3000);

  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    try {
      await fn();
      await refresh();
    } catch (e) {
      onError(e);
    } finally {
      setBusy(false);
    }
  };

  const conn = activeConnectionId ?? connections[0]?.id ?? '';
  const newFeed = (): Omit<WitsFeed, 'id'> => ({
    name: 'Rig WITS0 feed',
    enabled: true,
    transport: { kind: 'tcp-client', host: '127.0.0.1', port: 7400 },
    mapping: { channels: (records.find((r) => r.record === '01')?.channels ?? []).filter((c) => !isHousekeeping(c.code)), timeSource: 'received' },
    target: { connectionId: conn, uidWell: selection?.well.uid ?? '', uidWellbore: selection && 'wellbore' in selection ? selection.wellbore.uid : '', uidLog: 'WITS-1', logName: 'WITS0 record 1' },
    flushMs: 5000,
  });
  const newOutput = (): Omit<WitsOutput, 'id'> => ({
    name: 'WITS0 out',
    enabled: true,
    transport: { kind: 'tcp-server', port: 7401 },
    source: { connectionId: conn, uidWell: selection?.well.uid ?? '', uidWellbore: selection && 'wellbore' in selection ? selection.wellbore.uid : '', uidLog: selection?.kind === 'log' ? selection.log.uid : '' },
    channels: [
      { mnemonic: 'DMEA', code: '0110' },
      { mnemonic: 'ROPA', code: '0113' },
    ],
    pollMs: 2000,
    dateTime: true,
  });

  const connName = (id: string) => connections.find((c) => c.id === id)?.name ?? id;

  return (
    <div className="wits">
      <p className="muted small">
        WITS0 is the plain-text feed rig systems, mud loggers and MWD units send over serial or a network port. A <b>feed</b> writes it into a WITSML time log (rows wait in a spool if the store is
        unreachable); an <b>output</b> sends a WITSML log back out as WITS0.
      </p>

      <h3>
        Feeds in{' '}
        <button className="ghost" disabled={busy || !records.length} onClick={() => setEditFeed(newFeed())}>
          + New feed
        </button>
      </h3>
      {feeds.length === 0 && <div className="empty">No feeds yet.</div>}
      {feeds.map((f) => (
        <div key={f.id} className="wits-card">
          <div className="row-between">
            <div>
              <b>{f.name}</b> <span className="muted small">{describe(f.transport)} → {connName(f.target.connectionId)} · {f.target.uidWell}/{f.target.uidWellbore}/{f.target.uidLog} · {f.mapping.channels.length} channels</span>
            </div>
            <div className="toolbar">
              {f.status?.running ? (
                <button className="ghost" disabled={busy} onClick={() => run(() => api.witsFeedAction(f.id, 'stop'))}>
                  Stop
                </button>
              ) : (
                <button disabled={busy} onClick={() => run(() => api.witsFeedAction(f.id, 'start'))}>
                  Start
                </button>
              )}
              <button className="ghost" disabled={busy} onClick={() => setEditFeed(f)}>
                Edit
              </button>
              <button className="ghost danger" disabled={busy} onClick={() => run(() => api.deleteWitsFeed(f.id))} title="Delete this feed (unsent spooled rows are discarded)">
                ×
              </button>
            </div>
          </div>
          <StatusLine s={f.status} kind="feed" />
        </div>
      ))}

      {editFeed && (
        <div className="wits-card editing">
          <div className="form-grid">
            <label>
              Name
              <input value={editFeed.name} onChange={(e) => setEditFeed({ ...editFeed, name: e.target.value })} />
            </label>
            <TransportFields mode="feed" value={editFeed.transport} onChange={(t) => setEditFeed({ ...editFeed, transport: t })} />
            <label>
              Write to store
              <select value={editFeed.target.connectionId} onChange={(e) => setEditFeed({ ...editFeed, target: { ...editFeed.target, connectionId: e.target.value } })}>
                {connections.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
              </select>
            </label>
            {(['uidWell', 'wellName', 'uidWellbore', 'wellboreName', 'uidLog', 'logName'] as const).map((k) => (
              <label key={k}>
                {{ uidWell: 'Well uid', wellName: 'Well name (if created)', uidWellbore: 'Wellbore uid', wellboreName: 'Wellbore name (if created)', uidLog: 'Log uid', logName: 'Log name' }[k]}
                <input className={k.startsWith('uid') ? 'mono' : ''} value={editFeed.target[k] ?? ''} onChange={(e) => setEditFeed({ ...editFeed, target: { ...editFeed.target, [k]: e.target.value } })} />
              </label>
            ))}
            <label>
              Time index
              <select value={editFeed.mapping.timeSource ?? 'received'} onChange={(e) => setEditFeed({ ...editFeed, mapping: { ...editFeed.mapping, timeSource: e.target.value as 'received' | 'record' } })}>
                <option value="received">When each record arrives (recommended)</option>
                <option value="record">The record's own date/time items</option>
              </select>
            </label>
            {editFeed.mapping.timeSource === 'record' && (
              <label>
                Rig clock UTC offset
                <input className="mono narrow" value={editFeed.mapping.utcOffset ?? '+00:00'} onChange={(e) => setEditFeed({ ...editFeed, mapping: { ...editFeed.mapping, utcOffset: e.target.value } })} />
              </label>
            )}
          </div>
          <ChannelEditor records={records} value={editFeed.mapping.channels} onChange={(channels) => setEditFeed({ ...editFeed, mapping: { ...editFeed.mapping, channels } })} />
          <div className="toolbar">
            <button
              disabled={busy}
              onClick={() =>
                run(async () => {
                  await api.saveWitsFeed(editFeed);
                  setEditFeed(null);
                })
              }
            >
              Save feed
            </button>
            <button className="ghost" onClick={() => setEditFeed(null)}>
              Cancel
            </button>
          </div>
        </div>
      )}

      <h3>
        Outputs{' '}
        <button className="ghost" disabled={busy} onClick={() => setEditOut(newOutput())}>
          + New output
        </button>
      </h3>
      {outputs.length === 0 && <div className="empty">No outputs yet.</div>}
      {outputs.map((o) => (
        <div key={o.id} className="wits-card">
          <div className="row-between">
            <div>
              <b>{o.name}</b>{' '}
              <span className="muted small">
                {connName(o.source.connectionId)} · {o.source.uidWell}/{o.source.uidWellbore}/{o.source.uidLog} → {describe(o.transport)} · {o.channels.map((c) => `${c.mnemonic}→${c.code}`).join(', ')}
              </span>
            </div>
            <div className="toolbar">
              {o.status?.running ? (
                <button className="ghost" disabled={busy} onClick={() => run(() => api.witsOutputAction(o.id, 'stop'))}>
                  Stop
                </button>
              ) : (
                <button disabled={busy} onClick={() => run(() => api.witsOutputAction(o.id, 'start'))}>
                  Start
                </button>
              )}
              <button className="ghost" disabled={busy} onClick={() => setEditOut(o)}>
                Edit
              </button>
              <button className="ghost danger" disabled={busy} onClick={() => run(() => api.deleteWitsOutput(o.id))}>
                ×
              </button>
            </div>
          </div>
          <StatusLine s={o.status} kind="output" />
        </div>
      ))}

      {editOut && (
        <div className="wits-card editing">
          <div className="form-grid">
            <label>
              Name
              <input value={editOut.name} onChange={(e) => setEditOut({ ...editOut, name: e.target.value })} />
            </label>
            <TransportFields mode="output" value={editOut.transport} onChange={(t) => setEditOut({ ...editOut, transport: t })} />
            <label>
              Read from store
              <select value={editOut.source.connectionId} onChange={(e) => setEditOut({ ...editOut, source: { ...editOut.source, connectionId: e.target.value } })}>
                {connections.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
              </select>
            </label>
            {(['uidWell', 'uidWellbore', 'uidLog'] as const).map((k) => (
              <label key={k}>
                {{ uidWell: 'Well uid', uidWellbore: 'Wellbore uid', uidLog: 'Time log uid' }[k]}
                <input className="mono" value={editOut.source[k]} onChange={(e) => setEditOut({ ...editOut, source: { ...editOut.source, [k]: e.target.value } })} />
              </label>
            ))}
            <label className="check">
              <input type="checkbox" checked={editOut.dateTime !== false} onChange={(e) => setEditOut({ ...editOut, dateTime: e.target.checked })} /> send date/time items (05/06, UTC)
            </label>
          </div>
          <table className="grid channels">
            <thead>
              <tr>
                <th>Curve mnemonic</th>
                <th>WITS code</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {editOut.channels.map((c, i) => {
                const upd = (patch: Partial<typeof c>) => setEditOut({ ...editOut, channels: editOut.channels.map((x, j) => (j === i ? { ...x, ...patch } : x)) });
                return (
                  <tr key={i}>
                    <td>
                      <input className="mono narrow" value={c.mnemonic} onChange={(e) => upd({ mnemonic: e.target.value })} />
                    </td>
                    <td>
                      <input className="mono narrow" value={c.code} onChange={(e) => upd({ code: e.target.value })} list="wits-codes" />
                    </td>
                    <td>
                      <button className="icon" onClick={() => setEditOut({ ...editOut, channels: editOut.channels.filter((_, j) => j !== i) })}>
                        ×
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          <datalist id="wits-codes">
            {records.flatMap((r) => r.channels).map((c) => (
              <option key={c.code} value={c.code}>
                {c.description}
              </option>
            ))}
          </datalist>
          <div className="toolbar">
            <button className="ghost" onClick={() => setEditOut({ ...editOut, channels: [...editOut.channels, { mnemonic: '', code: '' }] })}>
              + Channel
            </button>
            <button
              disabled={busy}
              onClick={() =>
                run(async () => {
                  await api.saveWitsOutput(editOut);
                  setEditOut(null);
                })
              }
            >
              Save output
            </button>
            <button className="ghost" onClick={() => setEditOut(null)}>
              Cancel
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
