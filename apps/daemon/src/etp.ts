import { isWitsml2, parseDocument, parseLogs, parseMudLogs, parseTrajectories, parseWellbores, parseWells, parseWitsml2, type AnyWitsml2 } from '@openwitsml/core';
import { nodeDispatcher } from '@openwitsml/core/node';
import { gunzipSync } from 'node:zlib';
import {
  Etp12Client,
  EtpClient,
  etp12TimeToIso,
  etpDepth,
  etpTimeToIso,
  fetchServerCapabilities,
  isoToEtp12Time,
  oauth2ClientCredentials,
  witsml1xLogUri,
  type EtpAuth,
  type OAuth2TokenSource,
  type ChannelMetadata,
  type ChannelMetadata12,
  type DataItem,
  type DataItem12,
  type DataObject12,
  type Resource as Resource11,
  type OpenedChannel,
  type Resource12,
  type ServerCapabilities12,
} from '@openwitsml/etp';
import type { EtpOpenLog, EtpRowWriter } from '@openwitsml/sync-engine';
import type { ConnectionProfile, ConnectionStore } from './connections.js';

/**
 * ETP sessions shared by everyone watching a connection: one session per connection, opened on first
 * use, and one channel subscription per log however many screens follow it. Rows are rebuilt from
 * channel data items by index (every channel of a row shares its time or depth).
 *
 * A connection speaks ETP 1.2 (the current version; `etp12.energistics.org`) or ETP 1.1 (the
 * legacy one paired with WITSML 1.4.1.1 stores; `energistics-tp`). The profile can pin a version;
 * otherwise the hub asks the server's `.well-known/etp-server-capabilities` document, tries 1.2 when
 * it is advertised and falls back to 1.1 when the 1.2 handshake fails (some stores advertise 1.2 but
 * speak a pre-release dialect of it). The choice is remembered for the connection.
 *
 * When a session drops (store restart, link blip) and something still follows a log on it, the hub
 * reconnects with growing delays and re-subscribes every log, so a sync job woken by push or a screen
 * in Follow mode carries on without anyone noticing beyond the gap.
 */

export type EtpVersion = '1.1' | '1.2';

export interface LiveRow {
  index: string;
  values: Record<string, unknown>;
}

export interface LiveLog {
  indexMnemonic: string;
  indexType: 'Time' | 'Depth';
  indexUom: string;
  channels: Array<{ mnemonic: string; uom: string }>;
}

/** A log to follow: a WITSML 1.x log by uids, or any 1.2 URI (a 2.x ChannelSet, a Channel) directly. */
export interface LogRef {
  uidWell?: string;
  uidWellbore?: string;
  uid?: string;
  witsmlVersion?: '1.3.1.1' | '1.4.1.1';
  uri?: string;
}

export interface SessionInfo {
  version: EtpVersion;
  url: string;
  sessionId?: string;
  applicationName: string;
  applicationVersion?: string;
  protocols: Array<{ protocol: number; name?: string; role: string; version: string }>;
  compression?: string;
}

type Listener = (rows: LiveRow[]) => void;

/** A channel of a followed log, as the hub needs it: the store's id, its mnemonic and how to read its index. */
interface LiveChannel {
  id: number;
  mnemonic: string;
  uom: string;
  indexType: 'Time' | 'Depth';
  /** ETP 1.1 depth indexes are longs scaled by 10^scale. */
  scale: number;
}

interface LiveItem {
  channelId: number;
  /** Raw index: microseconds since 1970 (time) or the store's depth value (scaled long in 1.1, double in 1.2). */
  index: number;
  value: unknown;
}

/** What the hub needs from a session, whichever ETP version carries it. */
interface LiveSession {
  readonly info: SessionInfo;
  readonly isClosed: boolean;
  onClose(fn: (code: number, reason: string) => void): void;
  onData(fn: (items: LiveItem[]) => void): void;
  close(): Promise<void>;
  /** The channels of a log, with its index layout. */
  describe(ref: LogRef): Promise<{ meta: LiveLog; channels: LiveChannel[] }>;
  /** Start streaming new values of these channels. */
  start(channels: LiveChannel[]): Promise<void>;
  stop(channelIds: number[]): void;
  /** Discovery around a URI (ETP 1.2 only). */
  resources(uri: string, opts: { scope?: 'self' | 'sources' | 'targets' | 'sourcesOrSelf' | 'targetsOrSelf'; depth?: number; countObjects?: boolean }): Promise<Resource12[]>;
  /** Data objects by URI (ETP 1.2 only): the documents as text, missing ones reported beside them. */
  objects(uris: string[]): Promise<{ objects: Map<string, DataObject12>; errors: Record<string, { code: number; message: string }> }>;
  /** ChannelDataLoad (ETP 1.2 only): open channels for writing, push values, read their metadata, close them. */
  openForLoad(uris: string[]): Promise<OpenedChannel[]>;
  loadData(items: DataItem12[]): Promise<void>;
  channelMetadata(uris: string[]): Promise<ChannelMetadata12[]>;
  closeChannels(ids: number[]): Promise<void>;
}

