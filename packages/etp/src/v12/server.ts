import type { IncomingMessage, ServerResponse } from 'node:http';
import { WsServer, type WsSocket } from '../ws-server.js';
import { ETP12_PROTOCOLS } from './schema.js';
import { FLAGS, decodeMessage12, encodeMessage12, etp12Now, newUuid, uuidToString, wrapDataValues, type Etp12Message } from './messages.js';
import { ETP12_SUBPROTOCOL } from './client.js';
import { dataObjectTypeOf, parseEtp12Uri } from './uri.js';

/**
 * An in-memory ETP 1.2 store: Core, Dataspace, SupportedTypes, Discovery, Store (with chunking),
 * ChannelSubscribe (with history and live push) and ChannelDataLoad. It is what the test suite runs
 * the client against, and what `tools/etp12-sim.mjs` turns into a replay simulator for rigs without
 * a 1.2 store to practise on. It speaks the final v1.2 schemas (Energistics, September 2021), gzip
 * when offered, multi-part responses, and per-item errors, so a client that works here works on a
 * conformant store.
 *
 * Objects form a tree through `parent` (well → wellbore → log/channel set → channel). Channels hold
 * their values sorted by index; `append` fans new values out to subscribed sessions.
 */

export interface SimObject {
  uri: string;
  name: string;
  /** "witsml20.Well" etc.; derived from the URI when omitted. */
  type?: string;
  /** Document text (XML) returned by GetDataObjects. */
  data?: string;
  parent?: string;
  active?: boolean;
}

export interface SimChannel {
  id: number;
  uri: string;
  name: string;
  uom: string;
  dataKind?: 'typeDouble' | 'typeString' | 'typeLong' | 'typeBoolean';
  indexKind?: 'DateTime' | 'MeasuredDepth' | 'ElapsedTime' | 'TrueVerticalDepth';
  indexUom?: string;
  /** The object the channel belongs to (a log or channel set URI). */
  parent?: string;
  /** Values sorted by index; raw index (microseconds or depth). */
  data?: Array<{ index: number; value: unknown }>;
}

export interface Etp12StoreOptions {
  applicationName?: string;
  applicationVersion?: string;
  /** Data object bodies above this size go out as Chunk messages (default 256 KiB). */
  maxChunkBytes?: number;
  /** Items per ChannelData / GetRangesResponse part (default 1000). */
  maxItemsPerPart?: number;
  /** Resources per GetResourcesResponse part (default 200). */
  maxResourcesPerPart?: number;
  /** Accept gzip when the client offers it (default true). */
  compression?: boolean;
  /** Require HTTP Basic credentials on the handshake. */
  credentials?: { username: string; password: string };
  /** Accept any of these as `Authorization: Bearer ...` on the handshake (an OAuth 2.0 resource server stand-in). */
  bearerTokens?: string[];
  /** Protocols granted (default: Discovery, Store, ChannelSubscribe, ChannelDataLoad, Dataspace, SupportedTypes). */
  protocols?: number[];
  /** Data object types the store advertises (default witsml20.*, witsml21.*, witsml14.*). */
  supportedDataObjects?: string[];
  log?: (msg: string) => void;
}

interface Session {
  ws: WsSocket;
  id: string;
  open: boolean;
  compress: boolean;
  nextId: number;
  /** channelId → subscription */
  subscriptions: Map<number, { dataChanges: boolean }>;
  openedForLoad: Set<number>;
}

const SUPPORTED = [ETP12_PROTOCOLS.Discovery, ETP12_PROTOCOLS.Store, ETP12_PROTOCOLS.ChannelSubscribe, ETP12_PROTOCOLS.ChannelDataLoad, ETP12_PROTOCOLS.Dataspace, ETP12_PROTOCOLS.SupportedTypes];
const CHANNEL_TYPES = new Set(['witsml20.Channel', 'witsml21.Channel', 'witsml14.logCurveInfo']);

export class Etp12Store {
  readonly server: WsServer;
  readonly objects = new Map<string, SimObject & { type: string; created: number; lastWrite: number }>();
  readonly channels = new Map<number, Required<Omit<SimChannel, 'parent'>> & { parent?: string }>();
  private readonly sessions = new Set<Session>();
  private nextChannelId = 1;
  readonly stats = { sessions: 0, messagesIn: 0, messagesOut: 0, pushed: 0 };
  readonly startedAt = etp12Now();

