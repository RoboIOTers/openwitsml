/**
 * WITS Level 0 (WITS0): the plain-text feed rig systems, mud loggers and MWD units send over a
 * serial line or a socket. A record is framed by `&&` and `!!` lines. Each line inside is a four-digit
 * code (two digits of record, two of item) followed by the value, e.g. `0110` hole depth `1250.5`:
 *
 *     &&
 *     01081249.8
 *     01101250.5
 *     0113  18.4
 *     !!
 *
 * WITS0 carries no units and no names: those come from the channel table below, which a rig set-up
 * can override item by item. Pure functions, no I/O: transports live in the daemon.
 */

export interface WitsChannel {
  /** Four digits: record (01–99) + item (01–99). */
  code: string;
  mnemonic: string;
  /** Unit the curve is written in. */
  unit: string;
  description: string;
  /**
   * Unit the sending system's numbers are in, when it is not `unit`: the feed converts each value on
   * the way in (a mud logger sending psi into a kPa curve). WITS0 itself carries no units, so this is
   * the operator's statement of what the sender was configured for. Absent: the numbers are taken as
   * already in `unit`.
   */
  sourceUnit?: string;
}

export interface Wits0Record {
  /** Record number of the first item, e.g. "01". */
  record: string;
  /** code → raw value text, in arrival order. */
  items: Map<string, string>;
  /** When this side received the closing `!!`. */
  receivedAt: Date;
}

/**
 * Record 1 (general time-based) of the WITS specification, metric units. Rig set-ups vary — check
 * this against the sending system's WITS configuration and override what differs.
 */
export const WITS_RECORD_1: WitsChannel[] = [
  { code: '0101', mnemonic: 'WELLID', unit: 'unitless', description: 'Well identifier' },
  { code: '0102', mnemonic: 'STKNUM', unit: 'unitless', description: 'Sidetrack / hole section number' },
  { code: '0103', mnemonic: 'RECID', unit: 'unitless', description: 'Record identifier' },
  { code: '0104', mnemonic: 'SEQID', unit: 'unitless', description: 'Sequence identifier' },
  { code: '0105', mnemonic: 'DATE', unit: 'unitless', description: 'Date (YYMMDD)' },
  { code: '0106', mnemonic: 'TIME', unit: 'unitless', description: 'Time (HHMMSS)' },
  { code: '0107', mnemonic: 'ACTC', unit: 'unitless', description: 'Activity code' },
  { code: '0108', mnemonic: 'DBTM', unit: 'm', description: 'Bit depth (measured)' },
  { code: '0109', mnemonic: 'DBTV', unit: 'm', description: 'Bit depth (vertical)' },
  { code: '0110', mnemonic: 'DMEA', unit: 'm', description: 'Hole depth (measured)' },
  { code: '0111', mnemonic: 'DVER', unit: 'm', description: 'Hole depth (vertical)' },
  { code: '0112', mnemonic: 'BPOS', unit: 'm', description: 'Block position' },
  { code: '0113', mnemonic: 'ROPA', unit: 'm/h', description: 'Rate of penetration (average)' },
  { code: '0114', mnemonic: 'HKLA', unit: 'kN', description: 'Hookload (average)' },
  { code: '0115', mnemonic: 'HKLX', unit: 'kN', description: 'Hookload (maximum)' },
  { code: '0116', mnemonic: 'WOBA', unit: 'kN', description: 'Weight on bit, surface (average)' },
  { code: '0117', mnemonic: 'WOBX', unit: 'kN', description: 'Weight on bit, surface (maximum)' },
  { code: '0118', mnemonic: 'TQA', unit: 'kN.m', description: 'Rotary torque, surface (average)' },
  { code: '0119', mnemonic: 'TQX', unit: 'kN.m', description: 'Rotary torque, surface (maximum)' },
  { code: '0120', mnemonic: 'RPMA', unit: 'rpm', description: 'Rotary speed, surface (average)' },
  { code: '0121', mnemonic: 'SPPA', unit: 'kPa', description: 'Standpipe pressure (average)' },
  { code: '0122', mnemonic: 'CHKP', unit: 'kPa', description: 'Casing (choke) pressure' },
  { code: '0123', mnemonic: 'SPM1', unit: '1/min', description: 'Pump stroke rate #1' },
  { code: '0124', mnemonic: 'SPM2', unit: '1/min', description: 'Pump stroke rate #2' },
  { code: '0125', mnemonic: 'SPM3', unit: '1/min', description: 'Pump stroke rate #3' },
  { code: '0126', mnemonic: 'TVA', unit: 'm3', description: 'Tank volume (active)' },
  { code: '0127', mnemonic: 'TVCA', unit: 'm3', description: 'Tank volume change (active)' },
  { code: '0128', mnemonic: 'MFOP', unit: '%', description: 'Mud flow out %' },
  { code: '0129', mnemonic: 'MFOA', unit: 'L/min', description: 'Mud flow out (average)' },
  { code: '0130', mnemonic: 'MFIA', unit: 'L/min', description: 'Mud flow in (average)' },
  { code: '0131', mnemonic: 'MDOA', unit: 'g/cm3', description: 'Mud density out (average)' },
  { code: '0132', mnemonic: 'MDIA', unit: 'g/cm3', description: 'Mud density in (average)' },
  { code: '0133', mnemonic: 'MTOA', unit: 'degC', description: 'Mud temperature out (average)' },
  { code: '0134', mnemonic: 'MTIA', unit: 'degC', description: 'Mud temperature in (average)' },
  { code: '0135', mnemonic: 'MCOA', unit: 'mS/m', description: 'Mud conductivity out (average)' },
  { code: '0136', mnemonic: 'MCIA', unit: 'mS/m', description: 'Mud conductivity in (average)' },
  { code: '0137', mnemonic: 'STKC', unit: 'unitless', description: 'Pump stroke count (cumulative)' },
  { code: '0138', mnemonic: 'LSTK', unit: 'unitless', description: 'Lag strokes' },
  { code: '0139', mnemonic: 'DRTM', unit: 'm', description: 'Depth returns (measured)' },
  { code: '0140', mnemonic: 'GASA', unit: '%', description: 'Gas (average)' },
];

