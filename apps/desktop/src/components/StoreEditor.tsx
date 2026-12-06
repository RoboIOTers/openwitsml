import { useEffect, useMemo, useState } from 'react';
import {
  newObjectTemplate,
  parseElementTree,
  planUpdate,
  serializeElementTree,
  TEMPLATE_TYPES,
  validateWriteDocument,
  idOnlyQuery,
  type ServerCapabilities,
  type UpdatePlan,
  type ValidationIssue,
  type WitsmlVersion,
  type WriteOp,
} from '@openwitsml/core';
import type { CopyReport, LasImportReport } from '@openwitsml/sync-engine';
import { api, type ConnectionProfile } from '../api';
import type { Selection } from './StoreTree';

interface Props {
  connectionId: string;
  connections: ConnectionProfile[];
  version: WitsmlVersion;
  capabilities: ServerCapabilities;
  selection: Selection | null;
  onError: (e: unknown) => void;
  /** Called after a successful write so the tree can re-list; `deleted` when the selected object is gone. */
  onStoreChanged?: (deleted: boolean) => void;
}

type Mode = 'edit' | 'new' | 'delete' | 'copy' | 'import';

interface Target {
  type: string;
  ids: { uidWell?: string; uidWellbore?: string; uid?: string };
  label: string;
}

/** The data-object the tree selection points at. */
function targetOf(sel: Selection | null): Target | null {
  if (!sel) return null;
  switch (sel.kind) {
    case 'well':
      return { type: 'well', ids: { uidWell: sel.well.uid }, label: sel.well.name ?? sel.well.uid };
    case 'wellbore':
      return { type: 'wellbore', ids: { uidWell: sel.well.uid, uidWellbore: sel.wellbore.uid }, label: sel.wellbore.name ?? sel.wellbore.uid };
    case 'log':
      return { type: 'log', ids: { uidWell: sel.well.uid, uidWellbore: sel.wellbore.uid, uid: sel.log.uid }, label: sel.log.name ?? sel.log.uid };
    case 'object':
      return { type: sel.ref.type, ids: { uidWell: sel.well.uid, uidWellbore: sel.wellbore.uid, uid: sel.ref.uid }, label: sel.ref.name ?? sel.ref.uid };
  }
}

/** Store documents arrive with CRLF entities and the server's own layout; re-indent for editing. */
function tidyXml(xml: string): string {
  try {
    return serializeElementTree(parseElementTree(xml));
  } catch {
    return xml;
  }
}

function Issues({ issues }: { issues: ValidationIssue[] }) {
  if (!issues.length) return null;
  return (
    <ul className="issues">
      {issues.map((i, k) => (
        <li key={k} className={i.level}>
          <span className="lvl">{i.level}</span> {i.message}
          {i.code ? <span className="muted mono"> {i.code}</span> : null}
        </li>
      ))}
    </ul>
  );
}

interface Outcome {
  op: string;
  result: number;
  message: string;
}

