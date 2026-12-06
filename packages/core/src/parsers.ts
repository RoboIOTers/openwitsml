import type {
  CommonData,
  GeologyInterval,
  Lithology,
  Log,
  LogCurveInfo,
  LogDataBlock,
  MudLog,
  ObjectRef,
  Trajectory,
  TrajectoryStation,
  Well,
  Wellbore, WellLocation } from './types.js';
import { attr, bool, createParser, measure, num, obj, text, toArray, unescapeXmlText } from './xml.js';

const ARRAY_TAGS = new Set([
  'well',
  'wellbore',
  'log',
  'trajectory',
  'mudLog',
  'logCurveInfo',
  'logData',
  'data',
  'trajectoryStation',
  'geologyInterval',
  'lithology',
]);

const docParser = createParser({ arrayTags: (name) => ARRAY_TAGS.has(name) });

export interface ParsedDocument {
  /** Plural root element name, e.g. "logs". */
  root: string;
  /** Singular data-object type, e.g. "log". */
  type: string;
  version?: string;
  items: Record<string, unknown>[];
  raw: unknown;
}

/** Splits a WITSML XMLout document into its data-object items. Tolerates empty `<logs/>` results. */
export function parseDocument(xml: string): ParsedDocument {
  const trimmed = xml.trim();
  if (!trimmed) return { root: '', type: '', items: [], raw: undefined };
  const doc = obj(docParser.parse(trimmed));
  const root = Object.keys(doc).find((k) => !k.startsWith('?'));
  if (!root) return { root: '', type: '', items: [], raw: doc };
  const rootEl = obj(doc[root]);
  const type = root.endsWith('s') ? root.slice(0, -1) : root;
  const items = toArray(rootEl[type] as Record<string, unknown> | Record<string, unknown>[] | undefined).map(obj);
  return { root, type, version: attr(rootEl, 'version'), items, raw: doc };
}

function commonData(o: Record<string, unknown>): CommonData | undefined {
  if (o.commonData === undefined) return undefined;
  const c = obj(o.commonData);
  return {
    dTimCreation: text(c.dTimCreation),
    dTimLastChange: text(c.dTimLastChange),
    itemState: text(c.itemState),
    comments: text(c.comments),
  };
}

export function parseWells(xml: string): Well[] {
  return parseDocument(xml).items.map((w) => ({
    uid: attr(w, 'uid') ?? '',
    name: text(w.name),
    timeZone: text(w.timeZone),
    statusWell: text(w.statusWell),
    operator: text(w.operator),
    field: text(w.field),
    country: text(w.country),
    location: wellLocation(w),
    commonData: commonData(w),
    raw: w,
  }));
}

/** First wellLocation of a well; 1.3.1.1 and 1.4.1.1 both name these children the same way. */
function wellLocation(w: Record<string, unknown>): WellLocation | undefined {
  const loc = toArray(w.wellLocation as Record<string, unknown> | Record<string, unknown>[] | undefined)[0];
  if (!loc) return undefined;
  const out: WellLocation = {
    latitude: measure(loc.latitude),
    longitude: measure(loc.longitude),
    easting: measure(loc.easting) ?? measure(loc.projectedX),
    northing: measure(loc.northing) ?? measure(loc.projectedY),
    crs: attr(loc.wellCRS, 'uidRef'),
    description: text(loc.description),
  };
  return out.latitude || out.longitude || out.easting || out.northing ? out : undefined;
}

export function parseWellbores(xml: string): Wellbore[] {
  return parseDocument(xml).items.map((w) => ({
    uid: attr(w, 'uid') ?? '',
    uidWell: attr(w, 'uidWell') ?? '',
    name: text(w.name),
    nameWell: text(w.nameWell),
    number: text(w.number),
    statusWellbore: text(w.statusWellbore),
    typeWellbore: text(w.typeWellbore),
    shape: text(w.shape),
    commonData: commonData(w),
    raw: w,
  }));
}

function curveInfo(c: Record<string, unknown>): LogCurveInfo {
  return {
    uid: attr(c, 'uid'),
    mnemonic: text(c.mnemonic) ?? '',
    unit: text(c.unit),
    classWitsml: text(c.classWitsml),
    mnemAlias: text(c.mnemAlias),
    nullValue: text(c.nullValue),
    columnIndex: num(c.columnIndex),
    minIndex: measure(c.minIndex),
    maxIndex: measure(c.maxIndex),
    minDateTimeIndex: text(c.minDateTimeIndex),
    maxDateTimeIndex: text(c.maxDateTimeIndex),
    curveDescription: text(c.curveDescription),
    sensorOffset: measure(c.sensorOffset),
    dataSource: text(c.dataSource),
    typeLogData: text(c.typeLogData),
  };
}

