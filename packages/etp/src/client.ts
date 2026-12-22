import { authorizationHeader, type EtpAuth } from './auth.js';
import { AvroReader, AvroRegistry, decode, encode, type AvroSchema } from './avro.js';
import { ETP11_HEADER_SCHEMA, ETP11_MESSAGES, ETP11_PROTOCOLS } from './schema-v11.js';

/**
 * ETP 1.1 client (the version paired with WITSML 1.4.1.1 data): one WebSocket session with the
 * `energistics-tp` sub-protocol, binary Avro messages (header + body), and the three protocols a rig
 * client needs to watch live data:
 *
 * - Core: RequestSession / OpenSession / CloseSession, ProtocolException;
 * - Discovery: GetResources, to walk eml://witsml14/well(…)/wellbore(…)/log(…) and its channels;
 * - ChannelStreaming (server = producer): Start, ChannelDescribe → ChannelMetadata,
 *   ChannelStreamingStart → ChannelData pushed as the store receives it.
 *
 * Uses the WebSocket built into Node ≥ 22 (and browsers); Basic credentials go in the
 * Authorization header, which only Node's WebSocket can send.
 */

export interface EtpHeader {
  protocol: number;
  messageType: number;
  correlationId: number;
  messageId: number;
  messageFlags: number;
}

export interface EtpMessage {
  name: string;
  header: EtpHeader;
  body: Record<string, unknown>;
}

export interface Resource {
  uri: string;
  contentType: string;
  name: string;
  channelSubscribable: boolean;
  resourceType: string;
  hasChildren: number;
  uuid: string | null;
  lastChanged: number;
  objectNotifiable: boolean;
  customData: Record<string, string>;
}

export interface IndexMetadata {
  indexType: 'Time' | 'Depth';
  uom: string;
  direction: 'Increasing' | 'Decreasing';
  mnemonic: string | null;
  scale: number;
}

export interface ChannelMetadata {
  channelUri: string;
  channelId: number;
  channelName: string;
  dataType: string;
  uom: string;
  startIndex: number | null;
  endIndex: number | null;
  description: string;
  status: 'Active' | 'Inactive' | 'Closed';
  indexes: IndexMetadata[];
}

export interface DataItem {
  channelId: number;
  /** Raw ETP index values: time in microseconds since 1970, depth scaled by 10^scale. */
  indexes: number[];
  value: unknown;
}

export interface EtpClientOptions {
  url: string;
  /** Basic or Bearer; `username`/`password` are the Basic shorthand. */
  auth?: EtpAuth;
  username?: string;
  password?: string;
  applicationName?: string;
  applicationVersion?: string;
  /** Milliseconds to wait for a reply (default 15 s). */
  timeoutMs?: number;
  /** Node only: an undici dispatcher (proxy, CA bundle, insecure TLS), as the daemon builds for its SOAP calls. */
  dispatcher?: unknown;
}

const FLAG_MULTIPART = 0x1;
const FLAG_FINAL = 0x2;

const registry = new AvroRegistry();
registry.register(ETP11_HEADER_SCHEMA as AvroSchema);
const byId = new Map<string, string>();
for (const [name, m] of Object.entries(ETP11_MESSAGES)) {
  registry.register(m.schema as AvroSchema);
  byId.set(`${m.protocol}:${m.type}`, name);
}

/** Encodes one ETP message (header + body) as the bytes of a WebSocket binary frame. */
export function encodeMessage(name: string, body: Record<string, unknown>, header: Omit<EtpHeader, 'protocol' | 'messageType'>): Uint8Array {
  const m = ETP11_MESSAGES[name];
  if (!m) throw new Error(`ETP: unknown message ${name}`);
  const w = encode(ETP11_HEADER_SCHEMA as AvroSchema, { ...header, protocol: m.protocol, messageType: m.type }, registry);
  encode(m.schema as AvroSchema, body, registry, w);
  return w.bytes();
}

/** Decodes a binary frame into header, message name and body. */
export function decodeMessage(bytes: Uint8Array): EtpMessage {
  const r = new AvroReader(bytes);
  const header = decode(ETP11_HEADER_SCHEMA as AvroSchema, r, registry) as unknown as EtpHeader;
  const name = byId.get(`${header.protocol}:${header.messageType}`);
  if (!name) return { name: `unknown(${header.protocol}:${header.messageType})`, header, body: {} };
  const flagsNoData = (header.messageFlags & 0x4) !== 0;
  const body = flagsNoData || r.pos >= bytes.length ? {} : (decode(ETP11_MESSAGES[name].schema as AvroSchema, r, registry) as Record<string, unknown>);
  return { name, header, body };
}

/** ETP time index (microseconds since 1970) → ISO 8601. */
export function etpTimeToIso(us: number): string {
  return new Date(us / 1000).toISOString();
}

/** ETP depth index → a number in the index's unit. */
export function etpDepth(raw: number, scale: number): number {
  return raw / 10 ** scale;
}

type Pending = { parts: EtpMessage[]; resolve: (m: EtpMessage[]) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> };