export function StoreEditor({ connectionId, connections, version, capabilities, selection, onError, onStoreChanged }: Props) {
  const target = targetOf(selection);
  const [mode, setMode] = useState<Mode>('edit');
  const [busy, setBusy] = useState(false);
  const [outcomes, setOutcomes] = useState<Outcome[]>([]);

  // ------------------------------------------------------------------ edit
  const [original, setOriginal] = useState<string | null>(null);
  const [edited, setEdited] = useState('');

  const loadCurrent = async () => {
    if (!target) return;
    setBusy(true);
    try {
      const { xml } = await api.objectXml(connectionId, target.type, target.ids);
      const tidy = tidyXml(xml);
      setOriginal(tidy);
      setEdited(tidy);
    } catch (e) {
      onError(e);
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    setOriginal(null);
    setEdited('');
    // Keep the result of a delete visible: the deleted object's selection is cleared right after.
    if (target) setOutcomes([]);
    if (mode === 'edit' && target) void loadCurrent();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connectionId, target?.type, target?.ids.uidWell, target?.ids.uidWellbore, target?.ids.uid, mode]);

  // Derived as the user types (cheap: a pure diff in the browser).
  const { plan, planError } = useMemo((): { plan: UpdatePlan | null; planError: string | null } => {
    if (mode !== 'edit' || original === null) return { plan: null, planError: null };
    try {
      return { plan: planUpdate(original, edited, target?.type), planError: null };
    } catch (e) {
      return { plan: null, planError: (e as Error).message };
    }
  }, [edited, original, mode, target?.type]);

  const vctx = { type: target?.type, version, capabilities };
  const updIssues = useMemo(() => (plan?.updateXml ? validateWriteDocument('update', plan.updateXml, vctx).issues : []), [plan]); // eslint-disable-line react-hooks/exhaustive-deps
  const delIssues = useMemo(() => (plan?.deleteXml ? validateWriteDocument('delete', plan.deleteXml, vctx).issues : []), [plan]); // eslint-disable-line react-hooks/exhaustive-deps
  const planOk = plan && !updIssues.some((i) => i.level === 'error') && !delIssues.some((i) => i.level === 'error');

  const send = async (op: WriteOp, type: string, xml: string, optionsIn?: string): Promise<boolean> => {
    const r = await api.write(connectionId, op, type, xml, optionsIn);
    const message = r.result < 1 ? (r.suppMsgOut || (await api.explain(connectionId, r.result).catch(() => ({ message: '' }))).message) : r.suppMsgOut ?? '';
    setOutcomes((o) => [...o, { op, result: r.result, message }]);
    return r.result >= 1;
  };

  const applyEdit = async () => {
    if (!plan || !target) return;
    setBusy(true);
    setOutcomes([]);
    try {
      if (plan.updateXml && !(await send('update', target.type, plan.updateXml))) return;
      if (plan.deleteXml && !(await send('delete', target.type, plan.deleteXml))) return;
      // Verify: re-read and diff against what we meant to store.
      const { xml } = await api.objectXml(connectionId, target.type, target.ids);
      const left = planUpdate(tidyXml(xml), edited, target.type);
      setOutcomes((o) => [...o, { op: 'verify', result: left.changes.length ? -1 : 1, message: left.changes.length ? `store still differs: ${left.changes.map((c) => c.path).join(', ')}` : 'store now matches the edited document' }]);
      const tidy = tidyXml(xml);
      setOriginal(tidy);
      if (!left.changes.length) setEdited(tidy);
      onStoreChanged?.(false);
    } catch (e) {
      onError(e);
    } finally {
      setBusy(false);
    }
  };

  // ------------------------------------------------------------------- new
  const parentIds = selection && selection.kind !== 'well' ? { uidWell: selection.well.uid, uidWellbore: selection.wellbore.uid, nameWell: selection.well.name, nameWellbore: selection.wellbore.name } : selection ? { uidWell: selection.well.uid, nameWell: selection.well.name } : {};
  const [newType, setNewType] = useState<string>('log');
  const [newUid, setNewUid] = useState('');
  const [newName, setNewName] = useState('');
  const [newIndex, setNewIndex] = useState<'measured depth' | 'date time'>('measured depth');
  const [newXml, setNewXml] = useState('');
  const newIssues = useMemo(() => (newXml ? validateWriteDocument('add', newXml, { type: newType, version, capabilities }).issues : []), [newXml, newType, version, capabilities]);
  const makeTemplate = () => setNewXml(newObjectTemplate(version, newType, { ...parentIds, uid: newUid || `${newType.toUpperCase()}-${Date.now().toString(36).toUpperCase()}`, name: newName || `New ${newType}`, indexType: newIndex }));
  const addNew = async () => {
    setBusy(true);
    setOutcomes([]);
    try {
      if (await send('add', newType, newXml)) onStoreChanged?.(false);
    } catch (e) {
      onError(e);
    } finally {
      setBusy(false);
    }
  };

  // ---------------------------------------------------------------- delete
  const [confirmUid, setConfirmUid] = useState('');
  const [cascade, setCascade] = useState(false);
  const deleteXml = target ? idOnlyQuery(version, target.type, target.ids) : '';
  const deleteIssues = useMemo(() => (deleteXml ? validateWriteDocument('delete', deleteXml, { type: target?.type, version, capabilities }).issues : []), [deleteXml, target?.type, version, capabilities]);
  const targetUid = target?.ids.uid ?? target?.ids.uidWellbore ?? target?.ids.uidWell ?? '';
  const parentType = target?.type === 'well' || target?.type === 'wellbore';
  const doDelete = async () => {
    if (!target) return;
    setBusy(true);
    setOutcomes([]);
    try {
      const ok = await send('delete', target.type, deleteXml, cascade ? 'cascadedDelete=true' : undefined);
      setConfirmUid('');
      if (ok) onStoreChanged?.(true);
    } catch (e) {
      onError(e);
    } finally {
      setBusy(false);
    }
  };

  // ------------------------------------------------------------------ copy
  const others = connections;
  const [copyTo, setCopyTo] = useState('');
  const [copyWellUid, setCopyWellUid] = useState('');
  const [copyWellName, setCopyWellName] = useState('');
  const [copyTypes, setCopyTypes] = useState<string[]>(['log', 'trajectory', 'mudLog', 'message', 'rig', 'bhaRun', 'tubular', 'wbGeometry']);
  const [copyExisting, setCopyExisting] = useState<'skip' | 'update'>('skip');
  const [copyHeaders, setCopyHeaders] = useState(false);
  const [report, setReport] = useState<CopyReport | null>(null);
  const runCopy = async (dryRun: boolean) => {
    if (!selection) return;
    setBusy(true);
    setReport(null);
    try {
      const rep = await api.copy({
          source: { connectionId },
          target: { connectionId: copyTo || connectionId },
          uidWell: selection.well.uid,
          uidWellbores: selection.kind === 'well' ? undefined : [selection.wellbore.uid],
          objects: target && target.type !== 'well' && target.type !== 'wellbore' ? [{ type: target.type, uidWellbore: target.ids.uidWellbore as string, uid: target.ids.uid as string }] : undefined,
          types: copyTypes,
          well: copyWellUid || copyWellName ? { uid: copyWellUid || undefined, name: copyWellName || undefined } : undefined,
          existing: copyExisting,
          logData: !copyHeaders,
          dryRun,
        });
      setReport(rep);
      if (!dryRun && sameStore) onStoreChanged?.(false);
    } catch (e) {
      onError(e);
    } finally {
      setBusy(false);
    }
  };
  const sameStore = (copyTo || connectionId) === connectionId;

  // ---------------------------------------------------------------- import
  const [lasText, setLasText] = useState('');
  const [lasName, setLasName] = useState('');
  const [lasUid, setLasUid] = useState('');
  const [lasLogName, setLasLogName] = useState('');
  const [lasExisting, setLasExisting] = useState<'fail' | 'append'>('fail');
  const [lasReport, setLasReport] = useState<LasImportReport | null>(null);
  const importWellbore = selection && selection.kind !== 'well' ? { uidWell: selection.well.uid, uidWellbore: selection.wellbore.uid, label: `${selection.well.name ?? selection.well.uid} / ${selection.wellbore.name ?? selection.wellbore.uid}` } : null;
  const pickLas = (file: File | undefined) => {
    if (!file) return;
    setLasName(file.name);
    setLasReport(null);
    file.text().then(setLasText).catch(onError);
  };
  const runImport = async (dryRun: boolean) => {
    if (!importWellbore || !lasText) return;
    setBusy(true);
    try {
      const r = await api.importLas(connectionId, { las: lasText, uidWell: importWellbore.uidWell, uidWellbore: importWellbore.uidWellbore, uid: lasUid || undefined, name: lasLogName || undefined, existing: lasExisting, dryRun });
      setLasReport(r);
      if (!dryRun) onStoreChanged?.(false);
    } catch (e) {
      onError(e);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="editor">
      <nav className="tabs sub">
        {(['edit', 'new', 'delete', 'copy', 'import'] as Mode[]).map((m) => (
          <button key={m} className={mode === m ? 'active' : ''} onClick={() => setMode(m)}>
            {{ edit: 'Edit', new: 'New object', delete: 'Delete', copy: 'Copy to store', import: 'Import LAS' }[m]}
          </button>
        ))}
      </nav>

      {mode === 'import' &&
        (!importWellbore ? (
          <div className="empty">Select a wellbore (or anything under one) in the tree: the LAS file becomes a log there.</div>
        ) : (
          <>
            <div className="toolbar">
              <span>
                Import a LAS 2.0 / 3.0 file as a log under <b>{importWellbore.label}</b>
              </span>
            </div>
            <div className="form inline">
              <label>
                File
                <input type="file" accept=".las,.LAS,text/plain" onChange={(e) => pickLas(e.target.files?.[0])} />
              </label>
              <label>
                Log uid
                <input className="mono" value={lasUid} onChange={(e) => setLasUid(e.target.value)} placeholder="from the file (LOGID), else index-curve" />
              </label>
              <label>
                Log name
                <input value={lasLogName} onChange={(e) => setLasLogName(e.target.value)} placeholder="from the file" />
              </label>
              <label>
                If the log exists
                <select value={lasExisting} onChange={(e) => setLasExisting(e.target.value as 'fail' | 'append')}>
                  <option value="fail">stop</option>
                  <option value="append">append (add curves, upsert rows)</option>
                </select>
              </label>
              <button className="small" disabled={busy || !lasText} onClick={() => void runImport(true)}>
                Preview
              </button>
              {lasReport?.dryRun && (
                <button className="small" disabled={busy} onClick={() => void runImport(false)}>
                  Import {lasReport.rows.toLocaleString()} rows
                </button>
              )}
              {lasName && <span className="muted small">{lasName}{lasText ? ` · ${(lasText.length / 1024).toFixed(0)} kB` : ''}</span>}
            </div>
            {lasReport && (
              <div className="qaqc-report">
                <div className={lasReport.dryRun ? 'small' : 'ok small'}>
                  {lasReport.dryRun ? 'Would write' : 'Wrote'} <b>{lasReport.rows.toLocaleString()} rows</b> into <span className="mono">{lasReport.log.uid}</span> ({lasReport.log.name}), {lasReport.indexType}, {lasReport.created ? 'a new log' : `an existing log${lasReport.curvesAdded.length ? `, adding ${lasReport.curvesAdded.join(', ')}` : ''}`}
                  {lasReport.endIndex ? `; end index now ${lasReport.endIndex}` : ''} · {lasReport.elapsedMs} ms
                </div>
                {lasReport.warnings.map((w) => (
                  <div key={w} className="warn small">
                    {w}
                  </div>
                ))}
                <table className="grid small">
                  <thead>
                    <tr>
                      <th>Curve</th>
                      <th>Unit</th>
                      <th>Description</th>
                    </tr>
                  </thead>
                  <tbody>
                    {lasReport.curves.map((c) => (
                      <tr key={c.mnemonic}>
                        <td className="mono">{c.mnemonic}</td>
                        <td className="mono">{c.unit}</td>
                        <td className="muted">{c.description ?? ''}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </>
        ))}

      {mode === 'edit' &&
        (!target ? (
          <div className="empty">Select a well, wellbore, log or object in the tree to edit it.</div>
        ) : (
          <>
            <div className="toolbar">
              <span>
                Editing <b>{target.type}</b> <span className="mono">{target.label}</span>
                {target.type === 'log' && <span className="muted small"> · header only (curve data is not loaded into the editor)</span>}
              </span>
              <span className="export">
                <button className="small ghost" onClick={loadCurrent} disabled={busy}>
                  Reload from store
                </button>
              </span>
            </div>
            <textarea className="xml" spellCheck={false} value={edited} onChange={(e) => setEdited(e.target.value)} placeholder={busy ? 'Loading…' : ''} />
            {planError && <Issues issues={[{ level: 'error', message: planError }]} />}
            {plan && (
              <div className="plan">
                <h3>Changes {plan.changes.length ? `(${plan.changes.length})` : ''}</h3>
                {plan.changes.length === 0 ? (
                  <div className="muted small">No changes. Server-managed elements (timestamps, index ranges, objectGrowing…) are ignored.</div>
                ) : (
                  <table className="grid">
                    <tbody>
                      {plan.changes.map((c, i) => (
                        <tr key={i}>
                          <td className={`chg ${c.kind}`}>{c.kind}</td>
                          <td className="mono">{c.path}</td>
                          <td className="mono muted">{c.before ?? ''}</td>
                          <td className="mono">{c.after ?? ''}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
                {plan.updateXml && (
                  <details>
                    <summary>UpdateInStore document</summary>
                    <pre className="xml">{plan.updateXml}</pre>
                  </details>
                )}
                <Issues issues={updIssues.filter((i) => i.level !== 'info')} />
                {plan.deleteXml && (
                  <details open>
                    <summary>Partial DeleteFromStore (UpdateInStore cannot remove elements)</summary>
                    <pre className="xml">{plan.deleteXml}</pre>
                  </details>
                )}
                <Issues issues={delIssues.filter((i) => i.level !== 'info')} />
                <div className="toolbar">
                  <button onClick={applyEdit} disabled={busy || !planOk || plan.changes.length === 0}>
                    {busy ? 'Applying…' : `Apply ${plan.changes.length} change(s)`}
                  </button>
                </div>
              </div>
            )}
          </>
        ))}

      {mode === 'new' && (
        <>
          <div className="toolbar">
            <label>
              Type
              <select value={newType} onChange={(e) => setNewType(e.target.value)}>
                {TEMPLATE_TYPES.map((t) => (
                  <option key={t}>{t}</option>
                ))}
              </select>
            </label>
            <label>
              uid <input className="mono" value={newUid} onChange={(e) => setNewUid(e.target.value)} placeholder="(generated)" />
            </label>
            <label>
              Name <input value={newName} onChange={(e) => setNewName(e.target.value)} />
            </label>
            {newType === 'log' && (
              <label>
                Index
                <select value={newIndex} onChange={(e) => setNewIndex(e.target.value as typeof newIndex)}>
                  <option value="measured depth">depth</option>
                  <option value="date time">time</option>
                </select>
              </label>
            )}
            <button className="ghost" onClick={makeTemplate}>
              Generate template
            </button>
          </div>
          <div className="muted small">
            Parent: {newType === 'well' ? '— (top-level object)' : newType === 'wellbore' ? (parentIds.uidWell ?? 'select a well in the tree') : parentIds.uidWellbore ? `${parentIds.uidWell} / ${parentIds.uidWellbore}` : 'select a wellbore in the tree'}
          </div>
          <textarea className="xml" spellCheck={false} value={newXml} onChange={(e) => setNewXml(e.target.value)} placeholder="Generate a template or paste an AddToStore document." />
          <Issues issues={newIssues} />
          <div className="toolbar">
            <button onClick={addNew} disabled={busy || !newXml || newIssues.some((i) => i.level === 'error')}>
              {busy ? 'Adding…' : 'Add to store'}
            </button>
          </div>
        </>
      )}

      {mode === 'delete' &&
        (!target ? (
          <div className="empty">Select the object to delete in the tree.</div>
        ) : (
          <>
            <p>
              Delete <b>{target.type}</b> <span className="mono">{target.label}</span> ({targetUid}) from this store. This cannot be undone.
            </p>
            <pre className="xml">{deleteXml}</pre>
            <Issues issues={deleteIssues} />
            {parentType && (
              <label className="check">
                <input type="checkbox" checked={cascade} onChange={(e) => setCascade(e.target.checked)} /> cascadedDelete=true (also delete child objects
                {capabilities.cascadedDeleteOs ? '' : ' — server does not advertise support'})
              </label>
            )}
            <div className="toolbar">
              <label>
                Type the uid to confirm <input className="mono" value={confirmUid} onChange={(e) => setConfirmUid(e.target.value)} placeholder={targetUid} />
              </label>
              <button className="danger" onClick={doDelete} disabled={busy || confirmUid !== targetUid || deleteIssues.some((i) => i.level === 'error')}>
                {busy ? 'Deleting…' : 'Delete'}
              </button>
            </div>
          </>
        ))}

      {mode === 'copy' &&
        (!selection ? (
          <div className="empty">Select a well, a wellbore or a single object to copy.</div>
        ) : (
          <>
            <p>
              Copy{' '}
              {target && target.type !== 'well' && target.type !== 'wellbore' ? (
                <>
                  {target.type} <span className="mono">{target.label}</span> (with its well and wellbore)
                </>
              ) : selection.kind === 'well' ? (
                <>
                  well <span className="mono">{selection.well.name ?? selection.well.uid}</span> with all its wellbores
                </>
              ) : (
                <>
                  wellbore <span className="mono">{selection.wellbore.name ?? selection.wellbore.uid}</span> and its objects
                </>
              )}{' '}
              to another store. Logs go through the sync engine: batched, verified, and only the missing tail when the log exists.
            </p>
            <div className="toolbar">
              <label>
                Target store
                <select value={copyTo} onChange={(e) => setCopyTo(e.target.value)}>
                  <option value="">(this store)</option>
                  {others
                    .filter((c) => c.id !== connectionId)
                    .map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.name}
                      </option>
                    ))}
                </select>
              </label>
              <label>
                Target well uid <input className="mono" value={copyWellUid} onChange={(e) => setCopyWellUid(e.target.value)} placeholder={selection.well.uid} />
              </label>
              <label>
                Target well name <input value={copyWellName} onChange={(e) => setCopyWellName(e.target.value)} placeholder={selection.well.name ?? ''} />
              </label>
              <label>
                If it exists
                <select value={copyExisting} onChange={(e) => setCopyExisting(e.target.value as 'skip' | 'update')}>
                  <option value="skip">skip</option>
                  <option value="update">update / append</option>
                </select>
              </label>
              <label className="check">
                <input type="checkbox" checked={copyHeaders} onChange={(e) => setCopyHeaders(e.target.checked)} /> log headers only
              </label>
            </div>
            {(!target || target.type === 'well' || target.type === 'wellbore') && (
              <div className="curve-picker">
                {['log', 'trajectory', 'mudLog', 'message', 'rig', 'bhaRun', 'tubular', 'wbGeometry', 'fluidsReport', 'opsReport'].map((t) => (
                  <label key={t} className={`chip ${copyTypes.includes(t) ? 'on' : ''}`}>
                    <input type="checkbox" checked={copyTypes.includes(t)} onChange={(e) => setCopyTypes((s) => (e.target.checked ? [...s, t] : s.filter((x) => x !== t)))} /> {t}
                  </label>
                ))}
              </div>
            )}
            {sameStore && !copyWellUid && <Issues issues={[{ level: 'warning', message: 'Copying to the same store under the same well uid: every object already exists, so nothing will be created. Set a target well uid.' }]} />}
            <div className="toolbar">
              <button className="ghost" onClick={() => runCopy(true)} disabled={busy}>
                Dry run
              </button>
              <button onClick={() => runCopy(false)} disabled={busy}>
                {busy ? 'Copying…' : 'Copy'}
              </button>
            </div>
            {report && (
              <>
                <div className="muted small">
                  {report.dryRun ? 'Plan' : 'Result'}: {report.items.length} object(s), {report.errors} error(s), {report.elapsedMs} ms
                  {report.versions && report.versions.source !== report.versions.target && ` · converted WITSML ${report.versions.source} → ${report.versions.target}`}
                </div>
                <table className="grid">
                  <thead>
                    <tr>
                      <th>Status</th>
                      <th>Action</th>
                      <th>Type</th>
                      <th>Object</th>
                      <th>Note</th>
                    </tr>
                  </thead>
                  <tbody>
                    {report.items.map((i, k) => (
                      <tr key={k}>
                        <td className={`chg ${i.status === 'error' ? 'removed' : i.status === 'done' ? 'added' : ''}`}>{i.status}</td>
                        <td>{i.action}</td>
                        <td>{i.type}</td>
                        <td className="mono">
                          {i.uidWellbore && i.type !== 'wellbore' ? `${i.uidWellbore}/` : ''}
                          {i.uid}
                          {i.targetUid !== i.uid ? ` → ${i.targetUid}` : ''}
                        </td>
                        <td className="muted">
                          {i.message ?? ''}
                          {i.warnings?.map((w) => (
                            <div key={w} className="unit-warn small" title="The target's schema version has no place for this, so it was not copied">
                              {w}
                            </div>
                          ))}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </>
            )}
          </>
        ))}

      {outcomes.length > 0 && (
        <ul className="issues">
          {outcomes.map((o, i) => (
            <li key={i} className={o.result >= 1 ? 'ok' : 'error'}>
              <span className="lvl">{o.op}</span> {o.op === 'verify' ? '' : `Result ${o.result}`} {o.message}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
