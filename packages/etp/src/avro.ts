/**
 * Avro binary encoding, driven by the schemas ETP publishes (schema-v11.ts, v12/schema.ts). What ETP
 * uses: null, boolean, int, long, float, double, bytes, string, record, enum, array, map, union,
 * fixed, and named-type references (a type defined once and later referred to by name or full name).
 *
 * Schemas are compiled once into reader/writer closures (`compile`), so the hot path, a ChannelData
 * message with thousands of items, never walks the schema tree, looks a type up by name or picks a
 * union branch by string comparison. The compiled codec reads 100,000 items in a few tens of ms.
 *
 * Values in JavaScript:
 * - int, long, float, double → number. A long is exact within ±2^53 (Number.MAX_SAFE_INTEGER), ample for
 *   ETP's microsecond times (about 1.8e15); a store value beyond that would lose low bits silently.
 * - bytes and fixed → Uint8Array. A map → a plain object. An enum → its symbol string.
 * - A union decodes to the plain value. To encode a value whose branch is ambiguous (a number that
 *   could be int, long or double; a record among several record branches), pass
 *   `{ $branch: 'long', value: 42 }`, where the branch is a primitive name or a type's short or full name.
 */

export type AvroSchema = string | AvroSchema[] | AvroComplex;

export interface AvroComplex {
  type: string;
  name?: string;
  namespace?: string;
  fields?: Array<{ name: string; type: AvroSchema; default?: unknown }>;
  items?: AvroSchema;
  values?: AvroSchema;
  symbols?: string[];
  size?: number;
  [k: string]: unknown;
}

/** A compiled schema: reads one value from a reader, writes one value to a writer. */
export interface Codec {
  read(r: AvroReader): unknown;
  write(w: AvroWriter, v: unknown): void;
}

const PRIMITIVES = new Set(['null', 'boolean', 'int', 'long', 'float', 'double', 'bytes', 'string']);
const utf8Decoder = new TextDecoder();
const utf8Encoder = new TextEncoder();
const EMPTY = new Uint8Array(0);

/** Named types collected from every schema registered, by full name and by short name, with their compiled codecs. */
export class AvroRegistry {
  private readonly named = new Map<string, AvroComplex>();
  private readonly codecs = new Map<AvroComplex, Codec>();

  register(schema: AvroSchema, ns = ''): void {
    if (typeof schema === 'string') return;
    if (Array.isArray(schema)) {
      schema.forEach((s) => this.register(s, ns));
      return;
    }
    if (schema.type === 'record' || schema.type === 'enum' || schema.type === 'fixed' || schema.type === 'error') {
      const space = schema.namespace ?? ns;
      const full = schema.name?.includes('.') ? schema.name : space ? `${space}.${schema.name}` : (schema.name ?? '');
      if (!this.named.has(full)) this.named.set(full, schema);
      if (schema.name && !this.named.has(schema.name)) this.named.set(schema.name, schema);
      for (const f of schema.fields ?? []) this.register(f.type, space);
      return;
    }
    if (schema.type === 'array' && schema.items) this.register(schema.items, ns);
    if (schema.type === 'map' && schema.values) this.register(schema.values, ns);
  }

  resolve(name: string): AvroComplex {
    const s = this.named.get(name);
    if (!s) throw new Error(`Avro: unknown type ${name}`);
    return s;
  }

  has(name: string): boolean {
    return this.named.has(name);
  }

  /** The compiled codec of a schema (named types compiled once and shared). */
  codec(schema: AvroSchema): Codec {
    return compile(schema, this);
  }

  /** @internal */
  cached(s: AvroComplex): Codec | undefined {
    return this.codecs.get(s);
  }

  /** @internal */
  cache(s: AvroComplex, c: Codec): void {
    this.codecs.set(s, c);
  }
}

// ------------------------------------------------------------------ writer

export class AvroWriter {
  private buf = new Uint8Array(1024);
  private view = new DataView(this.buf.buffer);
  private pos = 0;

