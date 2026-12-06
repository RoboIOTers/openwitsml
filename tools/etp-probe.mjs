#!/usr/bin/env node
// ETP 1.1 probe: opens a session, walks Discovery from the root, describes a log's channels and
// streams new values for a while.
//
//   node tools/etp-probe.mjs --url ws://localhost:8085/api/etp [--log "eml://witsml14/well(W)/wellbore(B)/log(L)"] [--seconds 15]
import { parseArgs } from 'node:util';

const { EtpClient, etpTimeToIso, etpDepth } = await import(new URL('../packages/etp/dist/index.js', import.meta.url));
const { values: o } = parseArgs({ options: { url: { type: 'string', default: 'ws://localhost:8085/api/etp' }, user: { type: 'string' }, pass: { type: 'string' }, log: { type: 'string' }, seconds: { type: 'string', default: '15' } } });

const etp = new EtpClient({ url: o.url, username: o.user, password: o.pass });
const session = await etp.connect();
console.log(`session ${session.sessionId} with ${session.applicationName}`);
for (const p of session.protocols) console.log(`  protocol ${p.protocol} v${p.version} as ${p.role}`);

const root = await etp.getResources('eml://');
console.log(`\neml:// -> ${root.map((r) => r.uri).join(', ')}`);
const wellsUri = root.find((r) => /witsml14/.test(r.uri))?.uri ?? root[0]?.uri;
const wells = wellsUri ? await etp.getResources(wellsUri) : [];
console.log(`${wellsUri} -> ${wells.length} resources, e.g. ${wells.slice(0, 4).map((w) => `${w.name} (${w.uri})`).join('; ')}`);

if (o.log) {
  const channels = await etp.describe([o.log]);
  console.log(`\n${o.log}: ${channels.length} channels`);
  for (const c of channels.slice(0, 8)) console.log(`  #${c.channelId} ${c.channelName} [${c.uom}] ${c.status} index ${c.indexes[0]?.indexType}/${c.indexes[0]?.uom} scale ${c.indexes[0]?.scale}`);
  const byId = new Map(channels.map((c) => [c.channelId, c]));
  let n = 0;
  const firstRows = [];
  etp.onData((items) => {
    for (const it of items) {
      n++;
      if (firstRows.length < 6) {
        const c = byId.get(it.channelId);
        const ix = c?.indexes[0];
        firstRows.push(`  ${c?.channelName ?? it.channelId} @ ${ix?.indexType === 'Time' ? etpTimeToIso(it.indexes[0]) : etpDepth(it.indexes[0], ix?.scale ?? 0)} = ${it.value}`);
      }
    }
  });
  etp.start(100, 1000);
  etp.stream(channels.map((c) => c.channelId), 'latest');
  await new Promise((r) => setTimeout(r, Number(o.seconds) * 1000));
  console.log(`\nstreamed ${n} data items in ${o.seconds} s; first:`);
  console.log(firstRows.join('\n'));
}
await etp.close();
