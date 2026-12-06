/**
 * LAS import: a CWLS LAS file becomes a WITSML log on a store. The curves become logCurveInfo
 * entries (units as the file names them, descriptions kept), a depth file a `measured depth` log and
 * a time file (ISO index, or a `toLas` export with its TORIG parameter) a `date time` log. The log is
 * created under an existing wellbore, or an existing log gets the curves it lacks and the rows
 * appended; rows go in pages, and the store's end index is checked afterwards.
 */
import { rootElement, serializeXml, x, type LogDataBlock, type WitsmlClient, type WitsmlVersion, type XmlNode } from '@openwitsml/core';
import { lasWellInfo, parseLas, type LasFile } from '@openwitsml/export';
import { endIndexOf, indexKind } from './indexes.js';
import { addCurvesXml, logDataXml, type ColumnPlan, type TargetLogIdentity } from './mapping.js';
import { normalizeUnit } from './units.js';

export interface LasImportRequest {
  /** The LAS text. */
  las: string;
  uidWell: string;
  uidWellbore: string;
  /** uid of the log to create or extend; default: from the file's LOGID parameter, else the index-and-first-curve name. */
  uid?: string;
  /** Name of a created log; default the file's WELL and the first curve. */
  name?: string;
  /** Force the index kind; default from the file. */
  indexType?: 'measured depth' | 'date time';
  /** What to do when the log exists: refuse (default) or append (curves added, rows upserted). */
  existing?: 'fail' | 'append';
  /** Curves to import; default all. */
  mnemonics?: string[];
  /** Rows per UpdateInStore (default 5000). */
  batchRows?: number;
  /** Report the plan, write nothing. */
  dryRun?: boolean;
}

export interface LasImportReport {
  log: { uidWell: string; uidWellbore: string; uid: string; name: string };
  /** The log was created (else extended). */
  created: boolean;
  indexType: 'measured depth' | 'date time';
  curves: Array<{ mnemonic: string; unit: string; description?: string }>;
  /** Curves added to an existing log. */
  curvesAdded: string[];
  rows: number;
  /** The store's end index after the write. */
  endIndex?: string;
  warnings: string[];
  dryRun: boolean;
  elapsedMs: number;
}

/** LAS units are upper-case ("M", "FT/H", "G/CM3"); WITSML wants the Energistics symbol. */
function witsmlUnit(u: string): string {
  const t = u.trim();
  if (!t) return 'unitless';
  const n = normalizeUnit(t);
  if (n !== t) return n;
  const lower = t.toLowerCase();
  const map: Record<string, string> = { m: 'm', ft: 'ft', 'ft/h': 'ft/h', 'ft/hr': 'ft/h', 'm/h': 'm/h', 'm/hr': 'm/h', gapi: 'gAPI', api: 'gAPI', 'g/cm3': 'g/cm3', 'g/cc': 'g/cm3', 'lb/gal': 'lbm/galUS', ppg: 'lbm/galUS', psi: 'psi', kpa: 'kPa', bar: 'bar', klbf: 'klbf', klb: 'klbf', kn: 'kN', rpm: 'rpm', 'ohm.m': 'ohm.m', ohmm: 'ohm.m', us: 'us', 'us/ft': 'us/ft', 'us/m': 'us/m', degc: 'degC', degf: 'degF', pu: '%', '%': '%', s: 's', min: 'min', h: 'h', 'l/min': 'L/min', 'gal/min': 'galUS/min', gpm: 'galUS/min', 'kn.m': 'kN.m', 'kft.lbf': 'kft.lbf', 'ft.lbf': 'ft.lbf', mm: 'mm', in: 'in', 'in.': 'in', deg: 'dega', dega: 'dega' };
  return map[lower] ?? t;
}

function headerXml(version: WitsmlVersion, ids: TargetLogIdentity, indexType: string, index: { mnemonic: string; unit: string }, curves: LasImportReport['curves'], las: LasFile): string {
  const is141 = version === '1.4.1.1';
  const info = lasWellInfo(las);
  const curveInfo = (mnemonic: string, unit: string, typeLogData: string, description: string | undefined, column: number): XmlNode =>
    x('logCurveInfo', is141 ? { uid: mnemonic } : {}, x('mnemonic', {}, mnemonic), x('unit', {}, unit), is141 ? null : x('columnIndex', {}, String(column)), description ? x('curveDescription', {}, description) : null, x('typeLogData', {}, typeLogData));
  const isTime = indexType === 'date time';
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
        info.serviceCompany ? x('serviceCompany', {}, info.serviceCompany) : null,
        x('indexType', {}, indexType),
        x('indexCurve', is141 ? {} : { columnIndex: '1' }, index.mnemonic),
        curveInfo(index.mnemonic, isTime ? 'unitless' : index.unit, isTime ? 'date time' : 'double', isTime ? 'Time index' : 'Index', 1),
        ...curves.map((c, i) => curveInfo(c.mnemonic, c.unit, 'double', c.description, i + 2)),
      ),
    ),
  );
}

