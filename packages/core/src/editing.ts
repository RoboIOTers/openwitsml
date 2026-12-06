/**
 * Store editing helpers: an order-preserving element tree, pre-flight validation of
 * Add/Update/Delete documents against the server's GetCap, a minimal UpdateInStore diff, and
 * new-object templates. Pure functions — no I/O — so the CLI, daemon and UI share them.
 */
import { XMLParser, XMLValidator } from 'fast-xml-parser';
import { supportsFunction } from './capabilities.js';
import { pluralOf } from './queries.js';
import type { ServerCapabilities } from './types.js';
import { DATA_NAMESPACE, isWitsmlVersion, type WitsmlVersion } from './version.js';
import { ENTITY_OPTIONS, escapeXml } from './xml.js';

// ---------------------------------------------------------------------------
// Ordered element tree
// ---------------------------------------------------------------------------

/** One XML element. WITSML schemas are xs:sequence, so child order is kept as read. */
export interface El {
  tag: string;
  attrs: Record<string, string>;
  children: El[];
  /** Text content of a leaf element. */
  text?: string;
}

type PoNode = Record<string, unknown>;

const orderedParser = new XMLParser({
  preserveOrder: true,
  ignoreAttributes: false,
  attributeNamePrefix: '',
  parseTagValue: false,
  parseAttributeValue: false,
  trimValues: true,
  processEntities: ENTITY_OPTIONS,
});

function tagOf(n: PoNode): string | undefined {
  return Object.keys(n).find((k) => k !== ':@');
}

function fromOrdered(n: PoNode): El | null {
  const tag = tagOf(n);
  if (!tag || tag === '#text' || tag.startsWith('?') || tag === '#comment') return null;
  const attrs = { ...((n[':@'] as Record<string, string> | undefined) ?? {}) };
  const kids = (n[tag] as PoNode[]) ?? [];
  const children: El[] = [];
  let text: string | undefined;
  for (const k of kids) {
    if ('#text' in k) text = (text ?? '') + String(k['#text']);
    else {
      const c = fromOrdered(k);
      if (c) children.push(c);
    }
  }
  return children.length ? { tag, attrs, children } : { tag, attrs, children, text };
}

/** Parses a document into its root element tree. Throws on malformed XML. */
export function parseElementTree(xml: string): El {
  const doc = orderedParser.parse(xml) as PoNode[];
  for (const n of doc) {
    const el = fromOrdered(n);
    if (el) return el;
  }
  throw new Error('Document has no root element');
}

export function serializeElementTree(el: El, pretty = true, depth = 0): string {
  const pad = pretty ? '  '.repeat(depth) : '';
  const nl = pretty ? '\n' : '';
  const attrs = Object.entries(el.attrs)
    .map(([k, v]) => ` ${k}="${escapeXml(v)}"`)
    .join('');
  if (el.children.length) {
    return `${pad}<${el.tag}${attrs}>${nl}${el.children.map((c) => serializeElementTree(c, pretty, depth + 1)).join('')}${pad}</${el.tag}>${nl}`;
  }
  if (el.text === undefined || el.text === '') return `${pad}<${el.tag}${attrs}/>${nl}`;
  return `${pad}<${el.tag}${attrs}>${escapeXml(el.text)}</${el.tag}>${nl}`;
}

const localName = (tag: string) => tag.slice(tag.indexOf(':') + 1);

// ---------------------------------------------------------------------------
// Server-managed elements
// ---------------------------------------------------------------------------

const COMMON_MANAGED = ['commonData/dTimCreation', 'commonData/dTimLastChange'];
const MANAGED_BY_TYPE: Record<string, string[]> = {
  // 1.4.1.1: the server derives isActive from whether any child object is growing.
  wellbore: [...COMMON_MANAGED, 'isActive'],
  log: [
    ...COMMON_MANAGED,
    'objectGrowing',
    'dataRowCount',
    'startIndex',
    'endIndex',
    'startDateTimeIndex',
    'endDateTimeIndex',
    'logData',
    'logCurveInfo/minIndex',
    'logCurveInfo/maxIndex',
    'logCurveInfo/minDateTimeIndex',
    'logCurveInfo/maxDateTimeIndex',
  ],
  // Structural ranges the server recomputes from the stations / intervals it holds.
  trajectory: [...COMMON_MANAGED, 'objectGrowing', 'mdMn', 'mdMx'],
  mudLog: [...COMMON_MANAGED, 'objectGrowing', 'startMd', 'endMd'],
};

