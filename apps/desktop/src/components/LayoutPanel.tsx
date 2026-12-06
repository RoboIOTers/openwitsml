import { useState } from 'react';
import { api, type ConnectionProfile, type LabPicture, type LabStore } from '../api';
import { usePolling } from '../usePolling';

interface Props {
  connections: ConnectionProfile[];
  onError: (e: unknown) => void;
}

type State = 'on' | 'warn' | 'off';
interface Line {
  text: string;
  /** An address: shown in the fixed-width font, copied on click. */
  copy?: boolean;
}
interface Box {
  state: State;
  label: string;
  lines: Line[];
}

const W = 290;
const H = 116;
const ICONS = {
  rig: 'M12 2 4 22M12 2l8 20M12 2v20M7.2 14h9.6M5.6 18.5h12.8M9 8.5h6',
  wits: 'M2 12h4l2-7 4 14 3-10 1.5 3H22',
  store: 'M4 6a8 3 0 0 0 16 0a8 3 0 0 0-16 0v12a8 3 0 0 0 16 0V6M4 12a8 3 0 0 0 16 0',
  app: 'M3 4h18v12H3zM9 20h6M12 16v4M6.5 12l3-3 2.5 2 4-4',
};
type NodeId = 'etp' | 'wits' | 'rig' | 'app' | 'town';
const NODES: Array<{ id: NodeId; x: number; y: number; icon: keyof typeof ICONS; title: string }> = [
  { id: 'etp', x: 10, y: 14, icon: 'rig', title: 'Rig simulator: ETP 1.2' },
  { id: 'wits', x: 10, y: 218, icon: 'wits', title: 'Rig simulator: WITS0 feed' },
  { id: 'rig', x: 415, y: 14, icon: 'store', title: 'Rig store' },
  { id: 'app', x: 415, y: 218, icon: 'app', title: 'OpenWITSML (this program)' },
  { id: 'town', x: 820, y: 218, icon: 'store', title: 'Town store' },
];
type EdgeId = 'mirror' | 'live' | 'feed' | 'browse' | 'sync';
/** Each line is named after the protocol it uses (`label`) and what it carries (`carries`). */
const EDGES: Array<{ id: EdgeId; d: string; label: string; carries: string; x: number; y: number; y2: number; anchor: 'middle' | 'start'; both?: boolean }> = [
  { id: 'mirror', d: 'M300 60H409', label: 'WITSML', carries: 'writes rows', x: 357, y: 52, y2: 76, anchor: 'middle' },
  { id: 'live', d: 'M300 104C372 104 344 256 409 256', label: 'ETP 1.2', carries: 'live rows', x: 372, y: 170, y2: 184, anchor: 'start' },
  { id: 'feed', d: 'M300 290H409', label: 'WITS0', carries: 'raw items', x: 357, y: 282, y2: 306, anchor: 'middle' },
  { id: 'browse', d: 'M560 136V212', label: 'WITSML and ETP 1.1', carries: 'browse, edit, WITS0 rows in', x: 572, y: 171, y2: 185, anchor: 'start', both: true },
  { id: 'sync', d: 'M705 276H814', label: 'WITSML', carries: 'sync jobs', x: 762, y: 268, y2: 292, anchor: 'middle' },
];

/** localhost and 127.0.0.1 are the same place; a trailing slash is not a difference. */
const norm = (url?: string): string => (url ?? '').trim().toLowerCase().replace('//127.0.0.1', '//localhost').replace(/\/+$/, '');

function savedAs(connections: ConnectionProfile[], field: 'url' | 'etpUrl', address?: string): Line {
  const names = connections.filter((c) => address && norm(c[field]) === norm(address)).map((c) => c.name);
  return { text: names.length ? `Saved here as: ${names.join(', ')}` : 'Not saved as a connection yet' };
}

function storeBox(s: LabStore, connections: ConnectionProfile[], absentHint: string): Box {
  if (s.state === 'running') return { state: 'on', label: 'Running', lines: [{ text: s.soapUrl, copy: true }, { text: s.etpUrl, copy: true }, savedAs(connections, 'url', s.soapUrl)] };
  if (s.state === 'stopped') return { state: 'warn', label: 'Installed, not answering', lines: [{ text: 'Start it in the Practice Store program' }] };
  return { state: 'off', label: 'Not installed', lines: [{ text: absentHint }] };
}

/**
 * A picture of the practice set-up on this PC: the Rig Simulator's two feeds, the two practice stores
 * and this program, with their addresses. The Practice Store and Rig Simulator windows show the same
 * picture. It is the one place in this app with motion that runs on its own, and only while this tab
 * is the one open.
 */