/** A data object fetched over ETP, parsed when it is WITSML 1.x or 2.x XML. */
export interface EtpObject {
  uri: string;
  name: string;
  dataObjectType?: string;
  format: string;
  bytes: number;
  /** Which schema the document follows, from its namespace and version attribute. */
  family: 'witsml13' | 'witsml14' | 'witsml20' | 'witsml21' | 'unknown';
  /** The typed object: a WITSML 2.x object (`parseWitsml2`) or a 1.x well/wellbore/log/trajectory/mudLog; null when the text is not WITSML. `raw` trees are dropped. */
  parsed: AnyWitsml2 | Record<string, unknown> | null;
  /** The document text, when asked for. */
  xml?: string;
}

const PARSERS_1X: Record<string, (xml: string) => unknown[]> = { well: parseWells, wellbore: parseWellbores, log: parseLogs, trajectory: parseTrajectories, mudLog: parseMudLogs };

/** Reads a fetched data object into `EtpObject`: WITSML 2.x by namespace, else WITSML 1.x by its plural root. */
export function parseEtpObject(o: DataObject12, includeXml = false): EtpObject {
  let parsed: EtpObject['parsed'] = null;
  let family: EtpObject['family'] = 'unknown';
  if (!o.format || o.format === 'xml') {
    try {
      if (isWitsml2(o.data)) {
        const p = parseWitsml2(o.data);
        family = p.family;
        parsed = p;
      } else {
        const doc = parseDocument(o.data);
        if (doc.type) {
          family = doc.version === '1.3.1.1' ? 'witsml13' : 'witsml14';
          const by = PARSERS_1X[doc.type];
          parsed = by ? ((by(o.data)[0] as Record<string, unknown> | undefined) ?? null) : (doc.items[0] ?? null);
        }
      }
    } catch {
      parsed = null;
    }
  }
  if (parsed && 'raw' in parsed) {
    const { raw: _raw, ...rest } = parsed as Record<string, unknown>;
    parsed = rest as EtpObject['parsed'];
  }
  return { uri: o.uri, name: o.name, dataObjectType: o.dataObjectType, format: o.format, bytes: o.data.length, family, parsed, ...(includeXml ? { xml: o.data } : {}) };
}

interface Subscription {
  ref: LogRef;
  meta: LiveLog;
  channels: LiveChannel[];
  byId: Map<number, LiveChannel>;
  listeners: Set<Listener>;
}

const RECONNECT_FIRST_MS = 5_000;
const RECONNECT_MAX_MS = 120_000;

/** ETP 1.1 URI of a WITSML 1.x log. */
export function etpUri(uidWell: string, uidWellbore: string, uid: string, version: '1.3.1.1' | '1.4.1.1' = '1.4.1.1'): string {
  return `eml://witsml${version === '1.3.1.1' ? '13' : '14'}/well(${uidWell})/wellbore(${uidWellbore})/log(${uid})`;
}

/** ETP 1.2 URI of a WITSML 1.x log. */
export const etp12Uri = witsml1xLogUri;

function logUri(ref: LogRef, version: EtpVersion): string {
  if (ref.uri) return ref.uri;
  if (!ref.uidWell || !ref.uidWellbore || !ref.uid) throw Object.assign(new Error('A log needs uidWell, uidWellbore and uid, or a URI'), { statusCode: 400 });
  return version === '1.2' ? etp12Uri(ref.uidWell, ref.uidWellbore, ref.uid, ref.witsmlVersion) : etpUri(ref.uidWell, ref.uidWellbore, ref.uid, ref.witsmlVersion);
}

// ----------------------------------------------------------------- v1.1

/**
 * An ETP 1.1 resource as the 1.2 tree shows it. The object type comes from the content type
 * ("application/x-witsml+xml;version=1.4.1.1;type=well" becomes "witsml14.well"), else from the last
 * segment of the URI; `hasChildren` (-1 = not counted) stands in for the count of targets.
 */
