#!/usr/bin/env node
// ETP 1.2 rig simulator: an in-memory ETP 1.2 store that behaves like a rig's EDR. It drills a well
// with a rig state machine (stands, connections, slips, pumps off and on, formation changes, lagged
// gas) and pushes one row a second over ChannelSubscribe. The same log can be mirrored into a WITSML
// SOAP store (--to-url), so the OpenWITSML screen sees the well in its tree, follows it live over ETP
// and the sync engine has something real-looking to replicate.
//
//   node tools/etp12-sim.mjs                                     rig model, ETP on ws://127.0.0.1:7412/
//   node tools/etp12-sim.mjs --to-url http://localhost:8085/WitsmlStore.svc --to-user u --to-pass p
//                                                                ...and write the same rows into a SOAP store
//   node tools/etp12-sim.mjs --from-url http://host/store.svc --well W --wellbore B --log L [--from-user u --from-pass p]
//                                                                replay a real log from a SOAP store instead
//   options: --port 7412 --host 127.0.0.1 --user u --pass p (Basic auth on the ETP socket)
//            --interval 1 (seconds per row) --rows 1800 (history available at start) --start-depth 2450
//            --well Noor-SIM-1 --wellbore Noor-SIM-1-WB1 --log TIME-SIM --channels N (first N curves)
//            --well-name, --wellbore-name, --log-name (names shown; default: the uids)
//            --curves file.json (an edited curve list: names, units, on/off, extra curves; see sim-curves.mjs)
//            --uris both|witsml14|witsml21  (how objects are addressed; default both)
//            --to-batch 5 (seconds between SOAP writes) --seed 1 --no-restamp --no-chunk
//            --status (print one `@status {json}` line a second, for a program that shows the rig)
//
// URIs. The log is exposed as a WITSML 1.4 hierarchy, which the daemon follows by uids:
//   eml:///witsml14.well(W)/witsml14.wellbore(B)/witsml14.log(L) with a witsml14.logCurveInfo per curve,
// and as WITSML 2.1 objects by uuid, which OSDU-style clients (pyetp) expect:
//   eml:///witsml21.Well(uuid), witsml21.Wellbore(uuid), witsml21.ChannelSet(uuid), witsml21.Channel(uuid).
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { cleanCurves, curvePlan, defaultCurves, RIG_CURVES } from './sim-curves.mjs';

// Literal paths, so a bundler can follow them (the Rig Simulator app ships this file as one bundle).
const etp = await import('../packages/etp/dist/index.js');
const { values: o } = parseArgs({
  options: {
    port: { type: 'string', default: '7412' },
    host: { type: 'string', default: '127.0.0.1' },
    user: { type: 'string' },
    pass: { type: 'string' },
    interval: { type: 'string', default: '1' },
    rows: { type: 'string', default: '1800' },
    'start-depth': { type: 'string', default: '2450' },
    seed: { type: 'string', default: '1' },
    'from-url': { type: 'string' },
    'from-user': { type: 'string' },
    'from-pass': { type: 'string' },
    'to-url': { type: 'string' },
    'to-user': { type: 'string' },
    'to-pass': { type: 'string' },
    'to-batch': { type: 'string', default: '5' },
    well: { type: 'string', default: 'Noor-SIM-1' },
    wellbore: { type: 'string', default: 'Noor-SIM-1-WB1' },
    log: { type: 'string', default: 'TIME-SIM' },
    channels: { type: 'string' },
    curves: { type: 'string' },
    'well-name': { type: 'string' },
    'wellbore-name': { type: 'string' },
    'log-name': { type: 'string' },
    uris: { type: 'string', default: 'both' },
    'no-restamp': { type: 'boolean', default: false },
    'no-chunk': { type: 'boolean', default: false },
    status: { type: 'boolean', default: false },
  },
});

const interval = Number(o.interval) || 1;
const historyRows = Number(o.rows) || 1800;
const wellName = o['well-name']?.trim() || o.well;
const wellboreName = o['wellbore-name']?.trim() || o.wellbore;
const logName = o['log-name']?.trim() || o.log;

// ------------------------------------------------------------------------------------------ rig model
// One second of a drilling rig. Depths in m, forces in kN, pressures in kPa, flow in L/min.
const STAND = 28.5; // m drilled per stand before a connection
const BLOCK = 220; // kN, travelling block and top drive
const STRING = 0.26; // kN per m of drill string in mud
const STROKE = 17.5; // L per pump stroke

