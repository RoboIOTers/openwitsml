import { randomUUID } from 'node:crypto';
import { createSocket, type Socket as UdpSocket } from 'node:dgram';
import { connect, createServer, type Server, type Socket } from 'node:net';
import { canConvert, converter, knownUnit, newObjectTemplate, type Log, type ServerCapabilities, type WitsmlClient, type WitsmlVersion } from '@openwitsml/core';
import { logDataXml, planChannels, targetLogHeaderXml } from '@openwitsml/sync-engine';
import type { StateDb } from '@openwitsml/state';
import { defaultRecord1Mapping, recordToRow, rowToWits0, Wits0Decoder, type ChannelConverters, type Wits0Record, type WitsInputMapping, type WitsOutputChannel } from '@openwitsml/wits';
import type { ConnectionStore } from './connections.js';
import type { Requester } from './jobs.js';

/**
 * WITS0 in and out.
 *
 * - A **feed** listens on a socket or serial port, decodes WITS0 records, and writes them as rows of a
 *   time-indexed WITSML log on a chosen store (creating the well, wellbore and log when missing).
 *   Rows go to a durable spool first and leave it only after the store confirms them, so a store
 *   outage or a restart loses nothing; the sync engine can then carry the log to town.
 * - An **output** follows a WITSML log and sends each new row as a WITS0 record, for displays and
 *   third parties that only take WITS0.
 */

export type WitsTransport =
  /** tcp-server: `host` is the address to listen on (default 127.0.0.1; 0.0.0.0 for other machines). */
  | { kind: 'tcp-server'; port: number; host?: string }
  | { kind: 'tcp-client'; host: string; port: number }
  /** udp: with `host` we send to it (outputs); without, we receive on `listen` (default 127.0.0.1). */
  | { kind: 'udp'; port: number; host?: string; listen?: string }
  /** serial: 8N1 unless said otherwise; older mud-logging units often need 7E1. */
  | { kind: 'serial'; path: string; baudRate?: number; dataBits?: 5 | 6 | 7 | 8; stopBits?: 1 | 2; parity?: 'none' | 'even' | 'odd' | 'mark' | 'space'; rtscts?: boolean };

/** Maximum rows kept in a feed's spool while its store is unreachable; older rows are dropped (OPENWITSML_SPOOL_MAX_ROWS). */
export const DEFAULT_SPOOL_MAX_ROWS = Number(process.env.OPENWITSML_SPOOL_MAX_ROWS) || 2_000_000;

/** The COM ports on this PC, for the feed editor. */
export async function listSerialPorts(): Promise<Array<{ path: string; manufacturer?: string; friendlyName?: string }>> {
  try {
    const { SerialPort } = await import('serialport');
    const ports = (await SerialPort.list()) as Array<{ path: string; manufacturer?: string; friendlyName?: string }>;
    return ports.map((p) => ({ path: p.path, manufacturer: p.manufacturer, friendlyName: p.friendlyName }));
  } catch {
    return [];
  }
}

export interface WitsFeedConfig {
  id: string;
  name: string;
  enabled: boolean;
  transport: WitsTransport;
  mapping: WitsInputMapping;
  target: { connectionId: string; uidWell: string; wellName?: string; uidWellbore: string; wellboreName?: string; uidLog: string; logName?: string };
  /** How often spooled rows are written to the store (ms, default 5000). */
  flushMs?: number;
  /** Most rows per write; the store's GetCap limits apply too (default 1000). */
  maxBatch?: number;
  /** Spool cap while the store is unreachable; older rows are dropped beyond it (default DEFAULT_SPOOL_MAX_ROWS). */
  maxSpoolRows?: number;
}

export interface WitsOutputConfig {
  id: string;
  name: string;
  enabled: boolean;
  /** tcp-server: receivers connect to us · tcp-client: we connect to the receiver · udp: we send to host:port. */
  transport: WitsTransport;
  source: { connectionId: string; uidWell: string; uidWellbore: string; uidLog: string };
  channels: WitsOutputChannel[];
  pollMs?: number;
  /** Add the record's date/time items (05/06) in UTC. Default true. */
  dateTime?: boolean;
}