export function resource11(r: Resource11): Resource12 {
  const type = /type=([A-Za-z0-9_]+)/.exec(r.contentType ?? '')?.[1] ?? /\/([A-Za-z0-9_]+)(?:\([^)]*\))?$/.exec(r.uri)?.[1];
  const version = /version=(\d+)\.(\d+)/.exec(r.contentType ?? '');
  const family = /^eml:\/\/([a-z]+\d+)/i.exec(r.uri)?.[1] ?? (version ? `witsml${version[1]}${version[2]}` : undefined);
  return {
    uri: r.uri,
    name: r.name || r.uri,
    // A protocol root (eml://witsml14) is a folder, not an object of a type.
    dataObjectType: type && type !== family ? (family ? `${family}.${type}` : type) : undefined,
    alternateUris: [],
    sourceCount: null,
    targetCount: r.hasChildren < 0 ? null : r.hasChildren,
    lastChanged: r.lastChanged,
    storeLastWrite: r.lastChanged,
    storeCreated: 0,
    activeStatus: 'Inactive',
    customData: r.customData ?? {},
  };
}

class V11Session implements LiveSession {
  readonly info: SessionInfo;

  constructor(
    private readonly c: EtpClient,
    url: string,
  ) {
    const s = c.session!;
    this.info = { version: '1.1', url, sessionId: s.sessionId, applicationName: s.applicationName, protocols: s.protocols };
  }

  get isClosed(): boolean {
    return this.c.isClosed;
  }

  onClose(fn: (code: number, reason: string) => void): void {
    this.c.onClose(fn);
  }

  onData(fn: (items: LiveItem[]) => void): void {
    this.c.onData((items: DataItem[]) => fn(items.map((it) => ({ channelId: it.channelId, index: it.indexes[0], value: it.value }))));
  }

  close(): Promise<void> {
    return this.c.close();
  }

  async describe(ref: LogRef): Promise<{ meta: LiveLog; channels: LiveChannel[] }> {
    const uri = logUri(ref, '1.1');
    const channels = await this.c.describe([uri]);
    if (!channels.length) throw Object.assign(new Error(`ETP: no channels for ${uri}`), { statusCode: 404 });
    const ix = channels[0].indexes[0];
    const indexType = ix?.indexType ?? 'Time';
    return {
      meta: { indexMnemonic: ix?.mnemonic ?? (indexType === 'Depth' ? 'DEPTH' : 'TIME'), indexType, indexUom: ix?.uom ?? '', channels: channels.map((ch) => ({ mnemonic: ch.channelName, uom: ch.uom })) },
      channels: channels.map((ch: ChannelMetadata) => ({ id: ch.channelId, mnemonic: ch.channelName, uom: ch.uom, indexType: ch.indexes[0]?.indexType ?? indexType, scale: ch.indexes[0]?.scale ?? 0 })),
    };
  }

  async start(channels: LiveChannel[]): Promise<void> {
    this.c.start(100, 10_000);
    if (channels.length) this.c.stream(channels.map((ch) => ch.id), 'latest');
  }

  stop(channelIds: number[]): void {
    this.c.stopStreaming(channelIds);
  }

  private supports(protocol: number): boolean {
    return this.info.protocols.some((p) => p.protocol === protocol);
  }

  /** The 1.1 Discovery tree (protocol 3): the children of a URI, in the shape the 1.2 tree uses. */
  async resources(uri: string): Promise<Resource12[]> {
    if (!this.supports(3)) throw Object.assign(new Error('This ETP 1.1 store did not grant the Discovery protocol, so it has no object tree to walk; browse it over its WITSML (SOAP) address'), { statusCode: 501 });
    // The 1.1 root is "eml://"; the 1.2 one the screen asks for is "eml:///".
    const list = await this.c.getResources(uri === 'eml:///' ? 'eml://' : uri);
    return list.map(resource11);
  }

  /** Objects over the 1.1 Store protocol (protocol 4), one request each. */
  async objects(uris: string[]): Promise<{ objects: Map<string, DataObject12>; errors: Record<string, { code: number; message: string }> }> {
    const objects = new Map<string, DataObject12>();
    const errors: Record<string, { code: number; message: string }> = {};
    // A store that lists its objects but did not grant the Store protocol: not a failure of the
    // request, each object is simply not to be had this way. The tree and Follow live still work.
    if (!this.supports(4)) {
      for (const uri of uris) errors[uri] = { code: 0, message: 'This store lists its objects over ETP 1.1 but does not serve their documents (it did not grant the Store protocol). A log can still be followed live from here; for headers and stored data use the store\'s WITSML address.' };
      return { objects, errors };
    }
    for (const uri of uris) {
      try {
        const o = await this.c.getObject(uri);
        const bytes = o.contentEncoding?.toLowerCase() === 'gzip' ? gunzipSync(o.data) : o.data;
        const resource = resource11(o.resource);
        objects.set(uri, { uri: resource.uri || uri, name: resource.name, dataObjectType: resource.dataObjectType, format: 'xml', data: new TextDecoder().decode(bytes), resource });
      } catch (e) {
        errors[uri] = { code: (e as { code?: number }).code ?? 0, message: (e as Error).message };
      }
    }
    return { objects, errors };
  }

