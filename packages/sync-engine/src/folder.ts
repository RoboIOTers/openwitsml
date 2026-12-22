/**
 * A folder as a sync target: log rows appended to CSV or LAS 2.0 files as they arrive, whole objects
 * kept as WITSML XML documents.
 *
 * Layout under the target folder: `<well uid>/<wellbore uid>/<log uid>[_<YYYY-MM-DD>][_p<N>].csv|.las`.
 * Time logs roll to a new file per UTC day unless `roll` is `none`; a change of the column set starts
 * a new part (`_p2`, `_p3`, ...) so one file always has one header. The newest file's last row is the
 * resume point, the same contract a store target has: what is there decides what is sent next.
 */
import { closeSync, existsSync, fstatSync, fsyncSync, ftruncateSync, mkdirSync, openSync, readdirSync, readSync, renameSync, rmSync, writeFileSync, writeSync } from 'node:fs';
import { join } from 'node:path';

export type FolderFormat = 'csv' | 'las';

export interface FolderLogOptions {
  /** Folder the log's files live in (created when absent). */
  dir: string;
  /** File name stem: the log uid, made safe. */
  base: string;
  format: FolderFormat;
  /** A new file per UTC day (time logs only). */
  rollDaily: boolean;
  isTime: boolean;
  /** LAS header fields. */
  meta?: { well?: string; wellbore?: string; uwi?: string; logUid?: string; indexType?: string; serviceCompany?: string };
}

/** A file or folder name made of the characters every file system takes; anything else becomes `_`. */
export function safeName(s: string): string {
  const out = s.trim().replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^\.+/, '_');
  return out || '_';
}

