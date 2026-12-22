/**
 * Query-template builders for WMLS_GetFromStore.
 *
 * Templates spell out every element they want returned (the "requested" style) because it works on
 * every server in the field, including old 1.3.1.1 stores that mis-handle returnElements=all. The
 * shapes follow the WITSML schemas and are version-aware:
 * 1.4.1.1 needs `uid=""` on recurring elements and `uom=""` on measures, 1.3.1.1 must not have them.
 */
import { DATA_NAMESPACE, type WitsmlVersion } from './version.js';
import { serializeXml, x, type XmlAttrs, type XmlNode } from './xml.js';

export type IndexType = 'measured depth' | 'vertical depth' | 'date time' | 'elapsed time';

export interface ObjectIds {
  uidWell?: string;
  uidWellbore?: string;
  uid?: string;
}

export interface NameFilters {
  nameWell?: string;
  nameWellbore?: string;
  name?: string;
}

/** WITSML 1.x plural names are always singular + "s" (trajectorys, wbGeometrys, ...). */
export function pluralOf(type: string): string {
  return `${type}s`;
}

export function rootElement(version: WitsmlVersion, type: string, ...children: XmlNode[]): XmlNode {
  return x(
    pluralOf(type),
    { xmlns: DATA_NAMESPACE[version], 'xmlns:xsi': 'http://www.w3.org/2001/XMLSchema-instance', version },
    ...children,
  );
}

export function toXml(node: XmlNode): string {
  return serializeXml(node);
}

/** uid attributes for a data-object of `type`. Empty string means "any" in a query. */
export function objectAttrs(type: string, ids: ObjectIds): XmlAttrs {
  if (type === 'well') return { uid: ids.uidWell ?? ids.uid ?? '' };
  if (type === 'wellbore') return { uidWell: ids.uidWell ?? '', uid: ids.uidWellbore ?? ids.uid ?? '' };
  return { uidWell: ids.uidWell ?? '', uidWellbore: ids.uidWellbore ?? '', uid: ids.uid ?? '' };
}

/** `<el>value</el>` when a filter value is given, otherwise `<el/>` ("return this element"). */
function opt(name: string, value?: string | number, attrs: XmlAttrs = {}): XmlNode {
  return value === undefined || value === '' ? x(name, attrs) : x(name, attrs, String(value));
}

/** A measure element: 1.4.1.1 templates carry `uom=""` (the schema requires the attribute), 1.3.1.1 do not. */
/**
 * Empty measure template. `uom` is a required attribute in both versions, and PDS answers -1002 to a
 * 1.3.1.1 header query whose logCurveInfo carries a bare `<minIndex/>`, so it is always asked for.
 */
function meas(version: WitsmlVersion, name: string, extra: XmlAttrs = {}): XmlNode {
  return x(name, version === '1.4.1.1' ? { uom: '', ...extra } : { uom: '' });
}

function recurring(version: WitsmlVersion, name: string, ...children: Array<XmlNode | null>): XmlNode {
  return x(name, version === '1.4.1.1' ? { uid: '' } : {}, ...children);
}

// ---------------------------------------------------------------------------

/** Minimal template for returnElements=id-only / header-only / all, or for DeleteFromStore. */
export function idOnlyQuery(version: WitsmlVersion, type: string, ids: ObjectIds = {}): string {
  return toXml(rootElement(version, type, x(type, objectAttrs(type, ids))));
}

export interface WellsQuery {
  uidWell?: string;
  name?: string;
  activeOnly?: boolean;
}

export function wellsQuery(version: WitsmlVersion, o: WellsQuery = {}): string {
  return toXml(
    rootElement(
      version,
      'well',
      x(
        'well',
        { uid: o.uidWell ?? '' },
        opt('name', o.name),
        x('field'),
        x('country'),
        x('operator'),
        x('timeZone'),
        o.activeOnly ? x('statusWell', {}, 'active') : x('statusWell'),
        x('commonData', {}, x('dTimCreation'), x('dTimLastChange')),
      ),
    ),
  );
}