  private noLoad<T>(): Promise<T> {
    return Promise.reject(Object.assign(new Error('Writing channels needs ETP 1.2 ChannelDataLoad; this connection speaks ETP 1.1'), { statusCode: 501 }));
  }

  openForLoad(): Promise<OpenedChannel[]> {
    return this.noLoad();
  }

  loadData(): Promise<void> {
    return this.noLoad();
  }

  channelMetadata(): Promise<ChannelMetadata12[]> {
    return this.noLoad();
  }

  closeChannels(): Promise<void> {
    return this.noLoad();
  }
}

// ----------------------------------------------------------------- v1.2

const CHANNEL_TYPE = /\.(Channel|logCurveInfo)$/;

class V12Session implements LiveSession {
  readonly info: SessionInfo;

  constructor(
    private readonly c: Etp12Client,
    url: string,
  ) {
    const s = c.session!;
    this.info = { version: '1.2', url, sessionId: s.sessionId, applicationName: s.applicationName, applicationVersion: s.applicationVersion, protocols: s.protocols.map((p) => ({ protocol: p.protocol, name: p.name, role: p.role, version: p.version })), compression: s.compression };
  }

  get isClosed(): boolean {
    return this.c.isClosed;
  }

  onClose(fn: (code: number, reason: string) => void): void {
    this.c.onClose(fn);
  }

  onData(fn: (items: LiveItem[]) => void): void {
    this.c.onData((items: DataItem12[]) => fn(items));
  }

  close(): Promise<void> {
    return this.c.close();
  }

  async describe(ref: LogRef): Promise<{ meta: LiveLog; channels: LiveChannel[] }> {
    const uri = logUri(ref, '1.2');
    // A log's channels are its Discovery targets; a store that lists none may still answer
    // GetChannelMetadata for the log itself (or the URI may already be a channel).
    let uris = [uri];
    try {
      const targets = await this.c.getResources(uri, { scope: 'targets' });
      const chans = targets.filter((r) => CHANNEL_TYPE.test(r.dataObjectType ?? '')).map((r) => r.uri);
      if (chans.length) uris = chans;
    } catch {
      // Discovery not granted or not applicable: fall through
    }
    const metadata = await this.c.getChannelMetadata(uris);
    if (!metadata.length) throw Object.assign(new Error(`ETP: no channels for ${uri}`), { statusCode: 404 });
    const ix = metadata[0].indexes[0];
    const kindOf = (m: ChannelMetadata12): 'Time' | 'Depth' => (m.indexes[0]?.kind === 'DateTime' || m.indexes[0]?.kind === 'ElapsedTime' ? 'Time' : 'Depth');
    const indexType = kindOf(metadata[0]);
    return {
      meta: { indexMnemonic: ix?.name || (indexType === 'Depth' ? 'DEPTH' : 'TIME'), indexType, indexUom: ix?.uom ?? '', channels: metadata.map((m) => ({ mnemonic: m.name, uom: m.uom })) },
      channels: metadata.map((m) => ({ id: m.id, mnemonic: m.name, uom: m.uom, indexType: kindOf(m), scale: 0 })),
    };
  }

  async start(channels: LiveChannel[]): Promise<void> {
    if (!channels.length) return;
    await this.c.subscribe(channels.map((ch) => ({ channelId: ch.id, startIndex: null, dataChanges: false })));
  }

  stop(channelIds: number[]): void {
    void this.c.unsubscribe(channelIds);
  }

  resources(uri: string, opts: { scope?: 'self' | 'sources' | 'targets' | 'sourcesOrSelf' | 'targetsOrSelf'; depth?: number; countObjects?: boolean }): Promise<Resource12[]> {
    return this.c.getResources(uri, opts);
  }

  objects(uris: string[]): Promise<{ objects: Map<string, DataObject12>; errors: Record<string, { code: number; message: string }> }> {
    return this.c.getDataObjects(uris);
  }

