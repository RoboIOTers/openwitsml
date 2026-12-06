import { conformDocument, parseElementTree, rootElement, serializeElementTree, serializeXml, x, type El, type Log, type LogDataBlock, type WitsmlVersion, type XmlNode } from '@openwitsml/core';
import type { ChannelMapping, DictionaryEntry, LogSyncSpec } from './types.js';
import { canConvert, converter, normalizeUnit, tidy } from './units.js';
import { rewriteObjectDocument } from './xmlrewrite.js';

export interface ColumnPlan {
  source: string;
  target: string;
  sourceUnit: string;
  targetUnit: string;
  description?: string;
  classWitsml?: string;
  typeLogData?: string;
  nullValue?: string;
  convert?: (v: number) => number;
  isIndex: boolean;
  /** Where the target name and unit came from: the job's channel row, the dictionary, the existing town curve, or nowhere (copied 1:1). */
  via: 'explicit' | 'dictionary' | 'target' | 'none';
}

export interface ChannelPlan {
  indexSource: string;
  indexTarget: string;
  /** Index column first, then data columns in mapping order. */
  columns: ColumnPlan[];
  /** All source curves are replicated → no mnemonic filter needed on the source query. */
  selectAll: boolean;
  /**
   * Things the plan did not do that the operator may expect it to have done: a dictionary unit that
   * cannot be reached from the rig unit, a dictionary rename skipped because the name was taken. The
   * job reports them as warnings; the Sync tab shows them in the preview.
   */
  notes: string[];
}

/**
 * Resolves what to copy and how, from the source log's curve set and the operator's channel mapping.
 * Fails loudly on a curve that does not exist on the source or a unit that cannot be converted —
 * misconfiguration must surface at job start, never silently at 3 a.m.
 */
export function planChannels(sourceLog: Log, spec: LogSyncSpec, dictionary: DictionaryEntry[] = []): ChannelPlan {
  const curves = new Map(sourceLog.curves.map((c) => [c.mnemonic, c]));
  const channels = (spec.channels ?? []).filter((c) => c.enabled !== false);
  const selectAll = spec.selectAllCurves ?? channels.length === 0;
  const indexSource = sourceLog.indexCurve ?? sourceLog.curves[0]?.mnemonic;
  if (!indexSource) throw new Error(`Source log ${sourceLog.uid} has no index curve`);

  const notes: string[] = [];
  // Explicit targets are reserved first, so a dictionary rename never collides with one.
  const taken = new Set(channels.filter((c) => c.target).map((c) => c.target as string));
  const fromDictionary = (mnemonic: string): ChannelMapping | undefined => {
    if (!spec.useDictionary) return undefined;
    const entry = lookupDictionary(dictionary, mnemonic);
    if (!entry || entry.mnemonic === mnemonic) return undefined;
    if (taken.has(entry.mnemonic)) {
      // two rig curves for one standard name: keep the second as it is
      notes.push(`${mnemonic}: dictionary name ${entry.mnemonic} is already taken on this log; kept as ${mnemonic}`);
      return undefined;
    }
    taken.add(entry.mnemonic);
    const unit = curves.get(mnemonic)?.unit ?? '';
    let targetUnit: string | undefined;
    if (entry.unit) {
      if (canConvert(unit, entry.unit)) targetUnit = entry.unit;
      else notes.push(`${mnemonic}: dictionary unit ${entry.unit} cannot be reached from the rig unit ${unit || '(none)'}; kept ${unit || 'as is'}`);
    }
    return { source: mnemonic, target: entry.mnemonic, targetUnit, targetDescription: entry.description };
  };
  const mappingFor = (mnemonic: string): { mapping?: ChannelMapping; via: ColumnPlan['via'] } => {
    const explicit = channels.find((c) => c.source === mnemonic);
    // A channel that only selects the curve (no rename, unit or description) still takes the dictionary's name.
    if (explicit && (explicit.target || explicit.targetUnit || explicit.targetDescription || explicit.targetClassWitsml)) return { mapping: explicit, via: 'explicit' };
    const dict = fromDictionary(mnemonic);
    if (dict) return { mapping: dict, via: 'dictionary' };
    return { mapping: explicit, via: 'none' };
  };
  const problems: string[] = [];
  const build = (mnemonic: string): ColumnPlan | undefined => {
    const curve = curves.get(mnemonic);
    if (!curve) {
      problems.push(`curve "${mnemonic}" is not on source log ${sourceLog.uid}`);
      return undefined;
    }
    const { mapping, via } = mappingFor(mnemonic);
    const sourceUnit = curve.unit ?? '';
    // An explicit target unit is written in dictionary spelling (ft/hr → ft/h); an unmapped curve keeps the source's.
    const targetUnit = mapping?.targetUnit ? normalizeUnit(mapping.targetUnit) : sourceUnit;
    let convert: ((v: number) => number) | undefined;
    try {
      convert = converter(sourceUnit, targetUnit);
    } catch (e) {
      problems.push(`${mnemonic}: ${(e as Error).message}`);
    }
    return {
      source: mnemonic,
      target: mapping?.target ?? mnemonic,
      sourceUnit,
      targetUnit,
      description: mapping?.targetDescription ?? curve.curveDescription,
      classWitsml: mapping?.targetClassWitsml ?? curve.classWitsml,
      typeLogData: curve.typeLogData,
      nullValue: curve.nullValue,
      convert,
      isIndex: mnemonic === indexSource,
      via,
    };
  };

  const columns: ColumnPlan[] = [];
  const indexCol = build(indexSource);
  if (indexCol) columns.push(indexCol);
  const dataMnemonics = selectAll
    ? sourceLog.curves.map((c) => c.mnemonic).filter((m) => m !== indexSource)
    : channels.map((c) => c.source).filter((m) => m !== indexSource);
  for (const m of dataMnemonics) {
    const col = build(m);
    if (col) columns.push(col);
  }
  if (problems.length) throw new Error(`Channel mapping invalid: ${problems.join('; ')}`);
  if (columns.length < 2) throw new Error('Channel mapping selects no data curves');

  return { indexSource, indexTarget: indexCol?.target ?? indexSource, columns, selectAll, notes };
}

