#!/usr/bin/env node
/**
 * Outage drill: proves "no data missed in town" when the rig→town link drops mid-stream.
 *
 *   1. Replicate the rig time log into a town copy THROUGH the link proxy; wait until in sync.
 *   2. Cut the link. Keep writing rows on the rig (the EDR never stops). The job must fail
 *      loudly and keep retrying; the town copy must stay frozen (no half writes).
 *   3. Restore the link. The job must catch up on its own: town rows == rig rows, no duplicates,
 *      lag 0, no manual intervention.
 *
 * Usage:  node tools/outage-drill.mjs [rigStoreUrl]        (defaults to the local PDS store)
 * Run from the repo root after `pnpm build`.
 */
import { idOnlyQuery, WitsmlClient } from '../packages/core/dist/index.js';
import { nodeTransport, closeNodeTransport } from '../packages/core/dist/transport-node.js';
import { MemoryCheckpointStore, SyncJobRunner } from '../packages/sync-engine/dist/index.js';
import { createLinkProxy } from './link-proxy.mjs';

const RIG = process.argv[2] ?? 'http://localhost:8085/WitsmlStore.svc';
const PROXY_PORT = 8086;
const TOWN = `http://127.0.0.1:${PROXY_PORT}/WitsmlStore.svc`;
const SRC = { uidWell: 'Noor-01', uidWellbore: 'Noor-01-WB1', uid: 'TIME-1' };
const TOWN_WELL = 'Noor-01-LINK';
const V = '1.4.1.1';

