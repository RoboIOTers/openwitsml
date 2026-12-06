import { Fragment, useCallback, useEffect, useState } from 'react';
import { api, type AuditEntry } from '../api';
import type { Selection } from './StoreTree';

interface Props {
  selection: Selection | null;
  /** Bumped after every write so the list refreshes. */
  refreshKey: number;
  onError: (e: unknown) => void;
}

const PAGE = 100;

const ACTIONS = ['', 'add', 'update', 'delete', 'job.create', 'job.update', 'job.delete', 'job.start', 'job.stop', 'connection.create', 'connection.update', 'connection.delete'];
const ORIGINS = ['', 'ui', 'cli', 'api', 'sync', 'copy'];

function objectLabel(e: AuditEntry): string {
  if (!e.objectType) return '';
  const path = [e.uidWell, e.uidWellbore, e.uid].filter(Boolean).join(' / ');
  return `${e.objectType} ${path}`;
}

/** Every write to a store and every configuration change, newest first, with the document that was sent. */
export function AuditPanel({ selection, refreshKey, onError }: Props) {
  const [rows, setRows] = useState<AuditEntry[]>([]);
  const [more, setMore] = useState(false);
  const [thisWell, setThisWell] = useState(false);
  const [action, setAction] = useState('');
  const [origin, setOrigin] = useState('');
  const [open, setOpen] = useState<number | null>(null);
  const uidWell = thisWell ? selection?.well.uid : undefined;

  const load = useCallback(
    async (before?: number) => {
      try {
        const page = await api.audit({ limit: PAGE, before, uidWell, action, origin });
        setRows((r) => (before ? [...r, ...page] : page));
        setMore(page.length === PAGE);
      } catch (e) {
        onError(e);
      }
    },
    [uidWell, action, origin, onError],
  );

  useEffect(() => {
    void load();
  }, [load, refreshKey]);

  return (
    <div className="audit">
      <div className="toolbar">
        <label className="check" title={selection ? `Only ${selection.well.uid}` : 'Select a well in the tree first'}>
          <input type="checkbox" checked={thisWell} disabled={!selection} onChange={(e) => setThisWell(e.target.checked)} /> this well only{thisWell && uidWell ? ` (${uidWell})` : ''}
        </label>
        <label>
          Action{' '}
          <select value={action} onChange={(e) => setAction(e.target.value)}>
            {ACTIONS.map((a) => (
              <option key={a} value={a}>
                {a || 'all'}
              </option>
            ))}
          </select>
        </label>
        <label>
          From{' '}
          <select value={origin} onChange={(e) => setOrigin(e.target.value)}>
            {ORIGINS.map((o) => (
              <option key={o} value={o}>
                {o || 'anywhere'}
              </option>
            ))}
          </select>
        </label>
        <button className="ghost" onClick={() => void load()}>
          Refresh
        </button>
      </div>
      {rows.length === 0 ? (
        <div className="empty">Nothing recorded yet. Every add, update and delete made through OpenWITSML (screen, CLI, sync jobs and copies) appears here.</div>
      ) : (
        <table className="grid audit-table">
          <thead>
            <tr>
              <th>When</th>
              <th>Who</th>
              <th>Action</th>
              <th>Store</th>
              <th>Object</th>
              <th>Result</th>
              <th>Note</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((e) => (
              <Fragment key={e.id}>
                <tr className={e.document ? 'clickable' : ''} onClick={() => e.document && setOpen(open === e.id ? null : e.id)} title={e.document ? 'Show the document that was sent' : undefined}>
                  <td className="mono nowrap">{new Date(e.at).toLocaleString()}</td>
                  <td>
                    {e.actor} <span className="muted small">{e.origin}</span>
                  </td>
                  <td className={`chg ${e.action === 'delete' || e.action.endsWith('.delete') ? 'removed' : e.action === 'add' || e.action.endsWith('.create') ? 'added' : ''}`}>{e.action}</td>
                  <td title={e.storeUrl}>{e.store ?? ''}</td>
                  <td className="mono">{objectLabel(e)}</td>
                  <td className={e.ok ? '' : 'audit-fail'}>{e.ok ? 'ok' : `failed${e.result !== undefined ? ` (${e.result})` : ''}`}</td>
                  <td className="muted">{e.message ?? ''}</td>
                </tr>
                {open === e.id && e.document && (
                  <tr>
                    <td colSpan={7}>
                      <pre className="xml">{e.document}</pre>
                    </td>
                  </tr>
                )}
              </Fragment>
            ))}
          </tbody>
        </table>
      )}
      {more && (
        <div className="toolbar">
          <button className="ghost" onClick={() => void load(rows.at(-1)?.id)}>
            Older entries
          </button>
        </div>
      )}
    </div>
  );
}