export function LayoutPanel({ connections, onError }: Props) {
  const [pic, setPic] = useState<LabPicture | null>(null);
  const [copied, setCopied] = useState<string | null>(null);
  usePolling(async () => {
    try {
      setPic(await api.layout());
    } catch (e) {
      onError(e);
    }
  }, 3000);

  if (!pic) return <div className="empty">Checking what is running…</div>;

  const rigUp = pic.rig.state === 'running';
  const townUp = pic.town.state === 'running';
  const boxes: Record<NodeId, Box> = {
    etp: pic.etp.running
      ? { state: 'on', label: 'Running', lines: [{ text: pic.etp.url ?? '', copy: true }, { text: `well ${pic.etp.well ?? '?'}${pic.etp.mirror ? ', also written to a store' : ''}` }, savedAs(connections, 'etpUrl', pic.etp.url)] }
      : { state: 'off', label: 'Not running', lines: [{ text: 'Press Start the rig in the Rig Simulator program' }] },
    wits: pic.wits.running
      ? pic.wits.mode === 'server'
        ? { state: 'on', label: 'Running', lines: [{ text: pic.wits.address ?? '', copy: true }, { text: 'Add it as a TCP feed in the WITS0 tab' }] }
        : { state: 'on', label: 'Running', lines: [{ text: `sends to ${pic.wits.address ?? '?'} (${pic.wits.mode === 'udp' ? 'UDP' : 'TCP'})` }, { text: 'A WITS0 feed here must listen on that port' }] }
      : { state: 'off', label: 'Not running', lines: [{ text: 'Press Start the feed in the Rig Simulator program' }] },
    rig: storeBox(pic.rig, connections, 'Install it with the Practice Store program'),
    town: storeBox(pic.town, connections, 'Optional: add it with the Practice Store program'),
    app: { state: 'on', label: 'Running', lines: [{ text: pic.version ? `version ${pic.version}` : '' }, { text: `${connections.length} saved connection${connections.length === 1 ? '' : 's'}` }, { text: 'Add a connection: Inspector tab, + Add' }] },
  };
  const edgeOn: Record<EdgeId, boolean> = {
    mirror: pic.etp.running && Boolean(pic.etp.mirror) && rigUp,
    live: pic.etp.running,
    feed: pic.wits.running,
    browse: rigUp,
    sync: townUp,
  };
  const parts: Array<[string, boolean]> = [
    ['the ETP 1.2 rig', pic.etp.running],
    ['the WITS0 feed', pic.wits.running],
    ['the rig store', rigUp],
    ['the town store', townUp],
  ];
  const up = parts.filter(([, on]) => on).map(([name]) => name);

  const copy = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(text);
      window.setTimeout(() => setCopied((c) => (c === text ? null : c)), 2500);
    } catch (e) {
      onError(e);
    }
  };

  return (
    <div className="layout-panel">
      <div className="layout-head">
        <h2>What is running on this PC</h2>
        <span className={`pill ${up.length === parts.length ? 'ok' : up.length ? 'warn' : ''}`}>
          {up.length} of {parts.length} practice programs running
        </span>
        <span className="muted small" role="status">{copied ? `Copied ${copied}` : ''}</span>
      </div>
      <div className="lx-scroll">
        <svg className="lx" viewBox="0 0 1120 348" role="img" aria-label={up.length ? `Running beside OpenWITSML: ${up.join(', ')}.` : 'None of the practice programs is running.'}>
          <defs>
            {(['on', 'off'] as const).map((k) => (
              <marker key={k} id={`lx-arr-${k}`} viewBox="0 0 10 10" refX="8" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
                <path d="M1 1 9 5 1 9z" />
              </marker>
            ))}
          </defs>
          {EDGES.map((e) => (
            <g key={e.id} className={`lx-edge${e.both ? ' lx-both' : ''}${edgeOn[e.id] ? ' lx-on' : ''}`}>
              <path d={e.d} />
              <text x={e.x} y={e.y} textAnchor={e.anchor}>
                {e.label}
              </text>
              <text className="lx-sub" x={e.x} y={e.y2} textAnchor={e.anchor}>
                {e.carries}
              </text>
            </g>
          ))}
          {NODES.map((n) => {
            const b = boxes[n.id];
            return (
              <g key={n.id} className={`lx-node lx-${b.state}`} transform={`translate(${n.x} ${n.y})`}>
                <rect className="lx-box" width={W} height={H} rx="10" />
                <path className="lx-icon" transform="translate(14 12) scale(1.25)" d={ICONS[n.icon]} />
                <text className="lx-title" x="54" y="27">
                  {n.title}
                </text>
                <circle className="lx-pulse" cx="60" cy="42" r="5" />
                <circle className="lx-dot" cx="60" cy="42" r="5" />
                <text className="lx-state" x="71" y="46">
                  {b.label}
                </text>
                {b.lines.map((line, i) =>
                  line.copy ? (
                    <text key={i} className="lx-line lx-copy" x="14" y={70 + i * 17} role="button" tabIndex={0} onClick={() => void copy(line.text)} onKeyDown={(ev) => (ev.key === 'Enter' || ev.key === ' ') && void copy(line.text)}>
                      <title>Click to copy</title>
                      {line.text}
                    </text>
                  ) : (
                    <text key={i} className="lx-line" x="14" y={70 + i * 17}>
                      {line.text}
                    </text>
                  ),
                )}
              </g>
            );
          })}
          <g className="lx-legend" transform="translate(820 14)">
            <circle className="lx-k-on" cx="20" cy="18" r="5" />
            <text x="34" y="22">running</text>
            <circle className="lx-k-warn" cx="20" cy="42" r="5" />
            <text x="34" y="46">installed, not answering</text>
            <circle className="lx-k-off" cx="20" cy="66" r="5" />
            <text x="34" y="70">not running or not installed</text>
            <path className="lx-k-flow" d="M10 90h20" />
            <text x="38" y="94">moving line: both ends are up</text>
          </g>
        </svg>
      </div>
      <p className="muted small">
        This is the practice set-up from the Practice Store and Rig Simulator programs; a store on a real rig or in town is not drawn here. Each line is named after the protocol it uses. A moving line means both ends are running and can reach each other, not that a connection or a sync
        job exists. WITS0 cannot go into a store by itself: a feed on the WITS0 tab turns it into curves and writes those in over WITSML. Click an address to copy it, then paste it into a new connection.
      </p>
    </div>
  );
}