export interface WellboresQuery {
  uidWell: string;
  uidWellbore?: string;
  nameWell?: string;
  name?: string;
}

/** The wellbores of a well with their names only: for stores that fail on the fuller template. */
export function wellboreNamesQuery(version: WitsmlVersion, o: WellboresQuery): string {
  return toXml(rootElement(version, 'wellbore', x('wellbore', { uidWell: o.uidWell, uid: o.uidWellbore ?? '' }, x('nameWell'), x('name'))));
}

export function wellboresQuery(version: WitsmlVersion, o: WellboresQuery): string {
  return toXml(
    rootElement(
      version,
      'wellbore',
      x(
        'wellbore',
        { uidWell: o.uidWell, uid: o.uidWellbore ?? '' },
        opt('nameWell', o.nameWell),
        opt('name', o.name),
        x('number'),
        x('statusWellbore'),
        x('typeWellbore'),
        x('shape'),
        x('commonData', {}, x('dTimCreation'), x('dTimLastChange')),
      ),
    ),
  );
}

export interface LogHeaderQuery extends ObjectIds, NameFilters {
  indexType?: IndexType;
}

/** Full log header incl. curve metadata, for time and depth logs. */
export function logHeaderQuery(version: WitsmlVersion, o: LogHeaderQuery = {}): string {
  const is141 = version === '1.4.1.1';
  return toXml(
    rootElement(
      version,
      'log',
      x(
        'log',
        objectAttrs('log', o),
        opt('nameWell', o.nameWell),
        opt('nameWellbore', o.nameWellbore),
        opt('name', o.name),
        is141 ? x('objectGrowing') : null,
        is141 ? x('dataRowCount') : null,
        x('serviceCompany'),
        x('runNumber'),
        opt('indexType', o.indexType),
        meas(version, 'startIndex'),
        meas(version, 'endIndex'),
        x('startDateTimeIndex'),
        x('endDateTimeIndex'),
        x('direction'),
        x('indexCurve'),
        meas(version, 'stepIncrement'),
        x('nullValue'),
        recurring(
          version,
          'logCurveInfo',
          x('mnemonic'),
          x('classWitsml'),
          x('unit'),
          x('mnemAlias'),
          x('nullValue'),
          meas(version, 'minIndex'),
          meas(version, 'maxIndex'),
          x('minDateTimeIndex'),
          x('maxDateTimeIndex'),
          is141 ? null : x('columnIndex'),
          x('curveDescription'),
          meas(version, 'sensorOffset'),
          x('dataSource'),
          x('typeLogData'),
        ),
        x('commonData', {}, x('dTimCreation'), x('dTimLastChange'), x('itemState')),
      ),
    ),
  );
}

export interface LogLimitsQuery extends ObjectIds {
  name?: string;
  /**
   * Include `<logCurveInfo><mnemonic/></logCurveInfo>` to get the curve list with the limits.
   * Some stores reject it; turn it off for those.
   */
  includeCurveInfo?: boolean;
  /** Also ask each curve's own index range (minIndex/maxIndex or min/maxDateTimeIndex); costs the store a scan per curve on some servers. */
  includeCurveRanges?: boolean;
}

/** Cheap "what range does this log cover" query: index limits and row count, no data. */
export function logLimitsQuery(version: WitsmlVersion, o: LogLimitsQuery = {}): string {
  const is141 = version === '1.4.1.1';
  return toXml(
    rootElement(
      version,
      'log',
      x(
        'log',
        objectAttrs('log', o),
        x('nameWell'),
        x('nameWellbore'),
        opt('name', o.name),
        is141 ? x('objectGrowing') : null,
        is141 ? x('dataRowCount') : null,
        x('indexType'),
        x('startIndex'),
        x('endIndex'),
        x('startDateTimeIndex'),
        x('endDateTimeIndex'),
        x('indexCurve'),
        // Spec rule (-461): a logCurveInfo in a growing-object query must carry a mnemonic element.
        // A bare `<logCurveInfo uid=""/>` works on lenient stores; PDS rejects it.
        // The unit comes too: the sync engine fits its plan to the units a town log already has.
        o.includeCurveInfo === false ? null : recurring(version, 'logCurveInfo', x('mnemonic'), x('unit'), ...(o.includeCurveRanges ? [meas(version, 'minIndex'), meas(version, 'maxIndex'), x('minDateTimeIndex'), x('maxDateTimeIndex')] : [])),
      ),
    ),
  );
}