const TAIL_BYTES = 256 * 1024;
const HEAD_BYTES = 512 * 1024;
const LAS_NULL = '-999.25';
const pad = (s: string, n: number) => (s.length >= n ? s : s + ' '.repeat(n - s.length));
const lasLine = (mnem: string, unit: string, value: string, desc: string) => `${pad(mnem, 5)}.${pad(unit, 6)} ${pad(value, 24)} : ${desc}`;
/** LAS tokens are separated by blanks, and a mnemonic ends at the first dot. */
const lasToken = (s: string) => s.trim().replace(/\s+/g, '_');
const lasMnemonic = (s: string) => lasToken(s).replace(/[.:]/g, '_');
const csvCell = (v: string) => (/[",\r\n]/.test(v) ? `"${v.replaceAll('"', '""')}"` : v);
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function readHead(path: string): Buffer {
  const fd = openSync(path, 'r');
  try {
    const buf = Buffer.alloc(Math.min(HEAD_BYTES, fstatSync(fd).size));
    readSync(fd, buf, 0, buf.length, 0);
    return buf;
  } finally {
    closeSync(fd);
  }
}

/**
 * The last complete line of a file. A line cut short by a crash mid-write (no line end) is removed
 * first, so the next append starts on a clean row.
 */
function lastLine(path: string): string | undefined {
  const fd = openSync(path, 'r+');
  try {
    const size = fstatSync(fd).size;
    const len = Math.min(TAIL_BYTES, size);
    const buf = Buffer.alloc(len);
    readSync(fd, buf, 0, len, size - len);
    let end = buf.lastIndexOf(0x0a);
    if (end < 0) return undefined;
    if (end !== len - 1) ftruncateSync(fd, size - len + end + 1);
    const start = buf.lastIndexOf(0x0a, end - 1) + 1;
    if (end > 0 && buf[end - 1] === 0x0d) end--;
    return buf.subarray(start, end).toString('utf8');
  } finally {
    closeSync(fd);
  }
}

interface FileRef {
  name: string;
  day: string;
  part: number;
}

export class FolderLogWriter {
  private readonly ext: string;
  private readonly pattern: RegExp;

  constructor(private readonly o: FolderLogOptions) {
    this.ext = o.format;
    this.pattern = new RegExp(`^${escapeRe(o.base)}(?:_(\\d{4}-\\d{2}-\\d{2}))?(?:_p(\\d+))?\\.${this.ext}$`);
  }

  /** This log's files, oldest first. */
  files(): FileRef[] {
    if (!existsSync(this.o.dir)) return [];
    return readdirSync(this.o.dir)
      .map((name) => {
        const m = this.pattern.exec(name);
        return m ? { name, day: m[1] ?? '', part: Number(m[2] ?? 1) } : undefined;
      })
      .filter((f): f is FileRef => Boolean(f))
      .sort((a, b) => a.day.localeCompare(b.day) || a.part - b.part);
  }

  /** The index of the last row on disk (ISO time or depth text), or undefined when there are no rows. */
  head(): string | undefined {
    const files = this.files();
    for (let i = files.length - 1; i >= 0; i--) {
      const idx = this.indexOfLine(lastLine(join(this.o.dir, files[i].name)));
      if (idx !== undefined) return idx;
    }
    return undefined;
  }

  private indexOfLine(line: string | undefined): string | undefined {
    if (!line || line.startsWith('~') || line.startsWith('#')) return undefined;
    if (this.ext === 'csv') {
      const first = line.split(',', 1)[0];
      // Header lines carry the index mnemonic and its unit, not a value.
      return this.looksLikeIndex(first) ? first : undefined;
    }
    const tokens = line.trim().split(/\s+/);
    const v = this.o.isTime ? tokens[tokens.length - 1] : tokens[0];
    return v && this.looksLikeIndex(v) ? v : undefined;
  }

  private looksLikeIndex(v: string): boolean {
    return this.o.isTime ? /^\d{4}-\d{2}-\d{2}T/.test(v) && Number.isFinite(Date.parse(v)) : v !== '' && Number.isFinite(Number(v));
  }

  /**
   * Appends rows (index in column `indexCol`) and returns the files written. Rows go to the file of
   * their UTC day when rolling; a file whose header names other columns is left alone and a new part
   * started.
   */
  append(mnemonics: string[], units: string[], rows: string[][], indexCol: number): string[] {
    if (!rows.length) return [];
    mkdirSync(this.o.dir, { recursive: true });
    // Index first: both formats read the index back from a fixed place.
    const order = [indexCol, ...mnemonics.map((_, i) => i).filter((i) => i !== indexCol)];
    const m = order.map((i) => mnemonics[i]);
    const u = order.map((i) => units[i] ?? '');
    const byDay = new Map<string, string[][]>();
    for (const r of rows) {
      const day = this.o.rollDaily && this.o.isTime ? new Date(Date.parse(r[indexCol])).toISOString().slice(0, 10) : '';
      const list = byDay.get(day) ?? [];
      list.push(order.map((i) => r[i] ?? ''));
      byDay.set(day, list);
    }
    const written: string[] = [];
    for (const [day, dayRows] of byDay) written.push(this.ext === 'csv' ? this.appendCsv(day, m, u, dayRows) : this.appendLas(day, m, u, dayRows));
    return written;
  }

  /** Deletes this log's files. Returns how many. */
  remove(): number {
    const files = this.files();
    for (const f of files) rmSync(join(this.o.dir, f.name), { force: true });
    return files.length;
  }

  /** The newest file of a day when its header matches, else the name of the next part to create. */
  private fileFor(day: string, matches: (path: string) => boolean): { path: string; exists: boolean } {
    const mine = this.files().filter((f) => f.day === day);
    const newest = mine[mine.length - 1];
    if (newest && matches(join(this.o.dir, newest.name))) return { path: join(this.o.dir, newest.name), exists: true };
    const part = newest ? newest.part + 1 : 1;
    return { path: join(this.o.dir, `${this.o.base}${day ? `_${day}` : ''}${part > 1 ? `_p${part}` : ''}.${this.ext}`), exists: false };
  }

  private write(path: string, text: string, patch?: { offset: number; text: string }): void {
    const fd = openSync(path, patch ? 'r+' : 'a');
    try {
      if (patch) {
        writeSync(fd, text, fstatSync(fd).size);
        writeSync(fd, patch.text, patch.offset);
      } else writeSync(fd, text);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  }

  // ---------------------------------------------------------------------- CSV

  private appendCsv(day: string, m: string[], u: string[], rows: string[][]): string {
    const header = `${m.map(csvCell).join(',')}\r\n${u.map(csvCell).join(',')}\r\n`;
    const f = this.fileFor(day, (path) => readHead(path).subarray(0, Buffer.byteLength(header)).toString('utf8') === header);
    if (f.exists) lastLine(f.path); // drops a row cut short by a crash
    const body = rows.map((r) => `${r.map(csvCell).join(',')}\r\n`).join('');
    this.write(f.path, f.exists ? body : header + body);
    return f.path;
  }

  // ---------------------------------------------------------------------- LAS

  /**
   * LAS 2.0, unwrapped, STEP 0 (irregular). Time logs get elapsed seconds since the file's first row
   * as the index (LAS 2 needs a numeric one) with the ISO time kept as a last TIMESTAMP column. STOP
   * is rewritten in place on every append, so the header is true whenever the file is read.
   */
  private appendLas(day: string, m: string[], u: string[], rows: string[][]): string {
    const columns = `#OPENWITSML-COLUMNS ${m.map(lasMnemonic).join(',')} ; ${u.map(lasToken).join(',')}`;
    let info: { origin: number; stopOffset: number } | undefined;
    const f = this.fileFor(day, (path) => {
      const head = readHead(path);
      const text = head.toString('utf8');
      if (!text.includes(`\r\n${columns}\r\n`)) return false;
      const stopOffset = head.indexOf('\r\nSTOP ');
      if (stopOffset < 0) return false;
      const torig = /\r\nTORIG\.\s+(\S+)/.exec(text)?.[1];
      info = { origin: torig ? Date.parse(torig) : 0, stopOffset: stopOffset + 2 };
      return true;
    });
    const origin = info ? info.origin : this.o.isTime ? Date.parse(rows[0][0]) : 0;
    const indexValue = (raw: string) => (this.o.isTime ? ((Date.parse(raw) - origin) / 1000).toFixed(3) : raw);
    const lines = rows.map((r) => [indexValue(r[0]), ...r.slice(1).map((v) => (v === '' ? LAS_NULL : lasToken(v))), ...(this.o.isTime ? [r[0]] : [])].map((v) => pad(v, 12)).join(' '));
    const body = lines.map((l) => `${l}\r\n`).join('');
    const indexUnit = this.o.isTime ? 'S' : (lasToken(u[0]) || 'M').toUpperCase();
    const stop = lasLine('STOP', indexUnit, indexValue(rows[rows.length - 1][0]), this.o.isTime ? 'STOP (seconds since TIME_ORIGIN)' : 'STOP DEPTH');

    if (f.exists && info) {
      lastLine(f.path); // drops a row cut short by a crash
      // The STOP line has a fixed width, so it can be replaced where it stands.
      const fits = Buffer.byteLength(stop) === Buffer.byteLength(lasLine('STOP', indexUnit, '', this.o.isTime ? 'STOP (seconds since TIME_ORIGIN)' : 'STOP DEPTH'));
      this.write(f.path, body, fits ? { offset: info.stopOffset, text: stop } : undefined);
      return f.path;
    }
    const meta = this.o.meta ?? {};
    const out: string[] = [];
    out.push('~VERSION INFORMATION');
    out.push(lasLine('VERS', '', '2.0', 'CWLS LOG ASCII STANDARD - VERSION 2.0'));
    out.push(lasLine('WRAP', '', 'NO', 'ONE LINE PER DEPTH STEP'));
    out.push('~WELL INFORMATION');
    out.push(lasLine('STRT', indexUnit, indexValue(rows[0][0]), this.o.isTime ? 'START (seconds since TIME_ORIGIN)' : 'START DEPTH'));
    out.push(stop);
    out.push(lasLine('STEP', indexUnit, '0', 'STEP (0 = irregular)'));
    out.push(lasLine('NULL', '', LAS_NULL, 'NULL VALUE'));
    out.push(lasLine('COMP', '', '', 'COMPANY'));
    out.push(lasLine('WELL', '', meta.well ?? '', 'WELL'));
    out.push(lasLine('FLD', '', '', 'FIELD'));
    out.push(lasLine('LOC', '', '', 'LOCATION'));
    out.push(lasLine('SRVC', '', meta.serviceCompany ?? '', 'SERVICE COMPANY'));
    out.push(lasLine('DATE', '', new Date().toISOString().slice(0, 10), 'FILE STARTED'));
    out.push(lasLine('UWI', '', meta.uwi ?? '', 'UNIQUE WELL ID'));
    out.push('~CURVE INFORMATION');
    out.push(lasLine(lasMnemonic(m[0]), indexUnit, '', this.o.isTime ? 'Elapsed time index' : 'Index'));
    for (let i = 1; i < m.length; i++) out.push(lasLine(lasMnemonic(m[i]), lasToken(u[i]), '', ''));
    if (this.o.isTime) out.push(lasLine('TIMESTAMP', '', '', 'Original ISO 8601 timestamp'));
    out.push('~PARAMETER INFORMATION');
    out.push(lasLine('LOGID', '', meta.logUid ?? this.o.base, 'WITSML log uid'));
    out.push(lasLine('WBORE', '', meta.wellbore ?? '', 'Wellbore'));
    out.push(lasLine('IDXTP', '', meta.indexType ?? '', 'WITSML index type'));
    if (this.o.isTime) out.push(lasLine('TORIG', '', new Date(origin).toISOString(), 'TIME_ORIGIN for the elapsed index'));
    out.push(columns);
    out.push('~ASCII');
    this.write(f.path, `${out.join('\r\n')}\r\n${body}`);
    return f.path;
  }
}

/** Writes a whole document beside the logs (`<type>_<uid>.xml`), replacing the earlier copy in one step. */
export function writeObjectFile(dir: string, type: string, uid: string, xml: string): string {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `${safeName(type)}_${safeName(uid)}.xml`);
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, xml, 'utf8');
  renameSync(tmp, path);
  return path;
}

export function removeObjectFile(dir: string, type: string, uid: string): boolean {
  const path = join(dir, `${safeName(type)}_${safeName(uid)}.xml`);
  if (!existsSync(path)) return false;
  rmSync(path, { force: true });
  return true;
}

export function objectFilePath(dir: string, type: string, uid: string): string {
  return join(dir, `${safeName(type)}_${safeName(uid)}.xml`);
}