  openForLoad(uris: string[]): Promise<OpenedChannel[]> {
    return this.c.openChannels(uris.map((uri, i) => ({ requestId: i, uri })));
  }

  loadData(items: DataItem12[]): Promise<void> {
    return this.c.sendChannelData(items);
  }

  channelMetadata(uris: string[]): Promise<ChannelMetadata12[]> {
    return this.c.getChannelMetadata(uris);
  }

  closeChannels(ids: number[]): Promise<void> {
    return this.c.closeChannels(ids);
  }
}

/** ChannelData frames carry this many items at most: well inside any store's payload limit. */
const LOAD_ITEMS_PER_FRAME = 5000;

/** A 1.x log data value for a channel: numbers for numeric channels (longs rounded), text otherwise. */
function loadValue(ch: OpenedChannel, v: string): unknown {
  const kind = ch.metadata.dataKind.toLowerCase();
  if (kind.includes('string')) return v;
  const n = Number(v);
  if (!Number.isFinite(n)) return v;
  if (kind.includes('long') || kind.includes('int')) return { $branch: 'long', value: Math.round(n) };
  if (kind.includes('bool')) return n !== 0;
  return n;
}

// ------------------------------------------------------------------ hub

export class EtpHub {
  private readonly sessions = new Map<string, Promise<LiveSession>>();
  private readonly subs = new Map<string, Subscription>();
  /** Subscriptions being opened, so two callers asking for the same log at once share one. */
  private readonly opening = new Map<string, Promise<Subscription>>();
  private readonly reconnects = new Map<string, { attempt: number; timer?: NodeJS.Timeout }>();
  /** Version that worked for a connection, keyed by connection id + its updatedAt (a changed profile is re-probed). */
  private readonly decided = new Map<string, EtpVersion>();
  /** The profile edition (id + updatedAt) each open session was built from; an edited connection gets a new session. */
  private readonly editions = new Map<string, string>();
  /** OAuth 2.0 token sources, one per connection profile version, so a token serves every session and probe until it expires. */
  private readonly tokens = new Map<string, OAuth2TokenSource>();
  private stopping = false;

  constructor(
    private readonly connections: ConnectionStore,
    private readonly log: (level: 'info' | 'warn', msg: string) => void,
  ) {}

  /** The ETP endpoint of a connection, or undefined when it has none. */
  urlOf(connectionId: string): string | undefined {
    return this.connections.get(connectionId)?.etpUrl || undefined;
  }

  /** The server's `.well-known` capabilities (ETP versions and, for 1.2, what it supports), or undefined when it has no such document. */
  async capabilities(connectionId: string): Promise<ServerCapabilities12 | undefined> {
    const p = this.profile(connectionId);
    return fetchServerCapabilities(p.etpUrl!, { auth: this.authOf(p), dispatcher: nodeDispatcher({ insecureTls: p.insecureTls }), timeoutMs: 8000 }).catch(() => undefined);
  }

  /**
   * How the handshake signs in, from the profile: the store's Basic credentials (default), a fixed
   * Bearer token, or an OAuth 2.0 client-credentials token the hub fetches and renews itself.
   */
  private authOf(p: ConnectionProfile): EtpAuth | undefined {
    if (p.etpAuth === 'bearer') return p.etpSecret ? { type: 'bearer', token: p.etpSecret } : undefined;
    if (p.etpAuth === 'oauth2') {
      if (!p.etpTokenUrl || !p.etpClientId) throw Object.assign(new Error('OAuth 2.0 sign-in needs a token endpoint URL and a client id'), { statusCode: 400 });
      const key = `${p.id}|${p.updatedAt}`;
      let source = this.tokens.get(key);
      if (!source) {
        for (const k of this.tokens.keys()) if (k.startsWith(`${p.id}|`)) this.tokens.delete(k);
        source = oauth2ClientCredentials({ tokenUrl: p.etpTokenUrl, clientId: p.etpClientId, clientSecret: p.etpSecret, scope: p.etpScope || undefined, dispatcher: nodeDispatcher({ insecureTls: p.insecureTls }) });
        this.tokens.set(key, source);
      }
      return source.auth;
    }
    return p.username ? { type: 'basic', username: p.username, password: p.password } : undefined;
  }

  /** Opens (or reuses) the connection's session and reports it. */
  async session(connectionId: string): Promise<SessionInfo> {
    return (await this.live(connectionId)).info;
  }

