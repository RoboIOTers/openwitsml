/**
 * WITSML 2.0 and 2.1 data objects, as an ETP 1.2 store hands them out with GetDataObjects: Well,
 * Wellbore, Log, ChannelSet, Channel and Trajectory documents (energyml `witsmlv2` namespace) read
 * into plain objects. The two versions share most element names; where they differ (2.0 `IndexType`
 * and `DataType`, 2.1 `IndexKind` and `DataKind`; 2.1 `IsActive`) both spellings are read. Any
 * other witsmlv2 root parses to the generic shape (uuid, title, citation) with the raw tree kept.
 *
 * Values stay strings like the 1.x parsers' (WITSML numbers are never coerced). `toLogHeader`
 * presents a ChannelSet or Log in the 1.x `LogHeader` shape, so screens and the sync engine can
 * treat a 2.x channel set like a 1.4 log header.
 */
import type { LogCurveInfo, LogHeader, Measure, TrajectoryStation, WellLocation } from './types.js';
import { attr, bool, createParser, measure, obj, text, toArray } from './xml.js';

export type Witsml2Family = 'witsml20' | 'witsml21';

/** eml Citation: who made the object and when. */
export interface Citation2 {
  title?: string;
  originator?: string;
  creation?: string;
  format?: string;
  editor?: string;
  lastUpdate?: string;
  versionString?: string;
  description?: string;
}

/** eml DataObjectReference: a pointer to another object by uuid. */
export interface ObjectReference2 {
  uuid?: string;
  title?: string;
  /** 2.0 `ContentType` ("application/x-witsml+xml;version=2.0;type=Well") or 2.1 `QualifiedType` ("witsml21.Well"). */
  contentType?: string;
  qualifiedType?: string;
  uri?: string;
  versionString?: string;
  /** The object type the reference points at (Well, Wellbore, ChannelSet, …), from whichever field names it. */
  type?: string;
}

export interface Witsml2Object {
  family: Witsml2Family;
  /** Root element: Well, Wellbore, Log, ChannelSet, Channel, Trajectory, or any other witsmlv2 object. */
  type: string;
  uuid: string;
  schemaVersion?: string;
  objectVersion?: string;
  existenceKind?: string;
  /** Citation title: the object's name. */
  title?: string;
  citation?: Citation2;
  aliases: string[];
  raw: unknown;
}

export interface Well2 extends Witsml2Object {
  type: 'Well';
  nameLegal?: string;
  numLicense?: string;
  numGovt?: string;
  numAPI?: string;
  field?: string;
  country?: string;
  state?: string;
  county?: string;
  region?: string;
  district?: string;
  block?: string;
  timeZone?: string;
  operator?: string;
  operatorDiv?: string;
  statusWell?: string;
  purposeWell?: string;
  fluidWell?: string;
  directionWell?: string;
  dTimSpud?: string;
  dTimPa?: string;
  waterDepth?: Measure;
  wellheadElevation?: Measure;
  groundElevation?: Measure;
  /** Surface location: WGS84 latitude/longitude when given, else the first projected WellLocation. */
  location?: WellLocation;
}

export interface Wellbore2 extends Witsml2Object {
  type: 'Wellbore';
  well?: ObjectReference2;
  parentWellbore?: ObjectReference2;
  number?: string;
  suffixAPI?: string;
  numGovt?: string;
  statusWellbore?: string;
  isActive?: boolean;
  purposeWellbore?: string;
  typeWellbore?: string;
  shape?: string;
  dTimKickoff?: string;
  achievedTD?: boolean;
  md?: Measure;
  tvd?: Measure;
  mdBit?: Measure;
  tvdBit?: Measure;
  mdKickoff?: Measure;
  tvdKickoff?: Measure;
  mdPlanned?: Measure;
  tvdPlanned?: Measure;
}

export interface ChannelIndex2 {
  /** 2.0 IndexType / 2.1 IndexKind: "date time", "elapsed time", "measured depth", "true vertical depth", "pass indexed depth", … */
  kind?: string;
  uom?: string;
  direction?: string;
  mnemonic?: string;
  datumReference?: string;
  propertyKind?: ObjectReference2;
}

