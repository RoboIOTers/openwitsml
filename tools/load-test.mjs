#!/usr/bin/env node
// Load test of the code paths a long, dense log goes through. Pure benchmarks, no store needed:
//   node tools/load-test.mjs [--rows 86400] [--curves 12]
// Prints rows/s per stage and the peak heap, so a regression or a stage that will not scale shows up.
import { parseArgs } from 'node:util';
import { performance } from 'node:perf_hooks';

const R = new URL('../packages/', import.meta.url);
const { parseLogs } = await import(new URL('core/dist/index.js', R));
const { parseEnvelope } = await import(new URL('core/dist/soap.js', R));
const { planChannels, mapBlock, logDataXml } = await import(new URL('sync-engine/dist/index.js', R));
const { seriesFromBlocks, mergeSeries, appendBlocks } = await import(new URL('log-viewer/dist/index.js', R));
const { Wits0Decoder, encodeWits0 } = await import(new URL('wits/dist/index.js', R));
const { toLas, toCsv } = await import(new URL('export/dist/index.js', R));

const { values: o } = parseArgs({ options: { rows: { type: 'string', default: '86400' }, curves: { type: 'string', default: '12' } } });
const ROWS = Number(o.rows);
const CURVES = Number(o.curves);
const t0 = Date.parse('2026-10-01T00:00:00Z');
const mnems = ['TIME', ...Array.from({ length: CURVES - 1 }, (_, i) => `C${i + 1}`)];
const units = ['unitless', ...Array.from({ length: CURVES - 1 }, (_, i) => (i % 3 === 0 ? 'm' : i % 3 === 1 ? 'kPa' : 'm/h'))];

let peak = 0;
const sample = () => (peak = Math.max(peak, process.memoryUsage().heapUsed));
const results = [];
function stage(name, n, fn) {
  global.gc?.();
  const start = performance.now();
  const out = fn();
  const ms = performance.now() - start;
  sample();
  results.push({ stage: name, rows: n, ms: Math.round(ms), 'rows/s': Math.round((n / ms) * 1000) });
  return out;
}

const rows = stage('generate rows', ROWS, () =>
  Array.from({ length: ROWS }, (_, i) => [new Date(t0 + i * 1000).toISOString(), ...Array.from({ length: CURVES - 1 }, (_, c) => (1000 + c * 10 + Math.sin(i / (c + 7))).toFixed(3))]),
);

// A store's GetFromStore reply for the whole range (what a backfill or a viewer fetch receives).
const xml = stage('build 1.4.1.1 reply XML', ROWS, () => {
  const curves = mnems.map((m, i) => `<logCurveInfo uid="${m}"><mnemonic>${m}</mnemonic><unit>${units[i]}</unit><typeLogData>${i ? 'double' : 'date time'}</typeLogData></logCurveInfo>`).join('');
  const data = rows.map((r) => `<data>${r.join(',')}</data>`).join('');
  return `<logs xmlns="http://www.witsml.org/schemas/1series" version="1.4.1.1"><log uidWell="W" uidWellbore="B" uid="L"><nameWell>W</nameWell><nameWellbore>B</nameWellbore><name>load</name><indexType>date time</indexType><indexCurve>TIME</indexCurve>${curves}<logData><mnemonicList>${mnems.join(',')}</mnemonicList><unitList>${units.join(',')}</unitList>${data}</logData></log></logs>`;
});
console.error(`reply XML: ${(xml.length / 1e6).toFixed(1)} MB for ${ROWS} rows x ${CURVES} curves`);

// The SOAP reply that carries it: XMLout is one escaped string, and PDS ends every line with &#xD;.
const soapBody = stage('build SOAP reply (escaped XMLout)', ROWS, () => {
  const escaped = xml.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/<\/data>/g, '</data>&#xD;\n');
  return `<?xml version="1.0" encoding="utf-8"?><soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/"><soap:Body><WMLS_GetFromStoreResponse xmlns="http://www.witsml.org/message/120"><Result>1</Result><XMLout>${escaped}</XMLout><SuppMsgOut></SuppMsgOut></WMLS_GetFromStoreResponse></soap:Body></soap:Envelope>`;
});
stage('parse SOAP envelope (core parseEnvelope)', ROWS, () => parseEnvelope('WMLS_GetFromStore', soapBody).xmlOut.length);

const [log] = stage('parse reply (core parseLogs)', ROWS, () => parseLogs(xml));
const plan = planChannels(log, { sourceUid: 'L', channels: [{ source: 'C1', targetUnit: 'ft' }, { source: 'C2', targetUnit: 'psi' }, { source: 'C3' }], selectAllCurves: true });
const mapped = stage('map + convert (sync mapBlock)', ROWS, () => log.data.map((b) => mapBlock(b, plan, log.nullValue)));
const BATCH = 5000;
stage(`build UpdateInStore docs (${BATCH}-row batches)`, ROWS, () => {
  let bytes = 0;
  for (let i = 0; i < ROWS; i += BATCH) bytes += logDataXml('1.4.1.1', { uidWell: 'T', uidWellbore: 'TB', uid: 'L', nameWell: 'T', nameWellbore: 'TB', name: 'L' }, [{ ...mapped[0], rows: mapped[0].rows.slice(i, i + BATCH) }], 'date time').length;
  return bytes;
});
const series = stage('viewer series (seriesFromBlocks)', ROWS, () => seriesFromBlocks(log.data, { indexKind: 'time' }));
stage('viewer follow: 300 polls of 1 row (mergeSeries)', 300, () => {
  let s = series;
  for (let i = 0; i < 300; i++) s = mergeSeries(s, seriesFromBlocks([{ mnemonics: mnems, units, rows: [[new Date(t0 + (ROWS + i) * 1000).toISOString(), ...rows[0].slice(1)]] }], { indexKind: 'time' }));
  return s.length;
});
stage('table follow: 300 polls (appendBlocks)', 300, () => {
  let b = log.data;
  for (let i = 0; i < 300; i++) b = appendBlocks(b, [{ mnemonics: mnems, units, rows: [[new Date(t0 + (ROWS + i) * 1000).toISOString(), ...rows[0].slice(1)]] }], 'time', 'TIME');
  return b.length;
});
stage('export LAS', ROWS, () => toLas(log).length);
stage('export CSV', ROWS, () => toCsv(log).length);
const wits = stage('encode WITS0 records', ROWS, () => rows.map((r) => encodeWits0(r.slice(1, 8).map((v, i) => [`01${String(8 + i).padStart(2, '0')}`, v]))).join(''));
stage('decode WITS0 stream (64 KB reads)', ROWS, () => {
  let n = 0;
  const d = new Wits0Decoder(() => n++);
  for (let i = 0; i < wits.length; i += 65536) d.feed(wits.slice(i, i + 65536));
  return n;
});

console.table(results);
console.log(`peak heap ${(peak / 1e6).toFixed(0)} MB`);