  /**
   * A row writer for sync targets with `writeVia: 'etp'`: opens a 1.x log's curves as channels over
   * the connection's ETP 1.2 session (ChannelDataLoad) and streams values into them, one frame per
   * few thousand values. Undefined when the connection has no ETP URL, speaks ETP 1.1, or the store did
   * not grant ChannelDataLoad; the job then writes over SOAP and says so.
   */
  async rowWriter(connectionId: string): Promise<EtpRowWriter | undefined> {
    if (!this.connections.get(connectionId)?.etpUrl) return undefined;
    const first = await this.live(connectionId);
    if (first.info.version !== '1.2' || !first.info.protocols.some((p) => p.protocol === 22)) return undefined;
    const hub = this;
    return {
      async open(log, mnemonics, indexMnemonic, indexType): Promise<EtpOpenLog> {
        // The session of the moment: after a reconnect, a log is reopened on the new one.
        const session = await hub.live(connectionId);
        const base = witsml1xLogUri(log.uidWell, log.uidWellbore, log.uid, log.version);
        const family = log.version === '1.3.1.1' ? 'witsml13' : 'witsml14';
        const values = mnemonics.filter((m) => m !== indexMnemonic);
        const uris = values.map((m) => `${base}/${family}.logCurveInfo(${m})`);
        const opened = await session.openForLoad(uris);
        const byMnemonic = new Map<string, OpenedChannel>();
        for (const o of opened) {
          const m = values[o.requestId];
          if (m) byMnemonic.set(m, o);
        }
        const ids = () => [...byMnemonic.values()].map((o) => o.metadata.id);
        const missing = values.filter((m) => !byMnemonic.has(m));
        if (missing.length) {
          await session.closeChannels(ids()).catch(() => undefined);
          throw new Error(`the store did not open channel(s) ${missing.join(', ')} of ${base}`);
        }
        const kind = opened[0]?.metadata.indexes[0]?.kind;
        const isTime = kind ? kind === 'DateTime' || kind === 'ElapsedTime' : indexType === 'date time';
        const decreasing = opened[0]?.metadata.indexes[0]?.direction === 'Decreasing';
        const toIndex = (v: string) => (isTime ? isoToEtp12Time(v) : Number(v));
        const fromIndex = (v: number) => (isTime ? etp12TimeToIso(v) : String(v));
        return {
          url: session.info.url,
          async write(blocks) {
            const items: DataItem12[] = [];
            for (const b of blocks) {
              const ix = b.mnemonics.indexOf(indexMnemonic);
              if (ix < 0) throw new Error(`a block has no index column ${indexMnemonic}`);
              const cols = b.mnemonics.map((m, i) => (i === ix ? undefined : byMnemonic.get(m)));
              for (const r of b.rows) {
                const index = toIndex(r[ix]);
                if (!Number.isFinite(index)) continue;
                for (let i = 0; i < r.length; i++) {
                  const ch = cols[i];
                  const v = r[i];
                  if (!ch || v === undefined || v === '') continue;
                  items.push({ channelId: ch.metadata.id, index, indexes: [index], value: loadValue(ch, v) });
                }
              }
            }
            for (let i = 0; i < items.length; i += LOAD_ITEMS_PER_FRAME) await session.loadData(items.slice(i, i + LOAD_ITEMS_PER_FRAME));
            return items.length;
          },
          async endIndex() {
            const meta = await session.channelMetadata(uris);
            let end: number | undefined;
            for (const m of meta) {
              const e = m.indexes[0]?.end;
              if (e === null || e === undefined) continue;
              if (end === undefined || (decreasing ? e < end : e > end)) end = e;
            }
            return end === undefined ? undefined : fromIndex(end);
          },
          async close() {
            await session.closeChannels(ids()).catch(() => undefined);
          },
        };
      },
    };
  }

  /** Discovery over ETP 1.2: what sits around a URI (`eml:///` for the top level, a well for its wellbores, a wellbore for its logs and channel sets, a channel set for its channels). */
  async resources(connectionId: string, uri = 'eml:///', opts: { scope?: 'self' | 'sources' | 'targets' | 'sourcesOrSelf' | 'targetsOrSelf'; depth?: number; countObjects?: boolean } = {}): Promise<Resource12[]> {
    return (await this.live(connectionId)).resources(uri, opts);
  }

  /**
   * Data objects over ETP 1.2, parsed: WITSML 2.0/2.1 Well, Wellbore, Log, ChannelSet, Channel and
   * Trajectory documents become typed objects; WITSML 1.x documents a 1.2 store serves go through
   * the 1.x parsers. Objects the store does not have are listed in `errors` by URI.
   */
  async objects(connectionId: string, uris: string[], includeXml = false): Promise<{ objects: EtpObject[]; errors: Record<string, { code: number; message: string }> }> {
    const { objects, errors } = await (await this.live(connectionId)).objects(uris);
    return { objects: uris.filter((u) => objects.has(u)).map((u) => parseEtpObject(objects.get(u)!, includeXml)), errors };
  }