/**
 * Fits the plan to a town log that already exists. The town header is the authority on units once it
 * holds rows: a curve the plan would write in another unit is converted to the town's unit instead
 * (noted, so the operator sees that the job's setting was overruled), and a town unit the rig unit
 * cannot reach stops the job at start rather than mixing two units in one column. Curves the town log
 * does not have yet are left as planned; the job adds them.
 */
export function reconcileWithTarget(plan: ChannelPlan, targetLog: Pick<Log, 'uid' | 'curves'>): ChannelPlan {
  const have = new Map(targetLog.curves.map((c) => [c.mnemonic, c]));
  const notes: string[] = [];
  const problems: string[] = [];
  const columns = plan.columns.map((c): ColumnPlan => {
    const town = have.get(c.target);
    if (!town) return c;
    const townUnit = town.unit ?? '';
    if (!townUnit || normalizeUnit(townUnit) === normalizeUnit(c.targetUnit)) return c;
    if (c.isIndex || c.typeLogData === 'date time') return c; // the index is the store's business
    let convert: ((v: number) => number) | undefined;
    try {
      convert = converter(c.sourceUnit, townUnit);
    } catch (e) {
      problems.push(`${c.target}: town log ${targetLog.uid} has it in ${townUnit}, ${(e as Error).message}`);
      return c;
    }
    notes.push(`${c.target}: town log ${targetLog.uid} already has this curve in ${townUnit}; writing ${townUnit} instead of ${c.targetUnit || 'the rig unit'}`);
    return { ...c, targetUnit: normalizeUnit(townUnit), convert, via: 'target' };
  });
  if (problems.length) throw new Error(`Channel mapping conflicts with the target log: ${problems.join('; ')}`);
  return { ...plan, columns, notes: [...plan.notes, ...notes] };
}