  constructor(private readonly opts: Etp12StoreOptions = {}) {
    this.server = new WsServer({
      subprotocols: [ETP12_SUBPROTOCOL],
      authorize: (req) => this.authorize(req),
      onRequest: (req, res) => this.onHttp(req, res),
    });
    this.server.onConnection((ws) => this.onConnection(ws));
  }

  /** Starts listening; resolves with the port. */
  listen(port = 0, host = '127.0.0.1'): Promise<number> {
    return this.server.listen(port, host);
  }

  async close(): Promise<void> {
    await this.server.close();
  }

  /** Open sessions right now. */
  get sessionCount(): number {
    return this.sessions.size;
  }

  /** Drops every socket without a closing handshake (to test clients' recovery). */
  dropAllConnections(): void {
    for (const s of this.sessions) s.ws.terminate();
  }

  // --------------------------------------------------------------- content

  addObject(o: SimObject): void {
    const now = etp12Now();
    const prev = this.objects.get(o.uri);
    this.objects.set(o.uri, { ...o, type: o.type ?? dataObjectTypeOf(o.uri) ?? 'unknown', created: prev?.created ?? now, lastWrite: now });
  }

  removeObject(uri: string): boolean {
    for (const c of [...this.channels.values()]) if (c.parent === uri) this.channels.delete(c.id);
    for (const o of [...this.objects.values()]) if (o.parent === uri) this.removeObject(o.uri);
    return this.objects.delete(uri);
  }

  addChannel(c: SimChannel): number {
    const id = c.id || this.nextChannelId++;
    if (id >= this.nextChannelId) this.nextChannelId = id + 1;
    this.channels.set(id, { ...c, id, dataKind: c.dataKind ?? 'typeDouble', indexKind: c.indexKind ?? 'DateTime', indexUom: c.indexUom ?? (c.indexKind && c.indexKind !== 'DateTime' && c.indexKind !== 'ElapsedTime' ? 'm' : 'us'), data: c.data ?? [] });
    return id;
  }

  /** Appends values (one per channel) and pushes them to subscribed sessions. Values must arrive in index order. */
  append(items: Array<{ channelId: number; index: number; value: unknown }>): void {
    const bySession = new Map<Session, unknown[]>();
    for (const it of items) {
      const ch = this.channels.get(it.channelId);
      if (!ch) continue;
      ch.data.push({ index: it.index, value: it.value });
      for (const s of this.sessions) {
        if (!s.open || !s.subscriptions.has(it.channelId)) continue;
        const list = bySession.get(s) ?? [];
        list.push(this.dataItem(ch, it.index, it.value));
        bySession.set(s, list);
      }
    }
    for (const [s, data] of bySession) {
      this.send(s, 'ChannelSubscribe.ChannelData', { data }, 0, 0);
      this.stats.pushed += data.length;
    }
  }

  // ------------------------------------------------------------ handshake

  private authorize(req: IncomingMessage): boolean {
    const want = this.opts.credentials;
    const tokens = this.opts.bearerTokens;
    if (!want && !tokens?.length) return true;
    const h = req.headers.authorization ?? '';
    if (tokens?.length && h.startsWith('Bearer ')) return tokens.includes(h.slice(7).trim());
    if (want && h.startsWith('Basic ')) {
      const [u, p] = Buffer.from(h.slice(6), 'base64').toString('utf8').split(':');
      return u === want.username && p === want.password;
    }
    return false;
  }

