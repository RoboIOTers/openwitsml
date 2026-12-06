/**
 * LAS reader (CWLS Log ASCII Standard 2.0 and the common 3.0 layout): the header sections as
 * mnemonic/unit/value/description lines, the curve list, and the data block as rows of text with
 * the null value turned into an empty cell. Wrapped files (WRAP YES) and 3.0 delimiters (DLM) are
 * handled. Time logs written by `toLas` (an elapsed-seconds index with a TORIG parameter and a
 * TIMESTAMP curve) are recognised and read back as ISO times; a file whose index column holds ISO
 * text is read as a time log too.
 */

export interface LasHeaderLine {
  mnemonic: string;
  unit: string;
  value: string;
  description: string;
}

export interface LasCurve {
  mnemonic: string;
  unit: string;
  description: string;
  /** API code or other value field of the curve line. */
  value: string;
}

export interface LasFile {
  /** "2.0", "3.0", … */
  version: string;
  wrap: boolean;
  delimiter: 'space' | 'comma' | 'tab';
  well: Record<string, LasHeaderLine>;
  parameters: Record<string, LasHeaderLine>;
  other: string;
  curves: LasCurve[];
  nullValue: string;
  /** Rows of text values, one cell per curve; the null value and empty fields become ''. */
  rows: string[][];
  /** What the index column is: depth in `unit`, or time (rows' first cell is ISO 8601 text). */
  index: { mnemonic: string; unit: string; kind: 'depth' | 'time'; start?: string; stop?: string; step?: string };
  /** The TIMESTAMP curve of a toLas export was folded into the index and dropped from `curves`. */
  timeOrigin?: string;
  warnings: string[];
}

const SECTION = /^~\s*([A-Za-z_]+)/;

function parseHeaderLine(line: string): LasHeaderLine | undefined {
  // MNEM.UNIT  VALUE : DESCRIPTION — the first dot ends the mnemonic, the first space ends the unit, the last colon starts the description.
  const dot = line.indexOf('.');
  if (dot < 0) return undefined;
  const mnemonic = line.slice(0, dot).trim();
  const rest = line.slice(dot + 1);
  const colon = rest.lastIndexOf(':');
  const body = colon >= 0 ? rest.slice(0, colon) : rest;
  const description = colon >= 0 ? rest.slice(colon + 1).trim() : '';
  const m = /^(\S*)\s*(.*)$/.exec(body);
  const unit = (m?.[1] ?? '').trim();
  const value = (m?.[2] ?? '').trim();
  return { mnemonic, unit, value, description };
}

function detectDelimiter(dlm: string | undefined): LasFile['delimiter'] {
  const v = (dlm ?? 'SPACE').trim().toUpperCase();
  if (v === 'COMMA') return 'comma';
  if (v === 'TAB') return 'tab';
  return 'space';
}

function splitData(line: string, delimiter: LasFile['delimiter']): string[] {
  if (delimiter === 'comma') return line.split(',').map((s) => s.trim());
  if (delimiter === 'tab') return line.split('\t').map((s) => s.trim());
  return line.trim().split(/\s+/);
}

const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/;