export interface WitsStatus {
  id: string;
  running: boolean;
  startedAt?: string;
  /** Sockets currently connected (senders for a feed, receivers for an output). */
  peers: number;
  records: number;
  badLines: number;
  rowsSpooled: number;
  rowsWritten: number;
  lastRecordAt?: string;
  lastWriteAt?: string;
  lastError?: string;
}

type Logger = (level: 'debug' | 'info' | 'warn' | 'error', message: string, data?: Record<string, unknown>) => void;

// ------------------------------------------------------------------ transports

interface Link {
  /** Bytes from the far end (feeds). */
  onData(fn: (text: string, peer: string) => void): void;
  /** Send to every connected far end (outputs). */
  send(text: string): void;
  peers(): number;
  close(): Promise<void>;
}

async function openLink(t: WitsTransport, log: (m: string) => void): Promise<Link> {
  const listeners: Array<(text: string, peer: string) => void> = [];
  const emit = (text: string, peer: string) => listeners.forEach((l) => l(text, peer));
  switch (t.kind) {
    case 'tcp-server': {
      const sockets = new Set<Socket>();
      const server: Server = createServer((s) => {
        const peer = `${s.remoteAddress}:${s.remotePort}`;
        sockets.add(s);
        log(`connected: ${peer}`);
        s.on('data', (b) => emit(b.toString('latin1'), peer));
        s.on('close', () => (sockets.delete(s), log(`disconnected: ${peer}`)));
        s.on('error', () => undefined);
      });
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        // Loopback unless the feed says otherwise: a listener on every interface is unauthenticated
        // and needs a firewall rule, so it has to be chosen (host 0.0.0.0).
        server.listen(t.port, t.host ?? '127.0.0.1', () => resolve());
      });
      return {
        onData: (fn) => listeners.push(fn),
        send: (text) => sockets.forEach((s) => s.write(text, 'latin1')),
        peers: () => sockets.size,
        close: () => new Promise((r) => (sockets.forEach((s) => s.destroy()), server.close(() => r()))),
      };
    }
    case 'tcp-client': {
      let socket: Socket | undefined;
      let up = false;
      let closed = false;
      let wait = 1000;
      let timer: NodeJS.Timeout | undefined;
      const dial = () => {
        const s = connect(t.port, t.host);
        socket = s;
        s.on('connect', () => ((up = true), (wait = 1000), log(`connected to ${t.host}:${t.port}`)));
        s.on('data', (b) => emit(b.toString('latin1'), `${t.host}:${t.port}`));
        s.on('error', () => undefined);
        s.on('close', () => {
          if (up) log(`link to ${t.host}:${t.port} closed; reconnecting`);
          up = false;
          if (!closed) timer = setTimeout(dial, (wait = Math.min(wait * 2, 30_000)));
        });
      };
      dial();
      return {
        onData: (fn) => listeners.push(fn),
        send: (text) => void (up && socket?.write(text, 'latin1')),
        peers: () => (up ? 1 : 0),
        close: async () => {
          closed = true;
          clearTimeout(timer);
          socket?.destroy();
        },
      };
    }
    case 'udp': {
      const sock: UdpSocket = createSocket('udp4');
      sock.on('message', (b, rinfo) => emit(b.toString('latin1'), `${rinfo.address}:${rinfo.port}`));
      sock.on('error', (e) => log(`udp error: ${e.message}`));
      const sendOnly = Boolean(t.host);
      if (!sendOnly) await new Promise<void>((resolve) => sock.bind(t.port, t.listen ?? '127.0.0.1', resolve));
      return {
        onData: (fn) => listeners.push(fn),
        send: (text) => void (t.host && sock.send(Buffer.from(text, 'latin1'), t.port, t.host)),
        peers: () => (sendOnly ? 1 : 0),
        close: () => new Promise((r) => sock.close(() => r())),
      };
    }
    case 'serial': {
      let SerialPort: typeof import('serialport').SerialPort;
      try {
        ({ SerialPort } = await import('serialport'));
      } catch {
        throw new Error('Serial WITS needs the serialport package (pnpm add serialport --filter @openwitsml/daemon)');
      }
      const port = new SerialPort({ path: t.path, baudRate: t.baudRate ?? 9600, dataBits: t.dataBits ?? 8, stopBits: t.stopBits ?? 1, parity: t.parity ?? 'none', rtscts: t.rtscts ?? false, autoOpen: false });
      await new Promise<void>((resolve, reject) => port.open((e) => (e ? reject(e) : resolve())));
      log(`opened ${describeTransport(t)}`);
      port.on('data', (b: Buffer) => emit(b.toString('latin1'), t.path));
      return {
        onData: (fn) => listeners.push(fn),
        send: (text) => void port.write(Buffer.from(text, 'latin1')),
        peers: () => (port.isOpen ? 1 : 0),
        close: () => new Promise((r) => (port.isOpen ? port.close(() => r()) : r())),
      };
    }
  }
}

