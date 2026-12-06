import { createHash, randomBytes } from 'node:crypto';
import type { IncomingMessage, Server } from 'node:http';
import { createServer } from 'node:http';
import type { Socket } from 'node:net';

/**
 * A small WebSocket server (RFC 6455) on node:http, enough for an ETP endpoint: the opening
 * handshake with sub-protocol selection, masked client frames, fragmentation, ping/pong and the
 * closing handshake. It carries the test suite's ETP 1.2 store and the replay simulator, so the
 * package needs no WebSocket dependency: Node's built-in WebSocket is the client side.
 *
 * Not for the open internet: no per-message deflate, no origin checks, one process.
 */

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

export interface WsServerOptions {
  /** Sub-protocols offered, in order of preference; the first one the client also lists is chosen. */
  subprotocols?: string[];
  /** Only this path is upgraded (default: any). */
  path?: string;
  /** Largest message accepted, in bytes (default 64 MiB); larger ones close the socket with 1009. */
  maxMessageBytes?: number;
  /** Decide on the handshake; return false to refuse with 401 (e.g. a bad Authorization header). */
  authorize?: (req: IncomingMessage) => boolean;
  /** Plain HTTP requests (not upgrades), e.g. the `.well-known` capabilities document. */
  onRequest?: (req: IncomingMessage, res: import('node:http').ServerResponse) => void;
}

export type WsListener<T extends unknown[]> = (...args: T) => void;

export class WsSocket {
  private buffer: Buffer = Buffer.alloc(0);
  private fragments: Buffer[] = [];
  private fragmentOpcode = 0;
  private closed = false;
  private closeSent = false;
  private readonly messageListeners = new Set<WsListener<[data: Uint8Array, isText: boolean]>>();
  private readonly closeListeners = new Set<WsListener<[code: number, reason: string]>>();
  private readonly pongListeners = new Set<WsListener<[data: Uint8Array]>>();

  constructor(
    private readonly socket: Socket,
    readonly protocol: string,
    private readonly maxMessageBytes: number,
  ) {
    socket.on('data', (chunk: Buffer) => this.onData(chunk));
    socket.on('close', () => this.finish(1006, ''));
    socket.on('error', () => this.finish(1006, ''));
    socket.setNoDelay(true);
  }

  onMessage(fn: WsListener<[data: Uint8Array, isText: boolean]>): () => void {
    this.messageListeners.add(fn);
    return () => this.messageListeners.delete(fn);
  }

  onClose(fn: WsListener<[code: number, reason: string]>): () => void {
    this.closeListeners.add(fn);
    return () => this.closeListeners.delete(fn);
  }

  onPong(fn: WsListener<[data: Uint8Array]>): () => void {
    this.pongListeners.add(fn);
    return () => this.pongListeners.delete(fn);
  }

  get isClosed(): boolean {
    return this.closed;
  }

  /** Bytes queued in the kernel-facing buffer and not yet flushed: the backpressure signal. */
  get bufferedAmount(): number {
    return this.socket.writableLength;
  }

  send(data: Uint8Array | string): void {
    if (this.closed || this.closeSent) return;
    const isText = typeof data === 'string';
    const payload = isText ? Buffer.from(data, 'utf8') : Buffer.from(data.buffer, data.byteOffset, data.byteLength);
    this.socket.write(frame(isText ? 0x1 : 0x2, payload));
  }

  ping(data: Uint8Array = new Uint8Array(0)): void {
    if (this.closed) return;
    this.socket.write(frame(0x9, Buffer.from(data)));
  }

  close(code = 1000, reason = ''): void {
    if (this.closed || this.closeSent) return;
    this.closeSent = true;
    const r = Buffer.from(reason, 'utf8');
    const p = Buffer.alloc(2 + r.length);
    p.writeUInt16BE(code, 0);
    r.copy(p, 2);
    this.socket.write(frame(0x8, p));
    // Give the peer a moment to answer the close; then tear down regardless.
    setTimeout(() => this.socket.destroy(), 1000).unref();
  }

  /** Drops the TCP connection at once, without a closing handshake (used to test peers' recovery). */
  terminate(): void {
    this.socket.destroy();
  }

