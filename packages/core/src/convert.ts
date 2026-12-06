/**
 * WITSML 1.3.1.1 ↔ 1.4.1.1 data-object conversion.
 *
 * Driven by schema tables generated from Energistics.DataAccess (tools/extract-witsml-schema.ps1), so
 * every element is checked against the target version's own sequence:
 *
 * - namespace and `version` are switched;
 * - known renames are applied (wellbore `mdCurrent`/`tvdCurrent` ↔ `md`/`tvd`, …);
 * - logs are restructured: 1.3.1.1 `columnIndex` and positional `<data>` ↔ 1.4.1.1
 *   `mnemonicList`/`unitList`;
 * - children are re-ordered to the target xs:sequence;
 * - elements, attributes and enumeration values the target schema does not have are dropped, and
 *   each drop is reported, so nothing disappears silently.
 *
 * Pure: no I/O. The sync engine and bulk copy call it when source and target stores speak different
 * versions.
 */
import { parseElementTree, serializeElementTree, serverManagedPaths, type El } from './editing.js';
import { pluralOf } from './queries.js';
import { schema131 } from './schema/witsml-131.js';
import { schema141 } from './schema/witsml-141.js';
import type { SchemaTables, SchemaType } from './schema/types.js';
import { DATA_NAMESPACE, isWitsmlVersion, type WitsmlVersion } from './version.js';

export interface ConversionIssue {
  /** `warning`: data the target cannot hold was dropped. `info`: a structural or server-managed change. */
  level: 'warning' | 'info';
  path: string;
  message: string;
}

export interface ConversionResult {
  xml: string;
  from: WitsmlVersion;
  to: WitsmlVersion;
  issues: ConversionIssue[];
}

const TABLES: Record<WitsmlVersion, SchemaTables> = { '1.3.1.1': schema131, '1.4.1.1': schema141 };

/** Element renames per target version, keyed by the generated class that holds them. */
const RENAMES: Record<WitsmlVersion, Record<string, Record<string, string>>> = {
  '1.4.1.1': { Wellbore: { mdCurrent: 'md', tvdCurrent: 'tvd' } },
  '1.3.1.1': { Wellbore: { md: 'mdCurrent', tvd: 'tvdCurrent' }, Trajectory: { gridConUsed: 'gridCorUsed' } },
};

export function schemaTables(version: WitsmlVersion): SchemaTables {
  return TABLES[version];
}

/** Version of a data-object document, from its `version` attribute or default namespace. */
export function documentVersion(xml: string | El): WitsmlVersion | undefined {
  const root = typeof xml === 'string' ? parseElementTree(xml) : xml;
  if (isWitsmlVersion(root.attrs.version)) return root.attrs.version;
  const ns = root.attrs.xmlns;
  return (Object.keys(DATA_NAMESPACE) as WitsmlVersion[]).find((v) => DATA_NAMESPACE[v] === ns);
}

/**
 * Converts a plural data-object document (`<logs>`, `<wells>`, …) to another schema version.
 * Returns the input unchanged (no issues) when it is already in that version.
 */
export function convertDocument(xml: string, type: string, to: WitsmlVersion, opts: { from?: WitsmlVersion } = {}): ConversionResult {
  const root = parseElementTree(xml);
  const from = opts.from ?? documentVersion(root);
  if (!from) throw new Error('Cannot tell the schema version of the document (no version attribute or WITSML namespace)');
  if (from === to) return { xml, from, to, issues: [] };

  const src = TABLES[from];
  const tgt = TABLES[to];
  const srcRoot = src.roots[type];
  const tgtRoot = tgt.roots[type];
  if (!srcRoot) throw new Error(`${type} is not a ${from} data object`);
  if (!tgtRoot) throw new Error(`${type} does not exist in WITSML ${to}; it cannot be converted`);
  if (root.tag.replace(/^.*:/, '') !== (srcRoot.plural ?? pluralOf(type))) throw new Error(`Expected <${srcRoot.plural}> for ${type}, found <${root.tag}>`);

  const issues: ConversionIssue[] = [];
  const managed = new Set(serverManagedPaths(type));
  const ctx: Ctx = { from, to, src, tgt, issues, managed };

  const out: El = { tag: tgtRoot.plural, attrs: { ...root.attrs, xmlns: DATA_NAMESPACE[to], version: to }, children: [] };
  for (const obj of root.children) {
    if (obj.tag !== type) {
      issues.push({ level: 'warning', path: obj.tag, message: `dropped <${obj.tag}>: not a ${type}` });
      continue;
    }
    let el = obj;
    if (type === 'log') el = to === '1.4.1.1' ? log131to141(el, issues) : log141to131(el, issues);
    out.children.push(convertElement(el, srcRoot.type, tgtRoot.type, type, idOf(el, type), ctx));
  }
  return { xml: `<?xml version="1.0" encoding="utf-8"?>\n${serializeElementTree(out)}`, from, to, issues };
}