export interface MappingPreviewColumn {
  source: string;
  sourceUnit: string;
  target: string;
  targetUnit: string;
  /** The values are changed on the way (unit arithmetic), not just relabelled. */
  converted: boolean;
  via: ColumnPlan['via'];
  description?: string;
}

export interface MappingPreview {
  columns: MappingPreviewColumn[];
  notes: string[];
  /** Why no plan could be made: the message the job would stop with. */
  error?: string;
  /** A few source rows next to what the target would get, when a sample block was given. */
  sample?: { source: LogDataBlock; mapped: LogDataBlock };
  /** Curves of the plan the town log does not have yet (and would be added), when the town log was given. */
  wouldAdd?: string[];
}

/**
 * Dry run of one log's mapping for the screen: the plan as a table, the notes, and a handful of source
 * rows mapped the way a pass would map them. Never writes. A plan that would stop the job comes back as
 * `error` instead of throwing, so the editor can show it under the table.
 */
export function previewMapping(sourceLog: Log, spec: LogSyncSpec, dictionary: DictionaryEntry[] = [], sample?: LogDataBlock, targetLog?: Pick<Log, 'uid' | 'curves'>): MappingPreview {
  let plan: ChannelPlan;
  try {
    plan = planChannels(sourceLog, spec, dictionary);
    if (targetLog) plan = reconcileWithTarget(plan, targetLog);
  } catch (e) {
    return { columns: [], notes: [], error: (e as Error).message };
  }
  const columns = plan.columns.map((c) => ({ source: c.source, sourceUnit: c.sourceUnit, target: c.target, targetUnit: c.targetUnit, converted: Boolean(c.convert), via: c.via, description: c.description }));
  const out: MappingPreview = { columns, notes: plan.notes };
  if (targetLog) {
    const have = new Set(targetLog.curves.map((c) => c.mnemonic));
    out.wouldAdd = plan.columns.filter((c) => !have.has(c.target)).map((c) => c.target);
  }
  if (sample) {
    try {
      out.sample = { source: sample, mapped: mapBlock(sample, plan, sourceLog.nullValue) };
    } catch (e) {
      out.error = (e as Error).message;
    }
  }
  return out;
}

/** The dictionary entry a rig mnemonic belongs to: its standard name or any alias, ignoring case. */
export function lookupDictionary(dictionary: DictionaryEntry[], mnemonic: string): DictionaryEntry | undefined {
  const m = mnemonic.trim().toLowerCase();
  return dictionary.find((e) => e.mnemonic.toLowerCase() === m || e.aliases.some((a) => a.trim().toLowerCase() === m));
}

/** Parses `mnemonic,aliases (separated by |),unit,description` CSV lines (a header line is skipped). */
export function parseDictionaryCsv(text: string): DictionaryEntry[] {
  const out: DictionaryEntry[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const [mnemonic, aliases = '', unit = '', ...rest] = line.split(',').map((x) => x.trim());
    if (!mnemonic || /^mnemonic$/i.test(mnemonic)) continue;
    out.push({ mnemonic, aliases: aliases.split('|').map((a) => a.trim()).filter(Boolean), unit: unit || undefined, description: rest.join(',').trim() || undefined });
  }
  return out;
}

/** Applies the plan to one source logData block: select, reorder, rename, convert. Nulls and null-value sentinels pass through untouched. */
export function mapBlock(block: LogDataBlock, plan: ChannelPlan, logNullValue?: string): LogDataBlock {
  const srcIndex = new Map(block.mnemonics.map((m, i) => [m, i]));
  const present = plan.columns.filter((c) => srcIndex.has(c.source));
  if (!present.some((c) => c.isIndex)) throw new Error(`Block lacks index curve ${plan.indexSource}`);
  const rows = block.rows.map((row) =>
    present.map((c) => {
      const raw = row[srcIndex.get(c.source) as number] ?? '';
      if (!c.convert || raw === '' || raw === c.nullValue || raw === logNullValue) return raw;
      const n = Number(raw);
      return Number.isFinite(n) ? tidy(c.convert(n)) : raw;
    }),
  );
  return { mnemonics: present.map((c) => c.target), units: present.map((c) => c.targetUnit), rows };
}