/** Fields a Channel, ChannelSet and Log share (2.0 puts them on all three). */
export interface ChannelCommon2 {
  wellbore?: ObjectReference2;
  channelState?: string;
  timeDepth?: string;
  channelClass?: ObjectReference2;
  runNumber?: string;
  passNumber?: string;
  startIndex?: string;
  endIndex?: string;
  loggingCompanyName?: string;
  loggingCompanyCode?: string;
  toolName?: string;
  toolClass?: string;
  derivation?: string;
  loggingMethod?: string;
  nominalHoleSize?: Measure;
}

export interface Channel2 extends Witsml2Object, ChannelCommon2 {
  type: 'Channel';
  mnemonic?: string;
  /** 2.0 DataType / 2.1 DataKind: double, long, string, boolean, bytes, … */
  dataKind?: string;
  uom?: string;
  growingStatus?: string;
  isActive?: boolean;
  source?: string;
  indexes: ChannelIndex2[];
  pointMetadata: Array<{ name?: string; etpDataType?: string; description?: string }>;
  derivedFrom: ObjectReference2[];
  parent?: ObjectReference2;
}

export interface ChannelSet2 extends Witsml2Object, ChannelCommon2 {
  type: 'ChannelSet';
  indexes: ChannelIndex2[];
  /** Channels carried inside the set (full Channel objects in 2.0; references or objects in 2.1). */
  channels: Channel2[];
  /** Data rows when the document carries them (`Data/Data`, a JSON array of rows, index values first). */
  data?: { rows: unknown[][]; fileUri?: string };
}

export interface Log2 extends Witsml2Object, ChannelCommon2 {
  type: 'Log';
  channelSets: ChannelSet2[];
}

export interface Trajectory2 extends Witsml2Object {
  type: 'Trajectory';
  wellbore?: ObjectReference2;
  parentTrajectory?: ObjectReference2;
  growingStatus?: string;
  dTimTrajStart?: string;
  dTimTrajEnd?: string;
  mdMn?: Measure;
  mdMx?: Measure;
  serviceCompany?: string;
  magDeclUsed?: Measure;
  gridConUsed?: Measure;
  aziVertSect?: Measure;
  dispNsVertSectOrig?: Measure;
  dispEwVertSectOrig?: Measure;
  definitive?: boolean;
  memory?: boolean;
  finalTraj?: boolean;
  aziRef?: string;
  stations: TrajectoryStation[];
}

export type AnyWitsml2 = Well2 | Wellbore2 | Channel2 | ChannelSet2 | Log2 | Trajectory2 | Witsml2Object;

export const WITSML2_NAMESPACE = 'http://www.energistics.org/energyml/data/witsmlv2';

const ARRAY_TAGS = new Set(['Index', 'Channel', 'ChannelSet', 'TrajectoryStation', 'Alias', 'Aliases', 'WellLocation', 'PointMetadata', 'DerivedFrom', 'Location', 'ExtensionNameValue']);
// Root objects are never arrays (a Channel document is one Channel); nested ones repeat.
const parser = createParser({ arrayTags: (name, jpath) => ARRAY_TAGS.has(name) && jpath.includes('.') });

/** Whether a document is a WITSML 2.x (energyml witsmlv2) object. Cheap: looks at the namespace declaration. */
export function isWitsml2(xml: string): boolean {
  return xml.includes(WITSML2_NAMESPACE);
}

/** Which family the document says it belongs to; 2.1 when `schemaVersion` starts with "2.1", else 2.0. */
export function witsml2Family(schemaVersion: string | undefined): Witsml2Family {
  return schemaVersion?.trim().startsWith('2.1') ? 'witsml21' : 'witsml20';
}

/** Parses one WITSML 2.x document into its typed object (Well, Wellbore, Log, ChannelSet, Channel, Trajectory) or the generic shape. */
export function parseWitsml2(xml: string): AnyWitsml2 {
  const doc = obj(parser.parse(xml.trim()));
  const root = Object.keys(doc).find((k) => !k.startsWith('?'));
  if (!root) throw new Error('WITSML 2.x: document has no root element');
  const o = obj(doc[root]);
  const base = baseOf(root, o);
  switch (root) {
    case 'Well':
      return well(base, o);
    case 'Wellbore':
      return wellbore(base, o);
    case 'Channel':
      return channel(base, o);
    case 'ChannelSet':
      return channelSet(base, o);
    case 'Log':
      return log(base, o);
    case 'Trajectory':
      return trajectory(base, o);
    default:
      return base;
  }
}