/**
 * Re-orders a document's children to its own version's xs:sequence (after elements were inserted or
 * patched), dropping and reporting anything that version's schema does not define.
 */
export function conformDocument(xml: string, type: string, version?: WitsmlVersion): ConversionResult {
  const root = parseElementTree(xml);
  const v = version ?? documentVersion(root);
  if (!v) throw new Error('Cannot tell the schema version of the document (no version attribute or WITSML namespace)');
  const tables = TABLES[v];
  const spec = tables.roots[type];
  if (!spec) throw new Error(`${type} is not a ${v} data object`);
  const issues: ConversionIssue[] = [];
  const ctx: Ctx = { from: v, to: v, src: tables, tgt: tables, issues, managed: new Set(serverManagedPaths(type)) };
  const out: El = { ...root, children: root.children.map((o) => (o.tag === type ? convertElement(o, spec.type, spec.type, type, idOf(o, type), ctx) : o)) };
  return { xml: `<?xml version="1.0" encoding="utf-8"?>
${serializeElementTree(out)}`, from: v, to: v, issues };
}

// ------------------------------------------------------------------ generic walk

interface Ctx {
  from: WitsmlVersion;
  to: WitsmlVersion;
  src: SchemaTables;
  tgt: SchemaTables;
  issues: ConversionIssue[];
  /** Server-managed paths relative to the object: dropping these is routine, not data loss. */
  managed: Set<string>;
}

function idOf(el: El, label: string): string {
  return el.attrs.uid ? `${label}[${el.attrs.uid}]` : label;
}

