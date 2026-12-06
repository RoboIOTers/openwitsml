import { authorizationHeader, type EtpAuth } from '../auth.js';
import { ETP12_PROTOCOLS } from './schema.js';
import {
  FLAGS,
  decodeMessage12,
  encodeMessage12,
  etp12Now,
  isFinalPart,
  messageInfo,
  newUuid,
  protocolName,
  unwrapDataValue,
  unwrapDataValues,
  uuidToString,
  wrapDataValues,
  type Etp12Message,
} from './messages.js';
import { dataObjectTypeOf } from './uri.js';

/**
 * ETP 1.2 client (the version paired with WITSML 2.x, and the one every current store ships):
 * one WebSocket with the `etp12.energistics.org` sub-protocol, Avro binary messages, gzip when
 * the server agrees, and the protocols a rig client needs:
 *
 * - Core: RequestSession / OpenSession / CloseSession, Ping / Pong keepalive, ProtocolException;
 * - Discovery: GetResources to walk dataspaces, wells, wellbores, logs, channel sets and channels;
 * - Store: GetDataObjects (with Chunk reassembly), PutDataObjects, DeleteDataObjects;
 * - ChannelSubscribe: GetChannelMetadata, SubscribeChannels → ChannelData pushed as the store receives
 *   it, GetRanges for history, UnsubscribeChannels;
 * - ChannelDataLoad: OpenChannels, ChannelData, CloseChannels, to feed a store;
 * - Dataspace and SupportedTypes, for the browser.
 *
 * Built for long sessions on bad links: every request has a deadline, sends wait for the socket to
 * drain, the keepalive notices a dead peer within a ping interval, and the owner (the daemon's hub)
 * reopens sessions and re-subscribes.
 */

/** See `EtpAuth`: Basic, or a Bearer token (fixed, callback or `oauth2ClientCredentials`). */
export type Etp12Auth = EtpAuth;

export interface Etp12ClientOptions {
  url: string;
  auth?: Etp12Auth;
  /** Shorthand for `auth: { type: 'basic', … }`. */
  username?: string;
  password?: string;
  applicationName?: string;
  applicationVersion?: string;
  /** Milliseconds to wait for a reply (default 15 s). */
  timeoutMs?: number;
  /** Node only: an undici dispatcher (proxy, CA bundle, insecure TLS), as the daemon builds for its SOAP calls. */
  dispatcher?: unknown;
  /** Offer gzip to the server (default true). */
  compression?: boolean;
  /** Protocols to request besides Core (default: Discovery, Store, ChannelSubscribe, ChannelDataLoad, Dataspace, SupportedTypes, GrowingObject). */
  protocols?: Array<{ protocol: number; role?: string; capabilities?: Record<string, unknown> }>;
  /** Data object families and types this client handles (default: witsml20.*, witsml21.*, witsml14.*, witsml13.*, eml20.*, eml21.*). */
  supportedDataObjects?: string[];
  /** Keepalive period (default 30 s); 0 disables. A missing Pong closes the socket. */
  pingIntervalMs?: number;
  /** Largest incoming message accepted (default 64 MiB). */
  maxMessageBytes?: number;
  /** Outgoing bytes allowed to queue before sends wait (default 4 MiB). */
  highWaterMarkBytes?: number;
}

export interface Etp12Protocol {
  protocol: number;
  name: string;
  role: string;
  version: string;
  capabilities: Record<string, unknown>;
}

export interface Etp12Session {
  sessionId: string;
  serverInstanceId: string;
  applicationName: string;
  applicationVersion: string;
  protocols: Etp12Protocol[];
  supportedDataObjects: Array<{ type: string; capabilities: Record<string, unknown> }>;
  /** "gzip" or "" */
  compression: string;
  formats: string[];
  endpointCapabilities: Record<string, unknown>;
  /** Server clock at OpenSession, ETP microseconds. */
  serverTime: number;
}

export interface Resource12 {
  uri: string;
  name: string;
  /** "witsml20.Well" etc., from the URI. */
  dataObjectType?: string;
  alternateUris: string[];
  sourceCount: number | null;
  targetCount: number | null;
  lastChanged: number;
  storeLastWrite: number;
  storeCreated: number;
  activeStatus: 'Active' | 'Inactive';
  customData: Record<string, unknown>;
}

export interface DataObject12 {
  uri: string;
  name: string;
  dataObjectType?: string;
  format: string;
  /** The object's document (XML or JSON) as text. */
  data: string;
  resource: Resource12;
}

export interface IndexMetadata12 {
  kind: 'DateTime' | 'ElapsedTime' | 'MeasuredDepth' | 'TrueVerticalDepth' | 'PassIndexedDepth' | 'Pressure' | 'Temperature' | 'Scalar';
  uom: string;
  direction: 'Increasing' | 'Decreasing' | 'Unordered';
  name: string;
  depthDatum: string;
  /** Raw ETP values: microseconds for time, a double in `uom` for depth; null when unknown. */
  start: number | null;
  end: number | null;
}

export interface ChannelMetadata12 {
  id: number;
  uri: string;
  name: string;
  dataKind: string;
  uom: string;
  depthDatum: string;
  status: 'Active' | 'Inactive';
  source: string;
  indexes: IndexMetadata12[];
  customData: Record<string, unknown>;
}

export interface DataItem12 {
  channelId: number;
  /** The primary index, raw: microseconds since 1970 for time, a double for depth. */
  index: number;
  /** All indexes, raw (secondary indexes follow the primary). */
  indexes: number[];
  value: unknown;
}

export interface SubscribeRequest {
  channelId: number;
  /** Raw index to start from (inclusive); omitted or null = new data only. */
  startIndex?: number | null;
  /** Receive changes to already-sent data (default true). */
  dataChanges?: boolean;
  /** Instead of `startIndex`, the last N values first. */
  latestCount?: number;
}

