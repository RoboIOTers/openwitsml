/**
 * A log as a WITSML 1.4.1.1 document: the header, a logCurveInfo per column, and the rows in
 * logData. Built in three pieces (head, rows, tail) so a file can be added to: the tail is cut off,
 * rows appended and the tail put back.
 */
import type { Log } from '@openwitsml/core';
import { tabulate } from './index.js';

export interface LogXmlCurve {
  description?: string;
  typeLogData?: string;
  classWitsml?: string;
}

export interface LogXmlHeader {
  uidWell?: string;
  uidWellbore?: string;
  uid?: string;
  nameWell?: string;
  nameWellbore?: string;
  name?: string;
  serviceCompany?: string;
  isTime: boolean;
  direction?: string;
  /** Index column first. */
  mnemonics: string[];
  units: string[];
  /** By mnemonic. */
  curves?: Record<string, LogXmlCurve | undefined>;
  /** Index of the first and last row, as text. */
  start?: string;
  end?: string;
  /** Pad the end index to this width so it can be rewritten in place as the file grows. */
  endWidth?: number;
  /** A comment line after the root element (must not contain `--`). */
  comment?: string;
}

export const LOG_XML_TAIL = '</logData>\r\n</log>\r\n</logs>\r\n';

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const escAttr = (s: string) => esc(s).replace(/"/g, '&quot;');
const el = (name: string, value: string | undefined) => (value === undefined || value === '' ? '' : `<${name}>${esc(value)}</${name}>\r\n`);
/** Cells are comma separated, so a comma inside a value becomes a semicolon. */
const cell = (v: string) => esc(v.replace(/,/g, ';'));

/** Where the end index sits in a head made by `logXmlHead`: the opening tag to look for. */
export function logXmlEndTag(isTime: boolean, indexUnit: string): string {
  return isTime ? '<endDateTimeIndex>' : `<endIndex uom="${escAttr(indexUnit || 'unitless')}">`;
}

/** Everything up to and including the unit list; rows follow, then `LOG_XML_TAIL`. */
export function logXmlHead(h: LogXmlHeader): string {
  const attrs = [h.uidWell ? ` uidWell="${escAttr(h.uidWell)}"` : '', h.uidWellbore ? ` uidWellbore="${escAttr(h.uidWellbore)}"` : '', h.uid ? ` uid="${escAttr(h.uid)}"` : ''].join('');
  const pad = (v: string) => (h.endWidth ? v.padEnd(h.endWidth) : v);
  const uom = h.units[0] || 'unitless';
  const range = h.isTime
    ? `${el('startDateTimeIndex', h.start)}${h.end !== undefined ? `<endDateTimeIndex>${pad(esc(h.end))}</endDateTimeIndex>\r\n` : ''}`
    : `${h.start !== undefined ? `<startIndex uom="${escAttr(uom)}">${esc(h.start)}</startIndex>\r\n` : ''}${h.end !== undefined ? `<endIndex uom="${escAttr(uom)}">${pad(esc(h.end))}</endIndex>\r\n` : ''}`;
  const curves = h.mnemonics
    .map((m, i) => {
      const c = h.curves?.[m];
      const type = i === 0 ? (h.isTime ? 'date time' : 'double') : c?.typeLogData || 'double';
      return `<logCurveInfo uid="${escAttr(m)}">\r\n${el('mnemonic', m)}${el('classWitsml', c?.classWitsml)}${el('unit', h.units[i])}${el('curveDescription', c?.description)}${el('typeLogData', type)}</logCurveInfo>\r\n`;
    })
    .join('');
  return (
    `<?xml version="1.0" encoding="UTF-8"?>\r\n<logs xmlns="http://www.witsml.org/schemas/1series" version="1.4.1.1">\r\n` +
    (h.comment ? `<!--${h.comment}-->\r\n` : '') +
    `<log${attrs}>\r\n` +
    `<nameWell>${esc(h.nameWell || h.uidWell || '')}</nameWell>\r\n<nameWellbore>${esc(h.nameWellbore || h.uidWellbore || '')}</nameWellbore>\r\n<name>${esc(h.name || h.uid || '')}</name>\r\n` +
    el('serviceCompany', h.serviceCompany) +
    `<indexType>${h.isTime ? 'date time' : 'measured depth'}</indexType>\r\n` +
    range +
    el('direction', h.direction) +
    `<indexCurve>${esc(h.mnemonics[0])}</indexCurve>\r\n` +
    curves +
    `<logData>\r\n<mnemonicList>${h.mnemonics.map(cell).join(',')}</mnemonicList>\r\n<unitList>${h.units.map((u, i) => cell(u || (i === 0 && !h.isTime ? 'unitless' : u))).join(',')}</unitList>\r\n`
  );
}

/** One `<data>` line per row. */
export function logXmlRows(rows: string[][]): string {
  return rows.map((r) => `<data>${r.map(cell).join(',')}</data>\r\n`).join('');
}

export interface WitsmlXmlOptions {
  well?: { uid?: string; name?: string };
  wellbore?: { uid?: string; name?: string };
}

/** A fetched log as one WITSML 1.4.1.1 document, rows sorted by index. */
export function toWitsmlXml(log: Log, opts: WitsmlXmlOptions = {}): string {
  const t = tabulate(log);
  const curves: Record<string, LogXmlCurve> = {};
  for (const c of log.curves ?? []) curves[c.mnemonic] = { description: c.curveDescription, typeLogData: c.typeLogData, classWitsml: c.classWitsml };
  const units = t.units.map((u, i) => u || log.curves?.find((c) => c.mnemonic === t.mnemonics[i])?.unit || '');
  return (
    logXmlHead({
      uidWell: log.uidWell ?? opts.well?.uid,
      uidWellbore: log.uidWellbore ?? opts.wellbore?.uid,
      uid: log.uid,
      nameWell: log.nameWell ?? opts.well?.name,
      nameWellbore: log.nameWellbore ?? opts.wellbore?.name,
      name: log.name,
      serviceCompany: log.serviceCompany,
      isTime: t.isTime,
      direction: log.direction,
      mnemonics: t.mnemonics,
      units,
      curves,
      start: t.rows[0]?.[0],
      end: t.rows[t.rows.length - 1]?.[0],
    }) +
    logXmlRows(t.rows) +
    LOG_XML_TAIL
  );
}