/** Codes that describe the record rather than measure anything; not written as curves by default. */
export const RECORD_1_HOUSEKEEPING = new Set(['0101', '0102', '0103', '0104', '0105', '0106']);

/** Items 01–06 of every record are the same housekeeping (well id, sequence, date, time); 07 is the activity code. */
export function isHousekeeping(code: string): boolean {
  return /^\d\d0[1-6]$/.test(code);
}

const common = (rec: string): WitsChannel[] => [
  { code: `${rec}01`, mnemonic: 'WELLID', unit: 'unitless', description: 'Well identifier' },
  { code: `${rec}02`, mnemonic: 'STKNUM', unit: 'unitless', description: 'Sidetrack / hole section number' },
  { code: `${rec}03`, mnemonic: 'RECID', unit: 'unitless', description: 'Record identifier' },
  { code: `${rec}04`, mnemonic: 'SEQID', unit: 'unitless', description: 'Sequence identifier' },
  { code: `${rec}05`, mnemonic: 'DATE', unit: 'unitless', description: 'Date (YYMMDD)' },
  { code: `${rec}06`, mnemonic: 'TIME', unit: 'unitless', description: 'Time (HHMMSS)' },
  { code: `${rec}07`, mnemonic: 'ACTC', unit: 'unitless', description: 'Activity code' },
];