export function parseLas(text: string): LasFile {
  const warnings: string[] = [];
  const lines = text.split(/\r?\n/);
  const sections = new Map<string, string[]>();
  let current: string[] | undefined;
  let dataLines: string[] = [];
  let inData = false;
  for (const raw of lines) {
    const line = raw.replace(/\s+$/, '');
    if (!line.trim()) continue;
    if (line.startsWith('~')) {
      const name = (SECTION.exec(line)?.[1] ?? '').toUpperCase();
      // ~A, ~ASCII, ~Log_Data (3.0): everything after is data.
      if (name.startsWith('A') || name.startsWith('LOG_DATA')) {
        inData = true;
        current = undefined;
        continue;
      }
      inData = false;
      // ~Curve, ~C, ~Log_Definition (3.0) all describe the curves.
      const key = name.startsWith('V') ? 'V' : name.startsWith('W') ? 'W' : name.startsWith('C') || name.startsWith('LOG_DEF') ? 'C' : name.startsWith('P') || name.startsWith('LOG_PAR') ? 'P' : name.startsWith('O') ? 'O' : name;
      current = sections.get(key) ?? [];
      sections.set(key, current);
      continue;
    }
    if (inData) {
      if (line.trim().startsWith('#')) continue;
      dataLines.push(line);
      continue;
    }
    if (line.trim().startsWith('#')) continue;
    current?.push(line);
  }

  const headerMap = (key: string): Record<string, LasHeaderLine> => {
    const out: Record<string, LasHeaderLine> = {};
    for (const l of sections.get(key) ?? []) {
      const h = parseHeaderLine(l);
      if (h) out[h.mnemonic.toUpperCase()] = h;
    }
    return out;
  };
  const versionLines = headerMap('V');
  const well = headerMap('W');
  const parameters = headerMap('P');
  const version = versionLines.VERS?.value || '2.0';
  const wrap = (versionLines.WRAP?.value ?? 'NO').trim().toUpperCase().startsWith('Y');
  const delimiter = detectDelimiter(versionLines.DLM?.value);
  const curves: LasCurve[] = (sections.get('C') ?? []).map(parseHeaderLine).filter((c): c is LasHeaderLine => Boolean(c)).map((c) => ({ mnemonic: c.mnemonic, unit: c.unit, description: c.description, value: c.value }));
  if (!curves.length) throw new Error('LAS: no ~Curve section (or no curves in it)');
  const nullValue = (well.NULL?.value ?? '-999.25').trim();
  const nullNumber = Number(nullValue);

  // Data: unwrapped is one row per line; wrapped carries one index value per line then as many lines as needed for the rest.
  let rows: string[][] = [];
  if (!wrap) {
    rows = dataLines.map((l) => splitData(l, delimiter));
  } else {
    let row: string[] = [];
    for (const l of dataLines) {
      const cells = splitData(l, delimiter);
      if (row.length >= curves.length) {
        rows.push(row);
        row = [];
      }
      row.push(...cells);
    }
    if (row.length) rows.push(row);
  }
  const isNull = (v: string) => v === '' || v === nullValue || (Number.isFinite(nullNumber) && Number(v) === nullNumber);
  let short = 0;
  rows = rows.map((r) => {
    if (r.length < curves.length) short++;
    const out = curves.map((_, i) => (r[i] === undefined || isNull(r[i]) ? '' : r[i]));
    return out;
  });
  if (short) warnings.push(`${short} data line(s) had fewer values than curves; missing cells read as null`);
  dataLines = [];

  // The index: the first curve. A toLas export carries an elapsed-seconds index with TORIG and a TIMESTAMP curve.
  const first = curves[0];
  let index: LasFile['index'] = { mnemonic: first.mnemonic, unit: first.unit, kind: 'depth', start: well.STRT?.value, stop: well.STOP?.value, step: well.STEP?.value };
  let timeOrigin: string | undefined;
  const stampCol = curves.findIndex((c) => c.mnemonic.toUpperCase() === 'TIMESTAMP');
  const torig = parameters.TORIG?.value;
  if (stampCol > 0 && rows.every((r) => r[stampCol] === '' || ISO_TIME.test(r[stampCol]))) {
    timeOrigin = torig;
    rows = rows.map((r) => {
      const out = [r[stampCol] || (torig && r[0] !== '' ? new Date(Date.parse(torig) + Number(r[0]) * 1000).toISOString() : ''), ...r.slice(1)];
      out.splice(stampCol, 1);
      return out;
    });
    curves.splice(stampCol, 1);
    index = { mnemonic: first.mnemonic.toUpperCase() === 'TIME' || /time/i.test(first.description) ? first.mnemonic : 'TIME', unit: '', kind: 'time', start: rows[0]?.[0], stop: rows[rows.length - 1]?.[0] };
    curves[0] = { ...curves[0], mnemonic: index.mnemonic, unit: '' };
  } else if (torig && Number.isFinite(Date.parse(torig)) && first.unit.toUpperCase() === 'S') {
    timeOrigin = torig;
    const base = Date.parse(torig);
    rows = rows.map((r) => [r[0] === '' ? '' : new Date(base + Number(r[0]) * 1000).toISOString(), ...r.slice(1)]);
    index = { mnemonic: first.mnemonic, unit: '', kind: 'time', start: rows[0]?.[0], stop: rows[rows.length - 1]?.[0] };
    curves[0] = { ...curves[0], unit: '' };
  } else if (rows.length && rows.every((r) => r[0] === '' || ISO_TIME.test(r[0]))) {
    index = { mnemonic: first.mnemonic, unit: '', kind: 'time', start: rows[0]?.[0], stop: rows[rows.length - 1]?.[0] };
  }
  if (index.kind === 'depth' && rows.some((r) => r[0] !== '' && !Number.isFinite(Number(r[0])))) warnings.push('some index values are not numbers');
  if (index.kind === 'depth' && !index.unit) warnings.push('the index curve has no unit; the store needs one (m or ft)');

  return { version, wrap, delimiter, well, parameters, other: (sections.get('O') ?? []).join('\n'), curves, nullValue, rows, index, timeOrigin, warnings };
}

/** The LAS well-section fields a WITSML well or log header can take. */
export function lasWellInfo(las: LasFile): { name?: string; field?: string; country?: string; operator?: string; serviceCompany?: string; uwi?: string; date?: string; location?: string } {
  const v = (k: string) => las.well[k]?.value || undefined;
  return { name: v('WELL'), field: v('FLD'), country: v('CTRY'), operator: v('COMP'), serviceCompany: v('SRVC'), uwi: v('UWI'), date: v('DATE'), location: v('LOC') };
}
