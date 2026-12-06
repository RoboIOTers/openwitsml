import { XMLParser } from 'fast-xml-parser';
import type { Measure } from './types.js';

// ---------------------------------------------------------------------------
// Building query templates
// ---------------------------------------------------------------------------

export type XmlAttrs = Record<string, string | number | undefined | null>;

export interface XmlNode {
  name: string;
  attrs: XmlAttrs;
  children: Array<XmlNode | string>;
}

/** Element factory. Falsy children are dropped so builders can use `cond ? x(...) : null`. */
export function x(
  name: string,
  attrs: XmlAttrs = {},
  ...children: Array<XmlNode | string | null | undefined | false>
): XmlNode {
  return {
    name,
    attrs,
    children: children.filter((c): c is XmlNode | string => c !== null && c !== undefined && c !== false),
  };
}

export function escapeXml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

const CHAR_REF = /^#(?:x[0-9a-fA-F]{1,6}|[0-9]{1,7})$/;

/**
 * Decodes the five XML entities and numeric character references in one pass; anything else
 * (an undeclared `&foo;`, a lone `&`) is kept as written, which is what the tree parser does too.
 * Used on text lifted out of a document before the tree parse, where speed and memory matter:
 * a day of 1-second data arrives as a 12 MB `XMLout` string with `&lt;` on every one of its
 * 90,000 lines and `&#xD;` after each one (PDS).
 */
export function unescapeXmlText(s: string): string {
  let amp = s.indexOf('&');
  if (amp < 0) return s;
  const parts: string[] = [];
  let last = 0;
  while (amp >= 0) {
    const semi = s.indexOf(';', amp + 1);
    if (semi < 0) break;
    let rep: string | undefined;
    if (semi - amp <= 9) {
      const name = s.slice(amp + 1, semi);
      if (name === 'lt') rep = '<';
      else if (name === 'gt') rep = '>';
      else if (name === 'amp') rep = '&';
      else if (name === 'quot') rep = '"';
      else if (name === 'apos') rep = "'";
      else if (CHAR_REF.test(name)) {
        const code = name.charCodeAt(1) === 120 ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
        if (code <= 0x10ffff && (code < 0xd800 || code > 0xdfff)) rep = String.fromCodePoint(code);
      }
    }
    if (rep === undefined) {
      amp = s.indexOf('&', amp + 1);
      continue;
    }
    parts.push(s.slice(last, amp), rep);
    last = semi + 1;
    amp = s.indexOf('&', last);
  }
  if (last === 0) return s;
  parts.push(s.slice(last));
  return parts.join('');
}

/** Serialises a node. An element without children is emitted as `<name/>`, which in a WITSML query means "return this element". */
export function serializeXml(node: XmlNode, pretty = true, depth = 0): string {
  const pad = pretty ? '  '.repeat(depth) : '';
  const nl = pretty ? '\n' : '';
  const attrs = Object.entries(node.attrs)
    .filter(([, v]) => v !== undefined && v !== null)
    .map(([k, v]) => ` ${k}="${escapeXml(String(v))}"`)
    .join('');

  if (node.children.length === 0) return `${pad}<${node.name}${attrs}/>`;

  if (node.children.every((c) => typeof c === 'string')) {
    const textContent = (node.children as string[]).map(escapeXml).join('');
    return `${pad}<${node.name}${attrs}>${textContent}</${node.name}>`;
  }

  const inner = node.children
    .map((c) => (typeof c === 'string' ? `${pad}  ${escapeXml(c)}` : serializeXml(c, pretty, depth + 1)))
    .join(nl);
  return `${pad}<${node.name}${attrs}>${nl}${inner}${nl}${pad}</${node.name}>`;
}

// ---------------------------------------------------------------------------
// Parsing responses
// ---------------------------------------------------------------------------

export const ATTR_PREFIX = '@_';
export const TEXT_KEY = '#text';

export interface ParserOptions {
  /** Return true for element names that must always parse as arrays. */
  arrayTags?: (name: string, jpath: string) => boolean;
}

/**
 * Parser tuned for WITSML: attributes kept (prefixed `@_`), namespace prefixes stripped,
 * and NO value coercion — uids like "0123" and index values must survive as strings.
 */
/**
 * Entity handling for every WITSML parser. fast-xml-parser's boolean `processEntities: true` caps a
 * document at 1000 entity expansions in all, which a long log breaks at once: PDS ends every line of
 * a reply with `&#xD;`, so a 1000-row reply fails. Character references and the five XML entities
 * are therefore unlimited; DOCTYPE-declared entities stay bounded (count, size, depth and total
 * growth), which is what the limits exist to stop.
 */
export const ENTITY_OPTIONS = { enabled: true, maxTotalExpansions: Infinity, maxEntityCount: 100, maxEntitySize: 10_000, maxExpansionDepth: 10, maxExpandedLength: 100_000 } as const;

export function createParser(opts: ParserOptions = {}): XMLParser {
  return new XMLParser({
    ignoreAttributes: false,
    attributeNamePrefix: ATTR_PREFIX,
    textNodeName: TEXT_KEY,
    parseTagValue: false,
    parseAttributeValue: false,
    trimValues: true,
    removeNSPrefix: true,
    processEntities: ENTITY_OPTIONS,
    isArray: (name, jpath) => (opts.arrayTags ? opts.arrayTags(name, String(jpath)) : false),
  });
}

export function toArray<T>(v: T | T[] | undefined | null): T[] {
  if (v === undefined || v === null) return [];
  return Array.isArray(v) ? v : [v];
}

/** Text content of a parsed element (string, or object with `#text` when it has attributes). */
export function text(v: unknown): string | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  if (typeof v === 'object') {
    const t = (v as Record<string, unknown>)[TEXT_KEY];
    return t === undefined || t === null ? '' : String(t);
  }
  return undefined;
}

export function attr(v: unknown, name: string): string | undefined {
  if (v === null || typeof v !== 'object') return undefined;
  const a = (v as Record<string, unknown>)[ATTR_PREFIX + name];
  return a === undefined || a === null ? undefined : String(a);
}

export function measure(v: unknown): Measure | undefined {
  const value = text(v);
  if (value === undefined) return undefined;
  const m: Measure = { value };
  const uom = attr(v, 'uom');
  const datum = attr(v, 'datum');
  if (uom !== undefined) m.uom = uom;
  if (datum !== undefined) m.datum = datum;
  return m;
}

export function num(v: unknown): number | undefined {
  const t = text(v);
  if (t === undefined || t === '') return undefined;
  const n = Number(t);
  return Number.isFinite(n) ? n : undefined;
}

export function bool(v: unknown): boolean | undefined {
  const t = text(v);
  if (t === 'true' || t === '1') return true;
  if (t === 'false' || t === '0') return false;
  return undefined;
}

export function obj(v: unknown): Record<string, unknown> {
  return v !== null && typeof v === 'object' ? (v as Record<string, unknown>) : {};
}