export interface RangeRequest {
  channelIds: number[];
  start: number;
  end: number;
  uom?: string;
  depthDatum?: string;
}

export interface ChannelToOpen {
  /** A client-chosen id, unique in the session; the store answers with its own id per request id. */
  requestId: number;
  uri: string;
}

export interface OpenedChannel {
  requestId: number;
  metadata: ChannelMetadata12;
  preferRealtime: boolean;
  dataChanges: boolean;
}

export interface PutResult {
  uri: string;
  ok: boolean;
  error?: { code: number; message: string };
  created: string[];
  deleted: string[];
}

export class EtpError extends Error {
  constructor(
    message: string,
    readonly code: number,
    readonly protocol?: number,
    /** Per-item errors of a multi-part reply, by the request's map key (uri). */
    readonly errors: Record<string, { code: number; message: string }> = {},
  ) {
    super(message);
    this.name = 'EtpError';
  }
}

/** ETP 1.2 error codes used or recognised by this client (specification section 23). */
export const ETP_ERRORS: Record<number, string> = {
  1: 'ENOROLE',
  2: 'ENOSUPPORTEDPROTOCOLS',
  3: 'EINVALID_MESSAGETYPE',
  4: 'EUNSUPPORTED_PROTOCOL',
  5: 'EINVALID_ARGUMENT',
  6: 'EREQUEST_DENIED',
  7: 'ENOTSUPPORTED',
  8: 'EINVALID_STATE',
  9: 'EINVALID_URI',
  10: 'EEXPIRED_TOKEN',
  11: 'ENOT_FOUND',
  12: 'ELIMIT_EXCEEDED',
  13: 'ECOMPRESSION_NOTSUPPORTED',
  14: 'EINVALID_OBJECT',
  15: 'EMAX_TRANSACTIONS_EXCEEDED',
  16: 'EDATAOBJECTTYPE_NOTSUPPORTED',
  17: 'EMAXSIZE_EXCEEDED',
  18: 'EMULTIPART_CANCELLED',
  19: 'EINVALID_MESSAGE',
  20: 'EINVALID_INDEXKIND',
  21: 'ENOSUPPORTEDFORMATS',
  22: 'EREQUESTUUID_REJECTED',
  23: 'EUPDATEGROWINGOBJECT_DENIED',
  24: 'EBACKPRESSURE_LIMIT_EXCEEDED',
  25: 'EBACKPRESSURE_WARNING',
  26: 'ETIMED_OUT',
  27: 'EAUTHORIZATION_REQUIRED',
  28: 'EAUTHORIZATION_EXPIRING',
  29: 'EAUTHORIZATION_EXPIRED',
  5001: 'ENOCASCADE_DELETE',
  5002: 'EPLURAL_OBJECT',
  5003: 'EGROWING_PORTION_IGNORED',
  5004: 'ERETENTION_PERIOD_EXCEEDED',
  5005: 'ENOTGROWINGOBJECT',
  6001: 'EINVALID_CHANNELID',
  6002: 'EUNSUPPORTED_OBJECT',
  6003: 'EINVALID_CHANNEL_RANGE',
};

export const ETP12_SUBPROTOCOL = 'etp12.energistics.org';

const DEFAULT_PROTOCOLS: NonNullable<Etp12ClientOptions['protocols']> = [
  { protocol: ETP12_PROTOCOLS.Discovery },
  { protocol: ETP12_PROTOCOLS.Store },
  { protocol: ETP12_PROTOCOLS.ChannelSubscribe },
  { protocol: ETP12_PROTOCOLS.ChannelDataLoad },
  { protocol: ETP12_PROTOCOLS.Dataspace },
  { protocol: ETP12_PROTOCOLS.SupportedTypes },
  { protocol: ETP12_PROTOCOLS.GrowingObject },
];
const DEFAULT_DATA_OBJECTS = ['witsml20.*', 'witsml21.*', 'witsml14.*', 'witsml13.*', 'eml20.*', 'eml21.*'];
const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_PING_MS = 30_000;
const DEFAULT_MAX_MESSAGE = 64 * 1024 * 1024;
const DEFAULT_HWM = 4 * 1024 * 1024;