/** Record 2 (drilling, depth based): one record per depth increment while drilling. Metric units. */
export const WITS_RECORD_2: WitsChannel[] = [
  ...common('02'),
  { code: '0208', mnemonic: 'DMEA', unit: 'm', description: 'Hole depth (measured)' },
  { code: '0209', mnemonic: 'DVER', unit: 'm', description: 'Hole depth (vertical)' },
  { code: '0210', mnemonic: 'ROPA', unit: 'm/h', description: 'Rate of penetration (average)' },
  { code: '0211', mnemonic: 'WOBA', unit: 'kN', description: 'Weight on bit, surface (average)' },
  { code: '0212', mnemonic: 'HKLA', unit: 'kN', description: 'Hookload (average)' },
  { code: '0213', mnemonic: 'SPPA', unit: 'kPa', description: 'Standpipe pressure (average)' },
  { code: '0214', mnemonic: 'TQA', unit: 'kN.m', description: 'Rotary torque, surface (average)' },
  { code: '0215', mnemonic: 'RPMA', unit: 'rpm', description: 'Rotary speed, surface (average)' },
  { code: '0216', mnemonic: 'BRVC', unit: 'unitless', description: 'Bit revolutions (cumulative)' },
  { code: '0217', mnemonic: 'MDIA', unit: 'g/cm3', description: 'Mud density in (average)' },
  { code: '0218', mnemonic: 'ECDA', unit: 'g/cm3', description: 'ECD at total depth (average)' },
  { code: '0219', mnemonic: 'MFIA', unit: 'L/min', description: 'Mud flow in (average)' },
  { code: '0220', mnemonic: 'MFOA', unit: 'L/min', description: 'Mud flow out (average)' },
  { code: '0221', mnemonic: 'MFOP', unit: '%', description: 'Mud flow out % (average)' },
  { code: '0222', mnemonic: 'TVA', unit: 'm3', description: 'Tank volume, active (average)' },
  { code: '0223', mnemonic: 'CPDI', unit: 'unitless', description: 'Cost per distance (instantaneous)' },
  { code: '0224', mnemonic: 'CPDC', unit: 'unitless', description: 'Cost per distance (cumulative)' },
  { code: '0225', mnemonic: 'BDTI', unit: 'h', description: 'Bit drilled time' },
  { code: '0226', mnemonic: 'BDDI', unit: 'm', description: 'Bit drilled distance' },
  { code: '0227', mnemonic: 'DXC', unit: 'unitless', description: 'Corrected drilling exponent' },
];

/** Record 8 (MWD formation evaluation): sensor depths and readings. Metric units. */
export const WITS_RECORD_8: WitsChannel[] = [
  ...common('08'),
  { code: '0808', mnemonic: 'DMEA', unit: 'm', description: 'Hole depth (measured)' },
  { code: '0809', mnemonic: 'DVER', unit: 'm', description: 'Hole depth (vertical)' },
  { code: '0810', mnemonic: 'DBTM', unit: 'm', description: 'Bit depth (measured)' },
  { code: '0811', mnemonic: 'DBTV', unit: 'm', description: 'Bit depth (vertical)' },
  { code: '0812', mnemonic: 'PASS', unit: 'unitless', description: 'Pass number' },
  { code: '0813', mnemonic: 'DR1M', unit: 'm', description: 'Resistivity 1 sensor depth (measured)' },
  { code: '0814', mnemonic: 'DR1V', unit: 'm', description: 'Resistivity 1 sensor depth (vertical)' },
  { code: '0815', mnemonic: 'RES1', unit: 'ohm.m', description: 'Resistivity 1 reading' },
  { code: '0816', mnemonic: 'RES1C', unit: 'ohm.m', description: 'Resistivity 1, borehole corrected' },
  { code: '0817', mnemonic: 'DR2M', unit: 'm', description: 'Resistivity 2 sensor depth (measured)' },
  { code: '0818', mnemonic: 'DR2V', unit: 'm', description: 'Resistivity 2 sensor depth (vertical)' },
  { code: '0819', mnemonic: 'RES2', unit: 'ohm.m', description: 'Resistivity 2 reading' },
  { code: '0820', mnemonic: 'RES2C', unit: 'ohm.m', description: 'Resistivity 2, borehole corrected' },
  { code: '0821', mnemonic: 'DG1M', unit: 'm', description: 'Gamma ray 1 sensor depth (measured)' },
  { code: '0822', mnemonic: 'DG1V', unit: 'm', description: 'Gamma ray 1 sensor depth (vertical)' },
  { code: '0823', mnemonic: 'GR1', unit: 'gAPI', description: 'Gamma ray 1 reading' },
  { code: '0824', mnemonic: 'GR1C', unit: 'gAPI', description: 'Gamma ray 1, borehole corrected' },
  { code: '0825', mnemonic: 'DG2M', unit: 'm', description: 'Gamma ray 2 sensor depth (measured)' },
  { code: '0826', mnemonic: 'DG2V', unit: 'm', description: 'Gamma ray 2 sensor depth (vertical)' },
  { code: '0827', mnemonic: 'GR2', unit: 'gAPI', description: 'Gamma ray 2 reading' },
  { code: '0828', mnemonic: 'GR2C', unit: 'gAPI', description: 'Gamma ray 2, borehole corrected' },
  { code: '0829', mnemonic: 'DP1M', unit: 'm', description: 'Porosity 1 sensor depth (measured)' },
  { code: '0830', mnemonic: 'DP1V', unit: 'm', description: 'Porosity 1 sensor depth (vertical)' },
  { code: '0831', mnemonic: 'POR1', unit: '%', description: 'Porosity tool 1 reading' },
  { code: '0832', mnemonic: 'DP2M', unit: 'm', description: 'Porosity 2 sensor depth (measured)' },
  { code: '0833', mnemonic: 'DP2V', unit: 'm', description: 'Porosity 2 sensor depth (vertical)' },
  { code: '0834', mnemonic: 'POR2', unit: '%', description: 'Porosity tool 2 reading' },
  { code: '0835', mnemonic: 'DFTA', unit: 'degC', description: 'Downhole fluid temperature, annulus' },
  { code: '0836', mnemonic: 'DFTP', unit: 'degC', description: 'Downhole fluid temperature, pipe' },
  { code: '0837', mnemonic: 'DFRA', unit: 'ohm.m', description: 'Downhole fluid resistivity, annulus' },
  { code: '0838', mnemonic: 'DFRP', unit: 'ohm.m', description: 'Downhole fluid resistivity, pipe' },
  { code: '0839', mnemonic: 'DDSM', unit: 'm', description: 'Density sensor depth (measured)' },
  { code: '0840', mnemonic: 'DDSV', unit: 'm', description: 'Density sensor depth (vertical)' },
  { code: '0841', mnemonic: 'DENS', unit: 'g/cm3', description: 'Formation density' },
  { code: '0842', mnemonic: 'DCSM', unit: 'm', description: 'Caliper sensor depth (measured)' },
  { code: '0843', mnemonic: 'DCSV', unit: 'm', description: 'Caliper sensor depth (vertical)' },
  { code: '0844', mnemonic: 'CALI', unit: 'mm', description: 'Caliper' },
  { code: '0845', mnemonic: 'PPGM', unit: 'kPa/m', description: 'Pore pressure gradient (MWD)' },
  { code: '0846', mnemonic: 'FPGM', unit: 'kPa/m', description: 'Fracture pressure gradient (MWD)' },
];