  private ensure(n: number): void {
    if (this.pos + n <= this.buf.length) return;
    let size = this.buf.length * 2;
    while (size < this.pos + n) size *= 2;
    const next = new Uint8Array(size);
    next.set(this.buf.subarray(0, this.pos));
    this.buf = next;
    this.view = new DataView(next.buffer);
  }

  get length(): number {
    return this.pos;
  }

  /** A copy of what has been written. */
  bytes(): Uint8Array {
    return this.buf.slice(0, this.pos);
  }

  /**
   * zig-zag varint. Arithmetic rather than bit operations so values beyond 32 bits stay exact, and the
   * sign bit goes into the first byte directly (never computing 2|v|, which would round for |v| > 2^52),
   * so every integer up to ±2^53 round-trips byte for byte with the reference codecs.
   */
  long(v: number): void {
    if (!Number.isInteger(v)) throw new Error(`Avro: ${v} is not an integer`);
    const neg = v < 0;
    let m = neg ? -v - 1 : v; // 0 .. 2^53, exact
    let b = (m % 64) * 2 + (neg ? 1 : 0); // the low 7 bits of zig-zag(v)
    m = Math.floor(m / 64);
    this.ensure(10);
    const buf = this.buf;
    while (m > 0) {
      buf[this.pos++] = b | 0x80;
      b = m % 0x80;
      m = Math.floor(m / 0x80);
    }
    buf[this.pos++] = b;
  }

  boolean(v: boolean): void {
    this.ensure(1);
    this.buf[this.pos++] = v ? 1 : 0;
  }

  double(v: number): void {
    this.ensure(8);
    this.view.setFloat64(this.pos, v, true);
    this.pos += 8;
  }

  float(v: number): void {
    this.ensure(4);
    this.view.setFloat32(this.pos, v, true);
    this.pos += 4;
  }

  raw(b: Uint8Array): void {
    this.ensure(b.length);
    this.buf.set(b, this.pos);
    this.pos += b.length;
  }

  bytesField(b: Uint8Array): void {
    this.long(b.length);
    this.raw(b);
  }

  string(s: string): void {
    const len = s.length;
    // ASCII fast path: most ETP strings (uris, mnemonics, units) are short ASCII.
    let ascii = true;
    for (let i = 0; i < len; i++) {
      if (s.charCodeAt(i) >= 0x80) {
        ascii = false;
        break;
      }
    }
    if (ascii) {
      this.long(len);
      this.ensure(len);
      for (let i = 0; i < len; i++) this.buf[this.pos++] = s.charCodeAt(i);
      return;
    }
    this.ensure(10 + len * 3);
    // Reserve the longest possible length prefix, encode, then patch the real length in front.
    const encoded = utf8Encoder.encodeInto(s, this.buf.subarray(this.pos + 10));
    const n = encoded.written;
    const lenStart = this.pos;
    this.long(n);
    const lenBytes = this.pos - lenStart;
    if (lenBytes !== 10) this.buf.copyWithin(this.pos, lenStart + 10, lenStart + 10 + n);
    this.pos += n;
  }
}

// ------------------------------------------------------------------ reader

export class AvroReader {
  pos = 0;
  private readonly view: DataView;

  constructor(readonly buf: Uint8Array) {
    this.view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  }

  long(): number {
    const buf = this.buf;
    if (this.pos >= buf.length) throw new Error('Avro: read past the end of the message');
    let b = buf[this.pos++];
    if (b < 0x80) return b % 2 === 0 ? b / 2 : -(b + 1) / 2;
    // The first byte carries the sign (bit 0) and six magnitude bits; the rest is the magnitude, which
    // stays below 2^53 (exact) for any long OpenWITSML can represent.
    const neg = b & 1;
    let m = (b & 0x7f) >> 1;
    let mul = 64;
    for (;;) {
      if (this.pos >= buf.length) throw new Error('Avro: read past the end of the message');
      b = buf[this.pos++];
      m += (b & 0x7f) * mul;
      if (b < 0x80) break;
      mul *= 0x80;
    }
    return neg ? -m - 1 : m;
  }

  boolean(): boolean {
    if (this.pos >= this.buf.length) throw new Error('Avro: read past the end of the message');
    return this.buf[this.pos++] !== 0;
  }

