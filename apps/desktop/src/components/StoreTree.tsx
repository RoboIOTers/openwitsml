import { useCallback, useEffect, useRef, useState } from 'react';
import type { Log, ObjectRef, Well, Wellbore } from '@openwitsml/core';
import { api } from '../api';

export type Selection =
  | { kind: 'well'; well: Well }
  | { kind: 'wellbore'; well: Well; wellbore: Wellbore }
  | { kind: 'log'; well: Well; wellbore: Wellbore; log: Log }
  | { kind: 'object'; well: Well; wellbore: Wellbore; ref: ObjectRef };

interface Props {
  connectionId: string;
  selected: Selection | null;
  onSelect: (s: Selection) => void;
  onError: (e: unknown) => void;
  /** Bumped after a write; open nodes re-list their children. */
  refreshKey?: number;
}

const OTHER_TYPES = ['trajectory', 'mudLog', 'bhaRun', 'tubular', 'rig', 'message', 'wbGeometry'];

export function StoreTree({ connectionId, selected, onSelect, onError, refreshKey = 0 }: Props) {
  const [wells, setWells] = useState<Well[] | null>(null);
  const [activeOnly, setActiveOnly] = useState(false);
  const [filter, setFilter] = useState('');
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;

  // Reload only when the store or filter changes — never because a callback prop changed identity.
  useEffect(() => {
    setWells(null);
    api
      .wells(connectionId, activeOnly)
      .then(setWells)
      .catch((e) => {
        onErrorRef.current(e);
        setWells([]);
      });
  }, [connectionId, activeOnly]);

  // A refresh re-lists in place, keeping expanded nodes mounted.
  useEffect(() => {
    if (!refreshKey) return;
    api.wells(connectionId, activeOnly).then(setWells).catch(() => undefined);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [refreshKey]);

  const visible = (wells ?? []).filter((w) => !filter || (w.name ?? '').toLowerCase().includes(filter.toLowerCase()) || w.uid.includes(filter));

  return (
    <div className="tree-panel">
      <div className="pane-title">
        <h2>Wells {wells ? <span className="muted">({visible.length})</span> : null}</h2>
        <label className="check small">
          <input type="checkbox" checked={activeOnly} onChange={(e) => setActiveOnly(e.target.checked)} /> active only
        </label>
      </div>
      <input className="filter" placeholder="Filter wells…" value={filter} onChange={(e) => setFilter(e.target.value)} />
      {wells === null ? (
        <div className="empty">Loading wells…</div>
      ) : (
        <ul className="tree">
          {visible.map((w) => (
            <WellNode key={w.uid} connectionId={connectionId} well={w} selected={selected} onSelect={onSelect} onError={onError} refreshKey={refreshKey} />
          ))}
          {visible.length === 0 && <li className="muted">No wells returned.</li>}
        </ul>
      )}
    </div>
  );
}

function WellNode({ connectionId, well, selected, onSelect, onError, refreshKey }: Props & { well: Well }) {
  const [open, setOpen] = useState(false);
  const [wellbores, setWellbores] = useState<Wellbore[] | null>(null);
  const loaded = useRef(false);
  loaded.current = wellbores !== null;

  useEffect(() => {
    if (!refreshKey || !loaded.current) return;
    api.wellbores(connectionId, well.uid).then(setWellbores).catch(() => undefined);
  }, [refreshKey, connectionId, well.uid]);

  const toggle = async () => {
    setOpen((o) => !o);
    onSelect({ kind: 'well', well });
    if (!wellbores) {
      try {
        setWellbores(await api.wellbores(connectionId, well.uid));
      } catch (e) {
        onError(e);
        setWellbores([]);
      }
    }
  };

  return (
    <li>
      <button className={`node ${selected?.kind === 'well' && selected.well.uid === well.uid ? 'selected' : ''}`} onClick={toggle}>
        <span className="caret">{open ? '▾' : '▸'}</span>
        <span className="label">{well.name ?? well.uid}</span>
        {well.statusWell && well.statusWell !== 'active' && <span className="pill">{well.statusWell}</span>}
          {well.statusWell === 'active' && <span className="tree-live" title="Active well: data may still be arriving" aria-label="active" />}
      </button>
      {open && (
        <ul>
          {wellbores === null && <li className="muted">Loading…</li>}
          {wellbores?.map((wb) => (
            <WellboreNode key={wb.uid} connectionId={connectionId} well={well} wellbore={wb} selected={selected} onSelect={onSelect} onError={onError} refreshKey={refreshKey} />
          ))}
          {wellbores?.length === 0 && <li className="muted">No wellbores.</li>}
        </ul>
      )}
    </li>
  );
}

function WellboreNode({ connectionId, well, wellbore, selected, onSelect, onError, refreshKey }: Props & { well: Well; wellbore: Wellbore }) {
  const [open, setOpen] = useState(false);
  const [logs, setLogs] = useState<Log[] | null>(null);
  const [others, setOthers] = useState<Record<string, ObjectRef[]>>({});
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;

  const load = useCallback(async () => {
    try {
      setLogs(await api.logs(connectionId, well.uid, wellbore.uid));
    } catch (e) {
      onErrorRef.current(e);
      setLogs([]);
    }
    // Other object types are cheap id-only listings; failures are per-type and non-fatal (store may not support the type).
    for (const type of OTHER_TYPES) {
      api
        .objects(connectionId, well.uid, wellbore.uid, type)
        .then((refs) => setOthers((o) => ({ ...o, [type]: refs })))
        .catch(() => setOthers((o) => ({ ...o, [type]: [] })));
    }
  }, [connectionId, well.uid, wellbore.uid]);

  const loaded = useRef(false);
  loaded.current = logs !== null;
  useEffect(() => {
    if (refreshKey && loaded.current) void load();
  }, [refreshKey, load]);

  const toggle = async () => {
    setOpen((o) => !o);
    onSelect({ kind: 'wellbore', well, wellbore });
    if (!logs) await load();
  };

  const isSel = (uid: string, kind: 'log' | 'object') =>
    selected?.kind === kind && selected.wellbore.uid === wellbore.uid && (kind === 'log' ? (selected as { log: Log }).log.uid === uid : (selected as { ref: ObjectRef }).ref.uid === uid);

  return (
    <li>
      <button className={`node ${selected?.kind === 'wellbore' && selected.wellbore.uid === wellbore.uid ? 'selected' : ''}`} onClick={toggle}>
        <span className="caret">{open ? '▾' : '▸'}</span>
        <span className="label">{wellbore.name ?? wellbore.uid}</span>
        {wellbore.statusWellbore && <span className="pill">{wellbore.statusWellbore}</span>}
      </button>
      {open && (
        <ul>
          <li className="group">Logs {logs ? `(${logs.length})` : ''}</li>
          {logs === null && <li className="muted">Loading…</li>}
          {logs?.map((log) => (
            <li key={log.uid}>
              <button className={`node leaf ${isSel(log.uid, 'log') ? 'selected' : ''}`} onClick={() => onSelect({ kind: 'log', well, wellbore, log })}>
                <span className="icon-type">{log.indexType === 'date time' ? '⏱' : '↕'}</span>
                <span className="label">{log.name ?? log.uid}</span>
                {log.objectGrowing && <span className="pill live">growing</span>}
                <span className="muted small">{log.dataRowCount !== undefined ? `${log.dataRowCount} rows` : ''}</span>
              </button>
            </li>
          ))}
          {OTHER_TYPES.filter((t) => (others[t]?.length ?? 0) > 0).map((type) => (
            <li key={type}>
              <div className="group">
                {type} ({others[type].length})
              </div>
              <ul>
                {others[type].map((ref) => (
                  <li key={ref.uid}>
                    <button className={`node leaf ${isSel(ref.uid, 'object') ? 'selected' : ''}`} onClick={() => onSelect({ kind: 'object', well, wellbore, ref })}>
                      <span className="label">{ref.name ?? ref.uid}</span>
                    </button>
                  </li>
                ))}
              </ul>
            </li>
          ))}
        </ul>
      )}
    </li>
  );
}