  private finish(code: number, reason: string): void {
    if (this.closed) return;
    this.closed = true;
    for (const fn of this.closeListeners) fn(code, reason);
  }

  private onData(chunk: Buffer): void {
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
    for (;;) {
      const f = parseFrame(this.buffer);
      if (!f) return;
      if (f.error) return this.fail(f.error.code, f.error.reason);
      this.buffer = this.buffer.subarray(f.length);
      this.onFrame(f.fin, f.opcode, f.payload);
      if (this.closed) return;
    }
  }

  private fail(code: number, reason: string): void {
    this.close(code, reason);
    this.finish(code, reason);
  }

  private onFrame(fin: boolean, opcode: number, payload: Buffer): void {
    switch (opcode) {
      case 0x0: // continuation
        if (!this.fragments.length) return this.fail(1002, 'continuation without a start');
        this.fragments.push(payload);
        if (this.fragmentsSize() > this.maxMessageBytes) return this.fail(1009, 'message too large');
        if (fin) {
          const data = Buffer.concat(this.fragments);
          const isText = this.fragmentOpcode === 0x1;
          this.fragments = [];
          this.emit(data, isText);
        }
        return;
      case 0x1:
      case 0x2:
        if (this.fragments.length) return this.fail(1002, 'new message inside a fragmented one');
        if (payload.length > this.maxMessageBytes) return this.fail(1009, 'message too large');
        if (!fin) {
          this.fragmentOpcode = opcode;
          this.fragments.push(payload);
          return;
        }
        return this.emit(payload, opcode === 0x1);
      case 0x8: {
        const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1005;
        const reason = payload.length > 2 ? payload.subarray(2).toString('utf8') : '';
        if (!this.closeSent) {
          this.closeSent = true;
          this.socket.write(frame(0x8, payload.subarray(0, Math.min(payload.length, 125))));
        }
        this.socket.end();
        return this.finish(code, reason);
      }
      case 0x9:
        if (!this.closed && !this.closeSent) this.socket.write(frame(0xa, payload));
        return;
      case 0xa:
        for (const fn of this.pongListeners) fn(payload);
        return;
      default:
        return this.fail(1002, `unknown opcode ${opcode}`);
    }
  }

  private fragmentsSize(): number {
    let n = 0;
    for (const f of this.fragments) n += f.length;
    return n;
  }

  private emit(data: Buffer, isText: boolean): void {
    for (const fn of this.messageListeners) fn(new Uint8Array(data.buffer, data.byteOffset, data.byteLength), isText);
  }
}

interface ParsedFrame {
  fin: boolean;
  opcode: number;
  payload: Buffer;
  /** Total bytes consumed. */
  length: number;
  error?: { code: number; reason: string };
}

function parseFrame(buf: Buffer): ParsedFrame | undefined {
  if (buf.length < 2) return undefined;
  const b0 = buf[0];
  const b1 = buf[1];
  const fin = (b0 & 0x80) !== 0;
  if (b0 & 0x70) return { fin, opcode: 0, payload: Buffer.alloc(0), length: 0, error: { code: 1002, reason: 'reserved bits set' } };
  const opcode = b0 & 0x0f;
  const masked = (b1 & 0x80) !== 0;
  let len = b1 & 0x7f;
  let off = 2;
  if (len === 126) {
    if (buf.length < 4) return undefined;
    len = buf.readUInt16BE(2);
    off = 4;
  } else if (len === 127) {
    if (buf.length < 10) return undefined;
    const hi = buf.readUInt32BE(2);
    const lo = buf.readUInt32BE(6);
    if (hi > 0x1fffff) return { fin, opcode, payload: Buffer.alloc(0), length: 0, error: { code: 1009, reason: 'frame too large' } };
    len = hi * 0x100000000 + lo;
    off = 10;
  }
  if (!masked) return { fin, opcode, payload: Buffer.alloc(0), length: 0, error: { code: 1002, reason: 'client frames must be masked' } };
  if (buf.length < off + 4 + len) return undefined;
  const mask = buf.subarray(off, off + 4);
  off += 4;
  const payload = Buffer.allocUnsafe(len);
  for (let i = 0; i < len; i++) payload[i] = buf[off + i] ^ mask[i & 3];
  return { fin, opcode, payload, length: off + len };
}