  double(): number {
    const v = this.view.getFloat64(this.pos, true);
    this.pos += 8;
    return v;
  }

  float(): number {
    const v = this.view.getFloat32(this.pos, true);
    this.pos += 4;
    return v;
  }

  raw(n: number): Uint8Array {
    if (n < 0 || this.pos + n > this.buf.length) throw new Error('Avro: read past the end of the message');
    const out = this.buf.slice(this.pos, this.pos + n);
    this.pos += n;
    return out;
  }

  bytesField(): Uint8Array {
    return this.raw(this.long());
  }

  string(): string {
    const n = this.long();
    if (n < 0 || this.pos + n > this.buf.length) throw new Error('Avro: read past the end of the message');
    const buf = this.buf;
    const start = this.pos;
    this.pos += n;
    if (n <= 64) {
      let s = '';
      for (let i = start; i < start + n; i++) {
        const b = buf[i];
        if (b >= 0x80) return utf8Decoder.decode(buf.subarray(start, start + n));
        s += String.fromCharCode(b);
      }
      return s;
    }
    return utf8Decoder.decode(buf.subarray(start, start + n));
  }

  get remaining(): number {
    return this.buf.length - this.pos;
  }
}

// ---------------------------------------------------------------- compiler

const NULL_CODEC: Codec = { read: () => null, write: () => undefined };
const BOOLEAN_CODEC: Codec = { read: (r) => r.boolean(), write: (w, v) => w.boolean(Boolean(v)) };
const LONG_CODEC: Codec = { read: (r) => r.long(), write: (w, v) => w.long(Number(v ?? 0)) };
const FLOAT_CODEC: Codec = { read: (r) => r.float(), write: (w, v) => w.float(Number(v ?? 0)) };
const DOUBLE_CODEC: Codec = { read: (r) => r.double(), write: (w, v) => w.double(Number(v ?? 0)) };
const BYTES_CODEC: Codec = { read: (r) => r.bytesField(), write: (w, v) => w.bytesField(v instanceof Uint8Array ? v : EMPTY) };
const STRING_CODEC: Codec = { read: (r) => r.string(), write: (w, v) => w.string(v === undefined || v === null ? '' : String(v)) };

const PRIMITIVE_CODECS: Record<string, Codec> = {
  null: NULL_CODEC,
  boolean: BOOLEAN_CODEC,
  int: LONG_CODEC,
  long: LONG_CODEC,
  float: FLOAT_CODEC,
  double: DOUBLE_CODEC,
  bytes: BYTES_CODEC,
  string: STRING_CODEC,
};

/** What kind of JavaScript value a union branch takes, for picking a branch without a `$branch` hint. */
type BranchKind = 'null' | 'boolean' | 'int' | 'long' | 'float' | 'double' | 'bytes' | 'string' | 'record' | 'enum' | 'array' | 'map' | 'fixed';

function kindOf(b: AvroSchema, reg: AvroRegistry): BranchKind {
  if (typeof b === 'string') return PRIMITIVES.has(b) ? (b as BranchKind) : kindOf(reg.resolve(b), reg);
  if (Array.isArray(b)) throw new Error('Avro: a union may not contain a union');
  if (b.type === 'error') return 'record';
  if (PRIMITIVES.has(b.type) && !b.name) return b.type as BranchKind;
  return b.type as BranchKind;
}

function namesOf(b: AvroSchema, reg: AvroRegistry): string[] {
  if (typeof b === 'string') {
    if (PRIMITIVES.has(b)) return [b];
    const s = reg.resolve(b);
    return [b, ...namesOf(s, reg)];
  }
  if (Array.isArray(b)) return [];
  const out: string[] = [];
  if (b.name) {
    out.push(b.name);
    if (b.namespace) out.push(`${b.namespace}.${b.name}`);
  } else out.push(b.type);
  return out;
}

/**
 * Compiles a schema into a codec. Named types are compiled once per registry and shared, which also
 * handles recursive schemas (the cache entry exists before the type's fields are compiled).
 */
