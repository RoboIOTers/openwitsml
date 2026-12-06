#!/usr/bin/env node
/**
 * Gap drill: proves the independent coverage audit repairs what tail-following cannot see.
 *
 *   1. Replicate the rig time log into a town copy; wait until in sync.
 *   2. Delete a range of rows from the TOWN copy (someone "cleaned up" in town), and back-insert
 *      rows on the RIG behind the head (the EDR re-sent old data). Tail-following sees neither.
 *   3. Let the gap scanner run. Town must again equal the rig, row for row.
 *
 * Usage:  node tools/gap-drill.mjs [rigStoreUrl]     (run from the repo root after `pnpm build`)
 */
import { idOnlyQuery, WitsmlClient } from '../packages/core/dist/index.js';
import { nodeTransport, closeNodeTransport } from '../packages/core/dist/transport-node.js';
import { MemoryCheckpointStore, SyncJobRunner } from '../packages/sync-engine/dist/index.js';

const RIG = process.argv[2] ?? 'http://localhost:8085/WitsmlStore.svc';
const SRC = { uidWell: 'Noor-01', uidWellbore: 'Noor-01-WB1', uid: 'TIME-1' };
const TOWN_WELL = 'Noor-01-GAP';
const TOWN = { uidWell: TOWN_WELL, uidWellbore: `${TOWN_WELL}-WB1`, uid: 'TIME-1' };
const V = '1.4.1.1';
const NS = `xmlns="http://www.witsml.org/schemas/1series" version="${V}"`;

const t0 = Date.now();
const log = (msg) => console.log(`${String(((Date.now() - t0) / 1000).toFixed(1)).padStart(6)}s  ${msg}`);
const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok });
  log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
};

const store = new WitsmlClient({ url: RIG, transport: nodeTransport });
await store.connect();

async function times(ids) {
  // All curves: a store omits rows whose requested data channels are all null.
  const r = await store.getLogData({ ...ids, indexType: 'date time' });
  return (r.log?.data ?? []).flatMap((b) => b.rows.map((row) => Date.parse(row[b.mnemonics.indexOf('TIME')]))).sort((a, b) => a - b);
}
async function purge() {
  if ((await store.listObjects('well', { uidWell: TOWN_WELL })).length === 0) return;
  for (const wb of await store.listObjects('wellbore', { uidWell: TOWN_WELL })) {
    for (const lg of await store.listObjects('log', { uidWell: TOWN_WELL, uidWellbore: wb.uid })) {
      await store.deleteFromStore('log', idOnlyQuery(V, 'log', { uidWell: TOWN_WELL, uidWellbore: wb.uid, uid: lg.uid }), undefined, { throwOnError: false });
    }
    await store.deleteFromStore('wellbore', idOnlyQuery(V, 'wellbore', { uidWell: TOWN_WELL, uidWellbore: wb.uid }), undefined, { throwOnError: false });
  }
  await store.deleteFromStore('well', idOnlyQuery(V, 'well', { uidWell: TOWN_WELL }), undefined, { throwOnError: false });
  log(`purged previous drill well ${TOWN_WELL}`);
}
await purge();

// Make sure the rig log has no leftover back-inserted rows from a previous drill at odd offsets:
// we insert at +500 ms between two existing seconds, which the seed never uses.
const rigBefore = await times(SRC);
const backInsertAt = rigBefore.find((t, i) => i > 0 && rigBefore[i] - rigBefore[i - 1] === 1000 && !rigBefore.includes(t + 500));
if (backInsertAt === undefined) throw new Error('Could not find a 1 s gap on the rig log to back-insert into');

const events = [];
const runner = new SyncJobRunner(
  {
    id: 'gap-drill',
    name: 'gap drill',
    source: { url: RIG, uidWell: SRC.uidWell, uidWellbore: SRC.uidWellbore },
    targets: [{ id: 'town', name: 'town', store: { url: RIG }, well: { uid: TOWN_WELL, name: 'Noor-01 (gap drill)' }, wellbore: { uid: TOWN.uidWellbore }, timeLog: { sourceUid: SRC.uid } }],
    gapScan: { everyRuns: 1, lookbackTime: 'PT24H' },
  },
  { clientFor: () => store, checkpoints: new MemoryCheckpointStore(), onEvent: (e) => { events.push(e); log(`   [${e.level}] ${e.message}`); } },
);

log('PHASE 1: replicate');
await runner.runOnce();
check('initial replication complete', (await times(TOWN)).length === rigBefore.length, `${rigBefore.length} rows`);

log('PHASE 2: delete a range in town; back-insert on the rig behind the head');
const delFrom = new Date(rigBefore[3]).toISOString();
const delTo = new Date(rigBefore[5]).toISOString();
const del = await store.deleteFromStore('log', `<logs ${NS}><log uidWell="${TOWN.uidWell}" uidWellbore="${TOWN.uidWellbore}" uid="${TOWN.uid}"><startDateTimeIndex>${delFrom}</startDateTimeIndex><endDateTimeIndex>${delTo}</endDateTimeIndex></log></logs>`, undefined, { throwOnError: false });
log(`   town range delete ${delFrom}..${delTo} → Result ${del.result}${del.suppMsgOut ? ` (${del.suppMsgOut})` : ''}`);
const townAfterDelete = await times(TOWN);
check('town lost rows (store supports range delete)', townAfterDelete.length === rigBefore.length - 3, `${townAfterDelete.length} rows`);

const insIso = new Date(backInsertAt + 500).toISOString();
const ins = await store.updateInStore('log', `<logs ${NS}><log uidWell="${SRC.uidWell}" uidWellbore="${SRC.uidWellbore}" uid="${SRC.uid}"><logData><mnemonicList>TIME,DEPT,ROP,WOB,RPM,SPP</mnemonicList><unitList>unitless,m,m/h,klbf,rpm,kPa</unitList><data>${insIso},1250.00,9.9,18.0,120,17800</data></logData></log></logs>`);
log(`   rig back-insert at ${insIso} → Result ${ins.result}`);
const rigAfter = await times(SRC);
check('rig gained a row behind the head', rigAfter.length === rigBefore.length + 1 && rigAfter.includes(backInsertAt + 500));

log('PHASE 3: run with gap scan');
await runner.runOnce();
const townFinal = await times(TOWN);
check('town == rig after gap scan', JSON.stringify(townFinal) === JSON.stringify(rigAfter), `${townFinal.length} rows`);
const ts = runner.status.targets[0].timeLog;
check('scanner accounted for every repair', ts.gapsFound === 4 && ts.gapsFilled === 4, `found ${ts.gapsFound}, filled ${ts.gapsFilled}`);
check('a plain run would NOT have caught the back-insert', events.some((e) => e.level === 'warn' && /gap scan found/.test(e.message)));

// Leave the rig log as we found it.
await store.deleteFromStore('log', `<logs ${NS}><log uidWell="${SRC.uidWell}" uidWellbore="${SRC.uidWellbore}" uid="${SRC.uid}"><startDateTimeIndex>${insIso}</startDateTimeIndex><endDateTimeIndex>${insIso}</endDateTimeIndex></log></logs>`, undefined, { throwOnError: false });
await closeNodeTransport();
const failed = results.filter((r) => !r.ok).length;
console.log(`\n${failed === 0 ? 'GAP DRILL PASSED' : `GAP DRILL FAILED (${failed})`} — ${results.length} checks`);
process.exitCode = failed === 0 ? 0 : 1;