type Pending = {
  name: string;
  parts: Etp12Message[];
  resolve: (m: Etp12Message[]) => void;
  reject: (e: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

type Listener<T> = (v: T) => void;

export class Etp12Client {
  private ws?: WebSocket;
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private readonly dataListeners = new Set<Listener<DataItem12[]>>();
  private readonly stoppedListeners = new Set<Listener<{ reason: string; channelIds: number[] }>>();
  private readonly truncatedListeners = new Set<Listener<Array<{ channelId: number; newEndIndex: number | null }>>>();
  private readonly closeListeners = new Set<(code: number, reason: string) => void>();
  private readonly errorListeners = new Set<Listener<EtpError>>();
  private closed = false;
  private pingTimer?: ReturnType<typeof setInterval>;
  private pongDeadline?: ReturnType<typeof setTimeout>;
  private compress = false;
  session?: Etp12Session;
  /** Channels described in this session, by store id. */
  readonly channels = new Map<number, ChannelMetadata12>();
  /** Bytes received and sent, for metrics. */
  readonly stats = { bytesIn: 0, bytesOut: 0, messagesIn: 0, messagesOut: 0 };

  constructor(private readonly opts: Etp12ClientOptions) {}

  // ------------------------------------------------------------- session

  /** Opens the socket and the ETP session. Resolves with what the server granted. */
  async connect(): Promise<Etp12Session> {
    const headers = await this.authHeaders();
    headers['etp-encoding'] = 'binary';
    const Ctor = WebSocket as unknown as new (url: string, init: { protocols: string[]; headers: Record<string, string>; dispatcher?: unknown }) => WebSocket;
    const ws = new Ctor(this.opts.url, { protocols: [ETP12_SUBPROTOCOL], headers, ...(this.opts.dispatcher ? { dispatcher: this.opts.dispatcher } : {}) });
    ws.binaryType = 'arraybuffer';
    this.ws = ws;
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new EtpError(`ETP: ${this.opts.url} did not answer the WebSocket handshake within ${this.timeoutMs} ms`, 26)), this.timeoutMs);
      ws.addEventListener(
        'open',
        () => {
          clearTimeout(timer);
          resolve();
        },
        { once: true },
      );
      ws.addEventListener(
        'error',
        () => {
          clearTimeout(timer);
          this.authRejected();
          reject(new EtpError(`ETP: cannot open ${this.opts.url} (refused, unreachable, bad credentials or no etp12 sub-protocol)`, 6));
        },
        { once: true },
      );
    });
    if (ws.protocol !== ETP12_SUBPROTOCOL) {
      ws.close(4002, 'sub-protocol not accepted');
      throw new EtpError(`ETP: ${this.opts.url} did not accept the ${ETP12_SUBPROTOCOL} sub-protocol (it answered "${ws.protocol}")`, 4);
    }
    ws.addEventListener('message', (ev) => this.onFrame(ev.data as ArrayBuffer | string));
    ws.addEventListener('close', (ev) => this.onClosed((ev as { code?: number }).code ?? 1006, (ev as { reason?: string }).reason ?? ''));
    ws.addEventListener('error', () => undefined);

    const wantCompression = this.opts.compression !== false;
    const requested = (this.opts.protocols ?? DEFAULT_PROTOCOLS).map((p) => ({
      protocol: p.protocol,
      protocolVersion: { major: 1, minor: 2, revision: 0, patch: 0 },
      role: p.role ?? 'store',
      protocolCapabilities: wrapDataValues(p.capabilities ?? {}),
    }));
    let open: Etp12Message;
    try {
      [open] = await this.request('Core.RequestSession', {
        applicationName: this.opts.applicationName ?? 'OpenWITSML',
        applicationVersion: this.opts.applicationVersion ?? '0.1.0',
        clientInstanceId: newUuid(),
        requestedProtocols: requested,
        supportedDataObjects: (this.opts.supportedDataObjects ?? DEFAULT_DATA_OBJECTS).map((qualifiedType) => ({ qualifiedType, dataObjectCapabilities: {} })),
        supportedCompression: wantCompression ? ['gzip'] : [],
        supportedFormats: ['xml'],
        currentDateTime: etp12Now(),
        earliestRetainedChangeTime: 0,
        serverAuthorizationRequired: false,
        endpointCapabilities: wrapDataValues({ MaxWebSocketMessagePayloadSize: this.maxMessageBytes, MaxWebSocketFramePayloadSize: this.maxMessageBytes }),
      });
    } catch (e) {
      ws.close(4002, 'session refused');
      throw e;
    }
    if (open.name !== 'Core.OpenSession') {
      ws.close(4002, 'no OpenSession');
      throw new EtpError(`ETP: session refused (${open.name})`, 6);
    }
    const b = open.body as {
      applicationName: string;
      applicationVersion: string;
      serverInstanceId: Uint8Array;
      sessionId: Uint8Array;
      supportedProtocols: Array<{ protocol: number; role: string; protocolVersion: { major: number; minor: number; revision: number; patch: number }; protocolCapabilities: Record<string, unknown> }>;
      supportedDataObjects: Array<{ qualifiedType: string; dataObjectCapabilities: Record<string, unknown> }>;
      supportedCompression: string;
      supportedFormats: string[];
      currentDateTime: number;
      endpointCapabilities: Record<string, unknown>;
    };
    this.compress = wantCompression && b.supportedCompression === 'gzip';
    this.session = {
      sessionId: uuidToString(b.sessionId),
      serverInstanceId: uuidToString(b.serverInstanceId),
      applicationName: b.applicationName,
      applicationVersion: b.applicationVersion,
      protocols: b.supportedProtocols.map((p) => ({ protocol: p.protocol, name: protocolName(p.protocol), role: p.role, version: `${p.protocolVersion.major}.${p.protocolVersion.minor}`, capabilities: unwrapDataValues(p.protocolCapabilities) })),
      supportedDataObjects: b.supportedDataObjects.map((d) => ({ type: d.qualifiedType, capabilities: unwrapDataValues(d.dataObjectCapabilities) })),
      compression: b.supportedCompression ?? '',
      formats: b.supportedFormats ?? ['xml'],
      endpointCapabilities: unwrapDataValues(b.endpointCapabilities),
      serverTime: b.currentDateTime,
    };
    this.startKeepalive();
    return this.session;
  }

  /** Sends CloseSession and closes the socket; resolves when the socket is closed. */
  async close(reason = 'client closing'): Promise<void> {
    if (!this.ws || this.closed) return;
    const closed = new Promise<void>((resolve) => this.closeListeners.add(() => resolve()));
    try {
      this.send('Core.CloseSession', { reason });
    } catch {
      // socket already gone
    }
    this.ws.close(1000, reason);
    const t = setTimeout(() => this.onClosed(1006, 'close timed out'), 2000);
    await closed;
    clearTimeout(t);
  }

  get isClosed(): boolean {
    return this.closed;
  }

  /** Whether the server granted a protocol in this session. */
  supports(protocol: number): boolean {
    return Boolean(this.session?.protocols.some((p) => p.protocol === protocol));
  }

  // ----------------------------------------------------------- discovery

  /** Dataspaces of the store (the default one has an empty path and the root URI). */
  async getDataspaces(): Promise<Array<{ uri: string; path: string; storeLastWrite: number; storeCreated: number }>> {
    const parts = await this.request('Dataspace.GetDataspaces', { storeLastWriteFilter: null });
    return parts.flatMap((p) => (p.name === 'Dataspace.GetDataspacesResponse' ? (p.body.dataspaces as Array<{ uri: string; path: string; storeLastWrite: number; storeCreated: number }>) : []));
  }

  /** Data object types reachable from a URI, with counts. */
  async getSupportedTypes(uri = 'eml:///', scope: 'self' | 'sources' | 'targets' | 'sourcesOrSelf' | 'targetsOrSelf' = 'targets'): Promise<Array<{ dataObjectType: string; objectCount: number | null; relationshipKind: string }>> {
    const parts = await this.request('SupportedTypes.GetSupportedTypes', { uri, scope, returnEmptyTypes: false, countObjects: true });
    return parts.flatMap((p) => (p.name === 'SupportedTypes.GetSupportedTypesResponse' ? (p.body.supportedTypes as Array<{ dataObjectType: string; objectCount: number | null; relationshipKind: string }>) : []));
  }

  /**
   * Discovery: the resources around a URI. `eml:///` (or a dataspace) with scope `targets` lists the
   * top-level objects; a well's URI lists its wellbores; a wellbore's its logs, channel sets and
   * trajectories; a channel set's its channels. `depth` 1 is the next level only.
   */
  async getResources(
    uri: string,
    opts: { scope?: 'self' | 'sources' | 'targets' | 'sourcesOrSelf' | 'targetsOrSelf'; depth?: number; dataObjectTypes?: string[]; countObjects?: boolean; includeSecondary?: boolean; activeOnly?: boolean } = {},
  ): Promise<Resource12[]> {
    const parts = await this.request('Discovery.GetResources', {
      context: { uri, depth: opts.depth ?? 1, dataObjectTypes: opts.dataObjectTypes ?? [], navigableEdges: 'Primary', includeSecondaryTargets: opts.includeSecondary ?? false, includeSecondarySources: false },
      scope: opts.scope ?? 'targets',
      countObjects: opts.countObjects ?? false,
      storeLastWriteFilter: null,
      activeStatusFilter: opts.activeOnly ? 'Active' : null,
      includeEdges: false,
    });
    return parts.flatMap((p) => (p.name === 'Discovery.GetResourcesResponse' ? (p.body.resources as unknown[]).map(toResource) : []));
  }

  // --------------------------------------------------------------- store

  /** Fetches data objects by URI; large objects arrive in chunks and are reassembled. Missing ones are absent from the map (their errors are in `errors`). */
  async getDataObjects(uris: string[], format = 'xml'): Promise<{ objects: Map<string, DataObject12>; errors: Record<string, { code: number; message: string }> }> {
    const keyed: Record<string, string> = {};
    uris.forEach((u, i) => (keyed[String(i)] = u));
    const { parts, errors } = await this.requestWithErrors('Store.GetDataObjects', { uris: keyed, format });
    const chunks = new Map<string, Uint8Array[]>();
    for (const p of parts) {
      if (p.name !== 'Store.Chunk') continue;
      const c = p.body as { blobId: Uint8Array; data: Uint8Array };
      const id = uuidToString(c.blobId);
      const list = chunks.get(id) ?? [];
      list.push(c.data);
      chunks.set(id, list);
    }
    const objects = new Map<string, DataObject12>();
    for (const p of parts) {
      if (p.name !== 'Store.GetDataObjectsResponse') continue;
      for (const [key, raw] of Object.entries(p.body.dataObjects as Record<string, { resource: unknown; format: string; blobId: Uint8Array | null; data: Uint8Array }>)) {
        const resource = toResource(raw.resource);
        let bytes = raw.data;
        if (raw.blobId) bytes = concat(chunks.get(uuidToString(raw.blobId)) ?? []);
        const uri = keyed[key] ?? resource.uri;
        objects.set(uri, { uri: resource.uri, name: resource.name, dataObjectType: resource.dataObjectType, format: raw.format, data: new TextDecoder().decode(bytes), resource });
      }
    }
    const byUri: Record<string, { code: number; message: string }> = {};
    for (const [k, e] of Object.entries(errors)) byUri[keyed[k] ?? k] = e;
    return { objects, errors: byUri };
  }

  /** Writes data objects (XML text, with the URI each lives at). Resolves with one result per object. */
  async putDataObjects(objects: Array<{ uri: string; name?: string; data: string; format?: string }>): Promise<PutResult[]> {
    const now = etp12Now();
    const keyed: Record<string, unknown> = {};
    objects.forEach((o, i) => {
      keyed[String(i)] = {
        resource: { uri: o.uri, alternateUris: [], name: o.name ?? '', sourceCount: null, targetCount: null, lastChanged: now, storeLastWrite: now, storeCreated: now, activeStatus: 'Inactive', customData: {} },
        format: o.format ?? 'xml',
        blobId: null,
        data: new TextEncoder().encode(o.data),
      };
    });
    const { parts, errors } = await this.requestWithErrors('Store.PutDataObjects', { dataObjects: keyed, pruneContainedObjects: false });
    const success: Record<string, { createdContainedObjectUris?: string[]; deletedContainedObjectUris?: string[] }> = {};
    for (const p of parts) if (p.name === 'Store.PutDataObjectsResponse') Object.assign(success, p.body.success as Record<string, never>);
    return objects.map((o, i) => {
      const k = String(i);
      const s = success[k];
      return { uri: o.uri, ok: Boolean(s) && !errors[k], error: errors[k], created: s?.createdContainedObjectUris ?? [], deleted: s?.deletedContainedObjectUris ?? [] };
    });
  }

  async deleteDataObjects(uris: string[]): Promise<{ deleted: string[]; errors: Record<string, { code: number; message: string }> }> {
    const keyed: Record<string, string> = {};
    uris.forEach((u, i) => (keyed[String(i)] = u));
    const { parts, errors } = await this.requestWithErrors('Store.DeleteDataObjects', { uris: keyed, pruneContainedObjects: false });
    const deleted: string[] = [];
    for (const p of parts) if (p.name === 'Store.DeleteDataObjectsResponse') for (const k of Object.keys(p.body.deletedUris as Record<string, unknown>)) deleted.push(keyed[k] ?? k);
    const byUri: Record<string, { code: number; message: string }> = {};
    for (const [k, e] of Object.entries(errors)) byUri[keyed[k] ?? k] = e;
    return { deleted, errors: byUri };
  }

  // ---------------------------------------------------- channel subscribe

  /** The channels of one or more URIs (a log, channel set or single channels), with the store's ids. */
  async getChannelMetadata(uris: string[]): Promise<ChannelMetadata12[]> {
    const keyed: Record<string, string> = {};
    uris.forEach((u, i) => (keyed[String(i)] = u));
    const parts = await this.request('ChannelSubscribe.GetChannelMetadata', { uris: keyed });
    const out: ChannelMetadata12[] = [];
    for (const p of parts) {
      if (p.name !== 'ChannelSubscribe.GetChannelMetadataResponse') continue;
      for (const raw of Object.values(p.body.metadata as Record<string, unknown>)) {
        const m = toChannelMetadata(raw);
        this.channels.set(m.id, m);
        out.push(m);
      }
    }
    return out;
  }

  /** Subscribes to channels; the store pushes ChannelData to `onData` listeners. Resolves with the ids the store accepted. */
  async subscribe(requests: SubscribeRequest[]): Promise<number[]> {
    const channels: Record<string, unknown> = {};
    requests.forEach((q, i) => {
      channels[String(i)] = {
        channelId: q.channelId,
        startIndex: { item: q.startIndex === undefined || q.startIndex === null ? null : indexBranch(q.startIndex, this.channels.get(q.channelId)) },
        dataChanges: q.dataChanges ?? true,
        requestLatestIndexCount: q.latestCount ?? null,
      };
    });
    const { parts, errors } = await this.requestWithErrors('ChannelSubscribe.SubscribeChannels', { channels });
    const ok: number[] = [];
    for (const p of parts) if (p.name === 'ChannelSubscribe.SubscribeChannelsResponse') for (const k of Object.keys(p.body.success as Record<string, unknown>)) ok.push(requests[Number(k)]?.channelId ?? Number(k));
    if (!ok.length && Object.keys(errors).length) {
      const first = Object.values(errors)[0];
      throw new EtpError(`ETP: subscription refused: ${first.message}`, first.code, ETP12_PROTOCOLS.ChannelSubscribe, errors);
    }
    return ok;
  }

  async unsubscribe(channelIds: number[]): Promise<void> {
    if (!channelIds.length) return;
    const ids: Record<string, number> = {};
    channelIds.forEach((id, i) => (ids[String(i)] = id));
    await this.request('ChannelSubscribe.UnsubscribeChannels', { channelIds: ids }).catch(() => undefined);
  }

  /** Historical values over index ranges (channels must have been described in this session). */
  async getRanges(ranges: RangeRequest[]): Promise<DataItem12[]> {
    const channelRanges = ranges.map((r) => {
      const meta = this.channels.get(r.channelIds[0]);
      return {
        channelIds: r.channelIds,
        interval: { startIndex: { item: indexBranch(r.start, meta) }, endIndex: { item: indexBranch(r.end, meta) }, uom: r.uom ?? meta?.indexes[0]?.uom ?? '', depthDatum: r.depthDatum ?? '' },
        secondaryIntervals: [],
      };
    });
    const parts = await this.request('ChannelSubscribe.GetRanges', { requestUuid: newUuid(), channelRanges }, this.timeoutMs * 4);
    const out: DataItem12[] = [];
    for (const p of parts) if (p.name === 'ChannelSubscribe.GetRangesResponse') for (const d of p.body.data as unknown[]) out.push(toDataItem(d));
    return out;
  }

  // ---------------------------------------------------- channel data load

  /** Opens channels for writing (ChannelDataLoad). The store assigns ids; data then goes through `sendChannelData`. */
  async openChannels(channels: ChannelToOpen[]): Promise<OpenedChannel[]> {
    const uris: Record<string, string> = {};
    for (const c of channels) uris[String(c.requestId)] = c.uri;
    const { parts, errors } = await this.requestWithErrors('ChannelDataLoad.OpenChannels', { uris });
    const out: OpenedChannel[] = [];
    for (const p of parts) {
      if (p.name !== 'ChannelDataLoad.OpenChannelsResponse') continue;
      for (const [k, raw] of Object.entries(p.body.channels as Record<string, { metadata: unknown; preferRealtime: boolean; dataChanges: boolean }>)) {
        const metadata = toChannelMetadata(raw.metadata);
        this.channels.set(metadata.id, metadata);
        out.push({ requestId: Number(k), metadata, preferRealtime: raw.preferRealtime, dataChanges: raw.dataChanges });
      }
    }
    if (!out.length && Object.keys(errors).length) {
      const first = Object.values(errors)[0];
      throw new EtpError(`ETP: cannot open channels: ${first.message}`, first.code, ETP12_PROTOCOLS.ChannelDataLoad, errors);
    }
    return out;
  }

  /** Pushes values into opened channels (no reply is expected). Waits for the socket to drain first. */
  async sendChannelData(items: DataItem12[]): Promise<void> {
    await this.drain();
    this.send('ChannelDataLoad.ChannelData', { data: items.map((it) => ({ channelId: it.channelId, indexes: (it.indexes ?? [it.index]).map((v) => ({ item: indexBranch(v, this.channels.get(it.channelId)) })), value: toDataValue(it.value), valueAttributes: [] })) });
  }

  async closeChannels(channelIds: number[]): Promise<void> {
    const id: Record<string, number> = {};
    channelIds.forEach((c, i) => (id[String(i)] = c));
    await this.request('ChannelDataLoad.CloseChannels', { id }).catch(() => undefined);
  }

  // ------------------------------------------------------------ listeners

  onData(fn: Listener<DataItem12[]>): () => void {
    this.dataListeners.add(fn);
    return () => this.dataListeners.delete(fn);
  }

  /** The store stopped some subscriptions (object deleted, access revoked, its own limits). */
  onSubscriptionsStopped(fn: Listener<{ reason: string; channelIds: number[] }>): () => void {
    this.stoppedListeners.add(fn);
    return () => this.stoppedListeners.delete(fn);
  }

  onChannelsTruncated(fn: Listener<Array<{ channelId: number; newEndIndex: number | null }>>): () => void {
    this.truncatedListeners.add(fn);
    return () => this.truncatedListeners.delete(fn);
  }

  /** Protocol exceptions that are not answers to a request (e.g. a backpressure warning). */
  onError(fn: Listener<EtpError>): () => void {
    this.errorListeners.add(fn);
    return () => this.errorListeners.delete(fn);
  }

  /** Called once when the socket closes, however that happened. */
  onClose(fn: (code: number, reason: string) => void): () => void {
    this.closeListeners.add(fn);
    return () => this.closeListeners.delete(fn);
  }

  // ---------------------------------------------------------- internals

  private get timeoutMs(): number {
    return this.opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  private get maxMessageBytes(): number {
    return this.opts.maxMessageBytes ?? DEFAULT_MAX_MESSAGE;
  }

  private async authHeaders(): Promise<Record<string, string>> {
    const h: Record<string, string> = {};
    const a = await authorizationHeader(this.opts.auth, this.opts.username, this.opts.password);
    if (a) h.Authorization = a;
    return h;
  }

  /** A failed handshake may be a refused token: let a token source drop its cached one. */
  private authRejected(): void {
    const auth = this.opts.auth;
    if (auth?.type === 'bearer') auth.rejected?.();
  }

  private startKeepalive(): void {
    const every = this.opts.pingIntervalMs ?? DEFAULT_PING_MS;
    if (!every) return;
    this.pingTimer = setInterval(() => {
      if (this.closed || !this.ws) return;
      if (this.pongDeadline) return; // previous ping still outstanding; its deadline will act
      try {
        this.send('Core.Ping', { currentDateTime: etp12Now() });
      } catch {
        return;
      }
      this.pongDeadline = setTimeout(() => {
        this.pongDeadline = undefined;
        this.ws?.close(4001, 'no Pong');
        this.onClosed(4001, 'no Pong within the keepalive deadline');
      }, Math.min(every, this.timeoutMs));
      this.pongDeadline.unref?.();
    }, every);
    this.pingTimer.unref?.();
  }

  private stopKeepalive(): void {
    if (this.pingTimer) clearInterval(this.pingTimer);
    if (this.pongDeadline) clearTimeout(this.pongDeadline);
    this.pingTimer = undefined;
    this.pongDeadline = undefined;
  }

  private onClosed(code: number, reason: string): void {
    if (this.closed) return;
    this.closed = true;
    this.stopKeepalive();
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(new EtpError(`ETP: connection closed before ${p.name} was answered (${code}${reason ? ` ${reason}` : ''})`, 26));
    }
    this.pending.clear();
    for (const fn of this.closeListeners) fn(code, reason);
  }

  /** Waits until the socket's send queue is below the high-water mark. */
  private async drain(): Promise<void> {
    const hwm = this.opts.highWaterMarkBytes ?? DEFAULT_HWM;
    const deadline = Date.now() + this.timeoutMs;
    while (this.ws && !this.closed && this.ws.bufferedAmount > hwm) {
      if (Date.now() > deadline) throw new EtpError('ETP: the socket did not drain in time (peer not reading)', 24);
      await new Promise((r) => setTimeout(r, 5));
    }
  }

  private send(name: string, body: unknown, correlationId = 0, flags = 0): number {
    if (!this.ws || this.closed) throw new EtpError('ETP: not connected', 8);
    const messageId = this.nextId++;
    const bytes = encodeMessage12(name, body, { correlationId, messageId, messageFlags: flags }, { compress: this.compress && name !== 'Core.RequestSession' });
    this.ws.send(bytes);
    this.stats.bytesOut += bytes.length;
    this.stats.messagesOut++;
    return messageId;
  }

  /** Sends and collects every reply correlated to it, until the final part. Rejects on a ProtocolException with no other parts. */
  private async request(name: string, body: unknown, timeoutMs = this.timeoutMs): Promise<Etp12Message[]> {
    const { parts, errors, error } = await this.requestRaw(name, body, timeoutMs);
    if (error && !parts.length) throw error;
    if (!parts.length && Object.keys(errors).length) {
      const first = Object.values(errors)[0];
      throw new EtpError(`ETP: ${name} failed: ${first.message}`, first.code, messageInfo(name).protocol, errors);
    }
    return parts;
  }

  /** Like `request`, but per-item errors (a missing uri among several) are returned instead of thrown. */
  private async requestWithErrors(name: string, body: unknown, timeoutMs = this.timeoutMs): Promise<{ parts: Etp12Message[]; errors: Record<string, { code: number; message: string }> }> {
    const { parts, errors, error } = await this.requestRaw(name, body, timeoutMs);
    if (error && !parts.length && !Object.keys(errors).length) throw error;
    return { parts, errors };
  }

  private async requestRaw(name: string, body: unknown, timeoutMs: number): Promise<{ parts: Etp12Message[]; errors: Record<string, { code: number; message: string }>; error?: EtpError }> {
    await this.drain();
    const id = this.send(name, body);
    const all = await new Promise<Etp12Message[]>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new EtpError(`ETP: no reply to ${name} within ${timeoutMs} ms`, 26, messageInfo(name).protocol));
      }, timeoutMs);
      this.pending.set(id, { name, parts: [], resolve, reject, timer });
    });
    const parts: Etp12Message[] = [];
    const errors: Record<string, { code: number; message: string }> = {};
    let error: EtpError | undefined;
    for (const m of all) {
      if (m.name !== 'Core.ProtocolException') {
        parts.push(m);
        continue;
      }
      const b = m.body as { error: { code: number; message: string } | null; errors: Record<string, { code: number; message: string }> };
      Object.assign(errors, b.errors ?? {});
      if (b.error) error = new EtpError(`ETP error ${b.error.code}${ETP_ERRORS[b.error.code] ? ` ${ETP_ERRORS[b.error.code]}` : ''}: ${b.error.message}`, b.error.code, m.header.protocol, errors);
    }
    if (!error && Object.keys(errors).length && !parts.length) {
      const first = Object.values(errors)[0];
      error = new EtpError(`ETP error ${first.code}: ${first.message}`, first.code, messageInfo(name).protocol, errors);
    }
    return { parts, errors, error };
  }

  private onFrame(data: ArrayBuffer | string): void {
    if (typeof data === 'string') return; // ETP is binary; a text frame is noise
    if (data.byteLength > this.maxMessageBytes) {
      this.ws?.close(4009, 'message too large');
      return;
    }
    let m: Etp12Message;
    try {
      m = decodeMessage12(new Uint8Array(data));
    } catch (e) {
      // A frame we cannot read: report, drop, carry on. If it was a reply, its request times out.
      for (const fn of this.errorListeners) fn(new EtpError(`ETP: undecodable message (${(e as Error).message})`, 19));
      return;
    }
    this.stats.bytesIn += data.byteLength;
    this.stats.messagesIn++;
    switch (m.name) {
      case 'ChannelSubscribe.ChannelData':
      case 'ChannelSubscribe.RangeReplaced': {
        const items = (m.body.data as unknown[]).map(toDataItem);
        if (items.length) for (const fn of this.dataListeners) fn(items);
        return;
      }
      case 'ChannelSubscribe.SubscriptionsStopped': {
        // The answer to our own UnsubscribeChannels (correlated) or the store stopping subscriptions on its own.
        if (!this.pending.has(m.header.correlationId)) {
          const b = m.body as { reason: string; channelIds: Record<string, number> };
          const ev = { reason: b.reason, channelIds: Object.values(b.channelIds ?? {}) };
          for (const fn of this.stoppedListeners) fn(ev);
          return;
        }
        break;
      }
      case 'ChannelSubscribe.ChannelsTruncated': {
        const b = m.body as { channels: Array<{ channelId: number; newEndIndex: { item: unknown } }> };
        const ev = b.channels.map((c) => ({ channelId: c.channelId, newEndIndex: rawIndex(c.newEndIndex) }));
        for (const fn of this.truncatedListeners) fn(ev);
        return;
      }
      case 'Core.Ping':
        try {
          this.send('Core.Pong', { currentDateTime: etp12Now() }, m.header.messageId);
        } catch {
          // closing
        }
        return;
      case 'Core.Pong':
        if (this.pongDeadline) clearTimeout(this.pongDeadline);
        this.pongDeadline = undefined;
        return;
      case 'Core.CloseSession':
        this.ws?.close(1000, 'server closed the session');
        return;
      case 'Core.Acknowledge':
        return;
    }
    if (m.header.messageFlags & FLAGS.ACKNOWLEDGE) {
      try {
        this.send('Core.Acknowledge', {}, m.header.messageId);
      } catch {
        // closing
      }
    }
    const p = this.pending.get(m.header.correlationId);
    if (!p) {
      if (m.name === 'Core.ProtocolException') {
        const b = m.body as { error: { code: number; message: string } | null };
        if (b.error) for (const fn of this.errorListeners) fn(new EtpError(`ETP error ${b.error.code}: ${b.error.message}`, b.error.code, m.header.protocol));
      }
      return;
    }
    p.parts.push(m);
    if (isFinalPart(m.name, m.header.messageFlags)) {
      clearTimeout(p.timer);
      this.pending.delete(m.header.correlationId);
      p.resolve(p.parts);
    }
  }
}