/** Every object in a document that holds several (an ETP store never does; a file export may). */
export function parseWitsml2Documents(xml: string): AnyWitsml2[] {
  return [parseWitsml2(xml)];
}

// ------------------------------------------------------------------ pieces

function baseOf(root: string, o: Record<string, unknown>): Witsml2Object {
  const citation = citationOf(o.Citation);
  const schemaVersion = attr(o, 'schemaVersion');
  return {
    family: witsml2Family(schemaVersion),
    type: root,
    uuid: attr(o, 'uuid') ?? '',
    schemaVersion,
    objectVersion: attr(o, 'objectVersion'),
    existenceKind: attr(o, 'existenceKind'),
    title: citation?.title,
    citation,
    aliases: toArray(o.Aliases as unknown[]).flatMap((a) => (typeof a === 'object' && a ? [text(obj(a).Identifier) ?? text(obj(a).Title) ?? ''] : [text(a) ?? ''])).filter(Boolean),
    raw: o,
  };
}

function citationOf(v: unknown): Citation2 | undefined {
  if (v === undefined || v === null) return undefined;
  const c = obj(v);
  return {
    title: text(c.Title),
    originator: text(c.Originator),
    creation: text(c.Creation),
    format: text(c.Format),
    editor: text(c.Editor),
    lastUpdate: text(c.LastUpdate),
    versionString: text(c.VersionString),
    description: text(c.Description),
  };
}

/** A DataObjectReference; the pointed-at type comes from QualifiedType ("witsml21.Well") or ContentType ("…;type=Well"). */
export function referenceOf(v: unknown): ObjectReference2 | undefined {
  if (v === undefined || v === null) return undefined;
  const r = obj(v);
  const contentType = text(r.ContentType);
  const qualifiedType = text(r.QualifiedType);
  let type: string | undefined;
  if (qualifiedType) type = qualifiedType.split('.').pop();
  else if (contentType) type = /type=([A-Za-z0-9_]+)/.exec(contentType)?.[1];
  return { uuid: text(r.Uuid), title: text(r.Title), contentType, qualifiedType, uri: text(r.Uri), versionString: text(r.VersionString), type };
}

function indexOf(v: unknown): ChannelIndex2 {
  const i = obj(v);
  return {
    kind: text(i.IndexKind) ?? text(i.IndexType),
    uom: text(i.Uom),
    direction: text(i.Direction),
    mnemonic: text(i.Mnemonic),
    datumReference: text(i.DatumReference),
    propertyKind: referenceOf(i.IndexPropertyKind),
  };
}

function common(o: Record<string, unknown>): ChannelCommon2 {
  return {
    wellbore: referenceOf(o.Wellbore),
    channelState: text(o.ChannelState),
    timeDepth: text(o.TimeDepth),
    channelClass: referenceOf(o.ChannelClass),
    runNumber: text(o.RunNumber),
    passNumber: text(o.PassNumber),
    startIndex: indexValue(o.StartIndex),
    endIndex: indexValue(o.EndIndex),
    loggingCompanyName: text(o.LoggingCompanyName),
    loggingCompanyCode: text(o.LoggingCompanyCode),
    toolName: text(o.ToolName),
    toolClass: text(o.ToolClass),
    derivation: text(o.Derivation),
    loggingMethod: text(o.LoggingMethod),
    nominalHoleSize: measure(o.NominalHoleSize),
  };
}

/** AbstractIndexValue: `<StartIndex xsi:type="TimeIndexValue"><Time>…</Time></StartIndex>` or `<Depth uom="m">…</Depth>`; a bare value is kept as is. */
function indexValue(v: unknown): string | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v === 'string') return v;
  const o = obj(v);
  return text(o.Time) ?? text(o.Depth) ?? text(o.Pass) ?? text(o);
}