/** Record 12 (chromatograph, cycle based): one record per gas analysis. Gas contents in ppm by default. */
export const WITS_RECORD_12: WitsChannel[] = [
  ...common('12'),
  { code: '1208', mnemonic: 'DCHM', unit: 'm', description: 'Chromatograph sample depth (measured)' },
  { code: '1209', mnemonic: 'DCHV', unit: 'm', description: 'Chromatograph sample depth (vertical)' },
  { code: '1210', mnemonic: 'CDAT', unit: 'unitless', description: 'Chromatograph sample date (YYMMDD)' },
  { code: '1211', mnemonic: 'CTIM', unit: 'unitless', description: 'Chromatograph sample time (HHMMSS)' },
  { code: '1212', mnemonic: 'C1', unit: 'ppm', description: 'Methane' },
  { code: '1213', mnemonic: 'C2', unit: 'ppm', description: 'Ethane' },
  { code: '1214', mnemonic: 'C3', unit: 'ppm', description: 'Propane' },
  { code: '1215', mnemonic: 'IC4', unit: 'ppm', description: 'Iso-butane' },
  { code: '1216', mnemonic: 'NC4', unit: 'ppm', description: 'Normal butane' },
  { code: '1217', mnemonic: 'IC5', unit: 'ppm', description: 'Iso-pentane' },
  { code: '1218', mnemonic: 'NC5', unit: 'ppm', description: 'Normal pentane' },
  { code: '1219', mnemonic: 'NEC5', unit: 'ppm', description: 'Neo-pentane' },
  { code: '1220', mnemonic: 'IC6', unit: 'ppm', description: 'Iso-hexane' },
  { code: '1221', mnemonic: 'NC6', unit: 'ppm', description: 'Normal hexane' },
  { code: '1222', mnemonic: 'CO2', unit: 'ppm', description: 'Carbon dioxide' },
  { code: '1223', mnemonic: 'C2H2', unit: 'ppm', description: 'Acetylene' },
];

export interface WitsRecordTable {
  /** Two digits, e.g. "01". */
  record: string;
  name: string;
  /** What one record stands for: a moment in time, a depth increment, or one analysis cycle. */
  index: 'time' | 'depth' | 'cycle';
  channels: WitsChannel[];
}