  private onHttp(req: IncomingMessage, res: ServerResponse): void {
    const url = new URL(req.url ?? '/', 'http://x');
    if (url.pathname !== '/.well-known/etp-server-capabilities') {
      res.statusCode = 404;
      res.end();
      return;
    }
    res.setHeader('content-type', 'application/json');
    if (url.searchParams.get('GetVersions') === 'true') {
      res.end(JSON.stringify([ETP12_SUBPROTOCOL]));
      return;
    }
    res.end(
      JSON.stringify({
        applicationName: this.opts.applicationName ?? 'OpenWITSML ETP 1.2 simulator',
        applicationVersion: this.opts.applicationVersion ?? '0.1.0',
        contactInformation: { organizationName: 'OpenWITSML', contactName: '', contactPhone: '', contactEmail: '' },
        supportedCompression: this.opts.compression === false ? [] : ['gzip'],
        supportedEncodings: ['binary'],
        supportedFormats: ['xml'],
        supportedDataObjects: this.dataObjectTypes().map((qualifiedType) => ({ qualifiedType, dataObjectCapabilities: {} })),
        supportedProtocols: (this.opts.protocols ?? SUPPORTED).map((protocol) => ({ protocol, protocolVersion: { major: 1, minor: 2, revision: 0, patch: 0 }, role: 'store', protocolCapabilities: {} })),
        endpointCapabilities: { MaxWebSocketMessagePayloadSize: { item: 64 * 1024 * 1024 } },
      }),
    );
  }

  private onConnection(ws: WsSocket): void {
    const s: Session = { ws, id: uuidToString(newUuid()), open: false, compress: false, nextId: 1, subscriptions: new Map(), openedForLoad: new Set() };
    this.sessions.add(s);
    this.stats.sessions++;
    ws.onMessage((data) => this.onMessage(s, data));
    ws.onClose(() => this.sessions.delete(s));
  }

  private send(s: Session, name: string, body: unknown, correlationId: number, flags: number): void {
    if (s.ws.isClosed) return;
    const messageId = s.nextId++;
    s.ws.send(encodeMessage12(name, body, { correlationId, messageId, messageFlags: flags }, { compress: s.compress && name !== 'Core.OpenSession' }));
    this.stats.messagesOut++;
  }

  /** Sends a list of parts under one correlation: MULTIPART on each, FINAL on the last (or a lone FINAL). */
  private sendParts(s: Session, correlationId: number, parts: Array<{ name: string; body: unknown }>): void {
    if (!parts.length) return;
    parts.forEach((p, i) => this.send(s, p.name, p.body, correlationId, (parts.length > 1 ? FLAGS.MULTIPART : 0) | (i === parts.length - 1 ? FLAGS.FINAL : 0)));
  }

  private exception(s: Session, correlationId: number, code: number, message: string, errors: Record<string, { code: number; message: string }> = {}, final = true): void {
    this.send(s, 'Core.ProtocolException', { error: message ? { code, message } : null, errors }, correlationId, final ? FLAGS.FINAL : FLAGS.MULTIPART);
  }

  private onMessage(s: Session, data: Uint8Array): void {
    this.stats.messagesIn++;
    let m: Etp12Message;
    try {
      m = decodeMessage12(data);
    } catch (e) {
      this.opts.log?.(`undecodable message: ${(e as Error).message}`);
      return this.exception(s, 0, 19, 'EINVALID_MESSAGE: the message could not be decoded');
    }
    const id = m.header.messageId;
    if (!s.open && m.name !== 'Core.RequestSession') return this.exception(s, id, 8, 'EINVALID_STATE: no session; send RequestSession first');
    try {
      switch (m.name) {
        case 'Core.RequestSession':
          return this.onRequestSession(s, m);
        case 'Core.CloseSession':
          s.open = false;
          return s.ws.close(1000, 'session closed');
        case 'Core.Ping':
          return this.send(s, 'Core.Pong', { currentDateTime: etp12Now() }, id, FLAGS.FINAL);
        case 'Core.Pong':
        case 'Core.Acknowledge':
          return;
        case 'Dataspace.GetDataspaces':
          return this.sendParts(s, id, [{ name: 'Dataspace.GetDataspacesResponse', body: { dataspaces: [{ uri: 'eml:///', path: '', storeLastWrite: this.lastWrite(), storeCreated: this.startedAt, customData: {} }] } }]);
        case 'SupportedTypes.GetSupportedTypes':
          return this.onSupportedTypes(s, m);
        case 'Discovery.GetResources':
          return this.onGetResources(s, m);
        case 'Store.GetDataObjects':
          return this.onGetDataObjects(s, m);
        case 'Store.PutDataObjects':
          return this.onPutDataObjects(s, m);
        case 'Store.DeleteDataObjects':
          return this.onDeleteDataObjects(s, m);
        case 'ChannelSubscribe.GetChannelMetadata':
          return this.onGetChannelMetadata(s, m);
        case 'ChannelSubscribe.SubscribeChannels':
          return this.onSubscribe(s, m);
        case 'ChannelSubscribe.UnsubscribeChannels': {
          const ids = Object.values(m.body.channelIds as Record<string, number>);
          for (const c of ids) s.subscriptions.delete(c);
          const map: Record<string, number> = {};
          ids.forEach((c, i) => (map[String(i)] = c));
          return this.send(s, 'ChannelSubscribe.SubscriptionsStopped', { reason: 'unsubscribed', channelIds: map }, id, FLAGS.FINAL);
        }
        case 'ChannelSubscribe.GetRanges':
          return this.onGetRanges(s, m);
        case 'ChannelSubscribe.CancelGetRanges':
          return;
        case 'ChannelDataLoad.OpenChannels':
          return this.onOpenChannels(s, m);
        case 'ChannelDataLoad.ChannelData':
          return this.onLoadData(s, m);
        case 'ChannelDataLoad.CloseChannels': {
          const ids = m.body.id as Record<string, number>;
          for (const c of Object.values(ids)) s.openedForLoad.delete(c);
          return this.send(s, 'ChannelDataLoad.ChannelsClosed', { reason: 'closed by customer', id: ids }, id, FLAGS.FINAL);
        }
        default:
          return this.exception(s, id, 3, `EINVALID_MESSAGETYPE: ${m.name} is not supported by this store`);
      }
    } catch (e) {
      this.opts.log?.(`${m.name} failed: ${(e as Error).message}`);
      this.exception(s, id, 5, `EINVALID_ARGUMENT: ${(e as Error).message}`);
    }
  }