function describeTransport(t: WitsTransport): string {
  switch (t.kind) {
    case 'tcp-server':
      return `TCP server :${t.port}`;
    case 'tcp-client':
      return `TCP ${t.host}:${t.port}`;
    case 'udp':
      return t.host ? `UDP to ${t.host}:${t.port}` : `UDP :${t.port}`;
    case 'serial':
      return `serial ${t.path} ${t.baudRate ?? 9600} ${t.dataBits ?? 8}${(t.parity ?? 'none')[0].toUpperCase()}${t.stopBits ?? 1}${t.rtscts ? ' RTS/CTS' : ''}`;
  }
}

// ------------------------------------------------------------------ manager

/**
 * One converter per channel whose sender unit differs from the curve unit (`WitsChannel.sourceUnit`).
 * Throws on a pair the unit engine cannot convert, so a bad feed is refused when saved, not at 3 a.m.
 */
export function channelConverters(m: WitsInputMapping): ChannelConverters {
  return m.channels.map((c) => {
    if (!c.sourceUnit || c.sourceUnit === c.unit) return undefined;
    if (!canConvert(c.sourceUnit, c.unit)) {
      const why = !knownUnit(c.sourceUnit) ? `"${c.sourceUnit}" is not a known unit` : !knownUnit(c.unit) ? `"${c.unit}" is not a known unit` : `${c.sourceUnit} does not convert to ${c.unit}`;
      throw badRequest(`channel ${c.code} (${c.mnemonic}): sender unit ${why}`);
    }
    return converter(c.sourceUnit, c.unit);
  });
}

interface FeedRuntime {
  link: Link;
  /** Sender-unit conversions, by channel index; computed once when the feed starts. */
  converters: ChannelConverters;
  decoders: Map<string, Wits0Decoder>;
  timer: NodeJS.Timeout;
  flushing: boolean;
  status: WitsStatus;
  logReady: boolean;
  /** Records since the spool size was last checked, and when the cap was last reported. */
  sinceTrim: number;
  trimWarnedAt?: number;
}

interface OutputRuntime {
  link: Link;
  timer: NodeJS.Timeout;
  cursor?: string;
  polling: boolean;
  status: WitsStatus;
}

export class WitsManager {
  private readonly feeds = new Map<string, FeedRuntime>();
  private readonly outputs = new Map<string, OutputRuntime>();

  constructor(
    private readonly state: StateDb,
    private readonly connections: ConnectionStore,
    private readonly log: Logger,
  ) {}

  // ---------------------------------------------------------------- config

  listFeeds(): Array<WitsFeedConfig & { status: WitsStatus }> {
    return this.state.records<WitsFeedConfig>('witsFeed').map((c) => ({ ...c, status: this.feedStatus(c.id) }));
  }

  listOutputs(): Array<WitsOutputConfig & { status: WitsStatus }> {
    return this.state.records<WitsOutputConfig>('witsOutput').map((c) => ({ ...c, status: this.outputs.get(c.id)?.status ?? this.idle(c.id) }));
  }

  saveFeed(input: Omit<WitsFeedConfig, 'id'> & { id?: string }, who?: Requester): WitsFeedConfig {
    const cfg: WitsFeedConfig = { ...input, id: input.id || randomUUID(), mapping: input.mapping?.channels?.length ? input.mapping : defaultRecord1Mapping() };
    this.check(cfg.transport);
    channelConverters(cfg.mapping);
    if (!this.connections.get(cfg.target?.connectionId)) throw badRequest(`Unknown connectionId ${cfg.target?.connectionId}`);
    if (!cfg.target.uidWell || !cfg.target.uidWellbore || !cfg.target.uidLog) throw badRequest('target needs uidWell, uidWellbore and uidLog');
    this.state.putRecord('witsFeed', cfg.id, cfg);
    this.audit('wits.feed.save', cfg.name, who, cfg.target);
    return cfg;
  }

