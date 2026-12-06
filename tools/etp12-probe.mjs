#!/usr/bin/env node
// ETP 1.2 probe: reads the server's well-known capabilities, opens a session, walks Discovery from the
// root (dataspaces, then the top-level objects and one level below), describes a log's channels and
// streams new values for a while. Works against any ETP 1.2 store, including tools/etp12-sim.mjs.
//
//   node tools/etp12-probe.mjs --url ws://host/etp [--user u --pass p | --token t | --token-url … --client-id … --client-secret …] [--log <uri>] [--seconds 15] [--history N]
//
// `--log` takes an ETP 1.2 URI: a WITSML 2.x ChannelSet (eml:///witsml20.ChannelSet(uuid)) or a
// 1.4 log as a 1.2 store exposes it (eml:///witsml14.well(W)/witsml14.wellbore(B)/witsml14.log(L)).
import { parseArgs } from 'node:util';

const { Etp12Client, fetchServerCapabilities, etp12TimeToIso, oauth2ClientCredentials } = await import(new URL('../packages/etp/dist/index.js', import.meta.url));
const { isWitsml2, parseWitsml2 } = await import(new URL('../packages/core/dist/index.js', import.meta.url));
const { values: o } = parseArgs({
  options: {
    url: { type: 'string' },
    user: { type: 'string' },
    pass: { type: 'string' },
    token: { type: 'string' },
    'token-url': { type: 'string' },
    'client-id': { type: 'string' },
    'client-secret': { type: 'string' },
    scope: { type: 'string' },
    log: { type: 'string' },
    seconds: { type: 'string', default: '15' },
    history: { type: 'string', default: '0' },
    insecure: { type: 'boolean', default: false },
  },
});
if (!o.url) {
  console.error('usage: node tools/etp12-probe.mjs --url ws://host/etp [--user u --pass p | --token t | --token-url https://… --client-id id --client-secret s [--scope s]] [--log <uri>] [--seconds 15] [--history N] [--insecure]');
  process.exit(2);
}
let dispatcher;
if (o.insecure) {
  const { nodeDispatcher } = await import(new URL('../packages/core/dist/transport-node.js', import.meta.url));
  dispatcher = nodeDispatcher({ insecureTls: true });
}
let auth = o.token ? { type: 'bearer', token: o.token } : o.user ? { type: 'basic', username: o.user, password: o.pass ?? '' } : undefined;
if (o['token-url']) {
  if (!o['client-id']) {
    console.error('--token-url needs --client-id (and usually --client-secret)');
    process.exit(2);
  }
  const source = oauth2ClientCredentials({ tokenUrl: o['token-url'], clientId: o['client-id'], clientSecret: o['client-secret'], scope: o.scope, dispatcher });
  const t0 = performance.now();
  const token = await source.token();
  console.log(`OAuth 2.0 token from ${o['token-url']}: ${token.length} chars, good until ${new Date(source.expiresAt).toISOString()} (${Math.round(performance.now() - t0)} ms)`);
  auth = source.auth;
}

const caps = await fetchServerCapabilities(o.url, { auth, dispatcher }).catch((e) => ({ versions: [], error: e.message }));
console.log(`well-known: versions ${JSON.stringify(caps.versions)}${caps.error ? ` (${caps.error})` : ''}`);
if (caps.applicationName) console.log(`  ${caps.applicationName} ${caps.applicationVersion ?? ''}; compression ${JSON.stringify(caps.supportedCompression)}; ${caps.supportedProtocols?.length ?? 0} protocols; ${caps.supportedDataObjects?.length ?? 0} data object types`);

const started = performance.now();
const etp = new Etp12Client({ url: o.url, auth, dispatcher, applicationName: 'OpenWITSML probe' });
etp.onError((e) => console.log(`  ! ${e.message}`));
const session = await etp.connect();
console.log(`\nsession ${session.sessionId} with ${session.applicationName} ${session.applicationVersion} in ${Math.round(performance.now() - started)} ms; compression "${session.compression}"`);
for (const p of session.protocols) console.log(`  protocol ${p.protocol} ${p.name} v${p.version} as ${p.role}${Object.keys(p.capabilities).length ? ` ${JSON.stringify(p.capabilities)}` : ''}`);
if (Object.keys(session.endpointCapabilities).length) console.log(`  endpoint ${JSON.stringify(session.endpointCapabilities)}`);