function rng(seed) {
  let s = seed >>> 0 || 1;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function rigModel({ startDepth, seed }) {
  const rnd = rng(seed);
  const noise = (a) => (rnd() * 2 - 1) * a;
  // The formation: 12 m layers with their own drillability and gas, a few sandy streaks.
  const LAYER = 12;
  const layerOf = (depth) => {
    const n = Math.floor(depth / LAYER);
    const h = createHash('md5').update(`layer:${seed}:${n}`).digest();
    const sand = h[2] % 5 === 0;
    return { rop: sand ? 24 + (h[0] % 16) : 7 + (h[0] % 14), gas: sand ? 1.5 + (h[1] % 40) / 10 : 0.15 + (h[1] % 6) / 10, wob: sand ? 80 : 110 + (h[3] % 60) };
  };
  const formation = (depth) => {
    const a = layerOf(depth);
    const b = layerOf(depth + 2);
    const f = depth % LAYER > LAYER - 2 ? ((depth % LAYER) - (LAYER - 2)) / 2 : 0; // blend over the last 2 m of a layer
    return { rop: a.rop + (b.rop - a.rop) * f, gas: a.gas + (b.gas - a.gas) * f, wob: a.wob + (b.wob - a.wob) * f };
  };
  // Start 5 m before the first connection, so a viewer sees one within about ten minutes.
  const s = { t: 0, depth: startDepth, bit: startDepth, standStart: startDepth - (STAND - 5), phase: 'drill', phaseT: 0, flow: 2300, rpm: 140, wob: 120, mw: 1.22, tva: 118, temp: 46 + startDepth * 0.004, gasQueue: [], connGas: [] };
  const lagOf = (depth) => 120 + depth * 0.15; // seconds for a gas show to travel from the bit to the surface (sped up)

  function step() {
    s.t += 1;
    s.phaseT += 1;
    const f = formation(s.depth);
    let rop = 0;
    let bpos;
    let hkld;
    if (s.phase === 'drill') {
      s.rpm += (140 + noise(3) - s.rpm) * 0.2;
      s.wob += (f.wob + noise(6) - s.wob) * 0.1;
      s.flow += (2300 + noise(10) - s.flow) * 0.2;
      rop = Math.max(1, f.rop * (1 + 0.08 * Math.sin(s.t / 45)) * (s.wob / 120) ** 0.4 + noise(1.5));
      s.depth += rop / 3600;
      s.bit = s.depth;
      bpos = STAND + 0.6 - (s.depth - s.standStart);
      hkld = BLOCK + STRING * s.depth - s.wob + noise(4);
      s.gasQueue.push({ at: s.t + lagOf(s.depth), v: f.gas });
      if (s.depth - s.standStart >= STAND) {
        s.phase = 'off';
        s.phaseT = 0;
      }
    } else if (s.phase === 'off') {
      // 25 s: stop rotating, pick up off bottom, pumps down.
      s.rpm = Math.max(0, s.rpm - 12);
      s.wob = Math.max(0, s.wob - 15);
      s.bit = s.depth - Math.min(1.2, s.phaseT * 0.06);
      bpos = 0.6 + Math.min(1.2, s.phaseT * 0.06);
      if (s.phaseT > 12) s.flow = Math.max(0, s.flow - 230);
      hkld = BLOCK + STRING * s.depth + noise(4);
      if (s.phaseT >= 25) {
        s.phase = 'slips';
        s.phaseT = 0;
      }
    } else if (s.phase === 'slips') {
      // 150 s: string in slips, make up the next stand, block travels up.
      s.rpm = 0;
      s.wob = 0;
      s.flow = 0;
      bpos = 1.8 + (STAND - 0.3) * (s.phaseT / 150);
      hkld = BLOCK + noise(3);
      if (s.phaseT >= 150) {
        s.phase = 'down';
        s.phaseT = 0;
        s.connGas.push({ at: s.t + 35 + lagOf(s.depth), amp: 1.2 + rnd() * 2.5 });
      }
    } else {
      // 35 s: pumps back on, lower to bottom, start rotating.
      s.flow = Math.min(2300, s.flow + 115);
      bpos = STAND + 1.5 - 1.2 * Math.min(1, s.phaseT / 30);
      s.bit = s.depth - 1.2 * (1 - Math.min(1, s.phaseT / 30));
      hkld = BLOCK + STRING * s.depth + noise(4);
      if (s.phaseT > 20) s.rpm = Math.min(140, s.rpm + 14);
      if (s.phaseT >= 35) {
        s.phase = 'drill';
        s.phaseT = 0;
        s.standStart = s.depth;
        s.wob = 60;
      }
    }
    const pumping = s.flow > 50;
    const spm = pumping ? s.flow / STROKE / 2 : 0;
    const sppa = pumping ? 6000 + 3.8 * s.depth + 9000 * (s.flow / 2300) ** 1.8 + noise(80) : Math.max(0, 500 - s.phaseT * 20);
    const tqa = s.rpm > 5 ? 4 + s.wob * 0.09 + s.depth * 0.0025 + noise(0.8) : 0;
    s.mw = 1.22 + 0.005 * Math.sin(s.t / 3600);
    // Gas: what left the bit `lag` seconds ago, plus connection gas decaying over a minute.
    let base = 0.2;
    while (s.gasQueue.length > 1 && s.gasQueue[1].at <= s.t) s.gasQueue.shift();
    if (s.gasQueue[0] && s.gasQueue[0].at <= s.t) base = s.gasQueue[0].v;
    s.connGas = s.connGas.filter((g) => s.t - g.at < 240);
    const conn = s.connGas.reduce((sum, g) => (g.at <= s.t ? sum + g.amp * Math.exp(-(s.t - g.at) / 40) : sum), 0);
    const gasa = pumping ? base + conn + noise(0.05) : Math.max(0, base * 0.3);
    const ecd = pumping ? s.mw + 0.035 * (s.flow / 2300) + s.depth * 0.000004 : s.mw;
    s.tva -= 0.03 * (rop / 3600) + (pumping ? 0 : 0.0003);
    if (s.tva < 100) s.tva += 15; // a dilution added at surface
    s.temp += ((pumping ? 46 + s.depth * 0.004 : 38) - s.temp) * 0.002;
    const v = {
      DMEA: s.depth,
      DBTM: s.bit,
      BPOS: Math.max(0, bpos),
      HKLD: hkld,
      WOB: Math.max(0, s.wob + (s.phase === 'drill' ? noise(3) : 0)),
      RPM: Math.max(0, s.rpm),
      TQA: Math.max(0, tqa),
      ROP: rop,
      SPPA: Math.max(0, sppa),
      TFLO: Math.max(0, s.flow),
      MFOA: pumping ? s.flow * 0.985 + noise(15) : 0,
      SPM1: spm,
      SPM2: spm,
      MWIN: s.mw,
      MWOUT: s.mw - 0.008 - gasa * 0.01,
      ECD: ecd,
      TVA: s.tva,
      GASA: Math.max(0, gasa),
      MTOA: s.temp,
    };
    return v;
  }
  return { step, state: s };
}

// -------------------------------------------------------------------------------------------- source
// A source yields rows [isoTime, ...values]; history first, then one row per tick.
let source;
let describe = '';
if (o['from-url']) {
  const core = await import('../packages/core/dist/index.js');
  const { nodeTransport } = await import('../packages/core/dist/transport-node.js');
  const client = new core.WitsmlClient({ url: o['from-url'], username: o['from-user'], password: o['from-pass'], transport: nodeTransport });
  const ids = { uidWell: o.well, uidWellbore: o.wellbore, uid: o.log };
  const [limits] = await client.getLogLimits({ ...ids, includeCurveInfo: false });
  if (!limits) throw new Error(`log ${o.log} not found in ${o['from-url']}`);
  const indexType = limits.indexType ?? 'measured depth';
  const wanted = historyRows * 2;
  const cap = (await client.getCap().catch(() => undefined))?.capabilities.maxRequestLatestValues;
  const latest = cap && cap < wanted ? cap : wanted;
  const result = await client.getLogData({ ...ids, indexType, requestLatestValues: latest });
  const blocks = result.log?.data ?? [];
  const rows = blocks.flatMap((b) => b.rows);
  const mnemonics = blocks[0]?.mnemonics ?? [];
  const units = blocks[0]?.units ?? [];
  const isTime = indexType === 'date time';
  const restamp = isTime && !o['no-restamp'];
  const split = Math.floor(rows.length / 2);
  const toIndex = (x) => (isTime ? Date.parse(x) : Number(x));
  const offset = restamp ? Date.now() - split * interval * 1000 - toIndex(rows[0][0]) : 0;
  const num = (x) => (x === '' || x === undefined ? null : Number.isFinite(Number(x)) ? Number(x) : x);
  let next = split;
  source = {
    name: o['log-name']?.trim() || limits.name || o.log,
    indexType,
    indexMnemonic: mnemonics[0] ?? (isTime ? 'TIME' : 'DEPTH'),
    indexUom: units[0] ?? (isTime ? 's' : 'm'),
    curves: mnemonics.slice(1).map((m, i) => ({ mnemonic: m, unit: units[i + 1] ?? '' })),
    history: () => rows.slice(0, split).map((r) => [restamp ? new Date(toIndex(r[0]) + offset).toISOString() : r[0], ...r.slice(1).map(num)]),
    next: () => {
      if (next >= rows.length) {
        if (!isTime) return undefined;
        next = split;
      }
      const r = rows[next++];
      return [restamp ? new Date().toISOString() : r[0], ...r.slice(1).map(num)];
    },
  };
  describe = `replaying ${rows.length} rows x ${mnemonics.length - 1} curves of ${source.name} from ${o['from-url']}${restamp ? ', re-stamped to now' : ''}`;
} else {
  const n = o.channels ? Math.max(1, Math.min(RIG_CURVES.length, Number(o.channels))) : RIG_CURVES.length;
  const curves = curvePlan(cleanCurves(o.curves ? JSON.parse(readFileSync(o.curves, 'utf8')) : defaultCurves(n)));
  const model = rigModel({ startDepth: Number(o['start-depth']) || 2450, seed: Number(o.seed) || 1 });
  const round = (x) => Math.round(x * 1000) / 1000;
  let made = 0;
  const row = (at) => {
    const v = model.step();
    made++;
    return [new Date(at).toISOString(), ...curves.map((c) => round(c.value(v, made)))];
  };
  source = {
    name: logName,
    indexType: 'date time',
    indexMnemonic: 'TIME',
    indexUom: 's',
    curves: curves.map(({ mnemonic, unit, description }) => ({ mnemonic, unit, description })),
    history: () => {
      const start = Date.now() - historyRows * interval * 1000;
      return Array.from({ length: historyRows }, (_, i) => row(start + i * interval * 1000));
    },
    next: () => row(Date.now()),
    state: () => `${model.state.phase === 'drill' ? 'drilling' : model.state.phase === 'slips' ? 'in slips (connection)' : model.state.phase === 'off' ? 'off bottom' : 'back to bottom'} at ${model.state.depth.toFixed(1)} m`,
  };
  describe = `rig model: ${curves.length} curves, drilling from ${Number(o['start-depth']) || 2450} m (seed ${o.seed})`;
}

// --------------------------------------------------------------------------------------------- store
const isTime = source.indexType === 'date time';
const toIndex = (x) => (isTime ? Date.parse(x) * 1000 : Number(x));
const store = new etp.Etp12Store({
  applicationName: 'OpenWITSML ETP 1.2 rig simulator',
  credentials: o.user ? { username: o.user, password: o.pass ?? '' } : undefined,
  maxChunkBytes: o['no-chunk'] ? 1 << 30 : 256 * 1024,
});
const uuidFor = (name) => {
  const h = createHash('sha1').update(`openwitsml-sim:${name}`).digest();
  h[6] = (h[6] & 0x0f) | 0x50;
  h[8] = (h[8] & 0x3f) | 0x80;
  const x = h.toString('hex');
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20, 32)}`;
};
const xmlEscape = (t) => String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');
const channelSets = []; // [{ logUri, ids: number[] }]
const indexKind = isTime ? 'DateTime' : 'MeasuredDepth';
const indexUom = isTime ? 'us' : source.indexUom || 'm';

if (o.uris === 'both' || o.uris === 'witsml14') {
  const wellUri = `eml:///witsml14.well(${o.well})`;
  const wellboreUri = `${wellUri}/witsml14.wellbore(${o.wellbore})`;
  const logUri = `${wellboreUri}/witsml14.log(${o.log})`;
  store.addObject({ uri: wellUri, name: wellName, active: true, data: `<wells xmlns="http://www.witsml.org/schemas/1series" version="1.4.1.1"><well uid="${xmlEscape(o.well)}"><name>${xmlEscape(wellName)}</name></well></wells>` });
  store.addObject({ uri: wellboreUri, name: wellboreName, parent: wellUri, active: true, data: `<wellbores xmlns="http://www.witsml.org/schemas/1series" version="1.4.1.1"><wellbore uidWell="${xmlEscape(o.well)}" uid="${xmlEscape(o.wellbore)}"><name>${xmlEscape(wellboreName)}</name></wellbore></wellbores>` });
  store.addObject({ uri: logUri, name: source.name, parent: wellboreUri, active: true, data: `<logs xmlns="http://www.witsml.org/schemas/1series" version="1.4.1.1"><log uidWell="${xmlEscape(o.well)}" uidWellbore="${xmlEscape(o.wellbore)}" uid="${xmlEscape(o.log)}"><name>${xmlEscape(source.name)}</name><indexType>${source.indexType}</indexType><indexCurve>${source.indexMnemonic}</indexCurve></log></logs>` });
  const ids = source.curves.map((c) => store.addChannel({ id: 0, uri: `${logUri}/witsml14.logCurveInfo(${c.mnemonic})`, name: c.mnemonic, uom: c.unit, indexKind, indexUom, parent: logUri, data: [] }));
  channelSets.push({ logUri, ids });
}
if (o.uris === 'both' || o.uris === 'witsml21') {
  const W = uuidFor(`well:${o.well}`);
  const WB = uuidFor(`wellbore:${o.well}/${o.wellbore}`);
  const CS = uuidFor(`log:${o.well}/${o.wellbore}/${o.log}`);
  const wellUri = `eml:///witsml21.Well(${W})`;
  const wellboreUri = `eml:///witsml21.Wellbore(${WB})`;
  const csUri = `eml:///witsml21.ChannelSet(${CS})`;
  const ns = 'xmlns="http://www.energistics.org/energyml/data/witsmlv2" xmlns:eml="http://www.energistics.org/energyml/data/commonv2"';
  const citation = (title) => `<eml:Citation><eml:Title>${xmlEscape(title)}</eml:Title><eml:Originator>OpenWITSML rig simulator</eml:Originator><eml:Creation>${new Date().toISOString()}</eml:Creation><eml:Format>OpenWITSML</eml:Format></eml:Citation>`;
  store.addObject({ uri: wellUri, name: wellName, active: true, data: `<Well ${ns} uuid="${W}" schemaVersion="2.1">${citation(wellName)}</Well>` });
  store.addObject({ uri: wellboreUri, name: wellboreName, parent: wellUri, active: true, data: `<Wellbore ${ns} uuid="${WB}" schemaVersion="2.1">${citation(wellboreName)}<Well><eml:Uuid>${W}</eml:Uuid><eml:Title>${xmlEscape(wellName)}</eml:Title><eml:QualifiedType>witsml21.Well</eml:QualifiedType></Well></Wellbore>` });
  store.addObject({ uri: csUri, name: source.name, parent: wellboreUri, active: true, data: `<ChannelSet ${ns} uuid="${CS}" schemaVersion="2.1">${citation(source.name)}<Index><IndexKind>${isTime ? 'date time' : 'measured depth'}</IndexKind><Mnemonic>${source.indexMnemonic}</Mnemonic><Uom>${isTime ? 's' : indexUom}</Uom></Index></ChannelSet>` });
  const ids = source.curves.map((c) => {
    const id = uuidFor(`channel:${o.well}/${o.wellbore}/${o.log}/${c.mnemonic}`);
    const uri = `eml:///witsml21.Channel(${id})`;
    store.addObject({ uri, name: c.mnemonic, parent: csUri, active: true, data: `<Channel ${ns} uuid="${id}" schemaVersion="2.1">${citation(c.description ?? c.mnemonic)}<Mnemonic>${xmlEscape(c.mnemonic)}</Mnemonic><DataKind>double</DataKind><Uom>${xmlEscape(c.unit)}</Uom></Channel>` });
    return store.addChannel({ id: 0, uri, name: c.mnemonic, uom: c.unit, indexKind, indexUom, parent: csUri, data: [] });
  });
  channelSets.push({ logUri: csUri, ids });
}

