import { useEffect, useRef, useState } from 'react';
import { api, type EtpObject, type EtpResource } from '../api';
import { DataTable } from './DataTable';

/**
 * A store seen over ETP 1.2: the Discovery tree from the top level down (wells, wellbores, logs or
 * channel sets, channels, trajectories, whatever the store holds), and the object the user clicks,
 * fetched with GetDataObjects and shown parsed (WITSML 2.x or 1.x) or as its text. A log or channel
 * set can be followed live over the same session. This is how a store with no SOAP endpoint, a pure
 * WITSML 2.x store, is browsed.
 */

interface TreeProps {
  connectionId: string;
  selected: EtpResource | null;
  onSelect: (r: EtpResource) => void;
  onError: (e: unknown) => void;
}

const typeOf = (r: EtpResource) => (r.dataObjectType ?? '').split('.').pop() ?? '?';
const ICON: Record<string, string> = { Well: '◎', well: '◎', Wellbore: '⌇', wellbore: '⌇', Log: '⏱', log: '⏱', ChannelSet: '⏱', Channel: '~', logCurveInfo: '~', Trajectory: '↗', trajectory: '↗', Dataspace: '▣' };

export function EtpBrowser({ connectionId, selected, onSelect, onError }: TreeProps) {
  const [top, setTop] = useState<EtpResource[] | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [filter, setFilter] = useState('');
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;
  useEffect(() => {
    let alive = true;
    setTop(null);
    setFailed(null);
    api
      .etpResources(connectionId, 'eml:///', { count: true })
      .then((r) => alive && setTop(r))
      .catch((e) => {
        if (!alive) return;
        // 501: an ETP 1.1 store that did not grant Discovery; the message says to use the WITSML address.
        const status = (e as { status?: number }).status;
        setFailed(e instanceof Error ? e.message : String(e));
        if (status !== 501) onErrorRef.current(e);
        setTop([]);
      });
    return () => {
      alive = false;
    };
  }, [connectionId]);
  const visible = (top ?? []).filter((r) => !filter || r.name.toLowerCase().includes(filter.toLowerCase()) || r.uri.includes(filter));
  return (
    <div className="tree-panel">
      <div className="pane-title">
        <h2>
          ETP objects {top ? <span className="muted">({visible.length})</span> : null}
        </h2>
      </div>
      <input className="filter" placeholder="Filter…" value={filter} onChange={(e) => setFilter(e.target.value)} />
      {top === null ? (
        <div className="empty">Discovering…</div>
      ) : (
        <ul className="tree">
          {visible.map((r) => (
            <EtpNode key={r.uri} connectionId={connectionId} resource={r} selected={selected} onSelect={onSelect} onError={onError} depth={0} />
          ))}
          {visible.length === 0 && <li className="muted">{failed ?? 'Nothing at the top level.'}</li>}
        </ul>
      )}
    </div>
  );
}

function EtpNode({ connectionId, resource, selected, onSelect, onError, depth }: TreeProps & { resource: EtpResource; depth: number }) {
  const [open, setOpen] = useState(false);
  const [children, setChildren] = useState<EtpResource[] | null>(null);
  const leaf = resource.targetCount === 0;
  const toggle = () => {
    onSelect(resource);
    if (leaf) return;
    const next = !open;
    setOpen(next);
    if (next && children === null) {
      api
        .etpResources(connectionId, resource.uri, { count: true })
        .then(setChildren)
        .catch((e) => {
          onError(e);
          setChildren([]);
        });
    }
  };
  const t = typeOf(resource);
  return (
    <li>
      <button className={`node ${leaf ? 'leaf' : ''} ${selected?.uri === resource.uri ? 'selected' : ''}`} onClick={toggle} title={resource.uri}>
        {!leaf && <span className="caret">{open ? '▾' : '▸'}</span>}
        <span className="icon-type">{ICON[t] ?? '▫'}</span>
        <span className="label">{resource.name || resource.uri}</span>
        <span className="muted small">
          {t}
          {resource.targetCount !== null && resource.targetCount > 0 ? ` · ${resource.targetCount}` : ''}
        </span>
        {resource.activeStatus === 'Active' && <span className="pill live">active</span>}
      </button>
      {open && !leaf && (
        <ul>
          {children === null && <li className="muted">Loading…</li>}
          {children?.map((c) => (
            <EtpNode key={c.uri} connectionId={connectionId} resource={c} selected={selected} onSelect={onSelect} onError={onError} depth={depth + 1} />
          ))}
          {children?.length === 0 && <li className="muted">Nothing below.</li>}
        </ul>
      )}
    </li>
  );
}

// ------------------------------------------------------------------ detail

interface DetailProps {
  connectionId: string;
  resource: EtpResource;
  onError: (e: unknown) => void;
}

type Parsed = Record<string, unknown>;