/**
 * The pre-defined records this package knows. A feed may take items from several (a mud-logging
 * unit sends records 1 and 12 on the same line); items of other records, or the spare items, are
 * added as custom channels by code. Units follow the WITS metric convention and must be checked
 * against the sending system's configuration.
 */
export const WITS_RECORDS: WitsRecordTable[] = [
  { record: '01', name: 'General, time based', index: 'time', channels: WITS_RECORD_1 },
  { record: '02', name: 'Drilling, depth based', index: 'depth', channels: WITS_RECORD_2 },
  { record: '08', name: 'MWD formation evaluation', index: 'depth', channels: WITS_RECORD_8 },
  { record: '12', name: 'Chromatograph, cycle based', index: 'cycle', channels: WITS_RECORD_12 },
];

const CODE = /^(\d{4})\s*(.*)$/;

/**
 * Incremental WITS0 decoder: feed it whatever bytes arrive (records split across reads, several in
 * one read, CR/LF or LF) and it calls `onRecord` per complete `&&` … `!!` record. Lines outside a
 * record and malformed lines are counted, not thrown, because a serial line drops characters.
 */
export class Wits0Decoder {
  private buffer = '';
  private current: Map<string, string> | null = null;
  readonly stats = { records: 0, items: 0, badLines: 0, strayLines: 0 };

  constructor(
    private readonly onRecord: (r: Wits0Record) => void,
    private readonly now: () => Date = () => new Date(),
  ) {}

  /** Text as received; transports decode bytes as latin1 (WITS0 is 7-bit ASCII). */
  feed(chunk: string): void {
    this.buffer += chunk;
    let nl: number;
    while ((nl = this.buffer.search(/\r?\n|\r/)) >= 0) {
      const line = this.buffer.slice(0, nl).trim();
      const sep = this.buffer.slice(nl).match(/^(\r\n|\n|\r)/)?.[0].length ?? 1;
      this.buffer = this.buffer.slice(nl + sep);
      this.line(line);
    }
    // A record that never closes must not grow without bound.
    if (this.buffer.length > 64 * 1024) {
      this.buffer = '';
      this.stats.badLines++;
    }
  }

  private line(line: string): void {
    if (!line) return;
    if (line.startsWith('&&')) {
      this.current = new Map();
      return;
    }
    if (line.startsWith('!!')) {
      if (this.current && this.current.size) {
        const first = this.current.keys().next().value as string;
        this.stats.records++;
        this.onRecord({ record: first.slice(0, 2), items: this.current, receivedAt: this.now() });
      }
      this.current = null;
      return;
    }
    if (!this.current) {
      this.stats.strayLines++;
      return;
    }
    const m = CODE.exec(line);
    if (!m) {
      this.stats.badLines++;
      return;
    }
    this.current.set(m[1], m[2].trim());
    this.stats.items++;
  }
}

/** One WITS0 record as text: `&&`, one line per item, `!!`, CR/LF line ends. */
export function encodeWits0(items: Iterable<[string, string | number]>): string {
  const lines = ['&&'];
  for (const [code, value] of items) {
    if (!/^\d{4}$/.test(code)) throw new Error(`WITS code must be four digits, not "${code}"`);
    lines.push(`${code}${typeof value === 'number' ? formatValue(value) : value}`);
  }
  lines.push('!!');
  return `${lines.join('\r\n')}\r\n`;
}

function formatValue(v: number): string {
  if (!Number.isFinite(v)) return '-999.25';
  return String(Number(v.toPrecision(10)));
}

// ------------------------------------------------------------------ records → log rows

export interface WitsInputMapping {
  /** Channels written as curves, in column order (the time index comes first, implicitly). */
  channels: WitsChannel[];
  /**
   * `received`: index each row by when the record arrived (default; rig clocks drift and are often
   * local time). `record`: use the record's date and time items (0105/0106 for record 1) in
   * `utcOffset` (e.g. "+05:30").
   */
  timeSource?: 'received' | 'record';
  dateCode?: string;
  timeCode?: string;
  utcOffset?: string;
  /** Values that mean "no reading", e.g. -999.25 or -8888. Written as empty cells. */
  nullValues?: string[];
}