/**
 * Element paths (relative to the data-object) the server maintains itself: they must not be sent
 * in AddToStore/UpdateInStore and are ignored when diffing. Log data travels separately.
 */
export function serverManagedPaths(type: string): string[] {
  return MANAGED_BY_TYPE[type] ?? COMMON_MANAGED;
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

export type WriteOp = 'add' | 'update' | 'delete';

export interface ValidationIssue {
  level: 'error' | 'warning' | 'info';
  message: string;
  /** WITSML return code the server would most likely answer with, when known. */
  code?: number;
}

export interface ValidationContext {
  /** Expected data-object type; inferred from the document root when omitted. */
  type?: string;
  /** Schema version of the connection. */
  version?: WitsmlVersion;
  capabilities?: ServerCapabilities;
}

export interface ValidationResult {
  ok: boolean;
  type?: string;
  version?: string;
  issues: ValidationIssue[];
}

/** Non-recurring container elements; an empty one is illegal in DeleteFromStore. */
const CONTAINERS = new Set(['commonData', 'customData', 'wellLocation', 'waterDepth', 'groundElevation']);

const OP_FUNCTION: Record<WriteOp, string> = { add: 'WMLS_AddToStore', update: 'WMLS_UpdateInStore', delete: 'WMLS_DeleteFromStore' };

/** Elements that recur within a data-object and therefore carry a uid in 1.4.1.1. */
const RECURRING = new Set([
  'logCurveInfo',
  'trajectoryStation',
  'geologyInterval',
  'lithology',
  'chromatograph',
  'mudGas',
  'wellDatum',
  'location',
  'referencePoint',
  'wellCRS',
  'extensionNameValue',
  'tubularComponent',
  'parameter',
]);

/**
 * Pre-flight checks for an Add/Update/Delete document, catching what servers reject with cryptic
 * codes (-401 plural root, -403 namespace, -407/-408 missing ids, -444 several objects, -446/-447
 * data limits) and what GetCap says this server cannot do.
 */
export function validateWriteDocument(op: WriteOp, xml: string, ctx: ValidationContext = {}): ValidationResult {
  const issues: ValidationIssue[] = [];
  const err = (message: string, code?: number) => issues.push({ level: 'error', message, code });
  const warn = (message: string, code?: number) => issues.push({ level: 'warning', message, code });
  const info = (message: string) => issues.push({ level: 'info', message });

  if (!xml.trim()) {
    err('Document is empty.', -409);
    return { ok: false, issues };
  }
  const wellFormed = XMLValidator.validate(xml);
  if (wellFormed !== true) {
    err(`XML is not well-formed: ${wellFormed.err.msg} (line ${wellFormed.err.line}, column ${wellFormed.err.col}).`, -409);
    return { ok: false, issues };
  }
  const root = parseElementTree(xml);
  const rootName = localName(root.tag);
  const type = ctx.type ?? (rootName.endsWith('s') ? rootName.slice(0, -1) : rootName);
  if (rootName !== pluralOf(type)) err(`Root element is <${rootName}>; a ${type} document must start with <${pluralOf(type)}>.`, -401);

  const docVersion = root.attrs.version;
  if (!docVersion) warn('Root element has no version attribute; most servers require it.', -468);
  else if (ctx.version && docVersion !== ctx.version) warn(`Document says version="${docVersion}" but the connection uses ${ctx.version}.`);
  const nsVersion = isWitsmlVersion(docVersion) ? docVersion : ctx.version;
  const ns = root.attrs.xmlns;
  if (nsVersion && ns !== DATA_NAMESPACE[nsVersion]) err(`Default namespace must be ${DATA_NAMESPACE[nsVersion]} for ${nsVersion}${ns ? ` (found ${ns})` : ''}.`, -403);

  const objects = root.children.filter((c) => localName(c.tag) === type);
  const strays = root.children.filter((c) => localName(c.tag) !== type && localName(c.tag) !== 'documentInfo');
  if (strays.length) err(`Unexpected element(s) under <${rootName}>: ${[...new Set(strays.map((s) => s.tag))].join(', ')}.`, -401);
  if (objects.length === 0) err(`No <${type}> element in the document.`, -409);
  if (objects.length > 1) err(`The document holds ${objects.length} ${type} objects; ${OP_FUNCTION[op]} accepts exactly one.`, -444);

  const caps = ctx.capabilities;
  if (caps && caps.functions.length && !supportsFunction(caps, OP_FUNCTION[op], type)) {
    err(`This server's GetCap does not list ${OP_FUNCTION[op]} for ${type}.`, -424);
  }

  for (const o of objects) {
    const need = type === 'well' ? ['uid'] : type === 'wellbore' ? ['uidWell', 'uid'] : ['uidWell', 'uidWellbore', 'uid'];
    for (const a of need) {
      const v = o.attrs[a];
      if (v === undefined || v === '') {
        if (op === 'add' && a === 'uid') warn('No uid: the server will assign one (record it from the response).');
        else err(`Missing ${a} attribute on <${type}>.`, a === 'uid' ? -407 : -408);
      }
    }

    if (op === 'add' || op === 'update') {
      const managed = serverManagedPaths(type).filter((p) => p !== 'logData' && findPath(o, p));
      if (managed.length) warn(`Server-managed element(s) will be ignored or rejected: ${managed.join(', ')}.`);
      if (op === 'add' && type === 'well' && nsVersion === '1.4.1.1') {
        for (const m of ['name', 'timeZone']) if (!o.children.some((c) => c.tag === m)) err(`1.4.1.1 well requires <${m}>.`, -409);
      }
      if (op === 'add' && type !== 'well' && !o.children.some((c) => c.tag === 'name')) err(`<${type}> requires <name>.`, -409);
      checkRecurringUids(o, op, nsVersion, err, warn);
      if (type === 'log') checkLogData(o, op, caps, err, info);
    }

    if (op === 'delete') {
      const parts = o.children.map((c) => (c.attrs.uid ? `${c.tag} uid="${c.attrs.uid}"` : c.tag));
      for (const c of o.children) {
        if (!c.attrs.uid && !c.children.length && CONTAINERS.has(c.tag)) err(`<${c.tag}/> is a container: list the elements inside it to delete instead.`, -419);
      }
      if (parts.length) info(`Partial delete: removes ${parts.join(', ')} from ${type} ${o.attrs.uid ?? ''}; the object itself stays.`);
      else info(`Deletes the whole ${type} ${o.attrs.uid ?? ''}.`);
      if (type === 'well' || type === 'wellbore') {
        if (caps?.cascadedDeleteOs) info('Server supports cascadedDelete=true to remove child objects too.');
        else info(`Most servers refuse to delete a ${type} that still has children (-432) unless cascadedDelete is supported.`);
      }
    }
  }
  return { ok: !issues.some((i) => i.level === 'error'), type, version: docVersion, issues };
}

function findPath(el: El, path: string): boolean {
  const [head, ...rest] = path.split('/');
  return el.children.some((c) => c.tag === head && (rest.length === 0 || findPath(c, rest.join('/'))));
}

function checkRecurringUids(o: El, op: WriteOp, version: WitsmlVersion | undefined, err: (m: string, c?: number) => void, warn: (m: string, c?: number) => void): void {
  const walk = (el: El, path: string) => {
    const counts = new Map<string, number>();
    for (const c of el.children) counts.set(c.tag, (counts.get(c.tag) ?? 0) + 1);
    const missing = new Set<string>();
    for (const c of el.children) {
      const recurring = RECURRING.has(c.tag) || (counts.get(c.tag) ?? 0) > 1;
      if (recurring && c.children.length && !c.attrs.uid) missing.add(c.tag);
      walk(c, `${path}/${c.tag}`);
    }
    for (const tag of missing) {
      const msg = `<${tag}> under ${path} has no uid; ${op === 'update' ? 'an update cannot tell which one to change' : 'later updates will not be able to address it'}.`;
      if (op === 'update' && version !== '1.3.1.1') err(msg, -445);
      else warn(msg);
    }
  };
  walk(o, o.tag);
}

function checkLogData(o: El, op: WriteOp, caps: ServerCapabilities | undefined, err: (m: string, c?: number) => void, info: (m: string) => void): void {
  const logData = o.children.filter((c) => c.tag === 'logData');
  const rows = logData.reduce((n, ld) => n + ld.children.filter((c) => c.tag === 'data').length, 0);
  if (!rows) return;
  const cols = logData[0]?.children.find((c) => c.tag === 'mnemonicList')?.text?.split(',').length ?? o.children.filter((c) => c.tag === 'logCurveInfo').length;
  const fn = caps?.functions.find((f) => f.name === OP_FUNCTION[op]);
  const limits = fn?.dataObjects.find((d) => d.name === 'log');
  if (limits?.maxDataNodes !== undefined && rows > limits.maxDataNodes) err(`${rows} data rows exceed this server's maxDataNodes=${limits.maxDataNodes} for ${OP_FUNCTION[op]}; split the write.`, -446);
  if (limits?.maxDataPoints !== undefined && rows * cols > limits.maxDataPoints) err(`${rows * cols} data points exceed maxDataPoints=${limits.maxDataPoints}; split the write.`, -447);
  info(`${rows} data rows × ${cols} columns.`);
}

// ---------------------------------------------------------------------------
// Minimal update
// ---------------------------------------------------------------------------

export interface FieldChange {
  kind: 'changed' | 'added' | 'removed';
  /** e.g. `logCurveInfo[GR]/unit` */
  path: string;
  before?: string;
  after?: string;
}

export interface UpdatePlan {
  /** UpdateInStore document carrying only what changed (null when nothing did). */
  updateXml: string | null;
  /** Partial DeleteFromStore document for removed elements (null when none were removed). */
  deleteXml: string | null;
  changes: FieldChange[];
}

const IDENTITY_ATTRS = ['uid', 'uidWell', 'uidWellbore'];

function keyed(children: El[], ignore: Set<string>, path: string): Map<string, El> {
  const seen = new Map<string, number>();
  const out = new Map<string, El>();
  for (const c of children) {
    if (ignore.has(path ? `${path}/${c.tag}` : c.tag)) continue;
    if (c.attrs.uid) out.set(`${c.tag}[${c.attrs.uid}]`, c);
    else {
      const n = seen.get(c.tag) ?? 0;
      seen.set(c.tag, n + 1);
      out.set(n ? `${c.tag}#${n + 1}` : c.tag, c);
    }
  }
  return out;
}

const leafValue = (el: El) => {
  const a = Object.entries(el.attrs)
    .filter(([k]) => k !== 'uid')
    .map(([k, v]) => ` ${k}=${v}`)
    .join('');
  return `${el.text ?? ''}${a ? ` [${a.trim()}]` : ''}`;
};

const sameAttrs = (a: El, b: El) => {
  const ka = Object.keys(a.attrs).sort();
  const kb = Object.keys(b.attrs).sort();
  return ka.length === kb.length && ka.every((k, i) => k === kb[i] && a.attrs[k] === b.attrs[k]);
};

const identity = (el: El): Record<string, string> => Object.fromEntries(Object.entries(el.attrs).filter(([k]) => IDENTITY_ATTRS.includes(k)));

/**
 * Partial-delete fragment for an element that was removed. Recurring elements go by uid and leaves
 * by name, but an empty non-recurring container is illegal in DeleteFromStore (-419), so a removed
 * container lists its leaves instead. Null when nothing user-editable is inside (e.g. a commonData
 * holding only server timestamps).
 */
function deletionFor(el: El, schemaPath: string, ignore: Set<string>): El | null {
  if (el.attrs.uid) return { tag: el.tag, attrs: { uid: el.attrs.uid }, children: [] };
  if (!el.children.length) return { tag: el.tag, attrs: {}, children: [] };
  const kids = el.children
    .filter((c) => !ignore.has(`${schemaPath}/${c.tag}`))
    .map((c) => deletionFor(c, `${schemaPath}/${c.tag}`, ignore))
    .filter((c): c is El => c !== null);
  return kids.length ? { tag: el.tag, attrs: {}, children: kids } : null;
}

/** Recursively diffs `after` against `before`; returns the update and delete fragments for this element. */
function diffEl(before: El, after: El, schemaPath: string, label: string, ignore: Set<string>, changes: FieldChange[]): { upd: El | null; del: El | null } {
  const b = keyed(before.children, ignore, schemaPath);
  const a = keyed(after.children, ignore, schemaPath);
  const updKids: El[] = [];
  const delKids: El[] = [];
  for (const [key, ac] of a) {
    const childSchema = schemaPath ? `${schemaPath}/${ac.tag}` : ac.tag;
    const childLabel = label ? `${label}/${key}` : key;
    const bc = b.get(key);
    if (!bc) {
      changes.push({ kind: 'added', path: childLabel, after: ac.children.length ? undefined : leafValue(ac) });
      updKids.push(ac);
      continue;
    }
    const aLeaf = ac.children.length === 0;
    const bLeaf = bc.children.length === 0;
    if (aLeaf && bLeaf) {
      if ((ac.text ?? '') !== (bc.text ?? '') || !sameAttrs(ac, bc)) {
        changes.push({ kind: 'changed', path: childLabel, before: leafValue(bc), after: leafValue(ac) });
        updKids.push(ac);
      }
      continue;
    }
    if (aLeaf !== bLeaf) {
      changes.push({ kind: 'changed', path: childLabel });
      updKids.push(ac);
      continue;
    }
    const sub = diffEl(bc, ac, childSchema, childLabel, ignore, changes);
    const attrsChanged = !sameAttrs(ac, bc);
    if (attrsChanged) changes.push({ kind: 'changed', path: `${childLabel} (attributes)` });
    if (sub.upd || attrsChanged) updKids.push({ tag: ac.tag, attrs: attrsChanged ? { ...ac.attrs } : identity(ac), children: sub.upd?.children ?? [] });
    if (sub.del) delKids.push(sub.del);
  }
  for (const [key, bc] of b) {
    if (a.has(key)) continue;
    const del = deletionFor(bc, schemaPath ? `${schemaPath}/${bc.tag}` : bc.tag, ignore);
    if (!del) continue;
    changes.push({ kind: 'removed', path: label ? `${label}/${key}` : key, before: bc.children.length ? undefined : leafValue(bc) });
    delKids.push(del);
  }
  return {
    upd: updKids.length ? { tag: after.tag, attrs: identity(after), children: updKids } : null,
    del: delKids.length ? { tag: before.tag, attrs: identity(before), children: delKids } : null,
  };
}

/**
 * Compares the object as read from the store with the edited document and produces the smallest
 * UpdateInStore that applies the edit (servers merge updates element by element), plus a partial
 * DeleteFromStore for anything removed — UpdateInStore cannot remove elements. Recurring elements
 * are matched by uid, other repeats by position. Server-managed elements are ignored.
 */
export function planUpdate(beforeXml: string, afterXml: string, type?: string): UpdatePlan {
  const bRoot = parseElementTree(beforeXml);
  const aRoot = parseElementTree(afterXml);
  const t = type ?? localName(aRoot.tag).replace(/s$/, '');
  const bObj = bRoot.children.find((c) => localName(c.tag) === t);
  const aObj = aRoot.children.find((c) => localName(c.tag) === t);
  if (!bObj || !aObj) throw new Error(`Both documents must contain a <${t}> element`);
  for (const k of IDENTITY_ATTRS) {
    if ((bObj.attrs[k] ?? '') !== (aObj.attrs[k] ?? '')) throw new Error(`${k} changed (${bObj.attrs[k] ?? '∅'} → ${aObj.attrs[k] ?? '∅'}); identity cannot be updated — copy the object to a new uid instead`);
  }
  const changes: FieldChange[] = [];
  const { upd, del } = diffEl(bObj, aObj, '', '', new Set(serverManagedPaths(t)), changes);
  const wrap = (el: El | null) => (el ? serializeElementTree({ tag: aRoot.tag, attrs: { ...aRoot.attrs }, children: [el] }) : null);
  return { updateXml: wrap(upd), deleteXml: wrap(del), changes };
}

/** Removes server-managed elements so a document read from a store can be sent back with AddToStore. */
export function stripServerManaged(xml: string, type: string): string {
  const root = parseElementTree(xml);
  const paths = serverManagedPaths(type).filter((p) => p !== 'logData');
  const prune = (el: El, rel: string) => {
    el.children = el.children.filter((c) => !paths.includes(rel ? `${rel}/${c.tag}` : c.tag));
    for (const c of el.children) prune(c, rel ? `${rel}/${c.tag}` : c.tag);
  };
  for (const o of root.children.filter((c) => localName(c.tag) === type)) prune(o, '');
  return serializeElementTree(root);
}

// ---------------------------------------------------------------------------
// Templates
// ---------------------------------------------------------------------------

export interface NewObjectInput {
  uidWell?: string;
  uidWellbore?: string;
  uid: string;
  name: string;
  nameWell?: string;
  nameWellbore?: string;
  /** log only */
  indexType?: 'measured depth' | 'date time';
}

/** Types that have a "new object" template. */
export const TEMPLATE_TYPES = ['well', 'wellbore', 'log', 'trajectory', 'mudLog', 'message', 'rig'] as const;

/** A minimal, schema-valid AddToStore document for a new object, for the user to complete. */
export function newObjectTemplate(version: WitsmlVersion, type: string, o: NewObjectInput): string {
  const now = new Date().toISOString().replace(/\.\d{3}Z$/, '.000Z');
  const e = (tag: string, text?: string, attrs: Record<string, string> = {}): El => ({ tag, attrs, children: [], text });
  const parentNames = [e('nameWell', o.nameWell ?? o.uidWell ?? ''), ...(type === 'wellbore' ? [] : [e('nameWellbore', o.nameWellbore ?? o.uidWellbore ?? '')])];
  const attrs: Record<string, string> =
    type === 'well' ? { uid: o.uid } : type === 'wellbore' ? { uidWell: o.uidWell ?? '', uid: o.uid } : { uidWell: o.uidWell ?? '', uidWellbore: o.uidWellbore ?? '', uid: o.uid };
  let body: El[];
  switch (type) {
    case 'well':
      body = [e('name', o.name), e('timeZone', '+00:00'), e('statusWell', 'active')];
      break;
    case 'wellbore':
      body = [...parentNames, e('name', o.name), e('statusWellbore', 'active'), e('isActive', 'true')];
      break;
    case 'log': {
      const time = o.indexType === 'date time';
      const idx = time ? 'TIME' : 'DEPT';
      let column = 0;
      const curve = (uid: string, mnemonic: string, unit: string | undefined, typeLogData: string, desc: string): El => ({
        tag: 'logCurveInfo',
        attrs: { uid },
        children: [
          e('mnemonic', mnemonic),
          ...(unit ? [e('unit', unit)] : []),
          // 1.3.1.1 requires columnIndex; 1.4.1.1 dropped it.
          ...(version === '1.3.1.1' ? [e('columnIndex', String(++column))] : []),
          e('curveDescription', desc),
          e('typeLogData', typeLogData),
        ],
      });
      const indexCurve = version === '1.3.1.1' ? e('indexCurve', idx, { columnIndex: '1' }) : e('indexCurve', idx);
      body = [
        ...parentNames,
        e('name', o.name),
        e('indexType', time ? 'date time' : 'measured depth'),
        indexCurve,
        curve(idx, idx, time ? undefined : 'm', time ? 'date time' : 'double', time ? 'Time index' : 'Measured depth index'),
        curve('ROP', 'ROP', 'm/h', 'double', 'Rate of penetration'),
      ];
      break;
    }
    case 'trajectory':
      body = [...parentNames, e('name', o.name), e('aziRef', 'true north')];
      break;
    case 'mudLog':
      body = [...parentNames, e('name', o.name), e('dTim', now)];
      break;
    case 'message':
      body = [...parentNames, e('name', o.name), e('dTim', now), e('typeMessage', 'informational'), e('messageText', '')];
      break;
    case 'rig':
      body = [...parentNames, e('name', o.name), e('typeRig', 'land')];
      break;
    default:
      body = [...parentNames, e('name', o.name)];
  }
  const root: El = {
    tag: pluralOf(type),
    attrs: { xmlns: DATA_NAMESPACE[version], version },
    children: [{ tag: type, attrs, children: body }],
  };
  return `<?xml version="1.0" encoding="utf-8"?>\n${serializeElementTree(root)}`;
}