function well(base: Witsml2Object, o: Record<string, unknown>): Well2 {
  const wgs = o.GeographicLocationWGS84 !== undefined ? obj(o.GeographicLocationWGS84) : undefined;
  const projected = toArray(o.WellLocation as unknown[])[0];
  let location: WellLocation | undefined;
  if (wgs) location = { latitude: measure(wgs.Latitude), longitude: measure(wgs.Longitude), crs: text(obj(wgs.Crs).Title) ?? text(wgs.Crs) };
  else if (projected) {
    const p = obj(projected);
    location = { easting: measure(p.Easting), northing: measure(p.Northing), crs: text(obj(p.Crs).Title) ?? referenceOf(p.Crs)?.title, description: text(p.Description) };
  }
  if (location && !location.latitude && !location.longitude && !location.easting && !location.northing) location = undefined;
  return {
    ...base,
    type: 'Well',
    nameLegal: text(o.NameLegal),
    numLicense: text(o.NumLicense),
    numGovt: text(o.NumGovt),
    numAPI: text(o.NumAPI),
    field: text(o.Field),
    country: text(o.Country),
    state: text(o.State),
    county: text(o.County),
    region: text(o.Region),
    district: text(o.District),
    block: text(o.Block),
    timeZone: text(o.TimeZone),
    operator: text(o.Operator),
    operatorDiv: text(o.OperatorDiv),
    statusWell: text(o.StatusWell),
    purposeWell: text(o.PurposeWell),
    fluidWell: text(o.FluidWell),
    directionWell: text(o.DirectionWell),
    dTimSpud: text(o.DTimSpud),
    dTimPa: text(o.DTimPa),
    waterDepth: measure(o.WaterDepth),
    wellheadElevation: measure(o.WellheadElevation),
    groundElevation: measure(o.GroundElevation),
    location,
  };
}

function wellbore(base: Witsml2Object, o: Record<string, unknown>): Wellbore2 {
  return {
    ...base,
    type: 'Wellbore',
    well: referenceOf(o.Well),
    parentWellbore: referenceOf(o.ParentWellbore),
    number: text(o.Number),
    suffixAPI: text(o.SuffixAPI),
    numGovt: text(o.NumGovt),
    statusWellbore: text(o.StatusWellbore),
    isActive: bool(o.IsActive),
    purposeWellbore: text(o.PurposeWellbore),
    typeWellbore: text(o.TypeWellbore),
    shape: text(o.Shape),
    dTimKickoff: text(o.DTimKickoff),
    achievedTD: bool(o.AchievedTD),
    md: measure(o.Md),
    tvd: measure(o.Tvd),
    mdBit: measure(o.MdBit),
    tvdBit: measure(o.TvdBit),
    mdKickoff: measure(o.MdKickoff),
    tvdKickoff: measure(o.TvdKickoff),
    mdPlanned: measure(o.MdPlanned),
    tvdPlanned: measure(o.TvdPlanned),
  };
}

function channel(base: Witsml2Object, o: Record<string, unknown>): Channel2 {
  return {
    ...base,
    ...common(o),
    type: 'Channel',
    mnemonic: text(o.Mnemonic),
    dataKind: text(o.DataKind) ?? text(o.DataType),
    uom: text(o.Uom),
    growingStatus: text(o.GrowingStatus),
    isActive: bool(o.IsActive),
    source: text(o.Source),
    indexes: toArray(o.Index as unknown[]).map(indexOf),
    pointMetadata: toArray(o.PointMetadata as unknown[]).map((p) => ({ name: text(obj(p).Name), etpDataType: text(obj(p).EtpDataType), description: text(obj(p).Description) })),
    derivedFrom: toArray(o.DerivedFrom as unknown[]).map((d) => referenceOf(d)!).filter(Boolean),
    parent: referenceOf(o.Parent),
  };
}