  private profile(connectionId: string): ConnectionProfile {
    const p = this.connections.get(connectionId);
    if (!p?.etpUrl) throw Object.assign(new Error('This connection has no ETP URL'), { statusCode: 400 });
    return p;
  }

  private async live(connectionId: string): Promise<LiveSession> {
    const p = this.profile(connectionId);
    const edition = `${p.id}|${p.updatedAt}`;
    const cached = this.sessions.get(connectionId);
    if (cached) {
      const c = await cached.catch(() => undefined);
      if (c && !c.isClosed && this.editions.get(connectionId) === edition) return c;
      this.sessions.delete(connectionId);
      if (c && !c.isClosed) {
        // The connection was edited (URL, version or sign-in): the open session no longer reflects it.
        // Closing it makes the usual reconnect path reopen with the new profile and re-subscribe.
        this.log('info', `ETP session to ${c.info.url} closed: the connection was edited`);
        void c.close().catch(() => undefined);
      }
    }
    this.editions.set(connectionId, edition);
    const s = (async () => {
      const c = await this.open(p);
      c.onData((items) => this.dispatch(connectionId, items));
      c.onClose((code, reason) => {
        if (this.sessions.get(connectionId) === s) this.sessions.delete(connectionId);
        if (this.stopping) return;
        const following = this.subscriptionsOf(connectionId).length;
        this.log('warn', `ETP ${c.info.version} session to ${p.etpUrl} closed (${code}${reason ? ` ${reason}` : ''}); ${following} log(s) followed`);
        if (following) this.scheduleReconnect(connectionId);
      });
      this.log('info', `ETP ${c.info.version} session open to ${p.etpUrl} (${c.info.applicationName}${c.info.compression ? `, ${c.info.compression}` : ''})`);
      return c;
    })();
    this.sessions.set(connectionId, s);
    s.catch(() => {
      if (this.sessions.get(connectionId) === s) this.sessions.delete(connectionId);
    });
    return s;
  }

  /** Opens a session in the profile's version, or finds the version when the profile leaves it open. */
  private async open(p: ConnectionProfile): Promise<LiveSession> {
    const url = p.etpUrl!;
    // Same proxy, CA file and insecureTls as the connection's SOAP calls.
    const dispatcher = nodeDispatcher({ insecureTls: p.insecureTls });
    const key = `${p.id}|${p.updatedAt}`;
    const pinned = p.etpVersion ?? this.decided.get(key);
    const auth = this.authOf(p);
    const open11 = async () => {
      const c = new EtpClient({ url, auth, dispatcher });
      await c.connect();
      return new V11Session(c, url);
    };
    const open12 = async () => {
      const c = new Etp12Client({ url, auth, dispatcher, applicationName: 'OpenWITSML' });
      await c.connect();
      return new V12Session(c, url);
    };
    if (pinned === '1.1') return open11();
    if (pinned === '1.2') return open12();

    const caps = await fetchServerCapabilities(url, { auth, dispatcher, timeoutMs: 8000 }).catch(() => undefined);
    const advertised = caps?.versions ?? [];
    const has12 = advertised.includes('etp12.energistics.org');
    const has11 = advertised.includes('energistics-tp');
    const order: EtpVersion[] = has12 && !has11 ? ['1.2'] : has11 && !has12 ? ['1.1'] : ['1.2', '1.1'];
    let lastError: Error | undefined;
    for (const v of order) {
      try {
        const s = await (v === '1.2' ? open12() : open11());
        this.decided.set(key, v);
        return s;
      } catch (e) {
        lastError = e as Error;
        if (order.length > 1 && v === '1.2') this.log('warn', `ETP 1.2 handshake with ${url} failed (${lastError.message}); trying ETP 1.1`);
      }
    }
    throw lastError ?? new Error(`ETP: cannot open ${url}`);
  }