export interface LogDataQuery extends ObjectIds, NameFilters {
  indexType: IndexType;
  /** Depth / elapsed-time logs. Omit end for "to the latest" (open-ended). */
  startIndex?: string | number;
  endIndex?: string | number;
  /** Date-time logs, ISO 8601 with zone. Omit end for "to the latest". */
  startDateTimeIndex?: string;
  endDateTimeIndex?: string;
  /** Subset of curves. The index curve is always returned by the store. Omit for all curves. */
  mnemonics?: string[];
}

export function logDataQuery(version: WitsmlVersion, o: LogDataQuery): string {
  const is141 = version === '1.4.1.1';
  const isTime = o.indexType === 'date time';
  // 1.3.1.1 data is positional: the reply's columns follow the logCurveInfo/columnIndex it returns, so
  // the query must ask for them (all curves when no mnemonic is named). 1.4.1.1 rows are described by
  // mnemonicList instead.
  const curves = is141
    ? (o.mnemonics ?? []).map((m) => recurring(version, 'logCurveInfo', x('mnemonic', {}, m)))
    : (o.mnemonics?.length ? o.mnemonics : ['']).map((m) => x('logCurveInfo', {}, x('mnemonic', {}, m || undefined), x('unit'), x('columnIndex')));
  return toXml(
    rootElement(
      version,
      'log',
      x(
        'log',
        objectAttrs('log', o),
        opt('nameWell', o.nameWell),
        opt('nameWellbore', o.nameWellbore),
        opt('name', o.name),
        x('indexType', {}, o.indexType),
        isTime ? opt('startDateTimeIndex', o.startDateTimeIndex) : opt('startIndex', o.startIndex),
        isTime ? opt('endDateTimeIndex', o.endDateTimeIndex) : opt('endIndex', o.endIndex),
        x('indexCurve'),
        ...curves,
        is141 ? x('logData', {}, x('mnemonicList'), x('unitList'), x('data')) : x('logData', {}, x('data')),
      ),
    ),
  );
}

/**
 * Log data with the least a store needs to be told: the log's identity, the index range and, when a
 * subset is wanted, the curves. Sent with returnElements=data-only (1.4.1.1) to stores that fail on
 * the fuller template.
 */
export function logDataMinimalQuery(version: WitsmlVersion, o: LogDataQuery): string {
  const isTime = o.indexType === 'date time';
  const range = isTime
    ? [o.startDateTimeIndex ? x('startDateTimeIndex', {}, o.startDateTimeIndex) : null, o.endDateTimeIndex ? x('endDateTimeIndex', {}, o.endDateTimeIndex) : null]
    : [o.startIndex !== undefined && o.startIndex !== '' ? x('startIndex', { uom: '' }, String(o.startIndex)) : null, o.endIndex !== undefined && o.endIndex !== '' ? x('endIndex', { uom: '' }, String(o.endIndex)) : null];
  const curves = (o.mnemonics ?? []).map((m) => recurring(version, 'logCurveInfo', x('mnemonic', {}, m)));
  return toXml(rootElement(version, 'log', x('log', objectAttrs('log', o), ...range, ...curves)));
}

export interface TrajectoryQuery extends ObjectIds, NameFilters {}