function splitList(s: string): string[] {
  return s === '' ? [] : s.split(',');
}

// ---------------------------------------------------------------------------
// Log data: scanned, not tree-parsed
// ---------------------------------------------------------------------------

/** What a `<logData>` block becomes before the tree parse: a token the tree keeps in its place. */
const BLOCK_TOKEN = '⁣openwitsml:logData:';
const LOGDATA_OPEN = /<(?:[\w.-]+:)?logData(?:\s[^>]*)?>/g;
const LOGDATA_CLOSE = /<\/(?:[\w.-]+:)?logData\s*>/g;

interface ScannedBlock {
  mnemonicList?: string;
  unitList?: string;
  rows: string[][];
}

/**
 * Reads the simple elements of one `<logData>` body — `mnemonicList`, `unitList` and the `data`
 * rows — by scanning for tags. The block has no nesting, so each element's text runs from its
 * start tag to the next `<`. Comments are skipped; anything else unexpected is ignored, as the
 * tree parser would ignore it.
 */
function scanLogData(inner: string): ScannedBlock {
  const block: ScannedBlock = { rows: [] };
  let i = 0;
  for (;;) {
    const lt = inner.indexOf('<', i);
    if (lt < 0) break;
    if (inner.startsWith('<!--', lt)) {
      const end = inner.indexOf('-->', lt + 4);
      if (end < 0) break;
      i = end + 3;
      continue;
    }
    const gt = inner.indexOf('>', lt + 1);
    if (gt < 0) break;
    const tag = inner.slice(lt + 1, gt);
    const first = tag.charCodeAt(0);
    if (first === 47 /* / */ || first === 33 /* ! */ || first === 63 /* ? */ || tag.endsWith('/')) {
      i = gt + 1;
      continue;
    }
    const textEnd = inner.indexOf('<', gt + 1);
    if (textEnd < 0) break;
    let value = inner.slice(gt + 1, textEnd);
    if (value.indexOf('&') >= 0) value = unescapeXmlText(value);
    value = value.trim();
    const closeGt = inner.indexOf('>', textEnd + 1);
    i = closeGt < 0 ? inner.length : closeGt + 1;

    const space = tag.search(/\s/);
    const qualified = space < 0 ? tag : tag.slice(0, space);
    const colon = qualified.indexOf(':');
    const name = colon < 0 ? qualified : qualified.slice(colon + 1);
    if (name === 'data') {
      if (value.length) block.rows.push(value.split(','));
    } else if (name === 'mnemonicList') block.mnemonicList = value;
    else if (name === 'unitList') block.unitList = value;
  }
  return block;
}

/**
 * Lifts every `<logData>` block out of a logs document before the tree parse and scans it directly.
 *
 * Rows are plain comma lists, and a generic parser spends most of a long reply's parse time and
 * memory making an object for each one. Scanning them costs a string per row and nothing else;
 * the header (curves, indexes, commonData) still goes through the tree parser, which sees a short
 * token where each block was. A document with no `<logData>` is returned as it is; a malformed one
 * (no closing tag) is left for the tree parser to report.
 */
export function liftLogData(xml: string): { xml: string; blocks: ScannedBlock[] } {
  const blocks: ScannedBlock[] = [];
  const parts: string[] = [];
  let pos = 0;
  LOGDATA_OPEN.lastIndex = 0;
  for (let open = LOGDATA_OPEN.exec(xml); open; open = LOGDATA_OPEN.exec(xml)) {
    if (open[0].endsWith('/>')) continue;
    const start = open.index + open[0].length;
    LOGDATA_CLOSE.lastIndex = start;
    const close = LOGDATA_CLOSE.exec(xml);
    if (!close) return { xml, blocks: [] };
    blocks.push(scanLogData(xml.slice(start, close.index)));
    parts.push(xml.slice(pos, start), `${BLOCK_TOKEN}${blocks.length - 1}`);
    pos = close.index;
    LOGDATA_OPEN.lastIndex = close.index + close[0].length;
  }
  if (!blocks.length) return { xml, blocks };
  parts.push(xml.slice(pos));
  return { xml: parts.join(''), blocks };
}

/**
 * Extracts logData blocks. 1.4.1.1 carries mnemonicList/unitList per block; 1.3.1.1 has a single
 * block whose column order comes from logCurveInfo/columnIndex. Blocks lifted by `liftLogData`
 * arrive as tokens and are looked up in `scanned`; a block the tree parser kept is read from it.
 */
