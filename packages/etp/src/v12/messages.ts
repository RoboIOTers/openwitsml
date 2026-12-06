import { gunzipSync, gzipSync } from 'node:zlib';
import { AvroReader, AvroRegistry, AvroWriter, type AvroSchema, type Codec } from '../avro.js';
import { ETP12_MESSAGES, ETP12_PROTOCOLS, ETP12_TYPES } from './schema.js';

/**
 * ETP 1.2 messages on the wire: a MessageHeader (five numbers), an optional MessageHeaderExtension
 * when flag 0x20 is set, then the body, gzip-compressed when flag 0x8 is set (compression is
 * negotiated in RequestSession/OpenSession; the header and extension are never compressed).
 *
 * Every codec is compiled once at load; encoding or decoding a message is a handful of closure calls.
 */

export const FLAGS = {
  /** This message is one part of a multi-part response. */
  MULTIPART: 0x1,
  /** The last part of a multi-part response (or the only part); a request's answer is complete when it arrives. */
  FINAL: 0x2,
  /** The body is empty and was not encoded (ETP 1.1 habit; 1.2 stores still set it on empty parts). */
  NO_DATA: 0x4,
  /** The body is gzip-compressed. */
  COMPRESSED: 0x8,
  /** The sender wants an Acknowledge for this message. */
  ACKNOWLEDGE: 0x10,
  /** A MessageHeaderExtension follows the header. */
  HEADER_EXTENSION: 0x20,
} as const;

export interface EtpHeader {
  protocol: number;
  messageType: number;
  correlationId: number;
  messageId: number;
  messageFlags: number;
}

export interface Etp12Message<T = Record<string, unknown>> {
  /** "Protocol.Message", e.g. "Core.OpenSession"; "unknown(p:t)" for a type outside the catalogue. */
  name: string;
  header: EtpHeader;
  extension?: Record<string, unknown>;
  body: T;
}

export const registry = new AvroRegistry();
for (const t of ETP12_TYPES) registry.register(t as AvroSchema);

const headerCodec: Codec = registry.codec('Energistics.Etp.v12.Datatypes.MessageHeader');
const extensionCodec: Codec = registry.codec('Energistics.Etp.v12.Datatypes.MessageHeaderExtension');

interface MessageInfo {
  name: string;
  protocol: number;
  type: number;
  codec: Codec;
  /** The schema says replies of this type may come in several parts. */
  multipart: boolean;
}

const byName = new Map<string, MessageInfo>();
const byId = new Map<number, MessageInfo>();
for (const [name, m] of Object.entries(ETP12_MESSAGES)) {
  const info: MessageInfo = { name, protocol: m.protocol, type: m.type, codec: registry.codec(m.record), multipart: Boolean((registry.resolve(m.record) as { multipartFlag?: boolean }).multipartFlag) };
  byName.set(name, info);
  byId.set(m.protocol * 10_000 + m.type, info);
}

export function messageInfo(name: string): { protocol: number; type: number; multipart: boolean } {
  const m = byName.get(name);
  if (!m) throw new Error(`ETP 1.2: unknown message ${name}`);
  return { protocol: m.protocol, type: m.type, multipart: m.multipart };
}

/** Whether a decoded message completes the response it belongs to (FIN set, or a single-part message type without the multipart flag). */
export function isFinalPart(name: string, flags: number): boolean {
  if (flags & FLAGS.FINAL) return true;
  if (flags & FLAGS.MULTIPART) return false;
  const m = byName.get(name);
  return m ? !m.multipart : true;
}

/** The name of a protocol number ("Core", "ChannelSubscribe", …) or the number as text. */
export function protocolName(protocol: number): string {
  const e = Object.entries(ETP12_PROTOCOLS).find(([, n]) => n === protocol);
  return e ? e[0] : String(protocol);
}

export interface EncodeOptions {
  /** gzip the body (only after the server agreed to gzip in OpenSession). Bodies under 512 bytes are left as they are. */
  compress?: boolean;
  extension?: Record<string, unknown>;
}