// ------------------------------------------------------------- converters

function toResource(raw: unknown): Resource12 {
  const r = raw as Record<string, unknown>;
  const uri = String(r.uri ?? '');
  return {
    uri,
    name: String(r.name ?? ''),
    dataObjectType: dataObjectTypeOf(uri),
    alternateUris: (r.alternateUris as string[]) ?? [],
    sourceCount: (r.sourceCount as number | null) ?? null,
    targetCount: (r.targetCount as number | null) ?? null,
    lastChanged: Number(r.lastChanged ?? 0),
    storeLastWrite: Number(r.storeLastWrite ?? 0),
    storeCreated: Number(r.storeCreated ?? 0),
    activeStatus: (r.activeStatus as 'Active' | 'Inactive') ?? 'Inactive',
    customData: unwrapDataValues(r.customData as Record<string, unknown>),
  };
}

function toChannelMetadata(raw: unknown): ChannelMetadata12 {
  const c = raw as Record<string, unknown>;
  const indexes = ((c.indexes as Array<Record<string, unknown>>) ?? []).map((ix) => {
    const interval = ix.interval as { startIndex: { item: unknown }; endIndex: { item: unknown }; uom: string; depthDatum: string } | undefined;
    return {
      kind: (ix.indexKind as IndexMetadata12['kind']) ?? 'DateTime',
      uom: String(ix.uom ?? interval?.uom ?? ''),
      direction: (ix.direction as IndexMetadata12['direction']) ?? 'Increasing',
      name: String(ix.name ?? ''),
      depthDatum: String(ix.depthDatum ?? ''),
      start: interval ? rawIndex(interval.startIndex) : null,
      end: interval ? rawIndex(interval.endIndex) : null,
    };
  });
  return {
    id: Number(c.id),
    uri: String(c.uri ?? ''),
    name: String(c.channelName ?? ''),
    dataKind: String(c.dataKind ?? ''),
    uom: String(c.uom ?? ''),
    depthDatum: String(c.depthDatum ?? ''),
    status: (c.status as 'Active' | 'Inactive') ?? 'Inactive',
    source: String(c.source ?? ''),
    indexes,
    customData: unwrapDataValues(c.customData as Record<string, unknown>),
  };
}

