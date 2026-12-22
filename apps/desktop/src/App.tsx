import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { usePolling } from './usePolling';
import { api, authEvents, describe, setSessionToken, type AuthStatus, type ConnectionProfile, type JobView, type OpenAlert, type TestResult } from './api';
import { ConnectionPanel } from './components/ConnectionPanel';
import { Dashboard } from './components/Dashboard';
import { SignIn } from './components/SignIn';
import { StoreTree, type Selection } from './components/StoreTree';
import { EtpBrowser, EtpObjectDetail } from './components/EtpBrowser';
import { CommandPalette, type Command } from './components/CommandPalette';
import { Icon, Status, type IconName } from './components/Icon';
import type { EtpResource } from './api';
import logoUrl from './logo.svg';
import { applyDensity, applyThemePreference, densityPreference, THEME_CYCLE, THEME_LABEL, themePreference, type Density, type ThemePreference } from './theme';

// Each section is its own chunk, fetched the first time it is opened (a few milliseconds from the daemon,
// cached for good after that). The first page carries only the frame, the store tree and Monitor.
const AuditPanel = lazy(() => import('./components/AuditPanel').then((m) => ({ default: m.AuditPanel })));
const LogDetail = lazy(() => import('./components/LogDetail').then((m) => ({ default: m.LogDetail })));
const MudLogDetail = lazy(() => import('./components/MudLogDetail').then((m) => ({ default: m.MudLogDetail })));
const QueryConsole = lazy(() => import('./components/QueryConsole').then((m) => ({ default: m.QueryConsole })));
const StoreEditor = lazy(() => import('./components/StoreEditor').then((m) => ({ default: m.StoreEditor })));
const SyncPanel = lazy(() => import('./components/SyncPanel').then((m) => ({ default: m.SyncPanel })));
const TrajectoryDetail = lazy(() => import('./components/TrajectoryDetail').then((m) => ({ default: m.TrajectoryDetail })));
const WitsPanel = lazy(() => import('./components/WitsPanel').then((m) => ({ default: m.WitsPanel })));
const LayoutPanel = lazy(() => import('./components/LayoutPanel').then((m) => ({ default: m.LayoutPanel })));
const HelpPanel = lazy(() => import('./components/HelpPanel').then((m) => ({ default: m.HelpPanel })));
const SettingsPanel = lazy(() => import('./components/SettingsPanel').then((m) => ({ default: m.SettingsPanel })));

/** The places in the app. The first six are on the rail in this order and on Ctrl+1…6. */
type Section = 'monitor' | 'browse' | 'sync' | 'wits' | 'query' | 'audit' | 'settings' | 'help';
const SECTIONS: Array<{ id: Section; label: string; icon: IconName; blurb: string }> = [
  { id: 'monitor', label: 'Monitor', icon: 'monitor', blurb: 'Is the data reaching town? Jobs, feeds and alarms.' },
  { id: 'browse', label: 'Browse', icon: 'browse', blurb: 'Stores, wells, logs, surveys and mud logs.' },
  { id: 'sync', label: 'Sync', icon: 'sync', blurb: 'Jobs that copy rig data to town.' },
  { id: 'wits', label: 'WITS0', icon: 'wits', blurb: 'WITS0 feeds in and out.' },
  { id: 'query', label: 'Query', icon: 'query', blurb: 'Send a raw WITSML query to the store.' },
  { id: 'audit', label: 'Audit', icon: 'audit', blurb: 'Every write, job start and sign-in.' },
];
const FOOT: Array<{ id: Section; label: string; icon: IconName }> = [
  { id: 'settings', label: 'Settings', icon: 'settings' },
  { id: 'help', label: 'Help', icon: 'help' },
];
const ALL = [...SECTIONS, ...FOOT];
/** Sections that work on what is picked in the store tree, so the side panel shows there. */
const WITH_TREE = new Set<Section>(['browse', 'sync', 'wits', 'query', 'audit']);