/** Encodes one message (header, optional extension, body) as the bytes of a WebSocket binary frame. */
export function encodeMessage12(name: string, body: unknown, header: Omit<EtpHeader, 'protocol' | 'messageType'>, opts: EncodeOptions = {}): Uint8Array {
  const m = byName.get(name);
  if (!m) throw new Error(`ETP 1.2: unknown message ${name}`);
  let flags = header.messageFlags;
  const bodyWriter = new AvroWriter();
  m.codec.write(bodyWriter, body ?? {});
  let bodyBytes = bodyWriter.bytes();
  if (opts.compress && bodyBytes.length >= 512) {
    bodyBytes = new Uint8Array(gzipSync(bodyBytes));
    flags |= FLAGS.COMPRESSED;
  }
  if (opts.extension) flags |= FLAGS.HEADER_EXTENSION;
  const w = new AvroWriter();
  headerCodec.write(w, { protocol: m.protocol, messageType: m.type, correlationId: header.correlationId, messageId: header.messageId, messageFlags: flags });
  if (opts.extension) extensionCodec.write(w, { extension: wrapDataValues(opts.extension) });
  w.raw(bodyBytes);
  return w.bytes();
}

/** Decodes a binary frame into header, message name and body. Unknown message types keep an empty body. */
export function decodeMessage12(bytes: Uint8Array): Etp12Message {
  const r = new AvroReader(bytes);
  const header = headerCodec.read(r) as EtpHeader;
  let extension: Record<string, unknown> | undefined;
  if (header.messageFlags & FLAGS.HEADER_EXTENSION) extension = unwrapDataValues((extensionCodec.read(r) as { extension: Record<string, unknown> }).extension);
  const m = byId.get(header.protocol * 10_000 + header.messageType);
  if (!m) return { name: `unknown(${header.protocol}:${header.messageType})`, header, extension, body: {} };
  if (header.messageFlags & FLAGS.NO_DATA || r.remaining === 0) return { name: m.name, header, extension, body: {} };
  let bodyReader = r;
  if (header.messageFlags & FLAGS.COMPRESSED) bodyReader = new AvroReader(new Uint8Array(gunzipSync(bytes.subarray(r.pos))));
  const body = m.codec.read(bodyReader) as Record<string, unknown>;
  return { name: m.name, header, extension, body };
}

// --------------------------------------------------------------- DataValue

/** A plain value as the ETP `DataValue` record (`{ item: … }`), picking the long branch for integers. */
export function dataValue(v: unknown): { item: unknown } {
  if (typeof v === 'number' && Number.isInteger(v)) return { item: { $branch: 'long', value: v } };
  return { item: v };
}

/** `{ k: value }` → `{ k: { item: value } }`, for capability maps. */
export function wrapDataValues(m: Record<string, unknown>): Record<string, { item: unknown }> {
  const out: Record<string, { item: unknown }> = {};
  for (const [k, v] of Object.entries(m)) out[k] = dataValue(v);
  return out;
}

/** `{ k: { item: value } }` → `{ k: value }`; `ArrayOf*` records become plain arrays. */
export function unwrapDataValues(m: Record<string, unknown> | undefined | null): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!m) return out;
  for (const [k, v] of Object.entries(m)) out[k] = unwrapDataValue(v);
  return out;
}

export function unwrapDataValue(v: unknown): unknown {
  if (v === null || typeof v !== 'object') return v;
  const item = (v as { item?: unknown }).item;
  if (item !== null && typeof item === 'object' && 'values' in (item as Record<string, unknown>)) return (item as { values: unknown[] }).values;
  return item === undefined ? v : item;
}

// --------------------------------------------------------------------- Uuid

const HEX = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, '0'));

/** 16 bytes → canonical "8-4-4-4-12" text. */
export function uuidToString(b: Uint8Array): string {
  if (b.length !== 16) return '';
  let s = '';
  for (let i = 0; i < 16; i++) {
    if (i === 4 || i === 6 || i === 8 || i === 10) s += '-';
    s += HEX[b[i]];
  }
  return s;
}

/** Canonical uuid text (dashes optional) → 16 bytes. */
export function uuidFromString(s: string): Uint8Array {
  const hex = s.replace(/-/g, '');
  if (!/^[0-9a-fA-F]{32}$/.test(hex)) throw new Error(`ETP: "${s}" is not a uuid`);
  const out = new Uint8Array(16);
  for (let i = 0; i < 16; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

export function newUuid(): Uint8Array {
  return uuidFromString(crypto.randomUUID());
}

// --------------------------------------------------------------------- time

/** ETP time (microseconds since 1970) → ISO 8601 with millisecond precision. */
export function etp12TimeToIso(us: number): string {
  return new Date(Math.round(us / 1000)).toISOString();
}

/** ISO 8601 or epoch milliseconds → ETP microseconds. */
export function isoToEtp12Time(iso: string | number): number {
  const ms = typeof iso === 'number' ? iso : Date.parse(iso);
  if (!Number.isFinite(ms)) throw new Error(`ETP: "${iso}" is not a time`);
  return ms * 1000;
}

/** Now, in ETP microseconds. */
export function etp12Now(): number {
  return Date.now() * 1000;
}
