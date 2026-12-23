import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { canConvert, compatibleUnits, knownUnit, quantityOf, type Log, type LogDataBlock, type LogDataResult } from '@openwitsml/core';
import { toCsv, toLas, toParquet, toWitsmlXml } from '@openwitsml/export';
import { appendBlocks, DEFAULT_COLORS, mergeSeries, seriesFromBlocks, type LogSeries, type TrackSpec } from '@openwitsml/log-viewer';
import type { ChannelMapping, DictionaryEntry, LogSyncSpec, SyncJobConfig } from '@openwitsml/sync-engine';
import { api, type JobView } from '../api';
import { DataTable } from './DataTable';
import { LogTracks } from './LogTracks';
import { QaqcPanel } from './QaqcPanel';
import type { Selection } from './StoreTree';

interface Props {
  connectionId: string;
  /** The connection has an ETP endpoint: Follow live uses pushed data instead of polling (time logs). */
  etp?: boolean;
  selection: Extract<Selection, { kind: 'log' }>;
  /** The signed-in user may change the store (editor or above); default true while sign-in is off. */
  canWrite?: boolean;
  onError: (e: unknown) => void;
}

const POLL_MS = 3000;

function download(filename: string, content: string | ArrayBuffer, mime: string): void {
  const url = URL.createObjectURL(new Blob([content], { type: mime }));
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** Rows one view will load at most (about 40 MB of values for 12 curves); a longer range is narrowed by the user. */
const MAX_VIEW_ROWS = 300_000;

/** Named curve sets, kept in this browser (localStorage may be unavailable in private windows: every access is guarded). */
const PRESETS_KEY = 'openwitsml.curvePresets';
function loadPresets(): Record<string, string[]> {
  try {
    return JSON.parse(localStorage.getItem(PRESETS_KEY) ?? '{}') as Record<string, string[]>;
  } catch {
    return {};
  }
}
function storePresets(p: Record<string, string[]>): void {
  try {
    localStorage.setItem(PRESETS_KEY, JSON.stringify(p));
  } catch {
    // nothing to do: the preset lives for this page only
  }
}
function loadLastShown(uid: string): string[] | null {
  try {
    const v = localStorage.getItem(`openwitsml.shown.${uid}`);
    return v ? (JSON.parse(v) as string[]) : null;
  } catch {
    return null;
  }
}
function storeLastShown(uid: string, shown: string[]): void {
  try {
    localStorage.setItem(`openwitsml.shown.${uid}`, JSON.stringify(shown));
  } catch {
    // ignore
  }
}

/** A sync job that reads this log from this store, and the spec (time or depth) that names it. */
interface TownMapping {
  job: SyncJobConfig;
  kind: 'timeLog' | 'depthLog';
  spec: LogSyncSpec;
}

function townMappingsFor(jobs: JobView[], connectionId: string, uidWell: string, uidWellbore: string, uid: string): TownMapping[] {
  const out: TownMapping[] = [];
  for (const j of jobs) {
    const s = j.config.source;
    if (!('connectionId' in s) || s.connectionId !== connectionId || s.uidWell !== uidWell || s.uidWellbore !== uidWellbore) continue;
    const t = j.config.targets[0];
    for (const kind of ['timeLog', 'depthLog'] as const) {
      const spec = t?.[kind];
      if (spec?.sourceUid === uid) out.push({ job: j.config, kind, spec });
    }
  }
  return out;
}

/** Same match as the engine's lookupDictionary (kept local: the engine module also carries Node-only code). */
function lookupDictionary(dictionary: DictionaryEntry[], mnemonic: string): DictionaryEntry | undefined {
  const m = mnemonic.trim().toLowerCase();
  return dictionary.find((e) => e.mnemonic.toLowerCase() === m || e.aliases.some((a) => a.trim().toLowerCase() === m));
}

/**
 * The job's channel list with this log's curves renamed and re-united as edited: an edit that equals the
 * rig's own name or unit is dropped (the dictionary, if the job uses one, then applies as before), the
 * rest of each channel row (description, class, enabled) is kept. A job that replicated every curve
 * 1:1 gets an explicit list of all of them, the shape the Sync editor saves too.
 */
interface TownEdit {
  include: boolean;
  target: string;
  targetUnit: string;
}

/** Whether a job's spec sends this curve to town: every curve when the job replicates all, else the ones its channel list names. */
function sentToTown(spec: LogSyncSpec, mnemonic: string, indexCurve: string | undefined): boolean {
  const explicit = (spec.channels?.length ?? 0) > 0 && spec.selectAllCurves !== true;
  if (!explicit || mnemonic === indexCurve) return true;
  const p = spec.channels?.find((c) => c.source === mnemonic);
  return Boolean(p && p.enabled !== false);
}

function channelsWithEdits(spec: LogSyncSpec, curves: Log['curves'], indexCurve: string | undefined, edits: Record<string, TownEdit>): ChannelMapping[] {
  const prev = new Map((spec.channels ?? []).map((c) => [c.source, c]));
  return curves
    .filter((c) => (edits[c.mnemonic] ? edits[c.mnemonic].include || c.mnemonic === indexCurve : sentToTown(spec, c.mnemonic, indexCurve)))
    .map((c) => {
      const p = prev.get(c.mnemonic);
      const e = edits[c.mnemonic];
      const target = (e ? e.target : p?.target ?? '').trim();
      const targetUnit = (e ? e.targetUnit : p?.targetUnit ?? '').trim();
      const { enabled: _enabled, ...rest } = p ?? { source: c.mnemonic };
      return { ...rest, source: c.mnemonic, target: target && target !== c.mnemonic ? target : undefined, targetUnit: targetUnit && targetUnit !== (c.unit ?? '') ? targetUnit : undefined };
    });
}

/** Rows shown when a log opens (and by the Latest button). */
const QUICK_ROWS = 500;

export function LogDetail({ connectionId, etp, selection, canWrite, onError }: Props) {
  const { well, wellbore, log: limits } = selection;
  const [header, setHeader] = useState<Log | null>(null);
  const [start, setStart] = useState('');
  const [end, setEnd] = useState('');
  const [latest, setLatest] = useState('');
  const [mnemonics, setMnemonics] = useState('');
  const [busy, setBusy] = useState(false);
  const [view, setView] = useState<'tracks' | 'table'>('tracks');
  const [follow, setFollow] = useState(false);
  const [blocks, setBlocks] = useState<LogDataBlock[]>([]);
  const [series, setSeries] = useState<LogSeries | null>(null);
  const [shown, setShown] = useState<string[]>([]);
  const [fetchInfo, setFetchInfo] = useState<{ ms: number; partial: boolean; pages?: number; capped?: boolean } | null>(null);
  const [loaded, setLoaded] = useState<number | null>(null);
  const [presets, setPresets] = useState<Record<string, string[]>>(() => loadPresets());
  const [presetName, setPresetName] = useState('');
  const [excelTime, setExcelTime] = useState(false);
  const isTime = limits.indexType === 'date time';
  const indexKind = isTime ? 'time' : 'depth';
  const pollTimer = useRef<number | null>(null);
  // Table view: a column shown in another unit of its quantity; the store and the exports keep theirs.
  const [displayUnits, setDisplayUnits] = useState<Record<string, string>>({});

  // Town mapping: the sync jobs that carry this log, so its town names and units can be changed here.
  const [townJobs, setTownJobs] = useState<TownMapping[]>([]);
  const [townIdx, setTownIdx] = useState(0);
  const [townDict, setTownDict] = useState<DictionaryEntry[]>([]);
  const [townEdits, setTownEdits] = useState<Record<string, TownEdit>>({});
  const [townBusy, setTownBusy] = useState(false);
  const [townSaved, setTownSaved] = useState<string | null>(null);
  const loadTownJobs = useCallback(() => {
    api.jobs
      .list()
      .then((jobs) => setTownJobs(townMappingsFor(jobs, connectionId, well.uid, wellbore.uid, limits.uid)))
      .catch(() => setTownJobs([]));
  }, [connectionId, well.uid, wellbore.uid, limits.uid]);
  useEffect(() => {
    setTownIdx(0);
    setTownEdits({});
    setTownSaved(null);
    loadTownJobs();
  }, [loadTownJobs]);
  const town = townJobs[townIdx];
  const townStore = town?.job.targets[0].store;
  useEffect(() => {
    setTownEdits({});
    if (!town?.spec.useDictionary) return setTownDict([]);
    const id = town.spec.dictionary ?? 'company';
    (id === 'company' ? api.dictionary() : api.dictionaryById(id).then((d) => d.entries)).then(setTownDict).catch(() => setTownDict([]));
  }, [town]);
  const saveTown = async () => {
    if (!town) return;
    const curves = header?.curves ?? limits.curves;
    const spec: LogSyncSpec = { ...town.spec, selectAllCurves: false, channels: channelsWithEdits(town.spec, curves, header?.indexCurve ?? limits.indexCurve, townEdits) };
    const { id, ...rest } = town.job;
    // Every target of the job mirrors the first one's log specs (the Sync editor keeps them so).
    const cfg = { ...rest, targets: town.job.targets.map((t) => (t[town.kind]?.sourceUid === limits.uid ? { ...t, [town.kind]: { ...spec, targetUid: t[town.kind]?.targetUid, targetName: t[town.kind]?.targetName } } : t)) };
    setTownBusy(true);
    try {
      await api.jobs.update(id, cfg);
      setTownSaved(`Saved to job "${town.job.name}"${town.job.enabled ? '; it picks the change up on its next pass' : ''}.`);
      setTownEdits({});
      loadTownJobs();
    } catch (e) {
      onError(e);
    } finally {
      setTownBusy(false);
    }
  };

  useEffect(() => {
    setHeader(null);
    setBlocks([]);
    setSeries(null);
    setShown([]);
    setFetchInfo(null);
    setFollow(false);
    setStart(isTime ? limits.startDateTimeIndex ?? '' : limits.startIndex?.value ?? '');
    setEnd(isTime ? limits.endDateTimeIndex ?? '' : limits.endIndex?.value ?? '');
    api
      .log(connectionId, well.uid, wellbore.uid, limits.uid)
      .then(setHeader)
      .catch(onError);
  }, [connectionId, well.uid, wellbore.uid, limits, isTime, onError]);

  const ingest = useCallback(
    (res: LogDataResult, append: boolean) => {
      const newBlocks = res.log?.data ?? [];
      const incoming = seriesFromBlocks(newBlocks, { indexKind, nullValue: header?.nullValue ?? limits.nullValue });
      setBlocks((b) => (append ? appendBlocks(b, newBlocks, indexKind, header?.indexCurve ?? limits.indexCurve) : newBlocks));
      setSeries((s) => (append && s ? mergeSeries(s, incoming) : incoming));
      setShown((cur) => {
        if (cur.length) return cur;
        // What this browser showed for this log last time, else the first six curves.
        const remembered = loadLastShown(limits.uid)?.filter((m) => incoming.curves.some((c) => c.mnemonic === m));
        return remembered?.length ? remembered : incoming.curves.slice(0, 6).map((c) => c.mnemonic);
      });
    },
    [indexKind, header?.nullValue, header?.indexCurve, limits.nullValue, limits.indexCurve, limits.uid],
  );

  useEffect(() => {
    if (shown.length) storeLastShown(limits.uid, shown);
  }, [shown, limits.uid]);

  const applyPreset = (name: string) => {
    const want = presets[name];
    if (!want || !series) return;
    const have = new Set(series.curves.map((c) => c.mnemonic));
    const next = want.filter((m) => have.has(m));
    if (!next.length) return onError(new Error(`Preset "${name}" names no curve of this log (${want.join(', ')})`));
    setShown(next);
  };
  const savePreset = () => {
    const name = presetName.trim();
    if (!name || !shown.length) return;
    const next = { ...presets, [name]: shown };
    setPresets(next);
    storePresets(next);
    setPresetName('');
  };
  const deletePreset = (name: string) => {
    const { [name]: _gone, ...rest } = presets;
    setPresets(rest);
    storePresets(rest);
  };

  /**
   * Fetches the range. Stores cap a reply (PDS: 10 000 rows) and say so with Result 2; the viewer then
   * asks again from the last index it got, page after page, up to MAX_VIEW_ROWS for one view.
   */
  const fetchData = async (o: { start?: string; end?: string; latest?: string } = {}) => {
    const start0 = o.start ?? start;
    const end0 = o.end ?? end;
    const latest0 = o.latest ?? latest;
    setBusy(true);
    setLoaded(0);
    try {
      let from = start0;
      let total = 0;
      let ms = 0;
      let partial = false;
      let pages = 0;
      const indexCurve = header?.indexCurve ?? limits.indexCurve;
      for (; pages < 500; ) {
        const res = await api.logData(connectionId, well.uid, wellbore.uid, limits.uid, {
          indexType: limits.indexType,
          start: from,
          end: end0,
          mnemonics: mnemonics.trim() || undefined,
          latest: pages === 0 ? latest0 || undefined : undefined,
        });
        pages++;
        ms += res.elapsedMs;
        ingest(res, pages > 1);
        const blocks = res.log?.data ?? [];
        const lastBlock = blocks.at(-1);
        const lastRow = lastBlock?.rows.at(-1);
        total += blocks.reduce((n, b) => n + b.rows.length, 0);
        setLoaded(total);
        partial = res.partial;
        if (!res.partial || latest0 || !lastBlock || !lastRow || total >= MAX_VIEW_ROWS) break;
        const next = lastRow[Math.max(0, indexCurve ? lastBlock.mnemonics.indexOf(indexCurve) : 0)];
        if (!next || next === from) break;
        from = next;
      }
      setFetchInfo({ ms, partial, pages, capped: total >= MAX_VIEW_ROWS && partial });
    } catch (e) {
      onError(e);
    } finally {
      setBusy(false);
      setLoaded(null);
    }
  };

  // A log opens with its newest rows on screen: no form to fill before seeing anything.
  const [range, setRange] = useState<'latest' | 'all' | 'custom'>('latest');
  const autoLoaded = useRef<string | null>(null);
  useEffect(() => {
    const key = `${connectionId}|${well.uid}|${wellbore.uid}|${limits.uid}`;
    if (!header || autoLoaded.current === key) return;
    autoLoaded.current = key;
    setRange('latest');
    void fetchData({ latest: String(QUICK_ROWS), start: '', end: '' });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [header]);
  const quick = (r: 'latest' | 'all') => {
    setRange(r);
    if (r === 'latest') void fetchData({ latest: String(QUICK_ROWS), start: '', end: '' });
    else {
      const hh = header ?? limits;
      void fetchData({ latest: '', start: isTime ? hh.startDateTimeIndex ?? '' : hh.startIndex?.value ?? '', end: '' });
    }
  };

  // Follow-live over ETP: one REST fetch of the latest rows, then rows pushed as the store gets them.
  const [liveVia, setLiveVia] = useState<'etp' | 'poll' | null>(null);
  const useEtp = Boolean(etp && isTime);
  useEffect(() => {
    if (!follow || !useEtp) return;
    const abort = new AbortController();
    let layout: { mnemonics: string[]; units: string[] } | null = null;
    (async () => {
      try {
        if (!series || !series.length) {
          const first = await api.logData(connectionId, well.uid, wellbore.uid, limits.uid, { indexType: limits.indexType, latest: '300', mnemonics: mnemonics.trim() || undefined });
          ingest(first, false);
        }
        setLiveVia('etp');
        await api.etpLogStream(
          connectionId,
          well.uid,
          wellbore.uid,
          limits.uid,
          (m) => {
            layout = { mnemonics: [m.indexMnemonic, ...m.channels.map((c) => c.mnemonic)], units: [m.indexUom, ...m.channels.map((c) => c.uom)] };
          },
          (rows) => {
            if (!layout) return;
            const l = layout;
            const block = { mnemonics: l.mnemonics, units: l.units, rows: rows.map((r) => [r.index, ...l.mnemonics.slice(1).map((mn) => (r.values[mn] === undefined || r.values[mn] === null ? '' : String(r.values[mn])))]) };
            ingest({ log: { ...(header ?? limits), data: [block] }, partial: false, elapsedMs: 0 } as unknown as LogDataResult, true);
            setFetchInfo({ ms: 0, partial: false });
          },
          abort.signal,
        );
      } catch (e) {
        if (abort.signal.aborted) return;
        onError(e);
        setFollow(false);
      }
    })();
    return () => abort.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [follow, useEtp, connectionId, well.uid, wellbore.uid, limits.uid]);

  // Follow-live by polling: ask the store from the last index we hold and merge whatever is new.
  useEffect(() => {
    if (!follow || useEtp) {
      if (pollTimer.current) window.clearInterval(pollTimer.current);
      pollTimer.current = null;
      return;
    }
    let inFlight = false;
    const tick = async () => {
      if (inFlight || document.hidden) return;
      inFlight = true;
      try {
        const last = series && series.length ? series.index[series.length - 1] : undefined;
        const from = last === undefined ? undefined : isTime ? new Date(last).toISOString() : String(last);
        const res = await api.logData(connectionId, well.uid, wellbore.uid, limits.uid, {
          indexType: limits.indexType,
          start: from,
          latest: from === undefined ? '300' : undefined,
          mnemonics: mnemonics.trim() || undefined,
        });
        ingest(res, last !== undefined);
        setFetchInfo({ ms: res.elapsedMs, partial: res.partial });
      } catch (e) {
        onError(e);
        setFollow(false);
      } finally {
        inFlight = false;
      }
    };
    setLiveVia('poll');
    void tick();
    pollTimer.current = window.setInterval(tick, POLL_MS);
    // Hidden to the tray or in a background tab: no polls; one as soon as the page is shown again,
    // which fetches everything since the last index held, so nothing is missed.
    const onVisible = () => {
      if (!document.hidden) void tick();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      document.removeEventListener('visibilitychange', onVisible);
      if (pollTimer.current) window.clearInterval(pollTimer.current);
      pollTimer.current = null;
    };
    // `series` intentionally excluded: the tick reads the latest via closure on each interval by re-subscribing below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [follow, useEtp, connectionId, well.uid, wellbore.uid, limits.uid, limits.indexType, isTime, mnemonics, series?.length]);

  const tracks: TrackSpec[] = useMemo(
    () => shown.map((m, i) => ({ id: m, curves: [{ mnemonic: m, color: DEFAULT_COLORS[i % DEFAULT_COLORS.length] }] })),
    [shown],
  );

  const h = header ?? limits;
  // Flattened once per data change, not once per render (typing in the toolbar re-renders this component).
  const rows = useMemo(() => blocks.flatMap((b) => b.rows), [blocks]);
  const firstBlock = blocks[0];
  const logForExport = (): Log => ({ ...(header ?? limits), data: blocks });
  const baseName = `${well.name ?? well.uid}_${h.name ?? h.uid}`.replace(/[^\w.-]+/g, '_');

  return (
    <div className="log-detail">
      <div className="obj-head">
        <h2>
          {h.name ?? h.uid} <span className="muted small mono">{h.uid}</span>
        </h2>
        <div className="meta-strip">
          <span>
            <span className="muted">Index</span> {isTime ? 'time' : 'depth'} · <span className="mono">{h.indexCurve ?? '—'}</span>
            {h.direction ? ` · ${h.direction}` : ''}
          </span>
          <span className="mono">
            {isTime ? `${h.startDateTimeIndex ?? '—'} → ${h.endDateTimeIndex ?? '—'}` : `${h.startIndex?.value ?? '—'} → ${h.endIndex?.value ?? '—'} ${h.endIndex?.uom ?? ''}`}
          </span>
          <span>
            <span className="muted">Rows</span> {h.dataRowCount?.toLocaleString() ?? '—'}
          </span>
          {h.objectGrowing && <span className="status-tag live">growing</span>}
        </div>
      </div>

      <div className="range-bar">
        <div className="segmented" role="radiogroup" aria-label="Rows to show">
          <button role="radio" aria-checked={range === 'latest'} className={range === 'latest' ? 'on' : ''} disabled={busy || follow} onClick={() => quick('latest')}>
            Latest {QUICK_ROWS}
          </button>
          <button role="radio" aria-checked={range === 'all'} className={range === 'all' ? 'on' : ''} disabled={busy || follow} onClick={() => quick('all')}>
            Whole log
          </button>
          <button role="radio" aria-checked={range === 'custom'} className={range === 'custom' ? 'on' : ''} disabled={follow} onClick={() => setRange('custom')}>
            Range…
          </button>
        </div>
        <button className={follow ? 'follow on' : 'follow ghost'} aria-pressed={follow} onClick={() => setFollow(!follow)} title="Keep showing new rows as the store gets them">
          <span className="follow-dot" aria-hidden /> {follow ? `Following live${liveVia ? (liveVia === 'etp' ? ' (ETP push)' : ' (polling)') : ''}` : 'Follow live'}
        </button>
      </div>

      <div className="toolbar" hidden={range !== 'custom'}>
        <label>
          From <input className="mono" value={start} onChange={(e) => setStart(e.target.value)} />
        </label>
        <label>
          To <input className="mono" value={end} onChange={(e) => setEnd(e.target.value)} placeholder="(latest)" />
        </label>
        <label>
          Mnemonics <input className="mono" value={mnemonics} onChange={(e) => setMnemonics(e.target.value)} placeholder="all" />
        </label>
        <label>
          Latest N <input className="mono narrow" value={latest} onChange={(e) => setLatest(e.target.value)} placeholder="—" />
        </label>
        {loaded !== null && <span className="muted small">loading… {loaded.toLocaleString()} rows</span>}
        <button onClick={() => void fetchData()} disabled={busy || follow}>
          {busy ? 'Fetching…' : 'Show this range'}
        </button>
      </div>
      <div className="toolbar">
        {fetchInfo && (
          <span className="muted small">
            {series?.length ?? 0} rows · {fetchInfo.ms} ms{fetchInfo.pages && fetchInfo.pages > 1 ? ` · ${fetchInfo.pages} requests` : ''}
            {fetchInfo.capped ? ` · stopped at ${MAX_VIEW_ROWS.toLocaleString()} rows: narrow the range for the rest` : fetchInfo.partial && !fetchInfo.pages ? ' · truncated by server (Result 2)' : ''}
          </span>
        )}
        {blocks.length > 0 && (
          <span className="export">
            <button className="small ghost" onClick={() => download(`${baseName}.las`, toLas(logForExport(), { well: { name: well.name, field: well.field, country: well.country, operator: well.operator } }), 'text/plain')}>
              LAS
            </button>
            <button className="small ghost" onClick={() => download(`${baseName}.csv`, toCsv(logForExport(), { localTime: excelTime }), 'text/csv')}>
              CSV
            </button>
            <button className="small ghost" title="A WITSML 1.4.1.1 log document with the rows shown: header, curves and data" onClick={() => download(`${baseName}.xml`, toWitsmlXml(logForExport(), { well: { uid: well.uid, name: well.name } }), 'application/xml')}>
              XML
            </button>
            <button className="small ghost" title="An Apache Parquet file with the rows shown, for Python, Power BI and other analysis tools" onClick={() => download(`${baseName}.parquet`, toParquet(logForExport(), { well: well.name }), 'application/vnd.apache.parquet')}>
              Parquet
            </button>
            {isTime && (
              <label className="check small" title="Write the time as YYYY-MM-DD HH:MM:SS in this PC's time zone, which Excel reads as a date; the UTC value is kept in a last column">
                <input type="checkbox" checked={excelTime} onChange={(e) => setExcelTime(e.target.checked)} /> local time for Excel
              </label>
            )}
          </span>
        )}
      </div>

      {series && series.length > 0 && (
        <>
          <nav className="tabs sub">
            <button className={view === 'tracks' ? 'active' : ''} onClick={() => setView('tracks')}>
              Tracks
            </button>
            <button className={view === 'table' ? 'active' : ''} onClick={() => setView('table')}>
              Table
            </button>
          </nav>
          {view === 'tracks' ? (
            <>
              <div className="toolbar">
                <label>
                  Preset{' '}
                  <select value="" onChange={(e) => e.target.value && applyPreset(e.target.value)}>
                    <option value="">— pick —</option>
                    {Object.keys(presets)
                      .sort()
                      .map((n) => (
                        <option key={n} value={n}>
                          {n} ({presets[n].length})
                        </option>
                      ))}
                  </select>
                </label>
                <input value={presetName} onChange={(e) => setPresetName(e.target.value)} placeholder="save shown curves as…" />
                <button className="small ghost" disabled={!presetName.trim() || !shown.length} onClick={savePreset}>
                  Save preset
                </button>
                {Object.keys(presets).length > 0 && (
                  <select value="" onChange={(e) => e.target.value && deletePreset(e.target.value)} title="Delete a preset">
                    <option value="">delete…</option>
                    {Object.keys(presets)
                      .sort()
                      .map((n) => (
                        <option key={n} value={n}>
                          {n}
                        </option>
                      ))}
                  </select>
                )}
                <button className="small ghost" onClick={() => setShown(series.curves.map((c) => c.mnemonic))}>
                  All
                </button>
                <button className="small ghost" onClick={() => setShown(series.curves.slice(0, 6).map((c) => c.mnemonic))}>
                  First 6
                </button>
              </div>
              <div className="curve-picker">
                {series.curves.map((c) => {
                  const on = shown.includes(c.mnemonic);
                  return (
                    <label key={c.mnemonic} className={`chip ${on ? 'on' : ''}`} style={{ borderColor: on ? DEFAULT_COLORS[shown.indexOf(c.mnemonic) % DEFAULT_COLORS.length] : undefined }}>
                      <input type="checkbox" checked={on} onChange={(e) => setShown((s) => (e.target.checked ? [...s, c.mnemonic] : s.filter((m) => m !== c.mnemonic)))} />
                      <span className="mono">{c.mnemonic}</span> <span className="muted small">{c.unit}</span>
                    </label>
                  );
                })}
              </div>
              <LogTracks series={series} tracks={tracks} follow={follow} />
              <div className="muted small">Wheel to zoom, drag to pan, double-click to fit. {follow ? 'Following the store head.' : ''}</div>
            </>
          ) : (
            firstBlock && (
              <>
                <DataTable mnemonics={firstBlock.mnemonics} units={firstBlock.units} rows={rows} follow={follow} displayUnits={displayUnits} onDisplayUnit={(m, u) => setDisplayUnits((d) => ({ ...d, [m]: u }))} />
                <div className="muted small">
                  {rows.length.toLocaleString()} rows. Pick a unit under a curve name to see that column converted; the store and the exports keep the store's units.{' '}
                  {follow ? 'Following the store head; scroll up to hold a place.' : ''}
                </div>
              </>
            )
          )}
        </>
      )}

      <h3>Curves {header ? `(${header.curves.length})` : '(loading…)'}</h3>
      {townJobs.length > 0 && (
        <div className="toolbar town-mapping">
          <span>
            In town via{' '}
            {townJobs.length > 1 ? (
              <select value={townIdx} onChange={(e) => setTownIdx(Number(e.target.value))}>
                {townJobs.map((t, i) => (
                  <option key={`${t.job.id}-${t.kind}`} value={i}>
                    {t.job.name} ({t.kind === 'timeLog' ? 'time log' : 'depth log'})
                  </option>
                ))}
              </select>
            ) : (
              <b>{town.job.name}</b>
            )}
            {town?.spec.useDictionary ? <span className="muted small"> · dictionary {town.spec.dictionary ?? 'company'} fills what is left empty</span> : null}
          </span>
          <button className="small" disabled={townBusy || Object.keys(townEdits).length === 0} onClick={() => void saveTown()}>
            {townBusy ? 'Saving…' : 'Save town mapping'}
          </button>
          {Object.keys(townEdits).length > 0 && (
            <button className="small ghost" onClick={() => setTownEdits({})}>
              Discard
            </button>
          )}
          {townSaved && Object.keys(townEdits).length === 0 && <span className="ok small">{townSaved}</span>}
        </div>
      )}
      <table className="grid curves">
        <thead>
          <tr>
            <th>Mnemonic</th>
            <th>Unit</th>
            {town && <th title="Whether the job sends this curve to town">Sent</th>}
            {town && <th title="Name the curve gets on the town store. Empty: the rig's name, or the dictionary's when the job uses one.">In town as</th>}
            {town && <th title="Unit the curve gets on the town store; values are converted. Empty: the rig's unit, or the dictionary's when the job uses one.">Town unit</th>}
            <th>Type</th>
            <th>Class</th>
            <th>Min</th>
            <th>Max</th>
            <th>Description</th>
          </tr>
        </thead>
        <tbody>
          {(header?.curves ?? limits.curves).map((c) => {
            const prev = town?.spec.channels?.find((x) => x.source === c.mnemonic);
            const isIndex = c.mnemonic === (header?.indexCurve ?? limits.indexCurve);
            const indexCurve = header?.indexCurve ?? limits.indexCurve;
            const e: TownEdit = townEdits[c.mnemonic] ?? { include: town ? sentToTown(town.spec, c.mnemonic, indexCurve) : true, target: prev?.target ?? '', targetUnit: prev?.targetUnit ?? '' };
            const d = town?.spec.useDictionary ? lookupDictionary(townDict, c.mnemonic) : undefined;
            const unit = c.unit ?? '';
            const badUnit = e.targetUnit !== '' && e.targetUnit !== unit && !canConvert(unit, e.targetUnit);
            // Typing a town name or unit for a curve the job did not send means "send it".
            const setEdit = (patch: Partial<TownEdit>) => setTownEdits((all) => ({ ...all, [c.mnemonic]: { ...e, include: e.include || patch.include === true || Boolean(patch.target || patch.targetUnit), ...patch } }));
            return (
              <tr key={c.uid ?? c.mnemonic} className={town && !e.include ? 'muted' : ''}>
                <td className="mono">{c.mnemonic}</td>
                <td>{unit}</td>
                {town && (
                  <td>
                    <input type="checkbox" checked={e.include} disabled={isIndex} onChange={(ev) => setEdit({ include: ev.target.checked })} />
                  </td>
                )}
                {town && (
                  <td>
                    <input className="mono narrow" value={e.target} placeholder={d && d.mnemonic !== c.mnemonic ? d.mnemonic : c.mnemonic} onChange={(ev) => setEdit({ target: ev.target.value })} />
                  </td>
                )}
                {town && (
                  <td>
                    <input
                      className="mono narrow"
                      list={`town-units-${c.mnemonic}`}
                      value={e.targetUnit}
                      placeholder={d?.unit && canConvert(unit, d.unit) ? d.unit : unit}
                      disabled={isIndex && isTime}
                      title={knownUnit(unit) ? quantityOf(unit) : unit ? `"${unit}" is not in the unit dictionary: it can only be copied as-is` : ''}
                      onChange={(ev) => setEdit({ targetUnit: ev.target.value })}
                    />
                    <datalist id={`town-units-${c.mnemonic}`}>
                      {compatibleUnits(unit).map((u) => (
                        <option key={u} value={u} />
                      ))}
                    </datalist>
                    {badUnit && <div className="unit-warn small">{knownUnit(e.targetUnit) ? `${quantityOf(unit)} → ${quantityOf(e.targetUnit)}: cannot convert` : 'unknown unit'}</div>}
                  </td>
                )}
                <td>{c.typeLogData ?? ''}</td>
                <td>{c.classWitsml ?? ''}</td>
                <td className="mono">{c.minIndex?.value ?? c.minDateTimeIndex ?? ''}</td>
                <td className="mono">{c.maxIndex?.value ?? c.maxDateTimeIndex ?? ''}</td>
                <td className="muted">{c.curveDescription ?? ''}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
      {townJobs.length === 0 && <div className="muted small">No sync job carries this log yet. Create one in the Sync tab; its town names and units can then be changed from here.</div>}

      <QaqcPanel
        connectionId={connectionId}
        log={{ uidWell: well.uid, uidWellbore: wellbore.uid, uid: limits.uid }}
        indexType={header?.indexType ?? limits.indexType}
        town={
          town && townStore
            ? {
                jobName: town.job.name,
                store: townStore,
                log: { uidWell: town.job.targets[0].well?.uid ?? town.job.source.uidWell, uidWellbore: town.job.targets[0].wellbore?.uid ?? town.job.source.uidWellbore, uid: town.spec.targetUid ?? town.spec.sourceUid },
                mapping: Object.fromEntries((town.spec.channels ?? []).filter((c) => c.target && c.enabled !== false).map((c) => [c.source, c.target as string])),
              }
            : undefined
        }
        canWrite={canWrite ?? true}
        onError={onError}
        onChanged={() => void api.log(connectionId, well.uid, wellbore.uid, limits.uid).then(setHeader).catch(onError)}
      />
    </div>
  );
}