/** `#/browse`, `#/sync`… and the older `#help` (the tray's "Help and About", links in the docs). */
function sectionFromHash(): Section | null {
  const h = location.hash.replace(/^#\/?/, '');
  if (h.startsWith('help')) return 'help';
  const id = h.split('/')[0] as Section;
  return ALL.some((s) => s.id === id) ? id : null;
}

interface Toast {
  id: number;
  text: string;
  at: Date;
}

export function App() {
  const [connections, setConnections] = useState<ConnectionProfile[]>([]);
  const [daemonOk, setDaemonOk] = useState<boolean | null>(null);
  const [activeId, setActiveId] = useState<string | null>(null);
  /** An object picked in the ETP tree (a 2.x store, or a 1.x store seen over ETP). */
  const [etpSel, setEtpSel] = useState<EtpResource | null>(null);
  const [treeMode, setTreeMode] = useState<'soap' | 'etp'>('soap');
  const [serverInfo, setServerInfo] = useState<TestResult | null>(null);
  const [selection, setSelection] = useState<Selection | null>(null);
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [treeKey, setTreeKey] = useState(0);
  const [section, setSectionState] = useState<Section>(() => sectionFromHash() ?? 'monitor');
  const [browseView, setBrowseView] = useState<'inspect' | 'edit'>('inspect');
  const [monitorView, setMonitorView] = useState<'overview' | 'layout'>('overview');
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [theme, setTheme] = useState<ThemePreference>(() => themePreference());
  const [density, setDensity] = useState<Density>(() => densityPreference());
  const [auth, setAuth] = useState<AuthStatus | null>(null);

  const setSection = useCallback((s: Section) => {
    setSectionState(s);
    const want = `#/${s}`;
    if (location.hash !== want) history.replaceState(null, '', want);
  }, []);
  useEffect(() => {
    const onHash = () => {
      const s = sectionFromHash();
      if (s) setSectionState(s);
    };
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  const storeChanged = useCallback((deleted: boolean) => {
    setTreeKey((k) => k + 1);
    if (deleted) setSelection(null);
  }, []);
  const chooseTheme = (t: ThemePreference) => {
    applyThemePreference(t);
    setTheme(t);
  };
  const cycleTheme = () => chooseTheme(THEME_CYCLE[(THEME_CYCLE.indexOf(theme) + 1) % THEME_CYCLE.length]);
  const chooseDensity = (d: Density) => {
    applyDensity(d);
    setDensity(d);
  };

  // Errors are kept (up to five, newest first) instead of the newest one replacing the last.
  const toastId = useRef(0);
  const pushError = useCallback((text: string) => {
    setToasts((t) => (t[0]?.text === text ? t : [{ id: ++toastId.current, text, at: new Date() }, ...t].slice(0, 5)));
  }, []);
  // Stable identity: children list it in effect dependencies (a fresh arrow per render reloaded the tree on every click).
  const reportError = useCallback((e: unknown) => pushError(describe(e)), [pushError]);

  const refresh = useCallback(async () => {
    try {
      await api.health();
      const status = await api.authStatus();
      setAuth(status);
      if (status.authRequired && !status.user) {
        setDaemonOk(true);
        return; // the sign-in page shows; nothing else can be read yet
      }
      const list = await api.listConnections();
      // Same tick so "daemon answered" and the list land in one render (the add-form guard depends on it).
      setConnections(list);
      setDaemonOk(true);
    } catch {
      setDaemonOk(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  // A 401 anywhere (session expired, daemon restarted, signed out elsewhere) brings back the sign-in page.
  useEffect(() => {
    const onSignin = () => void refresh();
    authEvents.addEventListener('signin', onSignin);
    return () => authEvents.removeEventListener('signin', onSignin);
  }, [refresh]);

  const signOut = async () => {
    await api.logout().catch(() => undefined);
    setSessionToken(null);
    setConnections([]);
    setActiveId(null);
    setServerInfo(null);
    setSelection(null);
    void refresh();
  };

  // The daemon restarts (service restart, upgrade, dev reload): retry every 5 s while it is unreachable,
  // and re-read the connection list every 30 s so a page loaded during a restart recovers on its own.
  const retries = useRef(0);
  const [retryIn, setRetryIn] = useState(5);
  usePolling(
    () => {
      retries.current++;
      if (daemonOk === false || retries.current % 6 === 0) void refresh();
    },
    5000,
    { key: String(daemonOk), immediate: false },
  );
  usePolling(() => setRetryIn((s) => (s <= 1 ? 5 : s - 1)), 1000, { enabled: daemonOk === false, key: String(daemonOk), immediate: false });

  // The status bar: jobs running and open alarms, every 10 s while the window is visible.
  const [jobs, setJobs] = useState<JobView[] | null>(null);
  const [alerts, setAlerts] = useState<OpenAlert[] | null>(null);
  const [polledAt, setPolledAt] = useState<Date | null>(null);
  const [pollFailed, setPollFailed] = useState(false);
  const signedIn = daemonOk === true && !(auth?.authRequired && !auth.user);
  usePolling(
    () => {
      if (!signedIn) return;
      void Promise.all([api.jobs.list(), api.alerts()])
        .then(([j, a]) => {
          setJobs(j);
          setAlerts(a);
          setPolledAt(new Date());
          setPollFailed(false);
        })
        .catch(() => setPollFailed(true));
    },
    10_000,
    { key: String(signedIn) },
  );
  const [, tick] = useState(0);
  usePolling(() => tick((n) => n + 1), 5000);

  const connect = async (id: string, known?: ConnectionProfile) => {
    setActiveId(id);
    setSelection(null);
    setEtpSel(null);
    setServerInfo(null);
    // `known` is a store saved a moment ago: the list in this closure does not have it yet.
    const profile = known ?? connections.find((c) => c.id === id);
    // A store with no SOAP URL is browsed over ETP only.
    setTreeMode(profile && !profile.url ? 'etp' : 'soap');
    if (profile && !profile.url) return;
    try {
      setServerInfo(await api.testConnection(id));
    } catch (e) {
      reportError(e);
    }
  };

  /** Closes the open store: the tree and whatever was open from it go, the saved connection stays. */
  const disconnect = useCallback(() => {
    setActiveId(null);
    setSelection(null);
    setEtpSel(null);
    setServerInfo(null);
  }, []);
  // The open store was removed from the list (here or from another window): nothing of it stays on screen.
  useEffect(() => {
    if (daemonOk === true && activeId && !connections.some((c) => c.id === activeId)) disconnect();
  }, [daemonOk, activeId, connections, disconnect]);

  const active = connections.find((c) => c.id === activeId) ?? null;
  // A store with no SOAP URL has only the ETP tree, whatever was picked for the store before it.
  const tree: 'soap' | 'etp' = active && !active.url ? 'etp' : active && !active.etpUrl ? 'soap' : treeMode;

  // Keyboard: Ctrl+K palette, Ctrl+1..6 sections, Ctrl+B side panel, "/" filter the tree.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const mod = e.ctrlKey || e.metaKey;
      if (mod && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setPaletteOpen((o) => !o);
      } else if (mod && /^[1-6]$/.test(e.key)) {
        e.preventDefault();
        setSection(SECTIONS[Number(e.key) - 1].id);
      } else if (mod && e.key.toLowerCase() === 'b') {
        e.preventDefault();
        setSidebarOpen((o) => !o);
      } else if (e.key === '/' && !mod) {
        const t = e.target as HTMLElement;
        if (t.closest('input, textarea, select, [contenteditable]')) return;
        const f = document.querySelector<HTMLInputElement>('.sidebar .filter');
        if (f) {
          e.preventDefault();
          f.focus();
        }
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [setSection]);

  const openAlarms = (alerts ?? []).filter((a) => !a.snoozedUntil || Date.parse(a.snoozedUntil) < Date.now());
  const runningJobs = (jobs ?? []).filter((j) => j.running).length;

  const commands = useMemo<Command[]>(() => {
    const list: Command[] = ALL.map((s, i) => ({
      id: `go-${s.id}`,
      title: `Go to ${s.label}`,
      group: 'Go to',
      icon: s.icon,
      hint: i < 6 ? `Ctrl ${i + 1}` : undefined,
      run: () => setSection(s.id),
    }));
    for (const c of connections)
      list.push({ id: `store-${c.id}`, title: `Open store: ${c.name}`, group: 'Stores', icon: 'store', hint: c.url ?? c.etpUrl, keywords: 'connect switch', run: () => (setSection('browse'), void connect(c.id)) });
    for (const j of jobs ?? [])
      list.push({ id: `job-${j.config.id}`, title: `Sync job: ${j.config.name ?? j.config.id}`, group: 'Sync jobs', icon: 'sync', hint: j.running ? 'running' : 'stopped', run: () => setSection('sync') });
    list.push(
      { id: 'view-edit', title: 'Edit the selected object', group: 'Actions', icon: 'edit', run: () => (setSection('browse'), setBrowseView('edit')) },
      { id: 'view-layout', title: 'Show the practice layout picture', group: 'Actions', icon: 'layout', run: () => (setSection('monitor'), setMonitorView('layout')) },
      { id: 'sidebar', title: sidebarOpen ? 'Hide the side panel' : 'Show the side panel', group: 'Actions', icon: 'sidebar', hint: 'Ctrl B', run: () => setSidebarOpen((o) => !o) },
      ...(['system', 'light', 'dark'] as ThemePreference[]).map((t) => ({ id: `theme-${t}`, title: `Colour scheme: ${THEME_LABEL[t]}`, group: 'Appearance', icon: (t === 'dark' ? 'moon' : t === 'light' ? 'sun' : 'auto') as IconName, run: () => chooseTheme(t) })),
      ...(['compact', 'comfortable'] as Density[]).map((d) => ({ id: `density-${d}`, title: `Density: ${d}`, group: 'Appearance', run: () => chooseDensity(d) })),
    );
    return list;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connections, jobs, sidebarOpen, setSection]);

  if (auth?.authRequired && !auth.user) {
    return <SignIn onSignedIn={() => void refresh()} />;
  }

  const showSidebar = sidebarOpen && WITH_TREE.has(section);
  const meta = ALL.find((s) => s.id === section)!;
  const crumbs: string[] = [];
  if (active) crumbs.push(active.name);
  if (selection) {
    crumbs.push(selection.well.name ?? selection.well.uid);
    if (selection.kind !== 'well') crumbs.push(selection.wellbore.name ?? selection.wellbore.uid);
    if (selection.kind === 'log') crumbs.push(selection.log.name ?? selection.log.uid);
    if (selection.kind === 'object') crumbs.push(selection.ref.name ?? selection.ref.uid);
  } else if (etpSel) crumbs.push(etpSel.name ?? etpSel.uri);

  const ago = polledAt ? Math.max(0, Math.round((Date.now() - polledAt.getTime()) / 1000)) : null;

  return (
    <div className="app">
      {daemonOk === false && (
        <div className="banner offline" role="alert">
          <Icon name="alarm" size={16} />
          <span>
            <strong>The OpenWITSML service is not answering.</strong> Sync and feeds keep running if it is installed as a service; this window
            reconnects on its own.
          </span>
          <span className="muted">Trying again in {retryIn} s</span>
          <button className="small ghost" onClick={() => void refresh()}>
            Retry now
          </button>
        </div>
      )}

      <div className={showSidebar ? 'shell with-sidebar' : 'shell'}>
        <nav className="rail" aria-label="Sections">
          <div className="rail-logo" title="OpenWITSML">
            <img src={logoUrl} alt="OpenWITSML" width={30} height={30} />
          </div>
          {SECTIONS.map((s, i) => (
            <button
              key={s.id}
              className={section === s.id ? 'rail-btn on' : 'rail-btn'}
              aria-current={section === s.id ? 'page' : undefined}
              title={`${s.label} (Ctrl ${i + 1})`}
              onClick={() => setSection(s.id)}
            >
              <Icon name={s.icon} size={20} />
              <span>{s.label}</span>
              {s.id === 'monitor' && openAlarms.length > 0 && <span className="rail-badge" aria-label={`${openAlarms.length} open alarms`}>{openAlarms.length}</span>}
            </button>
          ))}
          <div className="rail-spacer" />
          {FOOT.map((s) => (
            <button key={s.id} className={section === s.id ? 'rail-btn on' : 'rail-btn'} aria-current={section === s.id ? 'page' : undefined} title={s.label} onClick={() => setSection(s.id)}>
              <Icon name={s.icon} size={20} />
              <span>{s.label}</span>
            </button>
          ))}
        </nav>

        {showSidebar && (
          <aside className="sidebar" aria-label="Stores and objects">
            <section className="sb-stores">
              <ConnectionPanel connections={connections} loaded={daemonOk === true} activeId={activeId} onConnect={connect} onDisconnect={disconnect} onChanged={refresh} onError={reportError} />
            </section>
            <section className="sb-tree pane tree">
              {active && active.url && active.etpUrl && (
                <div className="segmented small" role="tablist" aria-label="Tree">
                  <button role="tab" aria-selected={tree === 'soap'} className={tree === 'soap' ? 'on' : ''} onClick={() => setTreeMode('soap')}>
                    WITSML
                  </button>
                  <button role="tab" aria-selected={tree === 'etp'} className={tree === 'etp' ? 'on' : ''} onClick={() => setTreeMode('etp')}>
                    ETP objects
                  </button>
                </div>
              )}
              {active && (serverInfo || tree === 'etp') ? (
                tree === 'etp' ? (
                  <EtpBrowser
                    connectionId={active.id}
                    selected={etpSel}
                    onSelect={(r) => {
                      setSelection(null);
                      setEtpSel(r);
                    }}
                    onError={reportError}
                  />
                ) : (
                  <StoreTree
                    connectionId={active.id}
                    onSelect={(s) => {
                      setEtpSel(null);
                      setSelection(s);
                    }}
                    selected={selection}
                    onError={reportError}
                    refreshKey={treeKey}
                  />
                )
              ) : active ? (
                <div className="empty small">Connecting to {active.name}…</div>
              ) : (
                <div className="empty-state compact">
                  <Icon name="store" size={22} />
                  <div className="es-title">{connections.length ? 'Pick a store above' : 'No stores yet'}</div>
                  <div className="es-body">{connections.length ? 'Its wells appear here.' : 'Add your rig or town WITSML store with “+ Add”.'}</div>
                </div>
              )}
            </section>
          </aside>
        )}

        <main className="content">
          <header className="content-head">
            <div className="content-title">
              {WITH_TREE.has(section) && (
                <button className="icon-btn" title={sidebarOpen ? 'Hide the side panel (Ctrl B)' : 'Show the side panel (Ctrl B)'} aria-pressed={sidebarOpen} onClick={() => setSidebarOpen((o) => !o)}>
                  <Icon name="sidebar" />
                </button>
              )}
              <h1>{meta.label}</h1>
              {section === 'browse' && crumbs.length > 0 && (
                <nav className="crumbs" aria-label="Selected object">
                  {crumbs.map((c, i) => (
                    <span key={i}>{c}</span>
                  ))}
                </nav>
              )}
            </div>
            <div className="content-actions">
              {section === 'browse' && (
                <div className="segmented" role="tablist" aria-label="View">
                  <button role="tab" aria-selected={browseView === 'inspect'} className={browseView === 'inspect' ? 'on' : ''} onClick={() => setBrowseView('inspect')}>
                    Inspect
                  </button>
                  <button role="tab" aria-selected={browseView === 'edit'} className={browseView === 'edit' ? 'on' : ''} onClick={() => setBrowseView('edit')}>
                    <Icon name="edit" size={15} /> Edit
                  </button>
                </div>
              )}
              {section === 'monitor' && (
                <div className="segmented" role="tablist" aria-label="View">
                  <button role="tab" aria-selected={monitorView === 'overview'} className={monitorView === 'overview' ? 'on' : ''} onClick={() => setMonitorView('overview')}>
                    Overview
                  </button>
                  <button role="tab" aria-selected={monitorView === 'layout'} className={monitorView === 'layout' ? 'on' : ''} onClick={() => setMonitorView('layout')}>
                    <Icon name="layout" size={15} /> Practice layout
                  </button>
                </div>
              )}
              <button className="palette-trigger" onClick={() => setPaletteOpen(true)} title="Command palette (Ctrl K)">
                <Icon name="search" size={15} />
                <span>Search and commands</span>
                <kbd>Ctrl K</kbd>
              </button>
            </div>
          </header>

          <div className="content-body">
            <Suspense fallback={<div className="empty">Loading…</div>}>
              {section === 'monitor' ? (
                monitorView === 'layout' ? (
                  <LayoutPanel connections={connections} onError={reportError} />
                ) : (
                  <>
                    {daemonOk && connections.length === 0 && <FirstRun onAdd={() => setSection('browse')} onHelp={() => setSection('help')} />}
                    <Dashboard connections={connections} canAdmin={!auth?.authRequired || auth?.user?.role === 'admin'} onError={reportError} />
                  </>
                )
              ) : section === 'browse' && browseView === 'edit' ? (
                active && serverInfo ? (
                  <StoreEditor connectionId={active.id} connections={connections} version={serverInfo.version} capabilities={serverInfo.capabilities} selection={selection} onError={reportError} onStoreChanged={storeChanged} />
                ) : (
                  <NeedStore what="edit objects" />
                )
              ) : section === 'wits' ? (
                <WitsPanel connections={connections} activeConnectionId={activeId} selection={selection} onError={reportError} />
              ) : section === 'audit' ? (
                <AuditPanel selection={selection} refreshKey={treeKey} onError={reportError} />
              ) : section === 'sync' ? (
                <SyncPanel connections={connections} activeConnectionId={activeId} selection={selection} onError={reportError} />
              ) : section === 'help' ? (
                <HelpPanel />
              ) : section === 'settings' ? (
                <SettingsPanel auth={auth} theme={theme} density={density} onTheme={chooseTheme} onDensity={chooseDensity} onAuthChanged={() => void refresh()} onError={reportError} onHelp={() => setSection('help')} />
              ) : section === 'query' ? (
                active ? <QueryConsole connectionId={active.id} version={serverInfo?.version ?? '1.4.1.1'} selection={selection} onError={reportError} /> : <NeedStore what="send queries" />
              ) : null}
              {/* The Inspector stays mounted behind the other sections: Follow live, the rows it holds and the
                  scroll position survive a look at Monitor or Sync. Hidden, nothing is laid out or painted. */}
              <div className="tab-panel" hidden={!(section === 'browse' && browseView === 'inspect')}>
                {etpSel && active ? (
                  <EtpObjectDetail key={`${active.id}|${etpSel.uri}`} connectionId={active.id} resource={etpSel} onError={reportError} />
                ) : selection?.kind === 'log' && active ? (
                  <LogDetail connectionId={active.id} etp={Boolean(active.etpUrl)} selection={selection} onError={reportError} />
                ) : selection?.kind === 'object' && selection.ref.type === 'trajectory' && active ? (
                  <TrajectoryDetail connectionId={active.id} well={selection.well} wellbore={selection.wellbore} objectRef={selection.ref} onError={reportError} />
                ) : selection?.kind === 'object' && selection.ref.type === 'mudLog' && active ? (
                  <MudLogDetail connectionId={active.id} well={selection.well} wellbore={selection.wellbore} objectRef={selection.ref} onError={reportError} />
                ) : serverInfo ? (
                  <ServerSummary info={serverInfo} />
                ) : (
                  <div className="empty-state">
                    <Icon name="browse" size={28} />
                    <div className="es-title">{active ? 'Pick something in the tree' : 'Open a store to browse it'}</div>
                    <div className="es-body">
                      {active
                        ? 'Logs open as tracks and a table, surveys as plan, section and 3D, mud logs with lithology.'
                        : 'Choose a store in the side panel, or add one with “+ Add”. No store? The Practice Store program sets one up on this PC.'}
                    </div>
                    {!sidebarOpen && (
                      <button className="ghost" onClick={() => setSidebarOpen(true)}>
                        Show the side panel
                      </button>
                    )}
                  </div>
                )}
              </div>
            </Suspense>
          </div>
        </main>
      </div>

      <footer className="statusbar" aria-label="Status">
        <span className="sb-item">
          {daemonOk === null ? <Status kind="idle">Connecting…</Status> : daemonOk ? <Status kind="ok">Service running</Status> : <Status kind="alarm">Service offline</Status>}
        </span>
        <button className="sb-item sb-btn" onClick={() => setSection('browse')} title="Open Browse">
          <Icon name="store" size={14} />
          {active ? (
            <span>
              {active.name}
              {serverInfo ? ` · WITSML ${serverInfo.version}` : tree === 'etp' ? ' · ETP' : ''}
            </span>
          ) : (
            <span className="muted">No store open</span>
          )}
        </button>
        <button className="sb-item sb-btn" onClick={() => setSection('sync')} title="Open Sync">
          <Icon name="sync" size={14} />
          <span>{jobs ? `${runningJobs} of ${jobs.length} job${jobs.length === 1 ? '' : 's'} running` : 'Jobs —'}</span>
        </button>
        <button className="sb-item sb-btn" onClick={() => (setSection('monitor'), setMonitorView('overview'))} title="Open Monitor">
          {alerts === null ? (
            <span className="muted">Alarms —</span>
          ) : openAlarms.length ? (
            <Status kind="alarm">
              {openAlarms.length} open alarm{openAlarms.length === 1 ? '' : 's'}
            </Status>
          ) : (
            <Status kind="ok">No alarms</Status>
          )}
        </button>
        <span className="sb-item sb-fill" />
        {ago !== null && (
          <span className={pollFailed ? 'sb-item stale' : 'sb-item muted'} title={polledAt?.toLocaleString()}>
            {pollFailed ? <Status kind="stale">Not updated for {ago} s</Status> : `Updated ${ago < 5 ? 'just now' : `${ago} s ago`}`}
          </span>
        )}
        {auth?.user ? (
          <span className="sb-item">
            <Icon name="user" size={14} /> {auth.user.displayName ?? auth.user.username} <span className="pill">{auth.user.role}</span>
            <button className="link" onClick={() => void signOut()}>
              Sign out
            </button>
          </span>
        ) : auth && !auth.authRequired ? (
          <button className="sb-item sb-btn" title="Anyone on this computer can change stores. Create an admin in Settings to require sign-in." onClick={() => setSection('settings')}>
            <Icon name="user" size={14} /> Sign-in off
          </button>
        ) : null}
        <button className="sb-item sb-btn" onClick={cycleTheme} title="Colour scheme: follow the system, light, or dark" aria-label={`Colour scheme: ${THEME_LABEL[theme]}`}>
          <Icon name={theme === 'dark' ? 'moon' : theme === 'light' ? 'sun' : 'auto'} size={14} /> {THEME_LABEL[theme]}
        </button>
      </footer>

      {toasts.length > 0 && (
        <div className="toasts" role="region" aria-label="Problems">
          {toasts.map((t) => (
            <div key={t.id} className="toast alarm" role="alert">
              <Icon name="alarm" size={16} />
              <div className="toast-body">
                <div>{t.text}</div>
                <div className="toast-time">{t.at.toLocaleTimeString()}</div>
              </div>
              <button className="icon-btn" aria-label="Dismiss" onClick={() => setToasts((all) => all.filter((x) => x.id !== t.id))}>
                <Icon name="close" size={15} />
              </button>
            </div>
          ))}
          {toasts.length > 1 && (
            <button className="link small" onClick={() => setToasts([])}>
              Dismiss all
            </button>
          )}
        </div>
      )}

      <CommandPalette open={paletteOpen} onClose={() => setPaletteOpen(false)} commands={commands} />
    </div>
  );
}

/** Shown on Monitor until the first store is added. */
function FirstRun({ onAdd, onHelp }: { onAdd: () => void; onHelp: () => void }) {
  return (
    <section className="first-run card">
      <h2>Welcome to OpenWITSML</h2>
      <p className="lede">Four steps to rig data in town. Each step is one screen.</p>
      <ol className="steps-list">
        <li>
          <strong>Add a store.</strong> Browse → <em>+ Add</em>: the address of your rig WITSML store. No store? Open the <em>OpenWITSML Practice Store</em> program
          and install one on this PC.
        </li>
        <li>
          <strong>Open a log.</strong> Pick a well in the tree; logs open as tracks and a table.
        </li>
        <li>
          <strong>Create a sync job.</strong> Sync → <em>+ New job</em> copies the rig log to your town store, renaming curves and converting units on the way.
        </li>
        <li>
          <strong>Set alarms.</strong> On this screen, alert settings send a webhook or an email when town falls behind.
        </li>
      </ol>
      <div className="row-actions">
        <button onClick={onAdd}>Add a store</button>
        <button className="ghost" onClick={onHelp}>
          Read the guide
        </button>
      </div>
    </section>
  );
}

function NeedStore({ what }: { what: string }) {
  return (
    <div className="empty-state">
      <Icon name="store" size={28} />
      <div className="es-title">Open a store first</div>
      <div className="es-body">Pick a store in the side panel to {what}.</div>
    </div>
  );
}

function ServerSummary({ info }: { info: TestResult }) {
  const c = info.capabilities;
  return (
    <div className="summary">
      <h2>{c.name ?? 'WITSML store'}</h2>
      <dl>
        <dt>Endpoint</dt>
        <dd className="mono">{info.url}</dd>
        <dt>Schema versions</dt>
        <dd>
          {info.versions.join(', ') || '—'} <span className="muted">(using {info.version})</span>
        </dd>
        <dt>Product / version</dt>
        <dd>
          {c.vendor ?? '—'} {c.version ?? ''}
        </dd>
        <dt>Change detection</dt>
        <dd>{c.changeDetectionPeriod !== undefined ? `${c.changeDetectionPeriod} s` : '—'}</dd>
        <dt>Growing timeout</dt>
        <dd>
          {Object.entries(c.growingTimeoutPeriod)
            .map(([k, v]) => `${k}: ${v} s`)
            .join(' · ') || '—'}
        </dd>
        <dt>Compression</dt>
        <dd>{c.compressionMethod ?? '—'}</dd>
      </dl>
      <h3>Functions</h3>
      <table className="grid">
        <thead>
          <tr>
            <th>Function</th>
            <th>Data objects</th>
          </tr>
        </thead>
        <tbody>
          {c.functions.map((f) => (
            <tr key={f.name}>
              <td className="mono">{f.name}</td>
              <td>{f.dataObjects.map((d) => d.name).join(', ')}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="muted small">Pick a well, log, survey or mud log in the tree to inspect it.</p>
    </div>
  );
}
