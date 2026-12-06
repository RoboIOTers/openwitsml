/** A value with an optional unit of measure (and datum for depth coordinates). Values stay as strings: WITSML numbers are never coerced. */
export interface Measure {
  value: string;
  uom?: string;
  datum?: string;
}

export interface CommonData {
  dTimCreation?: string;
  dTimLastChange?: string;
  itemState?: string;
  comments?: string;
}

export interface Well {
  uid: string;
  name?: string;
  timeZone?: string;
  statusWell?: string;
  operator?: string;
  field?: string;
  country?: string;
  /** Surface location (first wellLocation), when the query asked for it. */
  location?: WellLocation;
  commonData?: CommonData;
  raw: unknown;
}

/** A well's surface location as the store holds it: geographic, projected, or both. */
export interface WellLocation {
  latitude?: Measure;
  longitude?: Measure;
  easting?: Measure;
  northing?: Measure;
  /** uidRef of the well CRS the coordinates are in. */
  crs?: string;
  description?: string;
}

export interface Wellbore {
  uid: string;
  uidWell: string;
  name?: string;
  nameWell?: string;
  number?: string;
  statusWellbore?: string;
  typeWellbore?: string;
  shape?: string;
  commonData?: CommonData;
  raw: unknown;
}

export interface LogCurveInfo {
  uid?: string;
  mnemonic: string;
  unit?: string;
  classWitsml?: string;
  mnemAlias?: string;
  nullValue?: string;
  /** 1.3.1.1 only: 1-based column position inside logData/data rows. */
  columnIndex?: number;
  minIndex?: Measure;
  maxIndex?: Measure;
  minDateTimeIndex?: string;
  maxDateTimeIndex?: string;
  curveDescription?: string;
  sensorOffset?: Measure;
  dataSource?: string;
  typeLogData?: string;
}

/** One logData block: a mnemonic list, matching unit list, and rows of raw string values (empty string = null). */
export interface LogDataBlock {
  mnemonics: string[];
  units: string[];
  rows: string[][];
}

export interface Log {
  uid: string;
  uidWell: string;
  uidWellbore: string;
  name?: string;
  nameWell?: string;
  nameWellbore?: string;
  indexType?: string;
  indexCurve?: string;
  direction?: string;
  objectGrowing?: boolean;
  dataRowCount?: number;
  serviceCompany?: string;
  runNumber?: string;
  startIndex?: Measure;
  endIndex?: Measure;
  startDateTimeIndex?: string;
  endDateTimeIndex?: string;
  stepIncrement?: Measure;
  nullValue?: string;
  curves: LogCurveInfo[];
  data: LogDataBlock[];
  commonData?: CommonData;
  raw: unknown;
}

export type LogHeader = Omit<Log, 'data'>;

export interface TrajectoryStation {
  uid?: string;
  dTimStn?: string;
  typeTrajStation?: string;
  md?: Measure;
  tvd?: Measure;
  incl?: Measure;
  azi?: Measure;
  mtf?: Measure;
  gtf?: Measure;
  dispNs?: Measure;
  dispEw?: Measure;
  vertSect?: Measure;
  dls?: Measure;
  rateTurn?: Measure;
  rateBuild?: Measure;
  mdDelta?: Measure;
  tvdDelta?: Measure;
  statusTrajStation?: string;
  typeSurveyTool?: string;
  /** Survey QC: total gravity and magnetic field and dip as the tool measured them, to compare with the reference model. */
  valid?: { magTotalFieldCalc?: Measure; gravTotalFieldCalc?: Measure; dipAngleCalc?: Measure };
}

export interface Trajectory {
  uid: string;
  uidWell: string;
  uidWellbore: string;
  name?: string;
  nameWell?: string;
  nameWellbore?: string;
  objectGrowing?: boolean;
  dTimTrajStart?: string;
  dTimTrajEnd?: string;
  mdMn?: Measure;
  mdMx?: Measure;
  serviceCompany?: string;
  magDeclUsed?: Measure;
  gridCorUsed?: Measure;
  aziVertSect?: Measure;
  dispNsVertSectOrig?: Measure;
  dispEwVertSectOrig?: Measure;
  aziRef?: string;
  stations: TrajectoryStation[];
  commonData?: CommonData;
  raw: unknown;
}

export interface Lithology {
  uid?: string;
  type?: string;
  codeLith?: string;
  lithPc?: Measure;
  description?: string;
  lithClass?: string;
  color?: string;
}

/** Hydrocarbon show description of a geology interval (WITSML cs_show). */
export interface Show {
  showRat?: string;
  stainColor?: string;
  stainDistr?: string;
  stainPc?: Measure;
  natFlorColor?: string;
  natFlorPc?: Measure;
  natFlorLevel?: string;
  natFlorDesc?: string;
  cutColor?: string;
  cutSpeed?: string;
  cutStrength?: string;
  showDesc?: string;
}

/** Gas chromatograph reading of a geology interval, averages (cs_chromatograph). */
export interface Chromatograph {
  chromType?: string;
  methAv?: Measure;
  ethAv?: Measure;
  propAv?: Measure;
  ibutAv?: Measure;
  nbutAv?: Measure;
  ipentAv?: Measure;
  npentAv?: Measure;
  epentAv?: Measure;
  ihexAv?: Measure;
  nhexAv?: Measure;
  co2Av?: Measure;
  h2sAv?: Measure;
  acetylene?: Measure;
}

/** Total gas of a geology interval (cs_mudGas). */
export interface MudGas {
  gasAv?: Measure;
  gasPeak?: Measure;
  gasPeakType?: string;
  gasBackgnd?: Measure;
  gasConAv?: Measure;
  gasConMx?: Measure;
  gasTrip?: Measure;
}

export interface GeologyInterval {
  uid?: string;
  typeLithology?: string;
  mdTop?: Measure;
  mdBottom?: Measure;
  tvdTop?: Measure;
  tvdBase?: Measure;
  ropAv?: Measure;
  lithologies: Lithology[];
  show?: Show;
  chromatograph?: Chromatograph;
  mudGas?: MudGas;
}

export interface MudLog {
  uid: string;
  uidWell: string;
  uidWellbore: string;
  name?: string;
  nameWell?: string;
  nameWellbore?: string;
  objectGrowing?: boolean;
  dTim?: string;
  mudLogCompany?: string;
  mudLogEngineers?: string;
  startMd?: Measure;
  endMd?: Measure;
  intervals: GeologyInterval[];
  commonData?: CommonData;
  raw: unknown;
}

/** Identity of any data-object, as returned by returnElements=id-only. */
export interface ObjectRef {
  type: string;
  uid: string;
  uidWell?: string;
  uidWellbore?: string;
  name?: string;
  nameWell?: string;
  nameWellbore?: string;
}

export interface CapabilityDataObject {
  name: string;
  maxDataNodes?: number;
  maxDataPoints?: number;
}

export interface CapabilityFunction {
  name: string;
  dataObjects: CapabilityDataObject[];
}

/** Parsed capServers document (WMLS_GetCap). */
export interface ServerCapabilities {
  apiVersion?: string;
  schemaVersions: string[];
  name?: string;
  vendor?: string;
  version?: string;
  description?: string;
  contact?: { name?: string; email?: string; phone?: string };
  changeDetectionPeriod?: number;
  /** seconds, keyed by data-object name (e.g. log, trajectory) */
  growingTimeoutPeriod: Record<string, number>;
  maxRequestLatestValues?: number;
  cascadedDeleteOs?: boolean;
  supportUomConversion?: boolean;
  compressionMethod?: string;
  functions: CapabilityFunction[];
  raw: unknown;
}