  saveOutput(input: Omit<WitsOutputConfig, 'id'> & { id?: string }, who?: Requester): WitsOutputConfig {
    const cfg: WitsOutputConfig = { ...input, id: input.id || randomUUID() };
    this.check(cfg.transport);
    if (!this.connections.get(cfg.source?.connectionId)) throw badRequest(`Unknown connectionId ${cfg.source?.connectionId}`);
    if (!cfg.channels?.length) throw badRequest('channels: map at least one curve to a WITS code');
    for (const c of cfg.channels) if (!/^\d{4}$/.test(c.code)) throw badRequest(`WITS code must be four digits: ${c.code}`);
    this.state.putRecord('witsOutput', cfg.id, cfg);
    this.audit('wits.output.save', cfg.name, who, cfg.source);
    return cfg;
  }

  async removeFeed(id: string, who?: Requester): Promise<boolean> {
    const cfg = this.feedConfig(id);
    await this.stopFeed(id);
    if (!this.state.deleteRecord('witsFeed', id)) return false;
    const left = this.state.spoolCount(id);
    this.state.spoolClear(id);
    this.audit('wits.feed.delete', cfg?.name ?? id, who, cfg?.target, left ? `${left} unsent row(s) discarded` : undefined);
    return true;
  }

  async removeOutput(id: string, who?: Requester): Promise<boolean> {
    const cfg = this.outputConfig(id);
    await this.stopOutput(id);
    if (!this.state.deleteRecord('witsOutput', id)) return false;
    this.audit('wits.output.delete', cfg?.name ?? id, who, cfg?.source);
    return true;
  }

  async startEnabled(): Promise<void> {
    for (const f of this.state.records<WitsFeedConfig>('witsFeed')) if (f.enabled) await this.startFeed(f.id).catch((e) => this.log('error', `WITS feed ${f.name}: ${(e as Error).message}`));
    for (const o of this.state.records<WitsOutputConfig>('witsOutput')) if (o.enabled) await this.startOutput(o.id).catch((e) => this.log('error', `WITS output ${o.name}: ${(e as Error).message}`));
  }

  async shutdown(): Promise<void> {
    await Promise.all([...this.feeds.keys()].map((id) => this.stopFeed(id)));
    await Promise.all([...this.outputs.keys()].map((id) => this.stopOutput(id)));
  }

  // ----------------------------------------------------------------- feeds

  async startFeed(id: string): Promise<WitsStatus> {
    const cfg = this.feedConfig(id);
    if (!cfg) throw notFound(id);
    if (this.feeds.has(id)) return this.feedStatus(id);
    const status = { ...this.idle(id), running: true, startedAt: new Date().toISOString() };
    const say = (m: string) => this.event(id, 'info', `${cfg.name}: ${m}`);
    const link = await openLink(cfg.transport, say);
    const rt: FeedRuntime = { link, converters: channelConverters(cfg.mapping), decoders: new Map(), flushing: false, status, logReady: false, sinceTrim: 0, timer: setInterval(() => void this.flush(cfg, rt), cfg.flushMs ?? 5000) };
    link.onData((text, peer) => {
      let d = rt.decoders.get(peer);
      if (!d) rt.decoders.set(peer, (d = new Wits0Decoder((r) => this.onRecord(cfg, rt, r))));
      d.feed(text);
      rt.status.badLines = [...rt.decoders.values()].reduce((n, x) => n + x.stats.badLines, 0);
    });
    this.feeds.set(id, rt);
    say(`listening on ${describeTransport(cfg.transport)} → ${cfg.target.uidWell}/${cfg.target.uidWellbore}/${cfg.target.uidLog}`);
    return this.feedStatus(id);
  }

  async stopFeed(id: string): Promise<WitsStatus> {
    const rt = this.feeds.get(id);
    if (rt) {
      clearInterval(rt.timer);
      await rt.link.close();
      // Let a write in progress finish, then send what is left; anything the store refuses stays spooled.
      for (let i = 0; rt.flushing && i < 300; i++) await new Promise((r) => setTimeout(r, 100));
      const cfg = this.feedConfig(id);
      if (cfg) await this.flush(cfg, rt).catch(() => undefined);
      this.feeds.delete(id);
    }
    return this.feedStatus(id);
  }

