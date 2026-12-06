import { useEffect, useState } from 'react';
import type { StoreResponse, WitsmlVersion } from '@openwitsml/core';
import { idOnlyQuery, logLimitsQuery, trajectoryQuery, wellsQuery } from '@openwitsml/core';
import { api } from '../api';
import type { Selection } from './StoreTree';

interface Props {
  connectionId: string;
  version: WitsmlVersion;
  selection: Selection | null;
  onError: (e: unknown) => void;
}

const TYPES = ['well', 'wellbore', 'log', 'trajectory', 'mudLog', 'bhaRun', 'tubular', 'rig', 'message', 'wbGeometry', 'fluidsReport', 'opsReport', 'risk'];

export function QueryConsole({ connectionId, version, selection, onError }: Props) {
  const [type, setType] = useState('well');
  const [query, setQuery] = useState(() => wellsQuery(version));
  const [optionsIn, setOptionsIn] = useState('');
  const [result, setResult] = useState<StoreResponse | null>(null);
  const [busy, setBusy] = useState(false);

  // Offer a template that targets whatever is selected in the tree.
  useEffect(() => {
    if (!selection) return;
    if (selection.kind === 'log') {
      setType('log');
      setQuery(logLimitsQuery(version, { uidWell: selection.well.uid, uidWellbore: selection.wellbore.uid, uid: selection.log.uid }));
    } else if (selection.kind === 'object') {
      setType(selection.ref.type);
      const ids = { uidWell: selection.well.uid, uidWellbore: selection.wellbore.uid, uid: selection.ref.uid };
      setQuery(selection.ref.type === 'trajectory' ? trajectoryQuery(version, ids) : idOnlyQuery(version, selection.ref.type, ids));
      setOptionsIn(selection.ref.type === 'trajectory' ? '' : 'returnElements=all');
    } else if (selection.kind === 'wellbore') {
      setType('log');
      setQuery(idOnlyQuery(version, 'log', { uidWell: selection.well.uid, uidWellbore: selection.wellbore.uid }));
      setOptionsIn('returnElements=id-only');
    } else {
      setType('wellbore');
      setQuery(idOnlyQuery(version, 'wellbore', { uidWell: selection.well.uid }));
      setOptionsIn('returnElements=id-only');
    }
  }, [selection, version]);

  const send = async () => {
    setBusy(true);
    try {
      setResult(await api.query(connectionId, type, query, optionsIn || undefined));
    } catch (e) {
      onError(e);
    } finally {
      setBusy(false);
    }
  };

  const useTemplate = (t: string) => {
    setType(t);
    setQuery(idOnlyQuery(version, t));
    setOptionsIn('returnElements=id-only');
  };

  return (
    <div className="console">
      <div className="toolbar">
        <label>
          WMLtypeIn
          <select value={type} onChange={(e) => setType(e.target.value)}>
            {TYPES.map((t) => (
              <option key={t}>{t}</option>
            ))}
          </select>
        </label>
        <label className="grow">
          OptionsIn
          <input className="mono" value={optionsIn} onChange={(e) => setOptionsIn(e.target.value)} placeholder="returnElements=all;maxReturnNodes=1000" />
        </label>
        <button className="small" onClick={() => useTemplate(type)} title="Replace the query with a minimal id-only template for this type">
          id-only template
        </button>
        <button onClick={send} disabled={busy}>
          {busy ? 'Sending…' : 'GetFromStore'}
        </button>
      </div>
      <textarea className="mono xml" value={query} onChange={(e) => setQuery(e.target.value)} spellCheck={false} />
      {result && (
        <>
          <div className={`result-bar ${result.result >= 1 ? 'ok' : 'bad'}`}>
            Result {result.result}
            {result.partial ? ' (partial — truncated)' : ''} · {result.elapsedMs} ms{result.suppMsgOut ? ` · ${result.suppMsgOut}` : ''} · {result.xmlOut.length.toLocaleString()} chars
          </div>
          <pre className="mono xml-out">{result.xmlOut || '(empty XMLout)'}</pre>
        </>
      )}
    </div>
  );
}