  private onRequestSession(s: Session, m: Etp12Message): void {
    const b = m.body as { requestedProtocols: Array<{ protocol: number; role: string }>; supportedDataObjects?: Array<{ qualifiedType: string }>; supportedCompression: string[]; supportedFormats: string[] };
    const granted = (this.opts.protocols ?? SUPPORTED).filter((p) => b.requestedProtocols.some((r) => r.protocol === p));
    if (!granted.length) return this.exception(s, m.header.messageId, 2, 'ENOSUPPORTEDPROTOCOLS: none of the requested protocols is supported');
    s.compress = this.opts.compression !== false && (b.supportedCompression ?? []).includes('gzip');
    s.open = true;
    this.send(
      s,
      'Core.OpenSession',
      {
        applicationName: this.opts.applicationName ?? 'OpenWITSML ETP 1.2 simulator',
        applicationVersion: this.opts.applicationVersion ?? '0.1.0',
        serverInstanceId: newUuid(),
        supportedProtocols: granted.map((protocol) => ({ protocol, protocolVersion: { major: 1, minor: 2, revision: 0, patch: 0 }, role: 'store', protocolCapabilities: wrapDataValues(protocol === ETP12_PROTOCOLS.ChannelSubscribe ? { MaxRangeDataItemCount: 100_000 } : {}) })),
        supportedDataObjects: this.dataObjectTypes(b.supportedDataObjects?.map((d) => d.qualifiedType)).map((qualifiedType) => ({ qualifiedType, dataObjectCapabilities: {} })),
        supportedCompression: s.compress ? 'gzip' : '',
        supportedFormats: ['xml'],
        currentDateTime: etp12Now(),
        earliestRetainedChangeTime: this.startedAt,
        sessionId: newUuid(),
        endpointCapabilities: wrapDataValues({ MaxWebSocketMessagePayloadSize: 64 * 1024 * 1024 }),
      },
      m.header.messageId,
      FLAGS.FINAL,
    );
  }

  /**
   * Data object types for the well-known document (all of ours) or for OpenSession: those of ours the
   * client also listed, matching family-wide wildcards either way (`witsml21.*` covers `witsml21.Well`).
   * A client that lists nothing gets the full list.
   */
  private dataObjectTypes(requested?: string[]): string[] {
    const ours = this.opts.supportedDataObjects ?? ['witsml20.*', 'witsml21.*', 'witsml14.*'];
    if (!requested?.length) return ours;
    const family = (t: string) => t.split('.')[0];
    const matches = (a: string, b: string) => a === b || (a.endsWith('.*') && family(a) === family(b)) || (b.endsWith('.*') && family(a) === family(b));
    const out: string[] = [];
    for (const r of requested) {
      const o = ours.find((t) => matches(t, r));
      if (o) out.push(o.endsWith('.*') ? r : o);
    }
    return [...new Set(out)];
  }

