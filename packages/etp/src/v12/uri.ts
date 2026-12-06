/**
 * ETP 1.2 URIs (specification section 7): `eml:///` is the store root, a dataspace is
 * `eml:///dataspace('name')`, and a data object is `family.Type(id)`, with `uuid=…` or `uid=…`
 * accepted as well. WITSML 2.x objects are identified by uuid; WITSML 1.x objects (which a 1.2
 * store may still expose) by their hierarchical uids.
 *
 *   eml:///witsml20.Well(c3a1…)
 *   eml:///dataspace('rig-1')/witsml21.ChannelSet(0b7e…)
 *   eml:///witsml14.well(W-1)/witsml14.wellbore(B-1)/witsml14.log(TIME-1)
 */

export interface Etp12Uri {
  dataspace?: string;
  /** Each `family.Type(id)` segment from the root down. */
  segments: Array<{ family: string; type: string; id?: string }>;
  /** Trailing `?query` as written. */
  query?: string;
}

export const ROOT_URI = 'eml:///';

export function dataspaceUri(name: string): string {
  return name ? `eml:///dataspace('${name.replace(/'/g, "''")}')` : ROOT_URI;
}

/** `eml:///[dataspace('x')/]family.Type(id)` */
export function objectUri(family: string, type: string, id: string, dataspace?: string): string {
  return `${dataspaceUri(dataspace ?? '')}${dataspace ? '/' : ''}${family}.${type}(${id})`;
}

/** The hierarchical URI of a WITSML 1.x log as a 1.2 store exposes it. */
export function witsml1xLogUri(uidWell: string, uidWellbore: string, uid: string, version: '1.3.1.1' | '1.4.1.1' = '1.4.1.1', dataspace?: string): string {
  const fam = version === '1.3.1.1' ? 'witsml13' : 'witsml14';
  return `${dataspaceUri(dataspace ?? '')}${dataspace ? '/' : ''}${fam}.well(${uidWell})/${fam}.wellbore(${uidWellbore})/${fam}.log(${uid})`;
}

const SEGMENT = /^([a-zA-Z0-9]+)\.([A-Za-z0-9_]+)(?:\((?:(?:uuid|uid)=)?([^)]*)\))?$/;

export function parseEtp12Uri(uri: string): Etp12Uri | undefined {
  if (!uri.startsWith('eml:///')) return undefined;
  let rest = uri.slice('eml:///'.length);
  let query: string | undefined;
  const q = rest.indexOf('?');
  if (q >= 0) {
    query = rest.slice(q + 1);
    rest = rest.slice(0, q);
  }
  const out: Etp12Uri = { segments: [] };
  if (query !== undefined) out.query = query;
  if (!rest) return out;
  const parts = splitSegments(rest);
  for (const p of parts) {
    const ds = /^dataspace\('((?:[^']|'')*)'\)$/.exec(p);
    if (ds) {
      out.dataspace = ds[1].replace(/''/g, "'");
      continue;
    }
    const m = SEGMENT.exec(p);
    if (!m) return undefined;
    out.segments.push({ family: m[1], type: m[2], ...(m[3] !== undefined ? { id: m[3] } : {}) });
  }
  return out;
}

/** Splits on `/` outside parentheses and quotes (uids may contain slashes inside the parentheses). */
function splitSegments(s: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let quoted = false;
  let start = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === "'") quoted = !quoted;
    else if (!quoted && c === '(') depth++;
    else if (!quoted && c === ')') depth--;
    else if (!quoted && depth === 0 && c === '/') {
      out.push(s.slice(start, i));
      start = i + 1;
    }
  }
  out.push(s.slice(start));
  return out.filter(Boolean);
}

/** "witsml20.Well" for a URI's last segment, or undefined. */
export function dataObjectTypeOf(uri: string): string | undefined {
  const p = parseEtp12Uri(uri);
  const last = p?.segments[p.segments.length - 1];
  return last ? `${last.family}.${last.type}` : undefined;
}