const itemsOf = (row) => {
  const index = toIndex(row[0]);
  const items = [];
  for (const { ids } of channelSets) for (let c = 0; c < ids.length; c++) if (row[c + 1] !== null && row[c + 1] !== undefined && row[c + 1] !== '') items.push({ channelId: ids[c], index, value: row[c + 1] });
  return items;
};
const history = source.history();
for (const row of history) for (const it of itemsOf(row)) store.channels.get(it.channelId).data.push({ index: it.index, value: it.value });

// ---------------------------------------------------------------------------------------- SOAP mirror
let mirror;
if (o['to-url']) {
  const core = await import('../packages/core/dist/index.js');
  const { nodeTransport } = await import('../packages/core/dist/transport-node.js');
  const se = await import('../packages/sync-engine/dist/index.js');
  const client = new core.WitsmlClient({ url: o['to-url'], username: o['to-user'], password: o['to-pass'], transport: nodeTransport });
  const info = await client.connect();
  const v = info.version;
  const cap = info.capabilities.functions.find((f) => f.name === 'WMLS_UpdateInStore')?.dataObjects.find((d) => d.name === 'log');
  const mnemonics = [source.indexMnemonic, ...source.curves.map((c) => c.mnemonic)];
  const units = [isTime ? 'unitless' : source.indexUom || 'm', ...source.curves.map((c) => c.unit)];
  let batchRows = 2000;
  if (cap?.maxDataNodes) batchRows = Math.min(batchRows, cap.maxDataNodes);
  if (cap?.maxDataPoints) batchRows = Math.min(batchRows, Math.floor(cap.maxDataPoints / mnemonics.length));
  const ids = { uidWell: o.well, uidWellbore: o.wellbore, uid: o.log, nameWell: wellName, nameWellbore: wellboreName, name: source.name };
  const add = async (type, xml) => {
    const r = await client.addToStore(type, xml, undefined, { throwOnError: false });
    if (r.result < 1) throw new Error(`AddToStore ${type}: ${r.result} ${r.suppMsgOut ?? ''}`);
  };
  if (!(await client.listObjects('well', { uidWell: o.well })).length) await add('well', core.newObjectTemplate(v, 'well', { uid: o.well, name: wellName }));
  if (!(await client.listObjects('wellbore', { uidWell: o.well, uidWellbore: o.wellbore })).length) await add('wellbore', core.newObjectTemplate(v, 'wellbore', { uidWell: o.well, nameWell: wellName, uid: o.wellbore, name: wellboreName }));
  let [lim] = await client.getLogLimits({ uidWell: o.well, uidWellbore: o.wellbore, uid: o.log, includeCurveInfo: false });
  if (lim) {
    // The log is already in the store, from an earlier run: its curves were fixed then.
    const [have] = await client.getLogLimits({ uidWell: o.well, uidWellbore: o.wellbore, uid: o.log, includeCurveInfo: true }).catch(() => []);
    const names = new Set((have?.curves ?? []).map((c) => c.mnemonic));
    const missing = names.size ? mnemonics.filter((m) => !names.has(m)) : [];
    if (missing.length) throw new Error(`curves changed: the log ${o.log} in the store has no curve ${missing.slice(0, 5).join(', ')}${missing.length > 5 ? ` and ${missing.length - 5} more` : ''}`);
  }
  if (!lim) {
    const log = { uid: o.log, uidWell: o.well, uidWellbore: o.wellbore, name: source.name, indexType: source.indexType, indexCurve: source.indexMnemonic, curves: mnemonics.map((m, i) => ({ mnemonic: m, unit: units[i], typeLogData: i ? 'double' : isTime ? 'date time' : 'double' })), data: [] };
    await add('log', se.targetLogHeaderXml(v, log, se.planChannels(log, { sourceUid: o.log }), ids));
  }
  const end = lim?.endDateTimeIndex ? Date.parse(lim.endDateTimeIndex) : lim?.endIndex !== undefined ? Number(lim.endIndex) : -Infinity;
  const cell = (x) => (x === null || x === undefined ? '' : String(x));
  let written = 0;
  const write = async (rows) => {
    for (let i = 0; i < rows.length; i += batchRows) {
      const part = rows.slice(i, i + batchRows).map((r) => r.map(cell));
      const r = await client.updateInStore('log', se.logDataXml(v, ids, [{ mnemonics, units, rows: part }], source.indexType), undefined, { throwOnError: false });
      if (r.result < 1) throw new Error(`UpdateInStore: ${r.result} ${r.suppMsgOut ?? ''}`);
      written += part.length;
    }
  };
  const fresh = history.filter((r) => (isTime ? Date.parse(r[0]) : Number(r[0])) > end);
  if (fresh.length) await write(fresh);
  console.log(`mirror: ${o['to-url']} speaks ${v}; ${o.well} / ${o.wellbore} / ${o.log} ${lim ? 'exists' : 'created'}; ${fresh.length} history rows written (${batchRows} rows per write)`);
  let pending = [];
  let chain = Promise.resolve();
  mirror = {
    push: (row) => pending.push(row),
    flush: () => {
      if (!pending.length) return;
      const rows = pending;
      pending = [];
      chain = chain.then(() => write(rows)).catch((e) => console.log(`${new Date().toISOString()} mirror write failed, ${rows.length} rows dropped: ${e.message}`));
    },
    get written() {
      return written;
    },
  };
  setInterval(mirror.flush, (Number(o['to-batch']) || 5) * 1000).unref();
}