  private onRecord(cfg: WitsFeedConfig, rt: FeedRuntime, r: Wits0Record): void {
    rt.status.records++;
    rt.status.lastRecordAt = r.receivedAt.toISOString();
    const row = recordToRow(r, cfg.mapping, rt.converters);
    if (!row) return;
    this.state.spoolAdd(cfg.id, [row]);
    // A store that stays down for weeks must not fill the disk: keep the newest rows, drop the oldest.
    if (++rt.sinceTrim >= 1000) {
      rt.sinceTrim = 0;
      const max = cfg.maxSpoolRows ?? DEFAULT_SPOOL_MAX_ROWS;
      if (this.state.spoolCount(cfg.id) > max) {
        const dropped = this.state.spoolTrim(cfg.id, max);
        if (!rt.trimWarnedAt || Date.now() - rt.trimWarnedAt > 3600_000) {
          rt.trimWarnedAt = Date.now();
          this.event(cfg.id, 'warn', `${cfg.name}: spool is at its cap of ${max} rows; the oldest ${dropped} row(s) were dropped and will not reach the store`);
        }
      }
    }
  }

  /** Writes spooled rows to the store in batches; on failure they stay spooled for the next round. */
  private async flush(cfg: WitsFeedConfig, rt: FeedRuntime): Promise<void> {
    if (rt.flushing) return;
    rt.flushing = true;
    try {
      const client = this.connections.client(cfg.target.connectionId);
      if (!client) throw new Error(`connection ${cfg.target.connectionId} no longer exists`);
      if (!this.connections.get(cfg.target.connectionId)?.url) throw new Error('the target connection has no WITSML (SOAP) URL; a WITS0 feed writes over SOAP');
      for (let round = 0; round < 50; round++) {
        if (!client.version) await client.connect();
        const version = client.version as WitsmlVersion;
        if (!rt.logReady) {
          await this.ensureLog(cfg, client, version);
          rt.logReady = true;
        }
        const batch = this.state.spoolPeek(cfg.id, this.batchSize(cfg, client.capabilities));
        if (!batch.length) break;
        // Index order on the store is by time; a feed's rows arrive in order, but two senders may interleave.
        const rows = [...batch].sort((a, b) => a.time.localeCompare(b.time));
        const ids = this.logIds(cfg);
        const block = { mnemonics: ['TIME', ...cfg.mapping.channels.map((c) => c.mnemonic)], units: ['unitless', ...cfg.mapping.channels.map((c) => c.unit)], rows: rows.map((r) => [r.time, ...r.values]) };
        const res = await client.updateInStore('log', logDataXml(version, ids, [block], 'date time'), undefined, { throwOnError: false });
        if (res.result < 1) throw new Error(`UpdateInStore returned ${res.result}${res.suppMsgOut ? `: ${res.suppMsgOut}` : ''}`);
        this.state.spoolDrop(cfg.id, batch.at(-1)!.id);
        rt.status.rowsWritten += batch.length;
        rt.status.lastWriteAt = new Date().toISOString();
        rt.status.lastError = undefined;
        if (batch.length < this.batchSize(cfg, client.capabilities)) break;
      }
    } catch (e) {
      const msg = (e as Error).message;
      if (rt.status.lastError !== msg) this.event(cfg.id, 'warn', `${cfg.name}: store write failed, rows kept in the spool (${msg})`);
      rt.status.lastError = msg;
      rt.logReady = false;
    } finally {
      rt.status.rowsSpooled = this.state.spoolCount(cfg.id);
      rt.flushing = false;
    }
  }

  private batchSize(cfg: WitsFeedConfig, caps: ServerCapabilities | undefined): number {
    let n = cfg.maxBatch ?? 1000;
    const d = caps?.functions.find((f) => f.name === 'WMLS_UpdateInStore')?.dataObjects.find((o) => o.name === 'log');
    if (d?.maxDataNodes) n = Math.min(n, d.maxDataNodes);
    if (d?.maxDataPoints) n = Math.min(n, Math.max(1, Math.floor(d.maxDataPoints / (cfg.mapping.channels.length + 1))));
    return Math.max(1, n);
  }