function channelSet(base: Witsml2Object, o: Record<string, unknown>): ChannelSet2 {
  const channels = toArray(o.Channel as unknown[]).map((c) => {
    const co = obj(c);
    return channel(baseOf('Channel', co), co);
  });
  let data: ChannelSet2['data'];
  if (o.Data !== undefined) {
    const d = obj(o.Data);
    const body = text(d.Data) ?? (typeof o.Data === 'string' ? o.Data : undefined);
    const fileUri = text(d.FileUri);
    let rows: unknown[][] = [];
    if (body && body.trim()) {
      try {
        const parsed = JSON.parse(body.trim()) as unknown;
        rows = Array.isArray(parsed) ? parsed.map((r) => (Array.isArray(r) ? r : [r])) : [];
      } catch {
        rows = [];
      }
    }
    if (rows.length || fileUri) data = { rows, fileUri };
  }
  return {
    ...base,
    ...common(o),
    type: 'ChannelSet',
    indexes: toArray(o.Index as unknown[]).map(indexOf),
    channels,
    data,
  };
}

function log(base: Witsml2Object, o: Record<string, unknown>): Log2 {
  return {
    ...base,
    ...common(o),
    type: 'Log',
    channelSets: toArray(o.ChannelSet as unknown[]).map((c) => {
      const co = obj(c);
      return channelSet(baseOf('ChannelSet', co), co);
    }),
  };
}

function station(s: Record<string, unknown>): TrajectoryStation {
  const valid = s.Valid !== undefined ? obj(s.Valid) : undefined;
  return {
    uid: attr(s, 'uid'),
    dTimStn: text(s.DTimStn),
    typeTrajStation: text(s.TypeTrajStation),
    md: measure(s.Md),
    tvd: measure(s.Tvd),
    incl: measure(s.Incl),
    azi: measure(s.Azi),
    mtf: measure(s.Mtf),
    gtf: measure(s.Gtf),
    dispNs: measure(s.DispNs),
    dispEw: measure(s.DispEw),
    vertSect: measure(s.VertSect),
    dls: measure(s.Dls),
    rateTurn: measure(s.RateTurn),
    rateBuild: measure(s.RateBuild),
    mdDelta: measure(s.MdDelta),
    tvdDelta: measure(s.TvdDelta),
    statusTrajStation: text(s.StatusTrajStation),
    typeSurveyTool: text(s.TypeSurveyTool),
    valid: valid ? { magTotalFieldCalc: measure(valid.MagTotalFieldCalc), gravTotalFieldCalc: measure(valid.GravTotalFieldCalc), dipAngleCalc: measure(valid.DipAngleCalc) } : undefined,
  };
}

function trajectory(base: Witsml2Object, o: Record<string, unknown>): Trajectory2 {
  return {
    ...base,
    type: 'Trajectory',
    wellbore: referenceOf(o.Wellbore),
    parentTrajectory: referenceOf(o.ParentTrajectory),
    growingStatus: text(o.GrowingStatus),
    dTimTrajStart: text(o.DTimTrajStart),
    dTimTrajEnd: text(o.DTimTrajEnd),
    mdMn: measure(o.MdMn),
    mdMx: measure(o.MdMx),
    serviceCompany: text(o.ServiceCompany),
    magDeclUsed: measure(o.MagDeclUsed),
    gridConUsed: measure(o.GridConUsed),
    aziVertSect: measure(o.AziVertSect),
    dispNsVertSectOrig: measure(o.DispNsVertSectOrig),
    dispEwVertSectOrig: measure(o.DispEwVertSectOrig),
    definitive: bool(o.Definitive),
    memory: bool(o.Memory),
    finalTraj: bool(o.FinalTraj),
    aziRef: text(o.AziRef),
    stations: toArray(o.TrajectoryStation as unknown[]).map((s) => station(obj(s))),
  };
}

// ------------------------------------------------------------ 1.x bridge

/** A 2.x index kind as the 1.x `indexType` names it. */
export function indexTypeOf(kind: string | undefined): string | undefined {
  switch (kind?.toLowerCase()) {
    case 'date time':
    case 'datetime':
      return 'date time';
    case 'measured depth':
    case 'measureddepth':
      return 'measured depth';
    case 'true vertical depth':
    case 'truevertical depth':
    case 'truverticaldepth':
      return 'vertical depth';
    case 'elapsed time':
    case 'elapsedtime':
      return 'elapsed time';
    case 'pass indexed depth':
      return 'measured depth';
    case undefined:
      return undefined;
    default:
      return kind;
  }
}