function convertElement(el: El, srcType: string | undefined, tgtType: string, path: string, shown: string, ctx: Ctx, rel = ''): El {
  const tt: SchemaType | undefined = ctx.tgt.types[tgtType];
  const st: SchemaType | undefined = srcType ? ctx.src.types[srcType] : undefined;
  if (!tt) return el;

  const attrs: Record<string, string> = {};
  const allowedAttrs = new Map((tt.a ?? []).map(([n, t]) => [n, t]));
  for (const [k, v] of Object.entries(el.attrs)) {
    if (k.includes(':') || k === 'xmlns' || (rel === '' && (k === 'uid' || k === 'uidWell' || k === 'uidWellbore'))) {
      attrs[k] = v;
      continue;
    }
    const t = allowedAttrs.get(k);
    if (!t) {
      ctx.issues.push({ level: 'warning', path: `${shown}/@${k}`, message: `dropped attribute ${k}="${v}": not in ${ctx.to} ${tgtType}` });
      continue;
    }
    if (enumRejects(t, v, ctx)) {
      ctx.issues.push({ level: 'warning', path: `${shown}/@${k}`, message: `dropped ${k}="${v}": not a ${ctx.to} ${t.slice(5)} value` });
      continue;
    }
    attrs[k] = v;
  }

  if (!el.children.length) {
    if (tt.text && el.text !== undefined && enumRejects(tt.text, el.text, ctx)) {
      ctx.issues.push({ level: 'warning', path: shown, message: `value "${el.text}" is not a ${ctx.to} ${tt.text.slice(5)} value` });
    }
    return { tag: el.tag, attrs, children: [], text: el.text };
  }

  const renames = ctx.from === ctx.to ? {} : (RENAMES[ctx.to][tgtType] ?? RENAMES[ctx.to][srcType ?? ''] ?? {});
  const order = new Map(tt.e.map(([n], i) => [n, i]));
  const anyAt = tt.e.findIndex(([n]) => n === '*');
  const kept: Array<{ el: El; pos: number; seq: number }> = [];
  el.children.forEach((child, seq) => {
    let name = child.tag;
    const renamed = renames[name];
    if (renamed && !el.children.some((c) => c.tag === renamed)) {
      ctx.issues.push({ level: 'info', path: `${shown}/${name}`, message: `renamed ${name} → ${renamed} (${ctx.to})` });
      name = renamed;
    }
    const childRel = rel ? `${rel}/${name}` : name;
    const spec = tt.e.find(([n]) => n === name);
    if (!spec) {
      if (anyAt >= 0) {
        kept.push({ el: { ...child, tag: name }, pos: anyAt, seq });
        return;
      }
      const managed = ctx.managed.has(childRel) || ctx.managed.has(child.tag);
      ctx.issues.push({
        level: managed ? 'info' : 'warning',
        path: `${shown}/${child.tag}`,
        message: managed ? `dropped server-managed ${child.tag} (not in ${ctx.to} ${tgtType})` : `dropped <${child.tag}>: not in ${ctx.to} ${tgtType}`,
      });
      return;
    }
    const [, tref] = spec;
    const childShown = `${shown}/${child.attrs.uid ? `${name}[${child.attrs.uid}]` : name}`;
    if (tref.startsWith('enum:') && child.text !== undefined && enumRejects(tref, child.text, ctx)) {
      ctx.issues.push({ level: 'warning', path: childShown, message: `dropped ${name}="${child.text}": not a ${ctx.to} ${tref.slice(5)} value` });
      return;
    }
    const srcSpec = st?.e.find(([n]) => n === child.tag);
    const srcChildType = srcSpec && !isSimple(srcSpec[1]) ? srcSpec[1] : undefined;
    const converted = isSimple(tref) ? { ...child, tag: name } : convertElement({ ...child, tag: name }, srcChildType, tref, path, childShown, ctx, childRel);
    kept.push({ el: converted, pos: order.get(name) as number, seq });
  });
  kept.sort((a, b) => a.pos - b.pos || a.seq - b.seq);
  return { tag: el.tag, attrs, children: kept.map((k) => k.el) };
}

function isSimple(tref: string): boolean {
  return tref.startsWith('enum:') || tref.startsWith('wrap:') || ['string', 'double', 'integer', 'boolean', 'dateTime', 'base64', 'any'].includes(tref);
}

/** True when the type is an enumeration in the target version and the value is not one of its members. */
function enumRejects(tref: string, value: string, ctx: Ctx): boolean {
  if (!tref.startsWith('enum:')) return false;
  const values = ctx.tgt.enums[tref.slice(5)];
  return Boolean(values && values.length && !values.includes(value));
}

// ------------------------------------------------------------------ logs

const leaf = (tag: string, text: string): El => ({ tag, attrs: {}, children: [], text });
const textOf = (el: El | undefined) => el?.text ?? '';
const childNamed = (el: El, tag: string) => el.children.find((c) => c.tag === tag);