// ----------------------------------------------------------------------------------------------- run
const port = await store.listen(Number(o.port), o.host);
const url = `ws://${o.host}:${port}/`;
console.log(`\nETP 1.2 rig simulator on ${url}  (${describe})`);
console.log(`  well-known: http://${o.host}:${port}/.well-known/etp-server-capabilities?GetVersions=true`);
for (const { logUri, ids } of channelSets) console.log(`  ${logUri}  (${ids.length} channels)`);
console.log(`  ${history.length} rows of history (${(history.length * interval) / 60} min), then one row every ${interval} s${mirror ? `, mirrored to ${o['to-url']} every ${o['to-batch']} s` : ''}`);
console.log(`  probe:   node tools/etp12-probe.mjs --url ${url}${o.user ? ` --user ${o.user} --pass ...` : ''} --log "${channelSets[0].logUri}" --seconds 20`);
if (o.uris === 'witsml21') console.log(`  pyetp:   python tools/interop/pyetp_probe.py ${url} "${channelSets[0].logUri}"`);
else console.log(`  pyetp:   needs --uris witsml21 (pyetp rejects WITSML 1.4 URIs when it discovers from the root)`);
console.log(`  screen:  connection with ETP URL ${url}${mirror ? ` and WITSML URL ${o['to-url']}` : ' (and a WITSML store holding the same well)'}, then Inspector -> ${o.well} / ${o.wellbore} / ${source.name} -> Follow live\n`);