/** An IndexValue's raw number: the long or double, or a pass-indexed depth's depth. */
export function rawIndex(v: { item: unknown } | null | undefined): number | null {
  const item = v?.item;
  if (item === null || item === undefined) return null;
  if (typeof item === 'number') return item;
  if (typeof item === 'object' && 'depth' in (item as Record<string, unknown>)) return Number((item as { depth: number }).depth);
  return null;
}

/** Picks the IndexValue branch for a raw number: long for time indexes (integers), double for depth. */
function indexBranch(v: number, meta?: ChannelMetadata12): { $branch: string; value: number } {
  const kind = meta?.indexes[0]?.kind;
  const isTime = kind === 'DateTime' || kind === 'ElapsedTime' || (kind === undefined && Number.isInteger(v) && Math.abs(v) > 1e12);
  return isTime ? { $branch: 'long', value: Math.round(v) } : { $branch: 'double', value: v };
}

function toDataItem(raw: unknown): DataItem12 {
  const d = raw as { channelId: number; indexes: Array<{ item: unknown }>; value: { item: unknown } };
  const indexes = d.indexes.map((ix) => rawIndex(ix) ?? NaN);
  return { channelId: d.channelId, index: indexes[0] ?? NaN, indexes, value: unwrapDataValue(d.value) };
}

