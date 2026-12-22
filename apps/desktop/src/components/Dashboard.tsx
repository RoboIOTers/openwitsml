import { useCallback, useEffect, useState } from 'react';
import { usePolling } from '../usePolling';
import type { ObjectStatus, SyncEvent } from '@openwitsml/sync-engine';
import { Icon, Status } from './Icon';
import { api, type AlertChannel, type AlertRule, type AlertSettings, type ConnectionProfile, type JobView, type OpenAlert, type StateUsage, type WitsFeed } from '../api';

interface Props {
  connections: ConnectionProfile[];
  /** Alert settings (webhook URLs, SMTP) are admin-only on the daemon; hide them from everyone else. */
  canAdmin: boolean;
  onError: (e: unknown) => void;
}

const RULES: Array<[AlertRule, string]> = [
  ['syncError', 'Sync job failing'],
  ['syncLag', 'Town behind the rig'],
  ['syncDepthLag', 'Town depth log behind the rig'],
  ['syncStale', 'Sync job not completing'],
  ['dataQuality', 'Suspect data from the rig (frozen or dead curve)'],
  ['witsSilent', 'WITS0 feed silent'],
  ['witsStoreDown', 'WITS0 feed cannot write to its store'],
];

function ago(iso?: string): string {
  if (!iso) return 'never';
  const s = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 1000));
  return s < 60 ? `${s} s ago` : s < 3600 ? `${Math.round(s / 60)} min ago` : s < 86400 ? `${Math.round(s / 3600)} h ago` : new Date(iso).toLocaleDateString();
}

function lagText(o: ObjectStatus | undefined, kind: 'time' | 'depth'): string {
  if (!o) return '—';
  if (o.lag === undefined) return 'no data yet';
  if (kind === 'time') return o.lag <= 5 ? 'up to date' : o.lag < 120 ? `${o.lag} s behind` : `${Math.round(o.lag / 60)} min behind`;
  return o.lag <= 0.01 ? 'up to date' : `${Number(o.lag.toFixed(2))} behind`;
}

function lagClass(o: ObjectStatus | undefined, kind: 'time' | 'depth', maxLag: number): string {
  if (!o || o.lag === undefined) return '';
  if (kind === 'time') return o.lag > maxLag ? 'bad' : o.lag > 30 ? 'warn' : 'good';
  return o.lag > 0.01 ? 'warn' : 'good';
}