/** Imports a LAS file as a log on `client`; see LasImportRequest. */
export async function importLas(client: WitsmlClient, req: LasImportRequest): Promise<LasImportReport> {
  const t0 = Date.now();
  if (!req.las?.trim()) throw new Error('LAS text is empty');
  if (!req.uidWell || !req.uidWellbore) throw new Error('uidWell and uidWellbore are required');
  const las = parseLas(req.las);
  const warnings = [...las.warnings];
  if (!client.version) await client.connect();
  const version = client.version as WitsmlVersion;

  const indexType: LasImportReport['indexType'] = req.indexType ?? (las.index.kind === 'time' ? 'date time' : 'measured depth');
  const isTime = indexType === 'date time';
  if (isTime && las.index.kind !== 'time') throw new Error('a date time log needs ISO 8601 times in the index column (or a toLas export with TORIG)');
  const indexUnit = isTime ? 'unitless' : witsmlUnit(las.index.unit || 'm');
  if (!isTime && !las.index.unit) warnings.push('the index has no unit in the file; m assumed');
  const wanted = req.mnemonics?.map((m) => m.toUpperCase());
  const dataCurves = las.curves.slice(1).filter((c) => !wanted || wanted.includes(c.mnemonic.toUpperCase()));
  if (!dataCurves.length) throw new Error('the file has no data curves to import');
  const seen = new Set<string>();
  const curves: LasImportReport['curves'] = [];
  for (const c of dataCurves) {
    if (seen.has(c.mnemonic)) {
      warnings.push(`curve ${c.mnemonic} appears twice; the second is skipped`);
      continue;
    }
    seen.add(c.mnemonic);
    curves.push({ mnemonic: c.mnemonic, unit: witsmlUnit(c.unit), description: c.description || undefined });
  }
  const info = lasWellInfo(las);
  const uid = req.uid || las.parameters.LOGID?.value || `${las.index.mnemonic}-${curves[0].mnemonic}`;
  const [well] = await client.getWells({ uidWell: req.uidWell });
  if (!well) throw new Error(`Well ${req.uidWell} not found on ${client.url}`);
  const [wellbore] = await client.getWellbores({ uidWell: req.uidWell, uidWellbore: req.uidWellbore });
  if (!wellbore) throw new Error(`Wellbore ${req.uidWellbore} not found in well ${req.uidWell}`);
  const ids: TargetLogIdentity = { uidWell: req.uidWell, uidWellbore: req.uidWellbore, uid, nameWell: well.name ?? req.uidWell, nameWellbore: wellbore.name ?? req.uidWellbore, name: req.name || `${info.name ?? well.name ?? req.uidWell} ${curves[0].mnemonic}${curves.length > 1 ? ` +${curves.length - 1}` : ''}` };

  const [existing] = await client.getLogLimits({ uidWell: req.uidWell, uidWellbore: req.uidWellbore, uid, includeCurveInfo: true });
  const report: LasImportReport = { log: { uidWell: ids.uidWell, uidWellbore: ids.uidWellbore, uid, name: existing?.name ?? ids.name }, created: !existing, indexType, curves, curvesAdded: [], rows: las.rows.length, warnings, dryRun: Boolean(req.dryRun), elapsedMs: 0 };
  let indexMnemonic = las.index.mnemonic;
  if (existing) {
    if ((req.existing ?? 'fail') !== 'append') throw new Error(`Log ${uid} already exists in ${req.uidWellbore}; pass existing: 'append' to add to it, or another uid`);
    if (existing.indexType && existing.indexType !== indexType) throw new Error(`Log ${uid} is a ${existing.indexType} log; the file is ${indexType}`);
    indexMnemonic = existing.indexCurve ?? indexMnemonic;
    const have = new Map(existing.curves.map((c) => [c.mnemonic, c]));
    for (const c of curves) {
      const h = have.get(c.mnemonic);
      if (h && h.unit && h.unit !== c.unit) warnings.push(`curve ${c.mnemonic} is in ${h.unit} on the store but ${c.unit} in the file; values are written as they are`);
    }
    report.curvesAdded = curves.filter((c) => !have.has(c.mnemonic)).map((c) => c.mnemonic);
  }
  const rows = las.rows.filter((r) => r[0] !== '').map((r) => [r[0], ...dataCurves.map((c) => r[las.curves.indexOf(c)] ?? '')]);
  const dropped = las.rows.length - rows.length;
  if (dropped) warnings.push(`${dropped} row(s) without an index value were skipped`);
  report.rows = rows.length;
  report.elapsedMs = Date.now() - t0;
  if (req.dryRun) return report;

  if (!existing) {
    await client.addToStore('log', headerXml(version, ids, indexType, { mnemonic: indexMnemonic, unit: indexUnit }, curves, las));
  } else if (report.curvesAdded.length) {
    const columns: ColumnPlan[] = report.curvesAdded.map((m) => {
      const c = curves.find((k) => k.mnemonic === m)!;
      return { source: m, target: m, sourceUnit: c.unit, targetUnit: c.unit, description: c.description, isIndex: false, via: 'none' };
    });
    await client.updateInStore('log', addCurvesXml(version, columns, ids, existing.curves.length + 1));
  }
  const page = req.batchRows ?? 5000;
  const mnemonics = [indexMnemonic, ...curves.map((c) => c.mnemonic)];
  const units = [indexUnit, ...curves.map((c) => c.unit)];
  for (let i = 0; i < rows.length; i += page) {
    const block: LogDataBlock = { mnemonics, units, rows: rows.slice(i, i + page) };
    await client.updateInStore('log', logDataXml(version, ids, [block], indexType));
  }
  const [after] = await client.getLogLimits({ uidWell: req.uidWell, uidWellbore: req.uidWellbore, uid, includeCurveInfo: false });
  report.endIndex = after ? endIndexOf(after, indexKind(indexType)) : undefined;
  if (rows.length && report.endIndex === undefined) warnings.push('the store reports no end index after the write');
  report.elapsedMs = Date.now() - t0;
  return report;
}