let ticks = 0;
let lastRow;
const timer = setInterval(() => {
  const row = source.next();
  if (!row) return;
  lastRow = row;
  store.append(itemsOf(row));
  mirror?.push(row);
  ticks++;
}, interval * 1000);
setInterval(() => {
  const st = source.state ? `${source.state()}; ` : '';
  console.log(`${new Date().toISOString()} ${st}sessions ${store.sessionCount}, rows ${ticks}, items pushed ${store.stats.pushed}, in/out ${store.stats.messagesIn}/${store.stats.messagesOut} msgs${mirror ? `, ${mirror.written} rows in SOAP store` : ''}`);
}, 30_000).unref();
if (o.status) {
  const names = [source.indexMnemonic, ...source.curves.map((c) => c.mnemonic)];
  const units = ['', ...source.curves.map((c) => c.unit)];
  setInterval(() => {
    const values = lastRow ? Object.fromEntries(names.map((n, i) => [n, lastRow[i]])) : {};
    console.log(`@status ${JSON.stringify({ url, state: source.state ? source.state() : 'replaying', sessions: store.sessionCount, rows: ticks, pushed: store.stats.pushed, mirrored: mirror ? mirror.written : null, names, units, values })}`);
  }, 1000).unref();
}
const stop = async () => {
  clearInterval(timer);
  mirror?.flush();
  await store.close();
  console.log(`stopped after ${ticks} rows`);
  process.exit(0);
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
// Started by a program that holds our stdin (the Rig Simulator window): leave when it lets go.
if (process.env.OPENWITSML_EXIT_WITH_STDIN === '1') {
  process.stdin.resume();
  process.stdin.on('end', stop);
}