/** One screen for the town office: every sync job and WITS0 feed, open alerts, recent warnings. */
export function Dashboard({ connections, canAdmin, onError }: Props) {
  const [jobs, setJobs] = useState<JobView[]>([]);
  const [feeds, setFeeds] = useState<WitsFeed[]>([]);
  const [alerts, setAlerts] = useState<OpenAlert[]>([]);
  const [events, setEvents] = useState<SyncEvent[]>([]);
  const [settings, setSettings] = useState<AlertSettings | null>(null);
  const [usage, setUsage] = useState<StateUsage | null>(null);
  const [showSettings, setShowSettings] = useState(false);
  const [filter, setFilter] = useState('');
  const [note, setNote] = useState('');
  const [lastOk, setLastOk] = useState<Date | null>(null);
  const [failedAt, setFailedAt] = useState<Date | null>(null);

  const refresh = useCallback(async () => {
    try {
      const [j, f, a, e] = await Promise.all([api.jobs.list(), api.witsFeeds(), api.alerts(), api.events({ minLevel: 'warn', limit: 15 })]);
      setJobs(j);
      setFeeds(f);
      setAlerts(a);
      setEvents([...e].reverse());
      setLastOk(new Date());
      setFailedAt(null);
    } catch (err) {
      // Keep the last figures on screen, greyed and marked stale, instead of a new error every 5 s.
      setFailedAt((f) => {
        if (!f) onError(err);
        return f ?? new Date();
      });
    }
  }, [onError]);

  useEffect(() => {
    if (canAdmin) api.alertSettings().then(setSettings).catch(onError);
  }, [onError, canAdmin]);
  usePolling(refresh, 5000);
  // Counting rows is cheap but not free: once a minute is plenty for a disk-use figure.
  usePolling(() => api.stateUsage().then(setUsage).catch(() => undefined), 60_000);

  const storeName = (ref: { connectionId?: string; url?: string }) => (ref.connectionId ? (connections.find((c) => c.id === ref.connectionId)?.name ?? ref.connectionId) : (ref.url ?? '?'));
  const maxLag = settings?.maxLagSeconds ?? 300;

  const save = async (next: AlertSettings) => {
    try {
      setSettings(await api.saveAlertSettings(next));
      setNote('Alert settings saved.');
    } catch (e) {
      onError(e);
    }
  };

  const test = async () => {
    try {
      const r = await api.testAlerts();
      setNote(r.map((x) => `${x.channel}: ${x.ok ? 'sent' : `failed (${x.error})`}`).join(' · '));
    } catch (e) {
      onError(e);
    }
  };


  const ack = async (key: string, minutes = 60) => {
    try {
      await api.ackAlert(key, minutes);
      await refresh();
    } catch (e) {
      onError(e);
    }
  };

  // One group per rig (the job's source store), with a rollup pill: the worst state in the group.
  const q = filter.trim().toLowerCase();
  const matches = (...parts: Array<string | undefined>) => !q || parts.some((p) => p?.toLowerCase().includes(q));
  const visibleJobs = jobs.filter((j) => matches(j.config.name, j.config.source.uidWell, j.status?.sourceWellName, storeName(j.config.source), ...j.config.targets.map((t) => (t.store ? storeName(t.store) : (t.folder?.path ?? '')))));
  const visibleFeeds = feeds.filter((f) => matches(f.name, f.target.uidWell, f.target.wellName, storeName(f.target)));
  const groups = [...visibleJobs.reduce((m, j) => m.set(storeName(j.config.source), [...(m.get(storeName(j.config.source)) ?? []), j]), new Map<string, JobView[]>())].sort((a, b) => a[0].localeCompare(b[0]));
  const rollup = (list: JobView[]): { text: string; cls: string } => {
    if (list.some((j) => j.status?.phase === 'error')) return { text: 'problem', cls: 'err' };
    if (list.some((j) => j.status?.targets.some((t) => (t.timeLog?.lag ?? 0) > maxLag))) return { text: 'behind', cls: 'warn' };
    if (list.every((j) => !j.running)) return { text: 'stopped', cls: '' };
    return { text: 'ok', cls: 'ok' };
  };
  const feedState = (f: WitsFeed): { text: string; cls: string } => {
    if (f.status?.lastError) return { text: 'store unreachable', cls: 'err' };
    if (!f.status?.running) return { text: 'stopped', cls: '' };
    const last = f.status.lastRecordAt ? Date.parse(f.status.lastRecordAt) : undefined;
    if (last === undefined || Date.now() - last > 120_000) return { text: last === undefined ? 'waiting for data' : 'silent', cls: 'warn' };
    return { text: 'receiving', cls: 'live' };
  };

  const openAlarms = alerts.filter((a) => !(a.snoozedUntil && Date.parse(a.snoozedUntil) > Date.now()));
  const sortedAlerts = [...alerts].sort((a, b) => {
    const sa = a.snoozedUntil && Date.parse(a.snoozedUntil) > Date.now() ? 1 : 0;
    const sb = b.snoozedUntil && Date.parse(b.snoozedUntil) > Date.now() ? 1 : 0;
    return sa - sb || SEVERITY[b.rule] - SEVERITY[a.rule] || Date.parse(a.since) - Date.parse(b.since);
  });
  const jobsRunning = jobs.filter((j) => j.running).length;
  const feedsLive = feeds.filter((f) => feedState(f).cls === 'live').length;
  const stale = failedAt !== null;

  return (
    <div className={stale ? 'dashboard is-stale' : 'dashboard'}>
      <div className="stat-strip">
        <div className={openAlarms.length ? 'stat alarm' : 'stat'}>
          <div className="stat-label">Open alarms</div>
          <div className="stat-value">{openAlarms.length}</div>
          <div className="stat-sub">{alerts.length - openAlarms.length ? `${alerts.length - openAlarms.length} acknowledged` : openAlarms.length ? 'needs a look' : 'all quiet'}</div>
        </div>
        <div className="stat">
          <div className="stat-label">Sync jobs</div>
          <div className="stat-value">
            {jobsRunning}
            <span className="stat-of"> / {jobs.length}</span>
          </div>
          <div className="stat-sub">running</div>
        </div>
        <div className="stat">
          <div className="stat-label">WITS0 feeds</div>
          <div className="stat-value">
            {feedsLive}
            <span className="stat-of"> / {feeds.length}</span>
          </div>
          <div className="stat-sub">receiving</div>
        </div>
        <div className="stat">
          <div className="stat-label">Saved state</div>
          <div className="stat-value small">{usage ? (usage.bytes >= 1024 * 1024 ? `${(usage.bytes / 1024 / 1024).toFixed(1)} MB` : `${Math.round(usage.bytes / 1024)} kB`) : '—'}</div>
          <div className="stat-sub" title={usage ? `${usage.file}: ${usage.audit} audit entries, ${usage.events} events, ${usage.checkpoints} checkpoints` : undefined}>
            {usage?.spool ? <span className={usage.spool > 100_000 ? 'unit-warn' : ''}>{usage.spool.toLocaleString()} rows in WITS0 spools</span> : 'on this computer'}
          </div>
        </div>
        <div className="stat-tools">
          <input className="filter-input" value={filter} onChange={(e) => setFilter(e.target.value)} placeholder="Filter: rig, well, job…" aria-label="Filter jobs and feeds" />
          <button className="ghost" disabled={!canAdmin} title={canAdmin ? undefined : 'Alert settings need the admin role'} onClick={() => setShowSettings(!showSettings)}>
            {showSettings ? 'Hide alert settings' : 'Alert settings'}
          </button>
          <span className="muted small">
            {stale ? (
              <Status kind="stale">Not updated since {lastOk ? lastOk.toLocaleTimeString() : 'opening'}</Status>
            ) : (
              'Refreshes every 5 s'
            )}
          </span>
        </div>
      </div>

      {showSettings && settings && <AlertSettingsEditor value={settings} jobs={jobs} feeds={feeds} onSave={save} onTest={test} />}
      {note && <div className="muted small">{note}</div>}

      {alerts.length > 0 && (
        <section className="block">
          <h2>Alarms</h2>
          <table className="grid alarms">
            <thead>
              <tr>
                <th>State</th>
                <th>What</th>
                <th>Where</th>
                <th>Since</th>
                <th aria-label="Actions" />
              </tr>
            </thead>
            <tbody>
              {sortedAlerts.map((a) => {
                const snoozed = a.snoozedUntil && Date.parse(a.snoozedUntil) > Date.now();
                return (
                  <tr key={a.key} className={snoozed ? 'acked' : ''}>
                    <td className="nowrap">{snoozed ? <Status kind="idle">Acknowledged</Status> : <Status kind={SEVERITY[a.rule] >= 2 ? 'alarm' : 'warn'}>{SEVERITY[a.rule] >= 2 ? 'Alarm' : 'Warning'}</Status>}</td>
                    <td>
                      <b>{RULES.find(([r]) => r === a.rule)?.[1]}</b>
                      <div className="muted small">{a.message}</div>
                    </td>
                    <td>{a.subject}</td>
                    <td className="nowrap" title={new Date(a.since).toLocaleString()}>
                      {ago(a.since)}
                    </td>
                    <td className="nowrap">
                      {snoozed ? (
                        <span className="muted small">
                          {a.snoozedBy ? `by ${a.snoozedBy}, ` : ''}until {new Date(a.snoozedUntil as string).toLocaleTimeString()}
                        </span>
                      ) : (
                        <AckButton onAck={(m) => void ack(a.key, m)} />
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </section>
      )}

      {groups.map(([rig, list]) => {
        const r = rollup(list);
        return (
          <section key={rig} className="block">
            <h2 className="dash-group-title">
              <span>{rig}</span>
              <Status kind={r.cls === 'err' ? 'alarm' : r.cls === 'warn' ? 'warn' : r.cls === 'ok' ? 'ok' : 'idle'}>{r.text}</Status>
              <span className="muted small">
                {list.length} job{list.length === 1 ? '' : 's'}
              </span>
            </h2>
            <div className="dash-grid">
              {list.map((j) => (
                <div key={j.config.id} className={`dash-tile ${j.status?.phase === 'error' ? 'bad' : ''}`}>
                  <div className="row-between">
                    <b>{j.config.name}</b>
                    {j.status?.phase === 'error' ? <Status kind="alarm">failing</Status> : j.running ? <Status kind="live">{j.status?.phase ?? 'starting'}</Status> : <Status kind="idle">stopped</Status>}
                  </div>
                  <div className="muted small" title={`${j.config.source.uidWell} / ${j.config.source.uidWellbore}`}>
                    {j.status?.sourceWellName ?? j.config.source.uidWell}
                    {j.status?.sourceWellboreName ? ` · ${j.status.sourceWellboreName}` : j.status?.sourceWellName ? '' : ` / ${j.config.source.uidWellbore}`} · last pass {ago(j.status?.lastRunAt)}
                    {j.status?.backoffMs ? ` · retrying in ${Math.round(j.status.backoffMs / 1000)} s` : ''}
                  </div>
                  {j.config.targets.map((cfg) => {
                    const ts = j.status?.targets.find((x) => x.targetId === cfg.id);
                    return (
                      <div key={cfg.id} className="dash-target">
                        <div className="dash-target-name">
                          <span className="muted">to</span> <b>{cfg.store ? storeName(cfg.store) : `folder ${cfg.folder?.path ?? ''}`}</b>
                        </div>
                        <LagRow label="Time log" o={ts?.timeLog} kind="time" maxLag={maxLag} />
                        <LagRow label="Depth log" o={ts?.depthLog} kind="depth" maxLag={settings?.maxDepthLag ?? 50} />
                        <table className="dash-kv">
                          <tbody>
                            {(ts?.trajectory || ts?.mudLog) && (
                              <tr>
                                <td>Surveys / mud log</td>
                                <td className="muted">
                                  {ts?.trajectory ? `survey synced ${ago(ts.trajectory.lastSyncAt)}` : ''} {ts?.mudLog ? `· mud log synced ${ago(ts.mudLog.lastSyncAt)}` : ''}
                                </td>
                              </tr>
                            )}
                            {ts?.objects && Object.keys(ts.objects).length > 0 && (
                              <tr>
                                <td>Other objects</td>
                                <td className="muted">
                                  {Object.entries(ts.objects)
                                    .map(([type, o]) => `${type} ${o.count}`)
                                    .join(' · ')}
                                </td>
                              </tr>
                            )}
                            {[ts?.timeLog, ts?.depthLog].some((o) => o?.quality?.issues.length) && (
                              <tr>
                                <td>Data quality</td>
                                <td title="Checked on the rows of the last pass: curves mostly null, frozen for a minute or more, with spikes, or duplicated index values">
                                  <Status kind="warn">{[ts?.timeLog, ts?.depthLog].flatMap((o) => o?.quality?.issues ?? []).join(' · ')}</Status>
                                </td>
                              </tr>
                            )}
                            {(ts?.timeLog?.gapsFilled || ts?.depthLog?.gapsFilled) && (
                              <tr>
                                <td>Gaps filled</td>
                                <td>{(ts?.timeLog?.gapsFilled ?? 0) + (ts?.depthLog?.gapsFilled ?? 0)} rows</td>
                              </tr>
                            )}
                          </tbody>
                        </table>
                        {ts?.lastError && (
                          <div className="inline-error">
                            <Status kind="alarm">{ts.lastError.side === 'source' ? 'Rig store' : ts.lastError.side === 'target' ? 'Town store' : 'Error'}</Status> {ts.lastError.message}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              ))}
            </div>
          </section>
        );
      })}
      {visibleFeeds.length > 0 && (
        <section className="block">
          <h2 className="dash-group-title">
            <span>WITS0 feeds</span>
            <span className="muted small">{visibleFeeds.length}</span>
          </h2>
          <div className="dash-grid">
            {visibleFeeds.map((f) => {
              const st = feedState(f);
              return (
                <div key={f.id} className={`dash-tile ${f.status?.lastError ? 'bad' : ''}`}>
                  <div className="row-between">
                    <b>{f.name}</b>
                    <Status kind={st.cls === 'err' ? 'alarm' : st.cls === 'warn' ? 'warn' : st.cls === 'live' ? 'live' : 'idle'}>{st.text}</Status>
                  </div>
                  <div className="muted small" title={`${f.target.uidWell} / ${f.target.uidWellbore} / ${f.target.uidLog}`}>
                    WITS0 → {storeName(f.target)} · {f.target.wellName ?? f.target.uidWell} · {f.target.logName ?? f.target.uidLog}
                  </div>
                  <table className="dash-kv">
                    <tbody>
                      <tr>
                        <td>Last record</td>
                        <td>{ago(f.status?.lastRecordAt)}</td>
                      </tr>
                      <tr>
                        <td>Rows written</td>
                        <td className="num">{(f.status?.rowsWritten ?? 0).toLocaleString()}</td>
                      </tr>
                      <tr>
                        <td>Waiting in spool</td>
                        <td className="num">{f.status?.rowsSpooled ? <Status kind="warn">{f.status.rowsSpooled.toLocaleString()}</Status> : 0}</td>
                      </tr>
                    </tbody>
                  </table>
                  {f.status?.lastError && (
                    <div className="inline-error">
                      <Status kind="alarm">Store</Status> {f.status.lastError}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </section>
      )}
      {jobs.length + feeds.length === 0 && (
        <div className="empty-state">
          <Icon name="monitor" size={28} />
          <div className="es-title">Nothing to watch yet</div>
          <div className="es-body">Sync jobs and WITS0 feeds appear here with how far town is behind the rig. Create a job under Sync, or a feed under WITS0.</div>
        </div>
      )}
      {jobs.length + feeds.length > 0 && visibleJobs.length + visibleFeeds.length === 0 && (
        <div className="empty-state compact">
          <div className="es-title">Nothing matches “{filter}”</div>
          <button className="ghost" onClick={() => setFilter('')}>
            Clear the filter
          </button>
        </div>
      )}

      <section className="block">
        <h2>Recent warnings and errors</h2>
        {events.length === 0 ? (
          <div className="muted small">
            <Icon name="check" size={14} /> None in the recent log.
          </div>
        ) : (
          <table className="grid">
            <tbody>
              {events.map((e, i) => (
                <tr key={i}>
                  <td className="mono nowrap">{new Date(e.at).toLocaleString()}</td>
                  <td className="nowrap">{e.level === 'error' ? <Status kind="alarm">error</Status> : <Status kind="warn">{e.level}</Status>}</td>
                  <td>{e.message}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
    </div>
  );
}

/** Rule weight: 2 = alarm (data is not reaching town), 1 = warning. Sorts the alarm table. */
const SEVERITY: Record<AlertRule, number> = { syncError: 2, witsStoreDown: 2, syncStale: 2, syncLag: 1, syncDepthLag: 1, dataQuality: 1, witsSilent: 1 };

/** Acknowledge for a chosen time; the alarm still clears on its own when the cause goes away. */
function AckButton({ onAck }: { onAck: (minutes: number) => void }) {
  const [m, setM] = useState(60);
  return (
    <span className="ack">
      <select value={m} onChange={(e) => setM(Number(e.target.value))} aria-label="Acknowledge for">
        <option value={15}>15 min</option>
        <option value={60}>1 hour</option>
        <option value={480}>8 hours</option>
        <option value={720}>12 hours (a shift)</option>
      </select>
      <button className="small ghost" onClick={() => onAck(m)} title="No reminders for this long; the alarm clears on its own when fixed">
        Acknowledge
      </button>
    </span>
  );
}

/** How far town is behind, as a bar against the alarm limit and in words. */
function LagRow({ label, o, kind, maxLag }: { label: string; o: ObjectStatus | undefined; kind: 'time' | 'depth'; maxLag: number }) {
  const cls = lagClass(o, kind, maxLag);
  const share = o?.lag === undefined ? 0 : Math.min(1, o.lag / Math.max(maxLag, 1e-9));
  return (
    <div className="lag-row">
      <span className="lag-label">{label}</span>
      <span className="lag-bar" title={o?.lag !== undefined ? `limit ${kind === 'time' ? `${Math.round(maxLag / 60)} min` : maxLag}` : undefined}>
        <span className={`lag-fill ${cls}`} style={{ width: `${Math.max(o?.lag !== undefined ? 3 : 0, share * 100)}%` }} />
      </span>
      <span className={`lag-text ${cls}`}>
        {cls === 'bad' ? <Status kind="alarm">{lagText(o, kind)}</Status> : cls === 'warn' ? <Status kind="warn">{lagText(o, kind)}</Status> : lagText(o, kind)}
      </span>
      <span className="lag-rows muted">{o ? `${o.rowsWrittenTotal.toLocaleString()} rows` : ''}</span>
    </div>
  );
}

function AlertSettingsEditor({ value, jobs, feeds, onSave, onTest }: { value: AlertSettings; jobs: JobView[]; feeds: WitsFeed[]; onSave: (s: AlertSettings) => void; onTest: () => void }) {
  const [s, setS] = useState(value);
  useEffect(() => setS(value), [value]);
  const setCh = (i: number, patch: Partial<AlertChannel>) => setS({ ...s, channels: s.channels.map((c, j) => (j === i ? { ...c, ...patch } : c)) });
  const setSmtp = (i: number, patch: Partial<NonNullable<AlertChannel['smtp']>>) => {
    const c = s.channels[i];
    setCh(i, { smtp: { host: '', from: '', to: [], ...c.smtp, ...patch } });
  };
  // Routing: a job or feed with a route alerts only those channels; without one, every channel.
  const subjects: Array<{ key: { jobId?: string; feedId?: string }; id: string; label: string }> = [
    ...jobs.map((j) => ({ key: { jobId: j.config.id }, id: j.config.id, label: `job ${j.config.name}` })),
    ...feeds.map((f) => ({ key: { feedId: f.id }, id: f.id, label: `feed ${f.name}` })),
  ];
  const routeOf = (sub: (typeof subjects)[number]) => (s.routes ?? []).find((r) => (sub.key.jobId && r.jobId === sub.key.jobId) || (sub.key.feedId && r.feedId === sub.key.feedId));
  const toggleRoute = (sub: (typeof subjects)[number], channelId: string, on: boolean) => {
    const others = (s.routes ?? []).filter((r) => r !== routeOf(sub));
    const ids = new Set(routeOf(sub)?.channelIds ?? []);
    if (on) ids.add(channelId);
    else ids.delete(channelId);
    setS({ ...s, routes: ids.size ? [...others, { ...sub.key, channelIds: [...ids] }] : others });
  };
  return (
    <div className="wits-card editing">
      <div className="form-grid">
        <label className="check">
          <input type="checkbox" checked={s.enabled} onChange={(e) => setS({ ...s, enabled: e.target.checked })} /> alerts on
        </label>
        <label>
          Town may trail the rig by (min)
          <input className="mono narrow" value={Math.round(s.maxLagSeconds / 60)} onChange={(e) => setS({ ...s, maxLagSeconds: (Number(e.target.value) || 1) * 60 })} />
        </label>
        <label title="Depth logs: index units (metres or feet, as the log is indexed)">
          Depth log may trail by
          <input className="mono narrow" value={s.maxDepthLag ?? 50} onChange={(e) => setS({ ...s, maxDepthLag: Number(e.target.value) || 1 })} />
        </label>
        <label>
          Remind every (min) while open
          <input className="mono narrow" value={s.repeatMinutes} onChange={(e) => setS({ ...s, repeatMinutes: Number(e.target.value) || 60 })} />
        </label>
      </div>
      <table className="grid">
        <thead>
          <tr>
            <th>On</th>
            <th>Alert when</th>
            <th>Lasting at least (min)</th>
          </tr>
        </thead>
        <tbody>
          {RULES.map(([r, label]) => (
            <tr key={r}>
              <td>
                <input type="checkbox" checked={s.rules[r].enabled} onChange={(e) => setS({ ...s, rules: { ...s.rules, [r]: { ...s.rules[r], enabled: e.target.checked } } })} />
              </td>
              <td>{label}</td>
              <td>
                <input className="mono narrow" value={s.rules[r].forMinutes} onChange={(e) => setS({ ...s, rules: { ...s.rules, [r]: { ...s.rules[r], forMinutes: Number(e.target.value) || 1 } } })} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <h4>Send alerts to</h4>
      {s.channels.length === 0 && <div className="muted small">No channels yet: add a Teams/Slack webhook or an email address.</div>}
      {s.channels.map((c, i) => (
        <div key={c.id} className="form-grid">
          <label>
            Name
            <input value={c.name} onChange={(e) => setCh(i, { name: e.target.value })} />
          </label>
          {c.kind === 'webhook' ? (
            <label>
              Webhook URL (Teams, Slack, Google Chat or any JSON endpoint){c.hasUrl ? ` — saved for ${c.urlHost ?? 'a host'}; type to replace` : ''}
              <input className="mono" type="password" autoComplete="off" value={c.url ?? ''} onChange={(e) => setCh(i, { url: e.target.value })} placeholder={c.hasUrl ? '(kept)' : 'https://…'} />
            </label>
          ) : (
            <>
              <label>
                SMTP server
                <input className="mono" value={c.smtp?.host ?? ''} onChange={(e) => setSmtp(i, { host: e.target.value })} placeholder="smtp.office365.com" />
              </label>
              <label>
                Port
                <input className="mono narrow" value={c.smtp?.port ?? 587} onChange={(e) => setSmtp(i, { port: Number(e.target.value) || 587 })} />
              </label>
              <label>
                User
                <input className="mono" value={c.smtp?.user ?? ''} onChange={(e) => setSmtp(i, { user: e.target.value })} />
              </label>
              <label>
                Password {c.smtp?.hasPassword ? '(saved; type to replace)' : ''}
                <input type="password" autoComplete="new-password" value={c.smtp?.password ?? ''} onChange={(e) => setSmtp(i, { password: e.target.value })} />
              </label>
              <label>
                From
                <input className="mono" value={c.smtp?.from ?? ''} onChange={(e) => setSmtp(i, { from: e.target.value })} />
              </label>
              <label>
                To (comma separated)
                <input className="mono" value={(c.smtp?.to ?? []).join(', ')} onChange={(e) => setSmtp(i, { to: e.target.value.split(',').map((x) => x.trim()).filter(Boolean) })} />
              </label>
            </>
          )}
          <button className="icon" title="Remove" onClick={() => setS({ ...s, channels: s.channels.filter((_, j) => j !== i) })}>
            ×
          </button>
        </div>
      ))}
      {s.channels.length > 1 && subjects.length > 0 && (
        <>
          <h4>Who hears about what</h4>
          <p className="muted small">Tick the channels for a job or feed; one with nothing ticked alerts every channel.</p>
          <table className="grid">
            <thead>
              <tr>
                <th></th>
                {s.channels.map((c) => (
                  <th key={c.id}>{c.name}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {subjects.map((sub) => {
                const route = routeOf(sub);
                return (
                  <tr key={sub.id}>
                    <td>
                      {sub.label} {!route && <span className="muted small">(all)</span>}
                    </td>
                    {s.channels.map((c) => (
                      <td key={c.id}>
                        <input type="checkbox" checked={route?.channelIds.includes(c.id) ?? false} onChange={(e) => toggleRoute(sub, c.id, e.target.checked)} />
                      </td>
                    ))}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </>
      )}
      <div className="toolbar">
        <button className="ghost" onClick={() => setS({ ...s, channels: [...s.channels, { id: crypto.randomUUID(), name: 'Teams channel', kind: 'webhook', url: '' }] })}>
          + Webhook
        </button>
        <button className="ghost" onClick={() => setS({ ...s, channels: [...s.channels, { id: crypto.randomUUID(), name: 'Email', kind: 'email', smtp: { host: '', port: 587, from: '', to: [] } }] })}>
          + Email
        </button>
        <button onClick={() => onSave(s)}>Save</button>
        <button className="ghost" onClick={onTest} disabled={!value.channels.length} title="Sends a test message on every saved channel">
          Send test
        </button>
      </div>
    </div>
  );
}