export function parseLogDataBlocks(log: Record<string, unknown>, curves: LogCurveInfo[], scanned: ScannedBlock[] = []): LogDataBlock[] {
  return toArray(log.logData as unknown[] | undefined).map((blockRaw) => {
    let rows: string[][];
    let mnemonicList: string | undefined;
    let unitList: string | undefined;
    // The token is the block's text: a plain string, or `#text` when the element carried attributes.
    const token = text(blockRaw);
    if (token !== undefined && token.startsWith(BLOCK_TOKEN)) {
      const s = scanned[Number(token.slice(BLOCK_TOKEN.length))] ?? { rows: [] };
      ({ rows, mnemonicList, unitList } = s);
    } else {
      const block = obj(blockRaw);
      rows = toArray(block.data as unknown[] | undefined)
        .map((r) => text(r) ?? '')
        .filter((r) => r.length > 0)
        .map((r) => r.split(','));
      mnemonicList = text(block.mnemonicList);
      unitList = text(block.unitList);
    }

    if (mnemonicList !== undefined) {
      return { mnemonics: splitList(mnemonicList), units: splitList(unitList ?? ''), rows };
    }

    const ordered = [...curves].sort((a, b) => (a.columnIndex ?? 0) - (b.columnIndex ?? 0));
    return { mnemonics: ordered.map((c) => c.mnemonic), units: ordered.map((c) => c.unit ?? ''), rows };
  });
}

/**
 * Parses a logs document. Bulk rows take the scanning path above; `raw` therefore holds a token
 * where each `<logData>` block was, not the rows (they are in `data`).
 */
export function parseLogs(xml: string): Log[] {
  const lifted = liftLogData(xml);
  return parseDocument(lifted.xml).items.map((l) => {
    const curves = toArray(l.logCurveInfo as unknown[] | undefined).map((c) => curveInfo(obj(c)));
    return {
      uid: attr(l, 'uid') ?? '',
      uidWell: attr(l, 'uidWell') ?? '',
      uidWellbore: attr(l, 'uidWellbore') ?? '',
      name: text(l.name),
      nameWell: text(l.nameWell),
      nameWellbore: text(l.nameWellbore),
      indexType: text(l.indexType),
      indexCurve: text(l.indexCurve),
      direction: text(l.direction),
      objectGrowing: bool(l.objectGrowing),
      dataRowCount: num(l.dataRowCount),
      serviceCompany: text(l.serviceCompany),
      runNumber: text(l.runNumber),
      startIndex: measure(l.startIndex),
      endIndex: measure(l.endIndex),
      startDateTimeIndex: text(l.startDateTimeIndex),
      endDateTimeIndex: text(l.endDateTimeIndex),
      stepIncrement: measure(l.stepIncrement),
      nullValue: text(l.nullValue),
      curves,
      data: parseLogDataBlocks(l, curves, lifted.blocks),
      commonData: commonData(l),
      raw: l,
    };
  });
}

function station(s: Record<string, unknown>): TrajectoryStation {
  return {
    uid: attr(s, 'uid'),
    dTimStn: text(s.dTimStn),
    typeTrajStation: text(s.typeTrajStation),
    md: measure(s.md),
    tvd: measure(s.tvd),
    incl: measure(s.incl),
    azi: measure(s.azi),
    mtf: measure(s.mtf),
    gtf: measure(s.gtf),
    dispNs: measure(s.dispNs),
    dispEw: measure(s.dispEw),
    vertSect: measure(s.vertSect),
    dls: measure(s.dls),
    rateTurn: measure(s.rateTurn),
    rateBuild: measure(s.rateBuild),
    mdDelta: measure(s.mdDelta),
    tvdDelta: measure(s.tvdDelta),
    statusTrajStation: text(s.statusTrajStation),
    typeSurveyTool: text(s.typeSurveyTool),
    valid: s.valid ? { magTotalFieldCalc: measure(obj(s.valid).magTotalFieldCalc), gravTotalFieldCalc: measure(obj(s.valid).gravTotalFieldCalc), dipAngleCalc: measure(obj(s.valid).dipAngleCalc) } : undefined,
  };
}

export function parseTrajectories(xml: string): Trajectory[] {
  return parseDocument(xml).items.map((t) => ({
    uid: attr(t, 'uid') ?? '',
    uidWell: attr(t, 'uidWell') ?? '',
    uidWellbore: attr(t, 'uidWellbore') ?? '',
    name: text(t.name),
    nameWell: text(t.nameWell),
    nameWellbore: text(t.nameWellbore),
    objectGrowing: bool(t.objectGrowing),
    dTimTrajStart: text(t.dTimTrajStart),
    dTimTrajEnd: text(t.dTimTrajEnd),
    mdMn: measure(t.mdMn),
    mdMx: measure(t.mdMx),
    serviceCompany: text(t.serviceCompany),
    magDeclUsed: measure(t.magDeclUsed),
    gridCorUsed: measure(t.gridCorUsed),
    aziVertSect: measure(t.aziVertSect),
    dispNsVertSectOrig: measure(t.dispNsVertSectOrig),
    dispEwVertSectOrig: measure(t.dispEwVertSectOrig),
    aziRef: text(t.aziRef),
    stations: toArray(t.trajectoryStation as unknown[] | undefined).map((s) => station(obj(s))),
    commonData: commonData(t),
    raw: t,
  }));
}