export function compile(schema: AvroSchema, reg: AvroRegistry): Codec {
  if (typeof schema === 'string') {
    const p = PRIMITIVE_CODECS[schema];
    return p ?? compile(reg.resolve(schema), reg);
  }
  if (Array.isArray(schema)) return compileUnion(schema, reg);
  const s = schema;
  const cached = reg.cached(s);
  if (cached) return cached;
  // Placeholder that forwards to the finished codec, so recursive references resolve.
  let impl: Codec | undefined;
  const lazy: Codec = { read: (r) => impl!.read(r), write: (w, v) => impl!.write(w, v) };
  if (s.name) reg.cache(s, lazy);
  impl = compileComplex(s, reg);
  if (s.name) reg.cache(s, impl);
  return impl;
}

/**
 * `(c, r) => ({ a: c[0].read(r), b: c[1].read(r) })` for a record's field names, when they are plain
 * identifiers and code generation is allowed (a page with a strict CSP has no `new Function`; the
 * generic loop is used there).
 */
function objectLiteralReader(names: string[]): ((c: Codec[], r: AvroReader) => Record<string, unknown>) | undefined {
  if (names.length > 64 || !names.every((nm) => /^[A-Za-z_$][\w$]*$/.test(nm))) return undefined;
  try {
    return new Function('c', 'r', `return {${names.map((nm, i) => `${nm}: c[${i}].read(r)`).join(', ')}};`) as (c: Codec[], r: AvroReader) => Record<string, unknown>;
  } catch {
    return undefined;
  }
}

function compileComplex(s: AvroComplex, reg: AvroRegistry): Codec {
  switch (s.type) {
    case 'record':
    case 'error': {
      const fields = s.fields ?? [];
      const names = fields.map((f) => f.name);
      const codecs = fields.map((f) => compile(f.type, reg));
      const defaults = fields.map((f) => ('default' in f ? f.default : undefined));
      const n = fields.length;
      // One object literal per record type gives every decoded record the same hidden class, which is
      // what keeps a ChannelData with 100,000 items cheap to decode and to garbage-collect.
      const literal = objectLiteralReader(names);
      return {
        read: literal
          ? (r) => literal(codecs, r)
          : (r) => {
              const out: Record<string, unknown> = {};
              for (let i = 0; i < n; i++) out[names[i]] = codecs[i].read(r);
              return out;
            },
        write(w, v) {
          const obj = (v ?? {}) as Record<string, unknown>;
          for (let i = 0; i < n; i++) {
            const x = obj[names[i]];
            codecs[i].write(w, x === undefined ? defaults[i] : x);
          }
        },
      };
    }
    case 'enum': {
      const symbols = s.symbols ?? [];
      const index = new Map(symbols.map((sym, i) => [sym, i]));
      const name = s.name ?? 'enum';
      return {
        read(r) {
          const i = r.long();
          const sym = symbols[i];
          if (sym === undefined) throw new Error(`Avro: ${name} has no symbol ${i}`);
          return sym;
        },
        write(w, v) {
          const i = index.get(String(v));
          if (i === undefined) throw new Error(`Avro: "${String(v)}" is not one of ${name} (${symbols.join(', ')})`);
          w.long(i);
        },
      };
    }
    case 'array': {
      const items = compile(s.items as AvroSchema, reg);
      return {
        read(r) {
          const out: unknown[] = [];
          for (let n = r.long(); n !== 0; n = r.long()) {
            if (n < 0) {
              n = -n;
              r.long(); // block size in bytes, unused
            }
            for (let i = 0; i < n; i++) out.push(items.read(r));
          }
          return out;
        },
        write(w, v) {
          const arr = (v ?? []) as unknown[];
          const n = arr.length;
          if (n) {
            w.long(n);
            for (let i = 0; i < n; i++) items.write(w, arr[i]);
          }
          w.long(0);
        },
      };
    }
    case 'map': {
      const values = compile(s.values as AvroSchema, reg);
      return {
        read(r) {
          const out: Record<string, unknown> = {};
          for (let n = r.long(); n !== 0; n = r.long()) {
            if (n < 0) {
              n = -n;
              r.long();
            }
            for (let i = 0; i < n; i++) {
              const k = r.string();
              out[k] = values.read(r);
            }
          }
          return out;
        },
        write(w, v) {
          const src = v ?? {};
          const entries = src instanceof Map ? [...(src as Map<string, unknown>)] : Object.entries(src as Record<string, unknown>);
          if (entries.length) {
            w.long(entries.length);
            for (const [k, x] of entries) {
              w.string(k);
              values.write(w, x);
            }
          }
          w.long(0);
        },
      };
    }
    case 'fixed': {
      const size = s.size ?? 0;
      const name = s.name ?? 'fixed';
      return {
        read: (r) => r.raw(size),
        write(w, v) {
          if (!(v instanceof Uint8Array) || v.length !== size) throw new Error(`Avro: ${name} needs ${size} bytes`);
          w.raw(v);
        },
      };
    }
    default:
      // {"type": "string"} and friends
      return compile(s.type, reg);
  }
}