  private logIds(cfg: WitsFeedConfig) {
    const t = cfg.target;
    return { uidWell: t.uidWell, uidWellbore: t.uidWellbore, uid: t.uidLog, nameWell: t.wellName ?? t.uidWell, nameWellbore: t.wellboreName ?? t.uidWellbore, name: t.logName ?? `${cfg.name} (WITS0)` };
  }

  /** Creates the well, wellbore and time log on the target when they do not exist. */
  private async ensureLog(cfg: WitsFeedConfig, client: WitsmlClient, version: WitsmlVersion): Promise<void> {
    const t = cfg.target;
    const ids = this.logIds(cfg);
    if ((await client.listObjects('log', { uidWell: t.uidWell, uidWellbore: t.uidWellbore, uid: t.uidLog })).length) return;
    const write = async (type: string, xml: string, uid: string) => {
      const r = await client.addToStore(type, xml, undefined, { throwOnError: false });
      if (r.result < 1) throw new Error(`creating ${type} ${uid} returned ${r.result}${r.suppMsgOut ? `: ${r.suppMsgOut}` : ''}`);
      const p = this.connections.get(t.connectionId);
      this.state.audit({ origin: 'wits', action: 'add', store: p?.name, storeUrl: p?.url, objectType: type, uidWell: t.uidWell, uidWellbore: type === 'well' ? undefined : t.uidWellbore, uid: type === 'log' ? t.uidLog : undefined, result: r.result, ok: true, message: `created for WITS0 feed "${cfg.name}"`, document: xml });
      this.event(cfg.id, 'info', `${cfg.name}: created ${type} ${uid} on the target`);
    };
    if (!(await client.listObjects('well', { uidWell: t.uidWell })).length) await write('well', newObjectTemplate(version, 'well', { uid: t.uidWell, name: ids.nameWell }), t.uidWell);
    if (!(await client.listObjects('wellbore', { uidWell: t.uidWell, uidWellbore: t.uidWellbore })).length)
      await write('wellbore', newObjectTemplate(version, 'wellbore', { uidWell: t.uidWell, nameWell: ids.nameWell, uid: t.uidWellbore, name: ids.nameWellbore }), t.uidWellbore);
    const source: Log = {
      uid: t.uidLog,
      uidWell: t.uidWell,
      uidWellbore: t.uidWellbore,
      name: ids.name,
      indexType: 'date time',
      indexCurve: 'TIME',
      curves: [{ mnemonic: 'TIME', unit: 'unitless', typeLogData: 'date time', curveDescription: 'Time index (WITS0 feed)' }, ...cfg.mapping.channels.map((c) => ({ mnemonic: c.mnemonic, unit: c.unit, typeLogData: 'double', curveDescription: `${c.description} (WITS ${c.code})` }))],
      data: [],
      raw: undefined,
    };
    await write('log', targetLogHeaderXml(version, source, planChannels(source, { sourceUid: t.uidLog }), ids), t.uidLog);
  }

  private feedStatus(id: string): WitsStatus {
    const rt = this.feeds.get(id);
    if (rt) return { ...rt.status, peers: rt.link.peers(), rowsSpooled: this.state.spoolCount(id) };
    return { ...this.idle(id), rowsSpooled: this.state.spoolCount(id) };
  }

  // --------------------------------------------------------------- outputs

  async startOutput(id: string): Promise<WitsStatus> {
    const cfg = this.outputConfig(id);
    if (!cfg) throw notFound(id);
    if (this.outputs.has(id)) return this.outputs.get(id)!.status;
    const say = (m: string) => this.event(id, 'info', `${cfg.name}: ${m}`);
    const link = await openLink(cfg.transport, say);
    const rt: OutputRuntime = { link, polling: false, status: { ...this.idle(id), running: true }, timer: setInterval(() => void this.poll(cfg, rt), cfg.pollMs ?? 2000) };
    this.outputs.set(id, rt);
    say(`sending ${cfg.source.uidWell}/${cfg.source.uidWellbore}/${cfg.source.uidLog} as WITS0 on ${describeTransport(cfg.transport)}`);
    void this.poll(cfg, rt);
    return rt.status;
  }