if (etp.supports(24)) {
  const ds = await etp.getDataspaces().catch((e) => (console.log(`  dataspaces: ${e.message}`), []));
  console.log(`\ndataspaces: ${ds.map((d) => `${d.uri}${d.path ? ` (${d.path})` : ''}`).join(', ') || 'none listed'}`);
}
if (etp.supports(25)) {
  const types = await etp.getSupportedTypes('eml:///').catch((e) => (console.log(`  supported types: ${e.message}`), []));
  if (types.length) console.log(`types under eml:///: ${types.map((t) => `${t.dataObjectType}${t.objectCount !== null ? ` x${t.objectCount}` : ''}`).join(', ')}`);
}
if (etp.supports(3)) {
  const t = performance.now();
  const top = await etp.getResources('eml:///', { countObjects: true }).catch((e) => (console.log(`  GetResources: ${e.message}`), []));
  console.log(`\neml:/// -> ${top.length} resources in ${Math.round(performance.now() - t)} ms`);
  for (const r of top.slice(0, 8)) console.log(`  ${r.dataObjectType ?? '?'} "${r.name}" ${r.uri} (${r.targetCount ?? '?'} below)`);
  if (top[0]) {
    const below = await etp.getResources(top[0].uri).catch(() => []);
    console.log(`${top[0].uri} -> ${below.length} resources, e.g. ${below.slice(0, 4).map((r) => `${r.dataObjectType} "${r.name}"`).join('; ')}`);
    // Fetch a few objects and say what they are: WITSML 2.x documents are parsed (type, title, channels, stations).
    if (etp.supports(4)) {
      const uris = [top[0].uri, ...below.slice(0, 3).map((r) => r.uri)];
      const { objects, errors } = await etp.getDataObjects(uris).catch((e) => (console.log(`  GetDataObjects: ${e.message}`), { objects: new Map(), errors: {} }));
      for (const [uri, o] of objects) {
        let what = `${o.format}, ${o.data.length} chars`;
        if (isWitsml2(o.data)) {
          try {
            const p = parseWitsml2(o.data);
            what = `WITSML ${p.family === 'witsml21' ? '2.1' : '2.0'} ${p.type} "${p.title ?? ''}" uuid ${p.uuid}`;
            if (p.type === 'ChannelSet') what += `; index ${p.indexes[0]?.kind ?? '?'} (${p.indexes[0]?.mnemonic ?? '?'}), ${p.channels.length} channels${p.data ? `, ${p.data.rows.length} rows inline` : ''}`;
            if (p.type === 'Log') what += `; ${p.channelSets.length} channel set(s)`;
            if (p.type === 'Channel') what += `; ${p.mnemonic} [${p.uom}] ${p.dataKind ?? ''} ${p.startIndex ?? ''}..${p.endIndex ?? ''}`;
            if (p.type === 'Trajectory') what += `; ${p.stations.length} stations, md ${p.mdMn?.value ?? '?'}..${p.mdMx?.value ?? '?'} ${p.mdMx?.uom ?? ''}`;
            if (p.type === 'Wellbore') what += `; well ${p.well?.title ?? p.well?.uuid ?? '?'}${p.md ? `, md ${p.md.value} ${p.md.uom ?? ''}` : ''}`;
          } catch (e) {
            what += ` (WITSML 2.x but not parsed: ${e.message})`;
          }
        } else if (o.data.includes('witsml.org/schemas/1series')) what = `WITSML 1.x ${o.dataObjectType ?? ''} (${o.data.length} chars)`;
        console.log(`  object ${uri}: ${what}`);
      }
      for (const [uri, e] of Object.entries(errors)) console.log(`  object ${uri}: ${e.message}`);
    }
  }
}

if (o.log) {
  let uris = [o.log];
  const targets = await etp.getResources(o.log, { scope: 'targets' }).catch(() => []);
  const chans = targets.filter((r) => /\.(Channel|logCurveInfo)$/.test(r.dataObjectType ?? ''));
  if (chans.length) uris = chans.map((r) => r.uri);
  const channels = await etp.getChannelMetadata(uris);
  console.log(`\n${o.log}: ${channels.length} channels`);
  for (const c of channels.slice(0, 10)) {
    const ix = c.indexes[0];
    console.log(`  #${c.id} ${c.name} [${c.uom}] ${c.dataKind} ${c.status}; index ${ix?.kind}/${ix?.uom} ${ix?.start === null ? '' : ix?.kind === 'DateTime' ? etp12TimeToIso(ix.start) : ix.start} .. ${ix?.end === null ? '' : ix?.kind === 'DateTime' ? etp12TimeToIso(ix.end) : ix.end}`);
  }
  const byId = new Map(channels.map((c) => [c.id, c]));
  let n = 0;
  const first = [];
  etp.onData((items) => {
    for (const it of items) {
      n++;
      if (first.length < 6) {
        const c = byId.get(it.channelId);
        const time = c?.indexes[0]?.kind === 'DateTime';
        first.push(`  ${c?.name ?? it.channelId} @ ${time ? etp12TimeToIso(it.index) : it.index} = ${it.value}`);
      }
    }
  });
  const history = Number(o.history) || 0;
  const ok = await etp.subscribe(channels.map((c) => ({ channelId: c.id, ...(history ? { latestCount: history } : {}) })));
  console.log(`subscribed to ${ok.length} channels${history ? ` with the last ${history} values` : ''}; listening ${o.seconds} s…`);
  await new Promise((r) => setTimeout(r, Number(o.seconds) * 1000));
  console.log(`\nreceived ${n} data items (${etp.stats.bytesIn} bytes in, ${etp.stats.messagesIn} messages); first:`);
  console.log(first.join('\n'));
  await etp.unsubscribe(ok);
}
await etp.close();