const t0 = Date.now();
const stamp = () => `${String(((Date.now() - t0) / 1000).toFixed(1)).padStart(6)}s`;
const log = (msg) => console.log(`${stamp()}  ${msg}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(label, fn, timeoutMs) {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    if (await fn()) return true;
    await sleep(500);
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok, detail });
  log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
};

const proxy = createLinkProxy({ listenPort: PROXY_PORT, targetPort: Number(new URL(RIG).port || 80) });
await proxy.listen();
log(`link proxy up on :${PROXY_PORT} → ${RIG}`);

const rig = new WitsmlClient({ url: RIG, transport: nodeTransport });
const town = new WitsmlClient({ url: TOWN, transport: nodeTransport, timeoutMs: 8000 });
await rig.connect();

// --- helpers ---------------------------------------------------------------------------------
async function rows(client, ids) {
  const r = await client.getLogData({ ...ids, indexType: 'date time' });
  return (r.log?.data ?? []).flatMap((b) => b.rows.map((row) => row[b.mnemonics.indexOf('TIME')]));
}
async function appendRigRows(n) {
  const [lim] = await rig.getLogLimits({ ...SRC, includeCurveInfo: false });
  const last = Date.parse(lim.endDateTimeIndex);
  const data = Array.from({ length: n }, (_, i) => {
    const t = new Date(last + (i + 1) * 1000).toISOString();
    return `<data>${t},${(1250.1 + i * 0.01).toFixed(2)},${(12 + Math.random()).toFixed(1)},${(18 + Math.random()).toFixed(1)},120,${17800 + i * 10}</data>`;
  }).join('');
  const xml = `<logs xmlns="http://www.witsml.org/schemas/1series" version="${V}"><log uidWell="${SRC.uidWell}" uidWellbore="${SRC.uidWellbore}" uid="${SRC.uid}"><logData><mnemonicList>TIME,DEPT,ROP,WOB,RPM,SPP</mnemonicList><unitList>unitless,m,m/h,klbf,rpm,kPa</unitList>${data}</logData></log></logs>`;
  const r = await rig.updateInStore('log', xml);
  if (r.result !== 1) throw new Error(`rig append failed: ${r.result} ${r.suppMsgOut}`);
}
async function purgeTownWell() {
  const direct = new WitsmlClient({ url: RIG, transport: nodeTransport }); // bypass the proxy for housekeeping
  await direct.connect();
  if ((await direct.listObjects('well', { uidWell: TOWN_WELL })).length === 0) return;
  for (const wb of await direct.listObjects('wellbore', { uidWell: TOWN_WELL })) {
    for (const lg of await direct.listObjects('log', { uidWell: TOWN_WELL, uidWellbore: wb.uid })) {
      await direct.deleteFromStore('log', idOnlyQuery(V, 'log', { uidWell: TOWN_WELL, uidWellbore: wb.uid, uid: lg.uid }), undefined, { throwOnError: false });
    }
    await direct.deleteFromStore('wellbore', idOnlyQuery(V, 'wellbore', { uidWell: TOWN_WELL, uidWellbore: wb.uid }), undefined, { throwOnError: false });
  }
  await direct.deleteFromStore('well', idOnlyQuery(V, 'well', { uidWell: TOWN_WELL }), undefined, { throwOnError: false });
  log(`purged previous drill well ${TOWN_WELL}`);
}

await purgeTownWell();
const TOWN_IDS = { uidWell: TOWN_WELL, uidWellbore: `${TOWN_WELL}-WB1`, uid: 'TIME-1' };

// --- the job ---------------------------------------------------------------------------------
const events = [];
const runner = new SyncJobRunner(
  {
    id: 'outage-drill',
    name: 'outage drill',
    source: { url: RIG, ...SRC, uid: undefined },
    targets: [
      {
        id: 'town',
        name: 'town via link',
        store: { url: TOWN },
        well: { uid: TOWN_WELL, name: 'Noor-01 (link drill)' },
        wellbore: { uid: TOWN_IDS.uidWellbore },
        timeLog: { sourceUid: SRC.uid, batch: { maxRows: 5 } },
      },
    ],
    intervals: { timeLog: 1500 },
  },
  {
    clientFor: (ref) => (ref.url === RIG ? rig : town),
    checkpoints: new MemoryCheckpointStore(),
    onEvent: (e) => {
      events.push(e);
      log(`   [${e.level}] ${e.message}`);
    },
  },
);

// Phase 1 — replicate through the link
log('PHASE 1: start job, replicate through the link');
runner.start();
const rigCount0 = (await rows(rig, SRC)).length;
await waitFor('initial catch-up', async () => (await rows(town, TOWN_IDS).catch(() => [])).length === rigCount0, 30_000);
check('initial replication complete', true, `${rigCount0} rows in town`);

// Phase 2 — cut the link, keep the rig writing
log('PHASE 2: cutting the link; rig keeps writing');
proxy.setDown(true);
const townFrozen = (await rows(new WitsmlClient({ url: RIG, transport: nodeTransport }), TOWN_IDS)).length;
await appendRigRows(3);
await sleep(5000);
await appendRigRows(3);
await sleep(4000);
const errorsDuringOutage = events.filter((e) => e.level === 'error').length;
const st = runner.status.targets[0];
check('job reports the outage', st.phase === 'error' && errorsDuringOutage > 0, `phase=${st.phase}, ${errorsDuringOutage} error events, last: ${st.lastError?.message.slice(0, 70)}`);
const direct = new WitsmlClient({ url: RIG, transport: nodeTransport });
const townDuring = (await rows(direct, TOWN_IDS)).length;
check('town copy frozen while link is down', townDuring === townFrozen, `${townDuring} rows (rig now has ${(await rows(rig, SRC)).length})`);

// Phase 3 — restore and watch it catch up unaided
log('PHASE 3: restoring the link');
proxy.setDown(false);
const restoredAt = Date.now();
const rigCount1 = (await rows(rig, SRC)).length;
await waitFor('catch-up after restore', async () => (await rows(direct, TOWN_IDS)).length === rigCount1, 30_000);
const recoveryMs = Date.now() - restoredAt;
const townRows = await rows(direct, TOWN_IDS);
const rigRows = await rows(rig, SRC);
check('town == rig after restore', townRows.length === rigRows.length, `${townRows.length} rows, recovered in ${(recoveryMs / 1000).toFixed(1)} s`);
check('no duplicate indices in town', new Set(townRows).size === townRows.length);
check('same index set as rig', JSON.stringify(townRows) === JSON.stringify(rigRows));
await waitFor('status back to realtime', async () => runner.status.targets[0].phase === 'realtime' && runner.status.targets[0].timeLog?.lag === 0, 10_000).catch(() => undefined);
const final = runner.status.targets[0];
check('job healthy again', final.phase === 'realtime' && final.timeLog?.lag === 0, `phase=${final.phase}, lag=${final.timeLog?.lag}`);

// --- wrap up ----------------------------------------------------------------------------------
await runner.stop();
await proxy.close();
await closeNodeTransport();
const failed = results.filter((r) => !r.ok);
console.log(`\n${failed.length === 0 ? 'OUTAGE DRILL PASSED' : `OUTAGE DRILL FAILED (${failed.length})`} — ${results.length} checks, proxy forwarded ${proxy.stats.forwarded}, refused ${proxy.stats.refused}`);
process.exitCode = failed.length === 0 ? 0 : 1;