export interface TargetLogIdentity {
  uidWell: string;
  uidWellbore: string;
  uid: string;
  nameWell: string;
  nameWellbore: string;
  name: string;
}

function curveInfo(version: WitsmlVersion, c: ColumnPlan, columnIndex: number): XmlNode {
  const is141 = version === '1.4.1.1';
  return x(
    'logCurveInfo',
    is141 ? { uid: c.target } : {},
    x('mnemonic', {}, c.target),
    c.classWitsml ? x('classWitsml', {}, c.classWitsml) : null,
    x('unit', {}, c.targetUnit || 'unitless'),
    c.nullValue ? x('nullValue', {}, c.nullValue) : null,
    is141 ? null : x('columnIndex', {}, String(columnIndex)),
    c.description ? x('curveDescription', {}, c.description) : null,
    x('typeLogData', {}, c.typeLogData ?? (c.isIndex && version === '1.4.1.1' ? 'date time' : 'double')),
  );
}

/** AddToStore document for the target log: header + curve definitions, no data, no server-computed limits. */
export function targetLogHeaderXml(version: WitsmlVersion, source: Log, plan: ChannelPlan, ids: TargetLogIdentity): string {
  const is141 = version === '1.4.1.1';
  return serializeXml(
    rootElement(
      version,
      'log',
      x(
        'log',
        { uidWell: ids.uidWell, uidWellbore: ids.uidWellbore, uid: ids.uid },
        x('nameWell', {}, ids.nameWell),
        x('nameWellbore', {}, ids.nameWellbore),
        x('name', {}, ids.name),
        source.serviceCompany ? x('serviceCompany', {}, source.serviceCompany) : null,
        source.runNumber ? x('runNumber', {}, source.runNumber) : null,
        x('indexType', {}, source.indexType ?? 'date time'),
        source.direction ? x('direction', {}, source.direction) : null,
        x('indexCurve', is141 ? {} : { columnIndex: '1' }, plan.indexTarget),
        source.nullValue ? x('nullValue', {}, source.nullValue) : null,
        ...plan.columns.map((c, i) => curveInfo(version, c, i + 1)),
      ),
    ),
  );
}

/**
 * AddToStore document for the target log built from the source's own header document, so every
 * header field the rig set (stepIncrement, description, logParam, comments, per-curve mnemAlias /
 * sensorOffset / dataSource, …) reaches the target. Identity is replaced, server-managed elements are
 * stripped, and the curve set is the channel plan's: renamed mnemonics, target units, overrides, and
 * — on 1.3.1.1 — fresh columnIndex values. The result is in the source's schema version; convert it
 * for a target that speaks another.
 */