/** A 2.x data kind as a 1.x `typeLogData` name. */
export function typeLogDataOf(dataKind: string | undefined): string | undefined {
  switch (dataKind?.toLowerCase()) {
    case 'double':
    case 'float':
      return 'double';
    case 'long':
    case 'int':
      return 'long';
    case 'string':
      return 'string';
    case 'boolean':
      return 'boolean';
    case 'date time':
    case 'datetime':
      return 'date time';
    case undefined:
      return undefined;
    default:
      return dataKind;
  }
}

/**
 * A ChannelSet (or a 2.0 Log's first ChannelSet) in the 1.x `LogHeader` shape: uid is the uuid, the
 * index channel is the first index's mnemonic (or the first channel), curves carry mnemonic, unit
 * and typeLogData, and the index range comes from the channels' start/end. Depth units come from
 * the index; time ranges are ISO text as the store wrote them.
 */
export function toLogHeader(o: ChannelSet2 | Log2, wellbore?: { uidWell?: string; uidWellbore?: string }): LogHeader {
  const cs = o.type === 'Log' ? o.channelSets[0] : o;
  if (!cs) throw new Error('WITSML 2.x: the Log has no ChannelSet');
  const index = cs.indexes[0];
  const indexType = indexTypeOf(index?.kind);
  const isTime = indexType === 'date time';
  const indexMnemonic = index?.mnemonic || (isTime ? 'TIME' : 'DEPTH');
  const curves: LogCurveInfo[] = [];
  if (!cs.channels.some((c) => c.mnemonic === indexMnemonic)) {
    curves.push({ mnemonic: indexMnemonic, unit: index?.uom, typeLogData: isTime ? 'date time' : 'double' });
  }
  for (const c of cs.channels) {
    const curve: LogCurveInfo = { uid: c.uuid || undefined, mnemonic: c.mnemonic ?? c.title ?? '', unit: c.uom, typeLogData: typeLogDataOf(c.dataKind), curveDescription: c.title && c.title !== c.mnemonic ? c.title : undefined, dataSource: c.source };
    if (isTime) {
      curve.minDateTimeIndex = c.startIndex;
      curve.maxDateTimeIndex = c.endIndex;
    } else {
      if (c.startIndex !== undefined) curve.minIndex = { value: c.startIndex, uom: index?.uom };
      if (c.endIndex !== undefined) curve.maxIndex = { value: c.endIndex, uom: index?.uom };
    }
    curves.push(curve);
  }
  const starts = [cs.startIndex, ...cs.channels.map((c) => c.startIndex)].filter((v): v is string => Boolean(v));
  const ends = [cs.endIndex, ...cs.channels.map((c) => c.endIndex)].filter((v): v is string => Boolean(v));
  const key = (v: string) => (isTime ? Date.parse(v) : Number(v));
  const start = starts.length ? starts.reduce((a, b) => (key(b) < key(a) ? b : a)) : undefined;
  const end = ends.length ? ends.reduce((a, b) => (key(b) > key(a) ? b : a)) : undefined;
  const header: LogHeader = {
    uid: cs.uuid,
    uidWell: wellbore?.uidWell ?? '',
    uidWellbore: wellbore?.uidWellbore ?? cs.wellbore?.uuid ?? '',
    name: cs.title ?? o.title,
    nameWellbore: cs.wellbore?.title,
    indexType,
    indexCurve: indexMnemonic,
    direction: index?.direction,
    objectGrowing: cs.channels.some((c) => c.growingStatus === 'active' || c.isActive === true) || undefined,
    serviceCompany: cs.loggingCompanyName,
    runNumber: cs.runNumber,
    curves,
    raw: cs.raw,
  };
  if (isTime) {
    header.startDateTimeIndex = start;
    header.endDateTimeIndex = end;
  } else {
    if (start !== undefined) header.startIndex = { value: start, uom: index?.uom };
    if (end !== undefined) header.endIndex = { value: end, uom: index?.uom };
  }
  return header;
}
