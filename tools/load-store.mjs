#!/usr/bin/env node
// Fills a WITSML store with a long 1-second time log, to measure write throughput and give the sync
// engine and viewer something realistic to chew on.
//
//   node tools/load-store.mjs --url http://localhost:8085/WitsmlStore.svc --well LOAD-1 --rows 86400 [--curves 12] [--batch 5000]
//
// Creates the well, wellbore (<well>-WB1) and log (TIME-LOAD) when missing; continues after the
// log's current end when re-run. Prints rows/s per batch and overall.
import { parseArgs } from 'node:util';
import { performance } from 'node:perf_hooks';

const R = new URL('../packages/', import.meta.url);
const { WitsmlClient, newObjectTemplate } = await import(new URL('core/dist/index.js', R));
const { nodeTransport } = await import(new URL('core/dist/transport-node.js', R));
const { planChannels, targetLogHeaderXml, logDataXml } = await import(new URL('sync-engine/dist/index.js', R));

const { values: o } = parseArgs({
  options: {
    url: { type: 'string' },
    user: { type: 'string' },
    pass: { type: 'string' },
    well: { type: 'string', default: 'LOAD-1' },
    rows: { type: 'string', default: '86400' },
    curves: { type: 'string', default: '12' },
    batch: { type: 'string', default: '5000' },
    start: { type: 'string', default: '2026-10-01T00:00:00Z' },
  },
});
if (!o.url) {
  console.error('--url is required');
  process.exit(2);
}
const ROWS = Number(o.rows);
const CURVES = Number(o.curves);
const wb = `${o.well}-WB1`;
const uid = 'TIME-LOAD';
const client = new WitsmlClient({ url: o.url, username: o.user, password: o.pass, transport: nodeTransport });
const info = await client.connect();
const v = info.version;
const cap = info.capabilities.functions.find((f) => f.name === 'WMLS_UpdateInStore')?.dataObjects.find((d) => d.name === 'log');
let batch = Number(o.batch);
if (cap?.maxDataNodes) batch = Math.min(batch, cap.maxDataNodes);
if (cap?.maxDataPoints) batch = Math.min(batch, Math.floor(cap.maxDataPoints / CURVES));
console.log(`${o.url} speaks ${v}; batch ${batch} rows (GetCap maxDataNodes=${cap?.maxDataNodes ?? '-'}, maxDataPoints=${cap?.maxDataPoints ?? '-'})`);

const mnems = ['TIME', 'DEPT', 'ROP', 'WOB', 'HKLD', 'RPM', 'TQ', 'SPP', 'FLOWIN', 'MWIN', 'GAS', 'BPOS', 'SPM1', 'SPM2', 'TVA'].slice(0, CURVES);
const units = ['unitless', 'm', 'm/h', 'kN', 'kN', 'rpm', 'kN.m', 'kPa', 'L/min', 'g/cm3', '%', 'm', '1/min', '1/min', 'm3'].slice(0, CURVES);
const ids = { uidWell: o.well, uidWellbore: wb, uid, nameWell: o.well, nameWellbore: wb, name: `Load test ${ROWS} x 1 s` };

const add = async (type, xml) => {
  const r = await client.addToStore(type, xml, undefined, { throwOnError: false });
  if (r.result < 1) throw new Error(`AddToStore ${type}: ${r.result} ${r.suppMsgOut ?? ''}`);
};
if (!(await client.listObjects('well', { uidWell: o.well })).length) await add('well', newObjectTemplate(v, 'well', { uid: o.well, name: o.well }));
if (!(await client.listObjects('wellbore', { uidWell: o.well, uidWellbore: wb })).length) await add('wellbore', newObjectTemplate(v, 'wellbore', { uidWell: o.well, nameWell: o.well, uid: wb, name: wb }));
let [lim] = await client.getLogLimits({ uidWell: o.well, uidWellbore: wb, uid, includeCurveInfo: false });
if (!lim) {
  const log = { uid, uidWell: o.well, uidWellbore: wb, name: ids.name, indexType: 'date time', indexCurve: 'TIME', curves: mnems.map((m, i) => ({ mnemonic: m, unit: units[i], typeLogData: i ? 'double' : 'date time' })), data: [] };
  await add('log', targetLogHeaderXml(v, log, planChannels(log, { sourceUid: uid }), ids));
  [lim] = await client.getLogLimits({ uidWell: o.well, uidWellbore: wb, uid, includeCurveInfo: false });
}
const t0 = lim?.endDateTimeIndex ? Date.parse(lim.endDateTimeIndex) + 1000 : Date.parse(o.start);
console.log(`writing ${ROWS} rows from ${new Date(t0).toISOString()}`);

const value = (i, c) => {
  if (c === 1) return (1250 + i * 0.005).toFixed(3); // depth
  return (100 * c + 10 * Math.sin(i / (30 + c))).toFixed(3);
};
const started = performance.now();
let written = 0;
for (let i = 0; i < ROWS; i += batch) {
  const n = Math.min(batch, ROWS - i);
  const rows = Array.from({ length: n }, (_, k) => [new Date(t0 + (i + k) * 1000).toISOString(), ...mnems.slice(1).map((_, c) => value(i + k, c + 1))]);
  const b0 = performance.now();
  const r = await client.updateInStore('log', logDataXml(v, ids, [{ mnemonics: mnems, units, rows }], 'date time'), undefined, { throwOnError: false });
  if (r.result < 1) throw new Error(`UpdateInStore at row ${i}: ${r.result} ${r.suppMsgOut ?? ''}`);
  written += n;
  const ms = performance.now() - b0;
  if ((i / batch) % 5 === 0 || i + n >= ROWS) console.log(`  ${written}/${ROWS} rows · batch ${Math.round(ms)} ms (${Math.round((n / ms) * 1000)} rows/s)`);
}
const total = (performance.now() - started) / 1000;
console.log(`done: ${written} rows x ${CURVES} curves in ${total.toFixed(1)} s = ${Math.round(written / total)} rows/s (${Math.round((written * CURVES) / total)} points/s)`);