/**
 * Per-channel value conversion for `recordToRow`: index in `channels` → function. Built by the host
 * from each channel's `sourceUnit` and `unit` with the unit engine (`@openwitsml/core`), which this
 * package does not depend on so it stays browser-safe and small.
 */
export type ChannelConverters = ReadonlyArray<((v: number) => number) | undefined>;

export interface WitsRow {
  /** ISO 8601 time index. */
  time: string;
  /** Values in `channels` order; '' where the record did not carry the item. */
  values: string[];
}

/**
 * Maps one record to a log row, or undefined when it carries none of the mapped channels. Values are
 * converted where `converters` has a function for the column (a sender unit that differs from the
 * curve unit); null values are emptied before, never converted.
 */
export function recordToRow(r: Wits0Record, m: WitsInputMapping, converters?: ChannelConverters): WitsRow | undefined {
  const nulls = new Set(m.nullValues ?? ['-999.25', '-9999', '-8888']);
  let any = false;
  const values = m.channels.map((c, i) => {
    const raw = r.items.get(c.code);
    if (raw === undefined || raw === '' || nulls.has(raw)) return '';
    const n = Number(raw);
    if (!Number.isFinite(n)) return '';
    any = true;
    const convert = converters?.[i];
    return String(convert ? Number(convert(n).toPrecision(10)) : n);
  });
  if (!any) return undefined;
  return { time: rowTime(r, m), values };
}

function rowTime(r: Wits0Record, m: WitsInputMapping): string {
  if (m.timeSource === 'record') {
    const d = r.items.get(m.dateCode ?? `${r.record}05`);
    const t = r.items.get(m.timeCode ?? `${r.record}06`);
    const iso = witsDateTime(d, t, m.utcOffset ?? 'Z');
    if (iso) return iso;
  }
  return r.receivedAt.toISOString();
}

/** WITS YYMMDD + HHMMSS (numbers, so leading zeros may be lost) → ISO 8601, or undefined. */
export function witsDateTime(date: string | undefined, time: string | undefined, utcOffset = 'Z'): string | undefined {
  if (!date || !time) return undefined;
  const d = String(Math.trunc(Number(date))).padStart(6, '0');
  const t = String(Math.trunc(Number(time))).padStart(6, '0');
  if (!/^\d{6}$/.test(d) || !/^\d{6}$/.test(t)) return undefined;
  const yy = Number(d.slice(0, 2));
  const iso = `${yy < 70 ? 2000 + yy : 1900 + yy}-${d.slice(2, 4)}-${d.slice(4, 6)}T${t.slice(0, 2)}:${t.slice(2, 4)}:${t.slice(4, 6)}${utcOffset}`;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined;
}

/** The default input mapping: record 1 measurement channels, received-time index. */
export function defaultRecord1Mapping(): WitsInputMapping {
  return { channels: WITS_RECORD_1.filter((c) => !RECORD_1_HOUSEKEEPING.has(c.code)), timeSource: 'received' };
}

// ------------------------------------------------------------------ log rows → records

export interface WitsOutputChannel {
  /** Source curve mnemonic in the WITSML log. */
  mnemonic: string;
  /** WITS code to send it as. */
  code: string;
}

/**
 * Builds the WITS0 record for one log row. `dateTime` adds the record's date and time items
 * (`<record>05` / `<record>06`) in UTC so a receiver can index by them.
 */
export function rowToWits0(mnemonics: string[], row: string[], out: WitsOutputChannel[], opts: { dateTime?: string; record?: string } = {}): string | undefined {
  const items: Array<[string, string]> = [];
  const rec = opts.record ?? out[0]?.code.slice(0, 2) ?? '01';
  if (opts.dateTime) {
    const d = new Date(opts.dateTime);
    if (!Number.isNaN(d.getTime())) {
      const p = (n: number) => String(n).padStart(2, '0');
      items.push([`${rec}05`, `${p(d.getUTCFullYear() % 100)}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}`]);
      items.push([`${rec}06`, `${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}`]);
    }
  }
  for (const c of out) {
    const i = mnemonics.indexOf(c.mnemonic);
    const v = i >= 0 ? row[i] : undefined;
    if (v === undefined || v === '' || !Number.isFinite(Number(v))) continue;
    items.push([c.code, String(Number(v))]);
  }
  return items.length > (opts.dateTime ? 2 : 0) ? encodeWits0(items) : undefined;
}