export function targetLogHeaderFromSource(sourceHeaderXml: string, plan: ChannelPlan, ids: TargetLogIdentity): string {
  const rewritten = rewriteObjectDocument(sourceHeaderXml, 'log', ids);
  const root = parseElementTree(rewritten);
  const log = root.children.find((c) => c.tag === 'log');
  if (!log) throw new Error('Source header document has no <log>');
  const is131 = root.attrs.version === '1.3.1.1' || root.attrs.xmlns === 'http://www.witsml.org/schemas/131';
  const leaf = (tag: string, text: string, attrs: Record<string, string> = {}): El => ({ tag, attrs, children: [], text });
  const sourceCurves = new Map(log.children.filter((c) => c.tag === 'logCurveInfo').map((c) => [c.children.find((g) => g.tag === 'mnemonic')?.text ?? '', c]));
  const set = (el: El, tag: string, value: string | undefined, attrs?: Record<string, string>) => {
    if (value === undefined) return;
    const at = el.children.findIndex((g) => g.tag === tag);
    const node = leaf(tag, value, attrs ?? (at >= 0 ? el.children[at].attrs : {}));
    if (at >= 0) el.children[at] = node;
    else el.children.push(node); // conformDocument puts it in sequence
  };

  const curves = plan.columns.map((c, i) => {
    const src = sourceCurves.get(c.source);
    const el: El = src ? { ...src, attrs: { ...src.attrs }, children: src.children.filter((g) => g.tag !== 'columnIndex') } : { tag: 'logCurveInfo', attrs: {}, children: [] };
    if ('uid' in el.attrs || !is131) el.attrs.uid = c.target;
    set(el, 'mnemonic', c.target);
    set(el, 'unit', c.targetUnit || 'unitless');
    set(el, 'curveDescription', c.description);
    set(el, 'classWitsml', c.classWitsml);
    if (!el.children.some((g) => g.tag === 'typeLogData')) set(el, 'typeLogData', c.typeLogData ?? 'double');
    if (is131) set(el, 'columnIndex', String(i + 1));
    return el;
  });

  const indexCol = plan.columns.find((c) => c.isIndex);
  const children: El[] = [];
  let placed = false;
  for (const child of log.children) {
    if (child.tag === 'logCurveInfo') {
      if (!placed) children.push(...curves);
      placed = true;
    } else if (child.tag === 'indexCurve') {
      children.push(leaf('indexCurve', plan.indexTarget, is131 ? { columnIndex: '1' } : {}));
    } else if (child.tag === 'stepIncrement' && indexCol?.convert && child.text !== undefined && Number.isFinite(Number(child.text))) {
      // A converted index (m → ft) needs its step in the new unit too.
      children.push({ ...child, attrs: { ...child.attrs, uom: indexCol.targetUnit }, text: tidy(indexCol.convert(Number(child.text)) - indexCol.convert(0)) });
    } else {
      children.push(child);
    }
  }
  if (!placed) children.push(...curves);
  if (!children.some((c) => c.tag === 'indexCurve')) children.push(leaf('indexCurve', plan.indexTarget, is131 ? { columnIndex: '1' } : {}));
  const doc = serializeElementTree({ ...root, children: [{ ...log, children }] });
  return conformDocument(doc, 'log').xml;
}

/** UpdateInStore document that only adds curve definitions (new mnemonics on an existing target log). */
export function addCurvesXml(version: WitsmlVersion, columns: ColumnPlan[], ids: TargetLogIdentity, firstColumnIndex: number): string {
  return serializeXml(
    rootElement(
      version,
      'log',
      x(
        'log',
        { uidWell: ids.uidWell, uidWellbore: ids.uidWellbore, uid: ids.uid },
        ...columns.map((c, i) => curveInfo(version, c, firstColumnIndex + i)),
      ),
    ),
  );
}

/** UpdateInStore document carrying mapped data rows. 1.4.1.1: self-describing logData blocks; 1.3.1.1: columnIndex-defined. */
export function logDataXml(version: WitsmlVersion, ids: TargetLogIdentity, blocks: LogDataBlock[], indexType: string | undefined): string {
  const is141 = version === '1.4.1.1';
  const children: XmlNode[] = [];
  if (is141) {
    for (const b of blocks) {
      children.push(
        x(
          'logData',
          {},
          x('mnemonicList', {}, b.mnemonics.join(',')),
          x('unitList', {}, b.units.join(',')),
          ...b.rows.map((r) => x('data', {}, r.join(','))),
        ),
      );
    }
  } else {
    // 1.3.1.1 carries one logData; the column order is declared through logCurveInfo/columnIndex.
    const first = blocks[0];
    if (first) {
      children.push(x('indexType', {}, indexType ?? 'date time'));
      children.push(x('indexCurve', { columnIndex: '1' }, first.mnemonics[0] ?? ''));
      first.mnemonics.forEach((m, i) => children.push(x('logCurveInfo', {}, x('mnemonic', {}, m), x('unit', {}, first.units[i] || 'unitless'), x('columnIndex', {}, String(i + 1)))));
      children.push(x('logData', {}, ...blocks.flatMap((b) => b.rows.map((r) => x('data', {}, r.join(','))))));
    }
  }
  return serializeXml(rootElement(version, 'log', x('log', { uidWell: ids.uidWell, uidWellbore: ids.uidWellbore, uid: ids.uid }, ...children)));
}