function compileUnion(branches: AvroSchema[], reg: AvroRegistry): Codec {
  const codecs = branches.map((b) => compile(b, reg));
  const kinds = branches.map((b) => kindOf(b, reg));
  const byName = new Map<string, number>();
  branches.forEach((b, i) => {
    for (const n of namesOf(b, reg)) if (!byName.has(n)) byName.set(n, i);
    if (!byName.has(kinds[i])) byName.set(kinds[i], i);
  });
  const first = (...want: BranchKind[]): number => {
    for (const k of want) {
      const i = kinds.indexOf(k);
      if (i >= 0) return i;
    }
    return -1;
  };
  const iNull = first('null');
  const iBoolean = first('boolean');
  const iString = first('string', 'enum');
  const iInteger = first('long', 'int', 'double', 'float');
  const iFraction = first('double', 'float', 'long', 'int');
  const iBytes = first('bytes', 'fixed');
  const iArray = first('array');
  const objectBranches = kinds.map((k, i) => (k === 'record' || k === 'map' ? i : -1)).filter((i) => i >= 0);
  const iObject = objectBranches.length === 1 ? objectBranches[0] : -1;
  const describe = () => branches.map((b) => namesOf(b, reg)[0] ?? kindOf(b, reg)).join(' | ');

  return {
    read(r) {
      const i = r.long();
      const c = codecs[i];
      if (!c) throw new Error(`Avro: union has no branch ${i} (${describe()})`);
      return c.read(r);
    },
    write(w, v) {
      let i: number;
      let value = v;
      if (v === null || v === undefined) i = iNull;
      else if (typeof v === 'object' && '$branch' in (v as Record<string, unknown>)) {
        const hint = (v as { $branch: string; value: unknown });
        i = byName.get(String(hint.$branch)) ?? -1;
        if (i < 0) throw new Error(`Avro: no union branch named ${hint.$branch} in ${describe()}`);
        value = hint.value;
      } else {
        switch (typeof v) {
          case 'boolean':
            i = iBoolean;
            break;
          case 'string':
            i = iString;
            break;
          case 'number':
            i = Number.isInteger(v) ? iInteger : iFraction;
            break;
          case 'bigint':
            i = iInteger;
            value = Number(v);
            break;
          default:
            if (v instanceof Uint8Array) i = iBytes;
            else if (Array.isArray(v)) i = iArray;
            else if (iObject >= 0) i = iObject;
            else throw new Error(`Avro: ambiguous union branch for an object; pass { $branch, value } (${describe()})`);
        }
      }
      if (i < 0) throw new Error(`Avro: no union branch for ${JSON.stringify(v)} in ${describe()}`);
      w.long(i);
      codecs[i].write(w, value);
    },
  };
}

// ------------------------------------------------------------ convenience

/** Encodes one value (compiling the schema if needed); append to `w` or get a fresh writer. */
export function encode(schema: AvroSchema, value: unknown, reg: AvroRegistry, w = new AvroWriter()): AvroWriter {
  compile(schema, reg).write(w, value);
  return w;
}

/** Decodes one value from the reader's current position. */
export function decode(schema: AvroSchema, r: AvroReader, reg: AvroRegistry): unknown {
  return compile(schema, reg).read(r);
}