const isMeasure = (v: unknown): v is { value: string; uom?: string; datum?: string } => Boolean(v) && typeof v === 'object' && 'value' in (v as Parsed) && typeof (v as Parsed).value === 'string';
const isRef = (v: unknown): v is { uuid?: string; title?: string; type?: string } => Boolean(v) && typeof v === 'object' && ('uuid' in (v as Parsed) || 'title' in (v as Parsed)) && !('value' in (v as Parsed));

function scalar(v: unknown): string | null {
  if (v === null || v === undefined || v === '') return null;
  if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') return String(v);
  if (isMeasure(v)) return `${v.value}${v.uom ? ` ${v.uom}` : ''}${v.datum ? ` (${v.datum})` : ''}`;
  if (isRef(v)) return `${v.title ?? ''}${v.uuid ? ` [${v.uuid}]` : ''}${v.type ? ` ${v.type}` : ''}`;
  return null;
}

const SKIP = new Set(['raw', 'family', 'type', 'uuid', 'title', 'citation', 'aliases', 'channels', 'channelSets', 'stations', 'indexes', 'curves', 'data', 'pointMetadata', 'derivedFrom']);

function Fields({ o }: { o: Parsed }) {
  const rows = Object.entries(o)
    .filter(([k]) => !SKIP.has(k))
    .map(([k, v]) => [k, scalar(v)] as const)
    .filter((kv): kv is readonly [string, string] => kv[1] !== null);
  if (!rows.length) return null;
  return (
    <table className="grid small kv">
      <tbody>
        {rows.map(([k, v]) => (
          <tr key={k}>
            <th>{k}</th>
            <td>{v}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

const canFollow = (t: string) => /^(ChannelSet|Log|log)$/.test(t);

export function EtpObjectDetail({ connectionId, resource, onError }: DetailProps) {
  const [obj, setObj] = useState<EtpObject | null>(null);
  const [missing, setMissing] = useState<string | null>(null);
  const [showXml, setShowXml] = useState(false);
  const [follow, setFollow] = useState(false);
  const [layout, setLayout] = useState<{ mnemonics: string[]; units: string[] } | null>(null);
  const [rows, setRows] = useState<string[][]>([]);
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;
  const t = typeOf(resource);

  useEffect(() => {
    let alive = true;
    setObj(null);
    setMissing(null);
    setFollow(false);
    setRows([]);
    setLayout(null);
    // A folder of the tree ("…/wellbore(x)/log", or a protocol root) is not an object to fetch.
    if (!/\)$/.test(resource.uri)) {
      setMissing('A folder: expand it in the tree to see what it holds.');
      return;
    }
    api
      .etpObjects(connectionId, [resource.uri], true)
      .then((r) => {
        if (!alive) return;
        if (r.objects[0]) setObj(r.objects[0]);
        else setMissing(r.errors[resource.uri]?.message ?? 'the store did not return this object');
      })
      .catch((e) => alive && onErrorRef.current(e));
    return () => {
      alive = false;
    };
  }, [connectionId, resource.uri]);

  useEffect(() => {
    if (!follow) return;
    const abort = new AbortController();
    let l: { mnemonics: string[]; units: string[] } | null = null;
    api
      .etpLogStreamByUri(
        connectionId,
        resource.uri,
        (m) => {
          l = { mnemonics: [m.indexMnemonic, ...m.channels.map((c) => c.mnemonic)], units: [m.indexUom, ...m.channels.map((c) => c.uom)] };
          setLayout(l);
        },
        (pushed) => {
          if (!l) return;
          const lay = l;
          const next = pushed.map((r) => [r.index, ...lay.mnemonics.slice(1).map((mn) => (r.values[mn] === undefined || r.values[mn] === null ? '' : String(r.values[mn])))]);
          setRows((prev) => (prev.length + next.length > 5000 ? [...prev.slice(prev.length + next.length - 5000), ...next] : [...prev, ...next]));
        },
        abort.signal,
      )
      // The stream ending by itself means the daemon went away: say so instead of showing frozen rows.
      .then(() => {
        if (abort.signal.aborted) return;
        onErrorRef.current(new Error('The live stream ended (the daemon or the store closed it). Press Follow live to start it again.'));
        setFollow(false);
      })
      .catch((e) => {
        if (abort.signal.aborted) return;
        onErrorRef.current(e);
        setFollow(false);
      });
    return () => abort.abort();
  }, [follow, connectionId, resource.uri]);

  const parsed = (obj?.parsed ?? null) as Parsed | null;
  const channels = (parsed?.channels as Parsed[] | undefined) ?? ((parsed?.channelSets as Parsed[] | undefined)?.[0]?.channels as Parsed[] | undefined) ?? (parsed?.curves as Parsed[] | undefined);
  const indexes = (parsed?.indexes as Parsed[] | undefined) ?? ((parsed?.channelSets as Parsed[] | undefined)?.[0]?.indexes as Parsed[] | undefined);
  const stations = parsed?.stations as Parsed[] | undefined;
  const citation = parsed?.citation as Parsed | undefined;

  return (
    <div className="detail-panel">
      <div className="toolbar">
        <span>
          <b>{resource.name || resource.uri}</b> <span className="muted small">{resource.dataObjectType ?? ''}</span>
          {obj && <span className="muted small"> · {obj.family} · {(obj.bytes / 1024).toFixed(1)} kB</span>}
        </span>
        <span className="export">
          {canFollow(t) && resource.uri.endsWith(")") && (
            <button className={`small ${follow ? 'active' : ''}`} onClick={() => setFollow((f) => !f)}>
              {follow ? 'Stop following' : 'Follow live (ETP push)'}
            </button>
          )}
          <button className="small ghost" onClick={() => setShowXml((s) => !s)} disabled={!obj}>
            {showXml ? 'Parsed' : 'Document'}
          </button>
        </span>
      </div>
      <div className="muted small mono">{resource.uri}</div>
      {missing && <div className="warn small">{missing}</div>}
      {obj && showXml && <pre className="xml">{obj.xml}</pre>}
      {obj && !showXml && parsed && (
        <>
          {citation && (
            <div className="small muted">
              {[citation.originator ? `by ${String(citation.originator)}` : '', citation.creation ? `created ${String(citation.creation)}` : '', citation.lastUpdate ? `updated ${String(citation.lastUpdate)}` : '', citation.format ? String(citation.format) : ''].filter(Boolean).join(' · ')}
            </div>
          )}
          <Fields o={parsed} />
          {indexes && indexes.length > 0 && (
            <>
              <h3>Index</h3>
              <table className="grid small">
                <thead>
                  <tr>
                    <th>Mnemonic</th>
                    <th>Kind</th>
                    <th>Unit</th>
                    <th>Direction</th>
                    <th>Datum</th>
                  </tr>
                </thead>
                <tbody>
                  {indexes.map((ix, i) => (
                    <tr key={i}>
                      <td className="mono">{String(ix.mnemonic ?? '')}</td>
                      <td>{String(ix.kind ?? '')}</td>
                      <td>{String(ix.uom ?? '')}</td>
                      <td>{String(ix.direction ?? '')}</td>
                      <td>{String(ix.datumReference ?? '')}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </>
          )}
          {channels && channels.length > 0 && (
            <>
              <h3>Channels ({channels.length})</h3>
              <table className="grid small curves">
                <thead>
                  <tr>
                    <th>Mnemonic</th>
                    <th>Unit</th>
                    <th>Kind</th>
                    <th>Start</th>
                    <th>End</th>
                    <th>Status</th>
                    <th>Title</th>
                  </tr>
                </thead>
                <tbody>
                  {channels.map((c, i) => (
                    <tr key={String(c.uuid ?? c.uid ?? c.mnemonic ?? i)}>
                      <td className="mono">{String(c.mnemonic ?? '')}</td>
                      <td>{String(c.uom ?? c.unit ?? '')}</td>
                      <td>{String(c.dataKind ?? c.typeLogData ?? '')}</td>
                      <td className="mono small">{String(c.startIndex ?? scalar(c.minIndex) ?? c.minDateTimeIndex ?? '')}</td>
                      <td className="mono small">{String(c.endIndex ?? scalar(c.maxIndex) ?? c.maxDateTimeIndex ?? '')}</td>
                      <td>{c.isActive === true ? 'active' : String(c.growingStatus ?? '')}</td>
                      <td className="muted">{String(c.title ?? c.curveDescription ?? '')}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </>
          )}
          {stations && stations.length > 0 && (
            <>
              <h3>Stations ({stations.length})</h3>
              <table className="grid small">
                <thead>
                  <tr>
                    <th>MD</th>
                    <th>Incl</th>
                    <th>Azi</th>
                    <th>TVD</th>
                    <th>Type</th>
                    <th>Time</th>
                  </tr>
                </thead>
                <tbody>
                  {stations.slice(0, 500).map((s, i) => (
                    <tr key={String(s.uid ?? i)}>
                      <td className="mono">{scalar(s.md) ?? ''}</td>
                      <td className="mono">{scalar(s.incl) ?? ''}</td>
                      <td className="mono">{scalar(s.azi) ?? ''}</td>
                      <td className="mono">{scalar(s.tvd) ?? ''}</td>
                      <td>{String(s.typeTrajStation ?? '')}</td>
                      <td className="mono small">{String(s.dTimStn ?? '')}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {stations.length > 500 && <div className="muted small">First 500 of {stations.length} stations.</div>}
            </>
          )}
        </>
      )}
      {obj && !showXml && !parsed && <div className="muted small">Not a WITSML document this client parses; see the document.</div>}
      {follow && (
        <>
          <h3>
            Live rows {rows.length ? `(${rows.length})` : ''} <span className="muted small">(ETP push; the newest 5,000 are kept)</span>
          </h3>
          {layout ? <DataTable mnemonics={layout.mnemonics} units={layout.units} rows={rows} follow /> : <div className="muted small">Waiting for the channel layout…</div>}
        </>
      )}
    </div>
  );
}