/** 1.3.1.1 positional data (curves ordered by columnIndex) → 1.4.1.1 mnemonicList/unitList. */
function log131to141(log: El, issues: ConversionIssue[]): El {
  const id = idOf(log, 'log');
  const curves = log.children.filter((c) => c.tag === 'logCurveInfo');
  const byColumn = curves
    .map((c, i) => ({ c, col: Number(textOf(childNamed(c, 'columnIndex'))) || i + 1 }))
    .sort((a, b) => a.col - b.col);
  const children: El[] = [];
  for (const child of log.children) {
    if (child.tag === 'indexCurve') {
      children.push({ tag: 'indexCurve', attrs: {}, children: [], text: child.text });
      continue;
    }
    if (child.tag === 'logCurveInfo') {
      children.push({ ...child, children: child.children.filter((g) => g.tag !== 'columnIndex') });
      continue;
    }
    if (child.tag === 'logData') {
      const rows = child.children.filter((d) => d.tag === 'data');
      const mnems = byColumn.map(({ c }) => textOf(childNamed(c, 'mnemonic')));
      const units = byColumn.map(({ c }) => textOf(childNamed(c, 'unit')));
      children.push({ tag: 'logData', attrs: {}, children: [leaf('mnemonicList', mnems.join(',')), leaf('unitList', units.join(',')), ...rows] });
      issues.push({ level: 'info', path: `${id}/logData`, message: `${rows.length} data rows: columnIndex order → mnemonicList ${mnems.join(',')}` });
      continue;
    }
    children.push(child);
  }
  if (curves.some((c) => childNamed(c, 'columnIndex'))) issues.push({ level: 'info', path: `${id}/logCurveInfo`, message: 'removed columnIndex (1.4.1.1 orders data by mnemonicList)' });
  return { ...log, children };
}

/** 1.4.1.1 mnemonicList/unitList blocks → 1.3.1.1 columnIndex and one positional logData. */
function log141to131(log: El, issues: ConversionIssue[]): El {
  const id = idOf(log, 'log');
  const curves = log.children.filter((c) => c.tag === 'logCurveInfo');
  const mnemonicOf = (c: El) => textOf(childNamed(c, 'mnemonic'));
  const indexMnemonic = textOf(childNamed(log, 'indexCurve'));
  const blocks = log.children.filter((c) => c.tag === 'logData');

  // Column order: the data's own order when there is data, else index first then header order.
  const columns: string[] = [];
  const add = (m: string) => m && !columns.includes(m) && columns.push(m);
  for (const b of blocks) textOf(childNamed(b, 'mnemonicList')).split(',').forEach((m) => add(m.trim()));
  if (!columns.length) add(indexMnemonic);
  curves.forEach((c) => add(mnemonicOf(c)));
  if (columns[0] !== indexMnemonic && indexMnemonic) {
    columns.splice(columns.indexOf(indexMnemonic), 1);
    columns.unshift(indexMnemonic);
  }
  const col = (m: string) => columns.indexOf(m) + 1;

  const rows: El[] = [];
  for (const b of blocks) {
    const mn = textOf(childNamed(b, 'mnemonicList')).split(',').map((m) => m.trim());
    const same = mn.length === columns.length && mn.every((m, i) => m === columns[i]);
    for (const d of b.children.filter((x) => x.tag === 'data')) {
      if (same) {
        rows.push(d);
        continue;
      }
      const vals = textOf(d).split(',');
      const full = columns.map((m) => {
        const i = mn.indexOf(m);
        return i >= 0 ? (vals[i] ?? '') : '';
      });
      rows.push(leaf('data', full.join(',')));
    }
  }
  if (blocks.length > 1) issues.push({ level: 'info', path: `${id}/logData`, message: `merged ${blocks.length} logData blocks into one (1.3.1.1 allows one)` });

  const children: El[] = [];
  let dataPlaced = false;
  for (const child of log.children) {
    if (child.tag === 'indexCurve') {
      children.push({ tag: 'indexCurve', attrs: { columnIndex: String(col(child.text ?? '') || 1) }, children: [], text: child.text });
    } else if (child.tag === 'logCurveInfo') {
      const kids = child.children.filter((g) => g.tag !== 'columnIndex');
      // columnIndex sits after maxDateTimeIndex in the 1.3.1.1 sequence; convertElement re-orders it.
      children.push({ ...child, children: [...kids, leaf('columnIndex', String(col(mnemonicOf(child))))] });
    } else if (child.tag === 'logData') {
      if (!dataPlaced && rows.length) children.push({ tag: 'logData', attrs: {}, children: rows });
      dataPlaced = true;
    } else {
      children.push(child);
    }
  }
  if (rows.length) issues.push({ level: 'info', path: `${id}/logData`, message: `${rows.length} data rows: mnemonicList → columnIndex ${columns.join(',')}` });
  return { ...log, children };
}