export class EtpClient {
  private ws?: WebSocket;
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private readonly dataListeners = new Set<(items: DataItem[]) => void>();
  private readonly metaListeners = new Set<(channels: ChannelMetadata[]) => void>();
  private readonly closeListeners = new Set<(code: number, reason: string) => void>();
  private closed = false;
  session?: { sessionId: string; applicationName: string; protocols: Array<{ protocol: number; role: string; version: string }> };
  readonly channels = new Map<number, ChannelMetadata>();

  constructor(private readonly opts: EtpClientOptions) {}

  /** Opens the socket and the ETP session. Resolves with the server's OpenSession. */
  async connect(): Promise<NonNullable<EtpClient['session']>> {
    const headers: Record<string, string> = {};
    const authorization = await authorizationHeader(this.opts.auth, this.opts.username, this.opts.password);
    if (authorization) headers.Authorization = authorization;
    const Ctor = WebSocket as unknown as new (url: string, init: { protocols: string[]; headers: Record<string, string>; dispatcher?: unknown }) => WebSocket;
    const ws = new Ctor(this.opts.url, { protocols: ['energistics-tp'], headers, ...(this.opts.dispatcher ? { dispatcher: this.opts.dispatcher } : {}) });
    ws.binaryType = 'arraybuffer';
    this.ws = ws;
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener('open', () => resolve(), { once: true });
      ws.addEventListener(
        'error',
        () => {
          if (this.opts.auth?.type === 'bearer') this.opts.auth.rejected?.();
          reject(new Error(`ETP: cannot open ${this.opts.url}`));
        },
        { once: true },
      );
    });
    ws.addEventListener('message', (ev) => this.onFrame(new Uint8Array(ev.data as ArrayBuffer)));
    ws.addEventListener('close', (ev) => {
      this.closed = true;
      for (const p of this.pending.values()) {
        clearTimeout(p.timer);
        p.reject(new Error('ETP: connection closed'));
      }
      this.pending.clear();
      const { code, reason } = ev as { code?: number; reason?: string };
      for (const fn of this.closeListeners) fn(code ?? 0, reason ?? '');
    });
    const v = (major: number, minor: number) => ({ major, minor, revision: 0, patch: 0 });
    const [open] = await this.request('Core.RequestSession', {
      applicationName: this.opts.applicationName ?? 'OpenWITSML',
      applicationVersion: this.opts.applicationVersion ?? '0.1.0',
      requestedProtocols: [
        { protocol: ETP11_PROTOCOLS.ChannelStreaming, protocolVersion: v(1, 1), role: 'producer', protocolCapabilities: {} },
        { protocol: ETP11_PROTOCOLS.Discovery, protocolVersion: v(1, 1), role: 'store', protocolCapabilities: {} },
        { protocol: ETP11_PROTOCOLS.Store, protocolVersion: v(1, 1), role: 'store', protocolCapabilities: {} },
      ],
      supportedObjects: [],
    });
    if (open.name !== 'Core.OpenSession') throw new Error(`ETP: session refused (${open.name}: ${JSON.stringify(open.body).slice(0, 200)})`);
    const b = open.body as { sessionId: string; applicationName: string; supportedProtocols: Array<{ protocol: number; role: string; protocolVersion: { major: number; minor: number } }> };
    this.session = { sessionId: b.sessionId, applicationName: b.applicationName, protocols: b.supportedProtocols.map((p) => ({ protocol: p.protocol, role: p.role, version: `${p.protocolVersion.major}.${p.protocolVersion.minor}` })) };
    return this.session;
  }

  async close(reason = 'client closing'): Promise<void> {
    if (!this.ws || this.closed) return;
    try {
      this.send('Core.CloseSession', { reason });
    } catch {
      // socket already gone
    }
    this.ws.close();
  }

  /** Discovery: the children of a URI ("eml://" for the root, then wells, wellbores, logs, channels). */
  async getResources(uri: string): Promise<Resource[]> {
    const parts = await this.request('Discovery.GetResources', { uri });
    return parts.filter((p) => p.name === 'Discovery.GetResourcesResponse').map((p) => p.body.resource as Resource);
  }

  /** Store: one data object by URI. `data` is the document's bytes, gzipped when `contentEncoding` says so. */
  async getObject(uri: string): Promise<{ resource: Resource; contentEncoding: string; data: Uint8Array }> {
    const parts = await this.request('Store.GetObject', { uri });
    const obj = parts.find((p) => p.name === 'Store.Object');
    if (!obj) throw new Error(`ETP: the store returned no object for ${uri}`);
    return obj.body.dataObject as { resource: Resource; contentEncoding: string; data: Uint8Array };
  }

  /** ChannelStreaming: describe the channels of one or more URIs (a log, or single channels). */
  async describe(uris: string[]): Promise<ChannelMetadata[]> {
    const parts = await this.request('ChannelStreaming.ChannelDescribe', { uris });
    const out = parts.filter((p) => p.name === 'ChannelStreaming.ChannelMetadata').flatMap((p) => p.body.channels as ChannelMetadata[]);
    for (const c of out) this.channels.set(c.channelId, c);
    return out;
  }

  /** ChannelStreaming Start: must precede streaming; limits how fast the producer may send. */
  start(maxMessageRate = 1000, maxDataItems = 10000): void {
    this.send('ChannelStreaming.Start', { maxMessageRate, maxDataItems });
  }

  /**
   * Streams channels from `from`: 'latest' (new values only), a count of recent values, or a raw ETP
   * index (microseconds or scaled depth).
   */
  stream(channelIds: number[], from: 'latest' | { count: number } | { index: number } = 'latest'): void {
    const startIndex = from === 'latest' ? { item: null } : 'count' in from ? { item: { $branch: 'int', value: from.count } } : { item: { $branch: 'long', value: from.index } };
    this.send('ChannelStreaming.ChannelStreamingStart', { channels: channelIds.map((channelId) => ({ channelId, startIndex, receiveChangeNotification: false })) });
  }

  stopStreaming(channelIds: number[]): void {
    this.send('ChannelStreaming.ChannelStreamingStop', { channels: channelIds });
  }

  onData(fn: (items: DataItem[]) => void): () => void {
    this.dataListeners.add(fn);
    return () => this.dataListeners.delete(fn);
  }

  onMetadata(fn: (channels: ChannelMetadata[]) => void): () => void {
    this.metaListeners.add(fn);
    return () => this.metaListeners.delete(fn);
  }

  /** Called once when the socket closes, however that happened (our close(), the server, the network). */
  onClose(fn: (code: number, reason: string) => void): () => void {
    this.closeListeners.add(fn);
    return () => this.closeListeners.delete(fn);
  }

  get isClosed(): boolean {
    return this.closed;
  }

  // ---------------------------------------------------------------- frames

  private send(name: string, body: Record<string, unknown>, correlationId = 0): number {
    if (!this.ws || this.closed) throw new Error('ETP: not connected');
    const messageId = this.nextId++;
    this.ws.send(encodeMessage(name, body, { correlationId, messageId, messageFlags: 0 }));
    return messageId;
  }

  /** Sends and collects every reply correlated to it, until the final part (multi-part aware). */
  /** Why the last unreadable frame could not be decoded, for the timeout message of the request it belonged to. */
  private unreadable?: string;

  private request(name: string, body: Record<string, unknown>): Promise<EtpMessage[]> {
    const id = this.send(name, body);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        const unread = this.unreadable ? ` (a frame from the store could not be read: ${this.unreadable})` : '';
        this.unreadable = undefined;
        reject(new Error(`ETP: no reply to ${name} within ${this.opts.timeoutMs ?? 15000} ms${unread}`));
      }, this.opts.timeoutMs ?? 15000);
      this.pending.set(id, { parts: [], resolve, reject, timer });
    });
  }

  private onFrame(bytes: Uint8Array): void {
    let m: EtpMessage;
    try {
      m = decodeMessage(bytes);
    } catch (e) {
      // A frame we cannot read is dropped, not fatal; the request it answered then times out and says why.
      this.unreadable = e instanceof Error ? e.message : String(e);
      return;
    }
    if (m.name === 'ChannelStreaming.ChannelData') {
      const items = (m.body.data as Array<{ channelId: number; indexes: number[]; value: { item: unknown } }>).map((d) => ({ channelId: d.channelId, indexes: d.indexes, value: d.value?.item }));
      for (const l of this.dataListeners) l(items);
      return;
    }
    if (m.name === 'ChannelStreaming.ChannelMetadata' && !this.pending.has(m.header.correlationId)) {
      const ch = m.body.channels as ChannelMetadata[];
      for (const c of ch) this.channels.set(c.channelId, c);
      for (const l of this.metaListeners) l(ch);
      return;
    }
    const p = this.pending.get(m.header.correlationId);
    if (!p) return;
    if (m.name === 'Core.ProtocolException') {
      // An exception ends the request unless more parts follow (multi-part errors per item).
      const e = m.body as { errorCode: number; errorMessage: string };
      if (!p.parts.length || !(m.header.messageFlags & FLAG_MULTIPART) || m.header.messageFlags & FLAG_FINAL) {
        clearTimeout(p.timer);
        this.pending.delete(m.header.correlationId);
        // "No data" for an empty resource list is not an error for the caller.
        if (m.name === 'Core.ProtocolException' && p.parts.length) return p.resolve(p.parts);
        return p.reject(Object.assign(new Error(`ETP error ${e.errorCode}: ${e.errorMessage}`), { etpCode: e.errorCode }));
      }
      return;
    }
    p.parts.push(m);
    const multipart = (m.header.messageFlags & FLAG_MULTIPART) !== 0;
    const final = (m.header.messageFlags & FLAG_FINAL) !== 0;
    if (!multipart || final) {
      clearTimeout(p.timer);
      this.pending.delete(m.header.correlationId);
      p.resolve(p.parts);
    }
  }
}