function lithology(l: Record<string, unknown>): Lithology {
  return {
    uid: attr(l, 'uid'),
    type: text(l.type),
    codeLith: text(l.codeLith),
    lithPc: measure(l.lithPc),
    description: text(l.description),
    lithClass: text(l.lithClass),
    color: text(l.color),
  };
}

function geologyInterval(g: Record<string, unknown>): GeologyInterval {
  const show = g.show ? obj(g.show) : undefined;
  const chrom = g.chromatograph ? obj(g.chromatograph) : undefined;
  const gas = g.mudGas ? obj(g.mudGas) : undefined;
  return {
    uid: attr(g, 'uid'),
    typeLithology: text(g.typeLithology),
    mdTop: measure(g.mdTop),
    mdBottom: measure(g.mdBottom),
    tvdTop: measure(g.tvdTop),
    tvdBase: measure(g.tvdBase),
    ropAv: measure(g.ropAv),
    lithologies: toArray(g.lithology as unknown[] | undefined).map((l) => lithology(obj(l))),
    show: show
      ? {
          showRat: text(show.showRat),
          stainColor: text(show.stainColor),
          stainDistr: text(show.stainDistr),
          stainPc: measure(show.stainPc),
          natFlorColor: text(show.natFlorColor),
          natFlorPc: measure(show.natFlorPc),
          natFlorLevel: text(show.natFlorLevel),
          natFlorDesc: text(show.natFlorDesc),
          cutColor: text(show.cutColor),
          cutSpeed: text(show.cutSpeed),
          cutStrength: text(show.cutStrength),
          showDesc: text(show.showDesc),
        }
      : undefined,
    chromatograph: chrom
      ? {
          chromType: text(chrom.chromType),
          methAv: measure(chrom.methAv),
          ethAv: measure(chrom.ethAv),
          propAv: measure(chrom.propAv),
          ibutAv: measure(chrom.ibutAv),
          nbutAv: measure(chrom.nbutAv),
          ipentAv: measure(chrom.ipentAv),
          npentAv: measure(chrom.npentAv),
          epentAv: measure(chrom.epentAv),
          ihexAv: measure(chrom.ihexAv),
          nhexAv: measure(chrom.nhexAv),
          co2Av: measure(chrom.co2Av),
          h2sAv: measure(chrom.h2sAv),
          acetylene: measure(chrom.acetylene),
        }
      : undefined,
    mudGas: gas
      ? { gasAv: measure(gas.gasAv), gasPeak: measure(gas.gasPeak), gasPeakType: text(gas.gasPeakType), gasBackgnd: measure(gas.gasBackgnd), gasConAv: measure(gas.gasConAv), gasConMx: measure(gas.gasConMx), gasTrip: measure(gas.gasTrip) }
      : undefined,
  };
}

export function parseMudLogs(xml: string): MudLog[] {
  return parseDocument(xml).items.map((m) => ({
    uid: attr(m, 'uid') ?? '',
    uidWell: attr(m, 'uidWell') ?? '',
    uidWellbore: attr(m, 'uidWellbore') ?? '',
    name: text(m.name),
    nameWell: text(m.nameWell),
    nameWellbore: text(m.nameWellbore),
    objectGrowing: bool(m.objectGrowing),
    dTim: text(m.dTim),
    mudLogCompany: text(m.mudLogCompany),
    mudLogEngineers: text(m.mudLogEngineers),
    startMd: measure(m.startMd),
    endMd: measure(m.endMd),
    intervals: toArray(m.geologyInterval as unknown[] | undefined).map((g) => geologyInterval(obj(g))),
    commonData: commonData(m),
    raw: m,
  }));
}

/** Generic identity extraction for any object type (returnElements=id-only responses). */
export function parseObjectRefs(xml: string): ObjectRef[] {
  const doc = parseDocument(xml);
  return doc.items.map((o) => {
    const uid = attr(o, 'uid') ?? '';
    return {
      type: doc.type,
      uid,
      uidWell: doc.type === 'well' ? uid : attr(o, 'uidWell'),
      uidWellbore: doc.type === 'wellbore' ? uid : attr(o, 'uidWellbore'),
      name: text(o.name),
      nameWell: text(o.nameWell),
      nameWellbore: text(o.nameWellbore),
    };
  });
}