/** A server→client frame: never masked. */
function frame(opcode: number, payload: Buffer): Buffer {
  const len = payload.length;
  let head: Buffer;
  if (len < 126) {
    head = Buffer.alloc(2);
    head[1] = len;
  } else if (len < 0x10000) {
    head = Buffer.alloc(4);
    head[1] = 126;
    head.writeUInt16BE(len, 2);
  } else {
    head = Buffer.alloc(10);
    head[1] = 127;
    head.writeUInt32BE(Math.floor(len / 0x100000000), 2);
    head.writeUInt32BE(len >>> 0, 6);
  }
  head[0] = 0x80 | opcode;
  return Buffer.concat([head, payload]);
}

export class WsServer {
  readonly http: Server;
  private readonly sockets = new Set<WsSocket>();
  private readonly connectionListeners = new Set<WsListener<[socket: WsSocket, req: IncomingMessage]>>();

  constructor(private readonly opts: WsServerOptions = {}) {
    this.http = createServer((req, res) => {
      if (opts.onRequest) return opts.onRequest(req, res);
      res.statusCode = 426;
      res.setHeader('upgrade', 'websocket');
      res.end('WebSocket endpoint');
    });
    this.http.on('upgrade', (req, socket, head) => this.upgrade(req, socket as Socket, head));
  }

  onConnection(fn: WsListener<[socket: WsSocket, req: IncomingMessage]>): () => void {
    this.connectionListeners.add(fn);
    return () => this.connectionListeners.delete(fn);
  }

  /** Starts listening; resolves with the port (useful with port 0). */
  listen(port = 0, host = '127.0.0.1'): Promise<number> {
    return new Promise((resolve, reject) => {
      this.http.once('error', reject);
      this.http.listen(port, host, () => {
        const a = this.http.address();
        resolve(typeof a === 'object' && a ? a.port : port);
      });
    });
  }

  get clients(): ReadonlySet<WsSocket> {
    return this.sockets;
  }

  async close(): Promise<void> {
    for (const s of this.sockets) s.close(1001, 'server shutting down');
    await new Promise<void>((resolve) => this.http.close(() => resolve()));
    for (const s of this.sockets) s.terminate();
  }

  private upgrade(req: IncomingMessage, socket: Socket, head: Buffer): void {
    const refuse = (status: number, text: string) => {
      socket.write(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
      socket.destroy();
    };
    const key = req.headers['sec-websocket-key'];
    if (req.headers.upgrade?.toLowerCase() !== 'websocket' || typeof key !== 'string') return refuse(400, 'Bad Request');
    if (this.opts.path && (req.url ?? '').split('?')[0] !== this.opts.path) return refuse(404, 'Not Found');
    if (this.opts.authorize && !this.opts.authorize(req)) return refuse(401, 'Unauthorized');
    const offered = String(req.headers['sec-websocket-protocol'] ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    let protocol = '';
    if (this.opts.subprotocols?.length) {
      protocol = this.opts.subprotocols.find((p) => offered.includes(p)) ?? '';
      if (!protocol) return refuse(400, 'Unsupported sub-protocol');
    }
    const accept = createHash('sha1').update(key + GUID).digest('base64');
    const lines = ['HTTP/1.1 101 Switching Protocols', 'Upgrade: websocket', 'Connection: Upgrade', `Sec-WebSocket-Accept: ${accept}`];
    if (protocol) lines.push(`Sec-WebSocket-Protocol: ${protocol}`);
    socket.write(lines.join('\r\n') + '\r\n\r\n');
    const ws = new WsSocket(socket, protocol, this.opts.maxMessageBytes ?? 64 * 1024 * 1024);
    this.sockets.add(ws);
    ws.onClose(() => this.sockets.delete(ws));
    for (const fn of this.connectionListeners) fn(ws, req);
    if (head.length) socket.emit('data', head);
  }
}

/** A random 16-byte value, for tests that need a fresh uuid or mask. */
export function randomUuidBytes(): Uint8Array {
  return new Uint8Array(randomBytes(16));
}