  private childrenOf(uri: string): Array<SimObject & { type: string; created: number; lastWrite: number }> {
    const root = uri === 'eml:///' || /^eml:\/\/\/dataspace\([^)]*\)$/.test(uri);
    return [...this.objects.values()].filter((o) => (root ? !o.parent : o.parent === uri));
  }

  private resource(o: SimObject & { type: string; created: number; lastWrite: number }, count: boolean): unknown {
    return {
      uri: o.uri,
      alternateUris: [],
      name: o.name,
      sourceCount: count ? (o.parent ? 1 : 0) : null,
      targetCount: count ? this.childrenOf(o.uri).length + [...this.channels.values()].filter((c) => c.parent === o.uri).length : null,
      lastChanged: o.lastWrite,
      storeLastWrite: o.lastWrite,
      storeCreated: o.created,
      activeStatus: o.active ? 'Active' : 'Inactive',
      customData: {},
    };
  }

  private channelResource(c: SimChannel & { data: Array<{ index: number }> }): unknown {
    const now = etp12Now();
    return { uri: c.uri, alternateUris: [], name: c.name, sourceCount: null, targetCount: null, lastChanged: now, storeLastWrite: now, storeCreated: this.startedAt, activeStatus: c.data.length ? 'Active' : 'Inactive', customData: {} };
  }

  private onSupportedTypes(s: Session, m: Etp12Message): void {
    const b = m.body as { uri: string; countObjects: boolean };
    const counts = new Map<string, number>();
    for (const o of this.childrenOf(b.uri)) counts.set(o.type, (counts.get(o.type) ?? 0) + 1);
    const chans = [...this.channels.values()].filter((c) => c.parent === b.uri);
    if (chans.length) counts.set(dataObjectTypeOf(chans[0].uri) ?? 'witsml20.Channel', chans.length);
    this.sendParts(s, m.header.messageId, [{ name: 'SupportedTypes.GetSupportedTypesResponse', body: { supportedTypes: [...counts].map(([dataObjectType, n]) => ({ dataObjectType, objectCount: b.countObjects ? n : null, relationshipKind: 'Primary' })) } }]);
  }

  private onGetResources(s: Session, m: Etp12Message): void {
    const b = m.body as { context: { uri: string; depth: number; dataObjectTypes: string[] }; scope: string; countObjects: boolean };
    const uri = b.context.uri;
    if (!uri.startsWith('eml:///')) return this.exception(s, m.header.messageId, 9, `EINVALID_URI: ${uri}`);
    const types = new Set(b.context.dataObjectTypes ?? []);
    const wants = (t: string) => !types.size || types.has(t) || types.has(`${t.split('.')[0]}.*`);
    const out: unknown[] = [];
    const self = this.objects.get(uri);
    const isRoot = uri === 'eml:///' || /^eml:\/\/\/dataspace\([^)]*\)$/.test(uri);
    if (!self && !isRoot && !this.channelByUri(uri)) return this.exception(s, m.header.messageId, 11, `ENOT_FOUND: ${uri}`);
    if ((b.scope === 'self' || b.scope === 'sourcesOrSelf' || b.scope === 'targetsOrSelf') && self && wants(self.type)) out.push(this.resource(self, b.countObjects));
    if (b.scope === 'targets' || b.scope === 'targetsOrSelf') {
      const walk = (u: string, depth: number) => {
        for (const o of this.childrenOf(u)) {
          if (wants(o.type)) out.push(this.resource(o, b.countObjects));
          if (depth > 1) walk(o.uri, depth - 1);
        }
        // A channel that is also a stored object (a witsml21.Channel document) was listed by childrenOf already.
        for (const c of this.channels.values()) if (c.parent === u && !this.objects.has(c.uri) && wants(dataObjectTypeOf(c.uri) ?? '')) out.push(this.channelResource(c));
      };
      walk(uri, Math.max(1, b.context.depth || 1));
    }
    if ((b.scope === 'sources' || b.scope === 'sourcesOrSelf') && self?.parent) {
      const p = this.objects.get(self.parent);
      if (p && wants(p.type)) out.push(this.resource(p, b.countObjects));
    }
    const per = this.opts.maxResourcesPerPart ?? 200;
    const parts: Array<{ name: string; body: unknown }> = [];
    for (let i = 0; i < out.length; i += per) parts.push({ name: 'Discovery.GetResourcesResponse', body: { resources: out.slice(i, i + per) } });
    if (!parts.length) parts.push({ name: 'Discovery.GetResourcesResponse', body: { resources: [] } });
    this.sendParts(s, m.header.messageId, parts);
  }

  private onGetDataObjects(s: Session, m: Etp12Message): void {
    const b = m.body as { uris: Record<string, string>; format: string };
    const dataObjects: Record<string, unknown> = {};
    const chunks: Array<{ name: string; body: unknown }> = [];
    const errors: Record<string, { code: number; message: string }> = {};
    const max = this.opts.maxChunkBytes ?? 256 * 1024;
    for (const [k, uri] of Object.entries(b.uris)) {
      const o = this.objects.get(uri);
      if (!o) {
        errors[k] = { code: 11, message: `ENOT_FOUND: ${uri}` };
        continue;
      }
      const bytes = new TextEncoder().encode(o.data ?? '');
      if (bytes.length <= max) {
        dataObjects[k] = { resource: this.resource(o, false), format: 'xml', blobId: null, data: bytes };
        continue;
      }
      const blobId = newUuid();
      dataObjects[k] = { resource: this.resource(o, false), format: 'xml', blobId, data: new Uint8Array(0) };
      for (let i = 0; i < bytes.length; i += max) chunks.push({ name: 'Store.Chunk', body: { blobId, data: bytes.subarray(i, i + max), final: i + max >= bytes.length } });
    }
    const parts: Array<{ name: string; body: unknown }> = [{ name: 'Store.GetDataObjectsResponse', body: { dataObjects } }, ...chunks];
    if (Object.keys(errors).length) {
      parts.forEach((p) => this.send(s, p.name, p.body, m.header.messageId, FLAGS.MULTIPART));
      return this.exception(s, m.header.messageId, 0, '', errors, true);
    }
    this.sendParts(s, m.header.messageId, parts);
  }

  private onPutDataObjects(s: Session, m: Etp12Message): void {
    const b = m.body as { dataObjects: Record<string, { resource: { uri: string; name: string }; data: Uint8Array }> };
    const success: Record<string, unknown> = {};
    const errors: Record<string, { code: number; message: string }> = {};
    for (const [k, d] of Object.entries(b.dataObjects)) {
      const uri = d.resource.uri;
      const parsed = parseEtp12Uri(uri);
      if (!parsed || !parsed.segments.length) {
        errors[k] = { code: 9, message: `EINVALID_URI: ${uri}` };
        continue;
      }
      const existing = this.objects.get(uri);
      this.addObject({ uri, name: d.resource.name, data: new TextDecoder().decode(d.data), parent: existing?.parent ?? this.parentFromUri(parsed) });
      success[k] = { createdContainedObjectUris: [], deletedContainedObjectUris: [], joinedContainedObjectUris: [], unjoinedContainedObjectUris: [] };
    }
    this.send(s, 'Store.PutDataObjectsResponse', { success }, m.header.messageId, Object.keys(errors).length ? FLAGS.MULTIPART : FLAGS.FINAL);
    if (Object.keys(errors).length) this.exception(s, m.header.messageId, 0, '', errors, true);
  }

  /** For hierarchical (WITSML 1.x) URIs, the parent is the URI without the last segment. */
  private parentFromUri(p: NonNullable<ReturnType<typeof parseEtp12Uri>>): string | undefined {
    if (p.segments.length < 2) return undefined;
    const ds = p.dataspace ? `dataspace('${p.dataspace}')/` : '';
    return `eml:///${ds}${p.segments
      .slice(0, -1)
      .map((sg) => `${sg.family}.${sg.type}(${sg.id ?? ''})`)
      .join('/')}`;
  }

  private onDeleteDataObjects(s: Session, m: Etp12Message): void {
    const b = m.body as { uris: Record<string, string> };
    const deletedUris: Record<string, { values: string[] }> = {};
    const errors: Record<string, { code: number; message: string }> = {};
    for (const [k, uri] of Object.entries(b.uris)) {
      if (this.removeObject(uri)) deletedUris[k] = { values: [uri] };
      else errors[k] = { code: 11, message: `ENOT_FOUND: ${uri}` };
    }
    this.send(s, 'Store.DeleteDataObjectsResponse', { deletedUris }, m.header.messageId, Object.keys(errors).length ? FLAGS.MULTIPART : FLAGS.FINAL);
    if (Object.keys(errors).length) this.exception(s, m.header.messageId, 0, '', errors, true);
  }

  private channelByUri(uri: string) {
    for (const c of this.channels.values()) if (c.uri === uri) return c;
    return undefined;
  }

  private metadataRecord(c: Required<Omit<SimChannel, 'parent'>>): unknown {
    const isTime = c.indexKind === 'DateTime' || c.indexKind === 'ElapsedTime';
    const first = c.data[0]?.index ?? null;
    const last = c.data[c.data.length - 1]?.index ?? null;
    const iv = (v: number | null) => ({ item: v === null ? null : { $branch: isTime ? 'long' : 'double', value: v } });
    return {
      uri: c.uri,
      id: c.id,
      indexes: [{ indexKind: c.indexKind, interval: { startIndex: iv(first), endIndex: iv(last), uom: c.indexUom, depthDatum: '' }, direction: 'Increasing', name: isTime ? 'TIME' : 'DEPTH', uom: c.indexUom, depthDatum: '', indexPropertyKindUri: '', filterable: true }],
      channelName: c.name,
      dataKind: c.dataKind,
      uom: c.uom,
      depthDatum: '',
      channelClassUri: '',
      status: c.data.length ? 'Active' : 'Inactive',
      source: 'simulator',
      axisVectorLengths: [],
      attributeMetadata: [],
      customData: {},
    };
  }

  private dataItem(c: Required<Omit<SimChannel, 'parent'>>, index: number, value: unknown): unknown {
    const isTime = c.indexKind === 'DateTime' || c.indexKind === 'ElapsedTime';
    let item: unknown = value;
    if (typeof value === 'number') item = c.dataKind === 'typeLong' ? { $branch: 'long', value } : { $branch: 'double', value };
    return { channelId: c.id, indexes: [{ item: { $branch: isTime ? 'long' : 'double', value: index } }], value: { item }, valueAttributes: [] };
  }

  private onGetChannelMetadata(s: Session, m: Etp12Message): void {
    const b = m.body as { uris: Record<string, string> };
    const metadata: Record<string, unknown> = {};
    const errors: Record<string, { code: number; message: string }> = {};
    for (const [k, uri] of Object.entries(b.uris)) {
      const direct = this.channelByUri(uri);
      if (direct) {
        metadata[k] = this.metadataRecord(direct);
        continue;
      }
      const under = [...this.channels.values()].filter((c) => c.parent === uri);
      if (!under.length) {
        errors[k] = { code: 11, message: `ENOT_FOUND: no channel at ${uri}` };
        continue;
      }
      for (const c of under) metadata[c.uri] = this.metadataRecord(c);
    }
    this.send(s, 'ChannelSubscribe.GetChannelMetadataResponse', { metadata }, m.header.messageId, Object.keys(errors).length ? FLAGS.MULTIPART : FLAGS.FINAL);
    if (Object.keys(errors).length) this.exception(s, m.header.messageId, 0, '', errors, true);
  }

  private onSubscribe(s: Session, m: Etp12Message): void {
    const b = m.body as { channels: Record<string, { channelId: number; startIndex: { item: unknown }; dataChanges: boolean; requestLatestIndexCount: number | null }> };
    const success: Record<string, string> = {};
    const errors: Record<string, { code: number; message: string }> = {};
    const history: unknown[] = [];
    for (const [k, q] of Object.entries(b.channels)) {
      const c = this.channels.get(q.channelId);
      if (!c) {
        errors[k] = { code: 6001, message: `EINVALID_CHANNELID: ${q.channelId}` };
        continue;
      }
      s.subscriptions.set(c.id, { dataChanges: q.dataChanges });
      success[k] = 'subscribed';
      const start = q.startIndex?.item;
      if (typeof q.requestLatestIndexCount === 'number' && q.requestLatestIndexCount > 0) for (const d of c.data.slice(-q.requestLatestIndexCount)) history.push(this.dataItem(c, d.index, d.value));
      else if (typeof start === 'number') for (const d of c.data) if (d.index >= start) history.push(this.dataItem(c, d.index, d.value));
    }
    this.send(s, 'ChannelSubscribe.SubscribeChannelsResponse', { success }, m.header.messageId, Object.keys(errors).length ? FLAGS.MULTIPART : FLAGS.FINAL);
    if (Object.keys(errors).length) this.exception(s, m.header.messageId, 0, '', errors, true);
    const per = this.opts.maxItemsPerPart ?? 1000;
    for (let i = 0; i < history.length; i += per) this.send(s, 'ChannelSubscribe.ChannelData', { data: history.slice(i, i + per) }, 0, 0);
  }

  private onGetRanges(s: Session, m: Etp12Message): void {
    const b = m.body as { channelRanges: Array<{ channelIds: number[]; interval: { startIndex: { item: unknown }; endIndex: { item: unknown } } }> };
    const out: unknown[] = [];
    for (const r of b.channelRanges) {
      const start = Number((r.interval.startIndex.item as number | null) ?? -Infinity);
      const end = Number((r.interval.endIndex.item as number | null) ?? Infinity);
      for (const id of r.channelIds) {
        const c = this.channels.get(id);
        if (!c) return this.exception(s, m.header.messageId, 6001, `EINVALID_CHANNELID: ${id}`);
        for (const d of c.data) if (d.index >= start && d.index <= end) out.push(this.dataItem(c, d.index, d.value));
      }
    }
    const per = this.opts.maxItemsPerPart ?? 1000;
    const parts: Array<{ name: string; body: unknown }> = [];
    for (let i = 0; i < out.length; i += per) parts.push({ name: 'ChannelSubscribe.GetRangesResponse', body: { data: out.slice(i, i + per) } });
    if (!parts.length) parts.push({ name: 'ChannelSubscribe.GetRangesResponse', body: { data: [] } });
    this.sendParts(s, m.header.messageId, parts);
  }

  private onOpenChannels(s: Session, m: Etp12Message): void {
    const b = m.body as { uris: Record<string, string> };
    const channels: Record<string, unknown> = {};
    for (const [k, uri] of Object.entries(b.uris)) {
      let c = this.channelByUri(uri);
      if (!c) {
        const p = parseEtp12Uri(uri);
        const last = p?.segments[p.segments.length - 1];
        const id = this.addChannel({ id: 0, uri, name: last?.id ?? uri, uom: '', parent: p ? this.parentFromUri(p) : undefined });
        c = this.channels.get(id)!;
      }
      s.openedForLoad.add(c.id);
      channels[k] = { metadata: this.metadataRecord(c), preferRealtime: true, dataChanges: true };
    }
    this.send(s, 'ChannelDataLoad.OpenChannelsResponse', { channels }, m.header.messageId, FLAGS.FINAL);
  }

  private onLoadData(s: Session, m: Etp12Message): void {
    const b = m.body as { data: Array<{ channelId: number; indexes: Array<{ item: unknown }>; value: { item: unknown } }> };
    const items: Array<{ channelId: number; index: number; value: unknown }> = [];
    for (const d of b.data) {
      if (!s.openedForLoad.has(d.channelId)) return this.exception(s, m.header.messageId, 6001, `EINVALID_CHANNELID: ${d.channelId} was not opened in this session`);
      const ix = d.indexes[0]?.item;
      const index = typeof ix === 'number' ? ix : typeof ix === 'object' && ix && 'depth' in ix ? Number((ix as { depth: number }).depth) : NaN;
      const raw = d.value?.item;
      const value = raw !== null && typeof raw === 'object' && 'values' in (raw as Record<string, unknown>) ? (raw as { values: unknown[] }).values : raw;
      items.push({ channelId: d.channelId, index, value });
    }
    this.append(items);
  }

  private lastWrite(): number {
    let t = this.startedAt;
    for (const o of this.objects.values()) if (o.lastWrite > t) t = o.lastWrite;
    return t;
  }
}