  async stopOutput(id: string): Promise<WitsStatus> {
    const rt = this.outputs.get(id);
    if (rt) {
      clearInterval(rt.timer);
      await rt.link.close();
      this.outputs.delete(id);
    }
    return this.idle(id);
  }

  /** Sends rows newer than the cursor. The first poll starts at the log's current end: no replay. */
  private async poll(cfg: WitsOutputConfig, rt: OutputRuntime): Promise<void> {
    if (rt.polling) return;
    rt.polling = true;
    try {
      rt.status.peers = rt.link.peers();
      const client = this.connections.client(cfg.source.connectionId);
      if (!client) throw new Error(`connection ${cfg.source.connectionId} no longer exists`);
      if (!this.connections.get(cfg.source.connectionId)?.url) throw new Error('the source connection has no WITSML (SOAP) URL; a WITS0 output reads over SOAP');
      const ids = { uidWell: cfg.source.uidWell, uidWellbore: cfg.source.uidWellbore, uid: cfg.source.uidLog };
      if (rt.cursor === undefined) {
        const [lim] = await client.getLogLimits({ ...ids, includeCurveInfo: false });
        if (!lim) throw new Error(`log ${ids.uid} not found`);
        rt.cursor = lim.endDateTimeIndex ?? '';
        return;
      }
      const res = await client.getLogData({ ...ids, indexType: 'date time', startDateTimeIndex: rt.cursor || undefined, mnemonics: cfg.channels.map((c) => c.mnemonic) });
      for (const block of res.log?.data ?? []) {
        for (const row of block.rows) {
          const time = row[0];
          if (rt.cursor && time <= rt.cursor) continue;
          const text = rowToWits0(block.mnemonics, row, cfg.channels, { dateTime: cfg.dateTime === false ? undefined : time });
          if (text) {
            rt.link.send(text);
            rt.status.records++;
            rt.status.lastRecordAt = new Date().toISOString();
          }
          rt.cursor = time;
        }
      }
      rt.status.lastError = undefined;
    } catch (e) {
      const msg = (e as Error).message;
      if (rt.status.lastError !== msg) this.event(cfg.id, 'warn', `${cfg.name}: ${msg}`);
      rt.status.lastError = msg;
    } finally {
      rt.polling = false;
    }
  }

  // ------------------------------------------------------------------ misc

  private feedConfig(id: string): WitsFeedConfig | undefined {
    return this.state.records<WitsFeedConfig>('witsFeed').find((c) => c.id === id);
  }

  private outputConfig(id: string): WitsOutputConfig | undefined {
    return this.state.records<WitsOutputConfig>('witsOutput').find((c) => c.id === id);
  }

  private idle(id: string): WitsStatus {
    return { id, running: false, peers: 0, records: 0, badLines: 0, rowsSpooled: 0, rowsWritten: 0 };
  }

  private check(t: WitsTransport | undefined): void {
    if (!t) throw badRequest('transport is required');
    if (t.kind === 'serial' ? !t.path : !(Number(t.port) > 0 && Number(t.port) < 65536)) throw badRequest(`transport ${t.kind}: ${t.kind === 'serial' ? 'path' : 'port'} is required`);
    if (t.kind === 'tcp-client' && !t.host) throw badRequest('transport tcp-client: host is required');
  }

  private event(id: string, level: 'info' | 'warn' | 'error', message: string): void {
    this.log(level, `[wits] ${message}`);
    try {
      this.state.event({ at: new Date().toISOString(), jobId: `wits:${id}`, level, message });
    } catch {
      // the event store is best-effort; the log line above already went out
    }
  }

  private audit(action: string, name: string, who: Requester | undefined, ids?: { uidWell?: string; uidWellbore?: string }, extra?: string): void {
    this.state.audit({ actor: who?.actor, origin: who?.origin ?? 'api', action, ok: true, uidWell: ids?.uidWell, uidWellbore: ids?.uidWellbore, message: [`WITS0 "${name}"`, extra].filter(Boolean).join('; ') });
  }
}

function badRequest(message: string): Error & { statusCode: number } {
  return Object.assign(new Error(message), { statusCode: 400 });
}

function notFound(id: string): Error & { statusCode: number } {
  return Object.assign(new Error(`No WITS0 feed or output ${id}`), { statusCode: 404 });
}