function toDataValue(v: unknown): { item: unknown } {
  if (v === undefined) return { item: null };
  if (typeof v === 'number') return { item: Number.isInteger(v) ? { $branch: 'double', value: v } : v };
  if (Array.isArray(v)) return { item: { $branch: typeof v[0] === 'string' ? 'ArrayOfString' : 'ArrayOfDouble', value: { values: v } } };
  return { item: v };
}

function concat(parts: Uint8Array[]): Uint8Array {
  if (parts.length === 1) return parts[0];
  let n = 0;
  for (const p of parts) n += p.length;
  const out = new Uint8Array(n);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

// ------------------------------------------------- server capabilities

export interface ServerCapabilities12 {
  /** Sub-protocols the server lists, e.g. ["energistics-tp", "etp12.energistics.org"]. */
  versions: string[];
  applicationName?: string;
  applicationVersion?: string;
  contact?: Record<string, string>;
  supportedCompression?: string[];
  supportedEncodings?: string[];
  supportedFormats?: string[];
  supportedDataObjects?: string[];
  supportedProtocols?: Array<{ protocol: number; name: string; role: string; version: string }>;
  endpointCapabilities?: Record<string, unknown>;
}

/**
 * Reads the server's `.well-known/etp-server-capabilities` document (ETP 1.2 section 3.3): which ETP
 * versions it speaks and, for 1.2, what it supports, without opening a session. Uses the same host as
 * the WebSocket URL over http(s).
 */
export async function fetchServerCapabilities(wsUrl: string, opts: { auth?: Etp12Auth; username?: string; password?: string; dispatcher?: unknown; timeoutMs?: number } = {}): Promise<ServerCapabilities12> {
  const u = new URL(wsUrl);
  u.protocol = u.protocol === 'wss:' ? 'https:' : 'http:';
  u.pathname = '/.well-known/etp-server-capabilities';
  u.search = '';
  const headers: Record<string, string> = {};
  const authorization = await authorizationHeader(opts.auth, opts.username, opts.password);
  if (authorization) headers.Authorization = authorization;
  const init = { headers, signal: AbortSignal.timeout(opts.timeoutMs ?? 10_000), ...(opts.dispatcher ? { dispatcher: opts.dispatcher } : {}) } as RequestInit;
  const versionsUrl = new URL(u);
  versionsUrl.searchParams.set('GetVersions', 'true');
  const vr = await fetch(versionsUrl, init);
  if (!vr.ok) {
    const refused = vr.status === 401 || vr.status === 403;
    if (refused && opts.auth?.type === 'bearer') opts.auth.rejected?.();
    throw new EtpError(`ETP: ${versionsUrl} answered HTTP ${vr.status}`, refused ? 27 : 6);
  }
  const versions = (await vr.json()) as string[];
  const out: ServerCapabilities12 = { versions: Array.isArray(versions) ? versions.map(String) : [] };
  if (!out.versions.includes(ETP12_SUBPROTOCOL)) return out;
  const capUrl = new URL(u);
  capUrl.searchParams.set('GetVersion', ETP12_SUBPROTOCOL);
  const cr = await fetch(capUrl, init);
  if (!cr.ok) return out;
  const c = (await cr.json()) as Record<string, unknown>;
  out.applicationName = c.applicationName as string | undefined;
  out.applicationVersion = c.applicationVersion as string | undefined;
  out.contact = c.contactInformation as Record<string, string> | undefined;
  out.supportedCompression = c.supportedCompression as string[] | undefined;
  out.supportedEncodings = c.supportedEncodings as string[] | undefined;
  out.supportedFormats = c.supportedFormats as string[] | undefined;
  out.supportedDataObjects = ((c.supportedDataObjects as Array<{ qualifiedType: string }>) ?? []).map((d) => d.qualifiedType);
  out.supportedProtocols = ((c.supportedProtocols as Array<{ protocol: number; role: string; protocolVersion: { major: number; minor: number } }>) ?? []).map((p) => ({ protocol: p.protocol, name: protocolName(p.protocol), role: p.role, version: `${p.protocolVersion?.major ?? 1}.${p.protocolVersion?.minor ?? 2}` }));
  out.endpointCapabilities = unwrapDataValues(c.endpointCapabilities as Record<string, unknown>);
  return out;
}