export function trajectoryQuery(version: WitsmlVersion, o: TrajectoryQuery = {}): string {
  const is141 = version === '1.4.1.1';
  const datum = is141 ? { datum: '' } : {};
  return toXml(
    rootElement(
      version,
      'trajectory',
      x(
        'trajectory',
        objectAttrs('trajectory', o),
        opt('nameWell', o.nameWell),
        opt('nameWellbore', o.nameWellbore),
        opt('name', o.name),
        is141 ? x('objectGrowing') : null,
        x('dTimTrajStart'),
        x('dTimTrajEnd'),
        meas(version, 'mdMn', datum),
        meas(version, 'mdMx', datum),
        x('serviceCompany'),
        meas(version, 'magDeclUsed'),
        meas(version, 'gridCorUsed'),
        meas(version, 'aziVertSect'),
        meas(version, 'dispNsVertSectOrig'),
        meas(version, 'dispEwVertSectOrig'),
        x('aziRef'),
        recurring(
          version,
          'trajectoryStation',
          x('dTimStn'),
          x('typeTrajStation'),
          x('typeSurveyTool'),
          meas(version, 'md', datum),
          meas(version, 'tvd', datum),
          meas(version, 'incl'),
          meas(version, 'azi'),
          meas(version, 'mtf'),
          meas(version, 'gtf'),
          meas(version, 'dispNs'),
          meas(version, 'dispEw'),
          meas(version, 'vertSect'),
          meas(version, 'dls'),
          meas(version, 'rateTurn'),
          meas(version, 'rateBuild'),
          meas(version, 'mdDelta'),
          meas(version, 'tvdDelta'),
          x('statusTrajStation'),
          x('valid', {}, meas(version, 'magTotalFieldCalc'), meas(version, 'gravTotalFieldCalc'), meas(version, 'dipAngleCalc')),
        ),
        x('commonData', {}, x('dTimCreation'), x('dTimLastChange')),
      ),
    ),
  );
}

export interface MudLogQuery extends ObjectIds, NameFilters {}

export function mudLogQuery(version: WitsmlVersion, o: MudLogQuery = {}): string {
  const is141 = version === '1.4.1.1';
  return toXml(
    rootElement(
      version,
      'mudLog',
      x(
        'mudLog',
        objectAttrs('mudLog', o),
        opt('nameWell', o.nameWell),
        opt('nameWellbore', o.nameWellbore),
        opt('name', o.name),
        is141 ? x('objectGrowing') : null,
        x('dTim'),
        x('mudLogCompany'),
        x('mudLogEngineers'),
        meas(version, 'startMd'),
        meas(version, 'endMd'),
        recurring(
          version,
          'geologyInterval',
          x('typeLithology'),
          meas(version, 'mdTop'),
          meas(version, 'mdBottom'),
          meas(version, 'tvdTop'),
          meas(version, 'tvdBase'),
          meas(version, 'ropAv'),
          recurring(
            version,
            'lithology',
            x('type'),
            x('codeLith'),
            meas(version, 'lithPc'),
            x('description'),
            x('lithClass'),
            x('color'),
          ),
          x('show', {}, x('showRat'), x('stainColor'), x('stainDistr'), meas(version, 'stainPc'), x('natFlorColor'), meas(version, 'natFlorPc'), x('natFlorLevel'), x('natFlorDesc'), x('cutColor'), x('cutSpeed'), x('cutStrength'), x('showDesc')),
          x(
            'chromatograph',
            {},
            x('chromType'),
            meas(version, 'methAv'),
            meas(version, 'ethAv'),
            meas(version, 'propAv'),
            meas(version, 'ibutAv'),
            meas(version, 'nbutAv'),
            meas(version, 'ipentAv'),
            meas(version, 'npentAv'),
            meas(version, 'epentAv'),
            meas(version, 'ihexAv'),
            meas(version, 'nhexAv'),
            meas(version, 'co2Av'),
            meas(version, 'h2sAv'),
            meas(version, 'acetylene'),
          ),
          x('mudGas', {}, meas(version, 'gasAv'), meas(version, 'gasPeak'), x('gasPeakType'), meas(version, 'gasBackgnd'), meas(version, 'gasConAv'), meas(version, 'gasConMx'), meas(version, 'gasTrip')),
        ),
        x('commonData', {}, x('dTimCreation'), x('dTimLastChange'), x('itemState'), x('comments')),
      ),
    ),
  );
}