  /** Follows a log's channels from now on; returns the log's layout and a function to stop. */
  async follow(connectionId: string, ref: LogRef, listener: Listener): Promise<{ meta: LiveLog; stop: () => void }> {
    const key = `${connectionId}|${refKey(ref)}`;
    let sub = this.subs.get(key);
    if (!sub) {
      let opening = this.opening.get(key);
      if (!opening) {
        // Registered only once the store accepted the subscription: a failed start leaves nothing behind.
        opening = (async () => {
          const c = await this.live(connectionId);
          const { meta, channels } = await c.describe(ref);
          const made: Subscription = { ref, meta, channels, byId: new Map(channels.map((ch) => [ch.id, ch])), listeners: new Set() };
          this.subs.set(key, made);
          try {
            await c.start(channels);
          } catch (e) {
            this.subs.delete(key);
            throw e;
          }
          return made;
        })().finally(() => this.opening.delete(key));
        this.opening.set(key, opening);
      }
      sub = await opening;
    }
    sub.listeners.add(listener);
    const s = sub;
    return {
      meta: s.meta,
      stop: () => {
        s.listeners.delete(listener);
        if (s.listeners.size) return;
        if (this.subs.get(key) !== s) return;
        this.subs.delete(key);
        void this.sessions
          .get(connectionId)
          ?.then((c) => c.stop(s.channels.map((ch) => ch.id)))
          .catch(() => undefined);
        if (!this.subscriptionsOf(connectionId).length) this.cancelReconnect(connectionId);
      },
    };
  }

  async shutdown(): Promise<void> {
    this.stopping = true;
    for (const id of [...this.reconnects.keys()]) this.cancelReconnect(id);
    await Promise.all([...this.sessions.values()].map((p) => p.then((c) => c.close()).catch(() => undefined)));
  }

  // ------------------------------------------------------------- reconnect

  private subscriptionsOf(connectionId: string): Array<[string, Subscription]> {
    return [...this.subs].filter(([key]) => key.startsWith(`${connectionId}|`));
  }

  private scheduleReconnect(connectionId: string): void {
    const r = this.reconnects.get(connectionId) ?? { attempt: 0 };
    if (r.timer) return;
    r.attempt++;
    const delay = Math.min(RECONNECT_MAX_MS, RECONNECT_FIRST_MS * 2 ** (r.attempt - 1));
    r.timer = setTimeout(() => {
      r.timer = undefined;
      void this.reconnect(connectionId);
    }, delay);
    r.timer.unref();
    this.reconnects.set(connectionId, r);
    this.log('warn', `ETP: reconnecting to ${this.urlOf(connectionId)} in ${Math.round(delay / 1000)} s (attempt ${r.attempt})`);
  }

  private cancelReconnect(connectionId: string): void {
    const r = this.reconnects.get(connectionId);
    if (r?.timer) clearTimeout(r.timer);
    this.reconnects.delete(connectionId);
  }

  /** Opens a new session and re-describes and re-streams every log still followed on the connection. */
  private async reconnect(connectionId: string): Promise<void> {
    if (this.stopping) return;
    const subs = this.subscriptionsOf(connectionId);
    if (!subs.length) return this.cancelReconnect(connectionId);
    try {
      const c = await this.live(connectionId);
      const all: LiveChannel[] = [];
      for (const [, sub] of subs) {
        const { channels } = await c.describe(sub.ref);
        sub.channels = channels;
        sub.byId = new Map(channels.map((ch) => [ch.id, ch]));
        all.push(...channels);
      }
      await c.start(all);
      this.reconnects.delete(connectionId);
      this.log('info', `ETP: back on ${this.urlOf(connectionId)}; ${subs.length} log(s) re-subscribed`);
    } catch (e) {
      this.log('warn', `ETP: reconnect to ${this.urlOf(connectionId)} failed: ${(e as Error).message}`);
      this.scheduleReconnect(connectionId);
    }
  }

  // --------------------------------------------------------------- dispatch

  private dispatch(connectionId: string, items: LiveItem[]): void {
    for (const [key, sub] of this.subs) {
      if (!key.startsWith(`${connectionId}|`)) continue;
      const rows = new Map<number, LiveRow>();
      for (const it of items) {
        const ch = sub.byId.get(it.channelId);
        if (!ch) continue;
        const raw = it.index;
        let row = rows.get(raw);
        if (!row) {
          row = { index: ch.indexType === 'Depth' ? String(ch.scale ? etpDepth(raw, ch.scale) : raw) : etpTimeToIso(raw), values: {} };
          rows.set(raw, row);
        }
        row.values[ch.mnemonic] = it.value;
      }
      if (rows.size) {
        const out = [...rows.entries()].sort((a, b) => a[0] - b[0]).map(([, r]) => r);
        for (const l of sub.listeners) l(out);
      }
    }
  }
}

function refKey(ref: LogRef): string {
  return ref.uri ?? `${ref.uidWell}/${ref.uidWellbore}/${ref.uid}`;
}
