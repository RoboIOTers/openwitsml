// A small ETP 1.2 store with WITSML 2.1 objects addressed by uuid, for interop checks with
// clients that only accept uuid-style URIs (pyetp and similar).
const etp = await import(new URL('../../packages/etp/dist/index.js', import.meta.url));
const port = Number(process.argv[2] ?? 7415);
const W = '11111111-1111-4111-8111-111111111111', WB = '22222222-2222-4222-8222-222222222222', CS = '33333333-3333-4333-8333-333333333333';
const CH = ['44444444-4444-4444-8444-444444444441', '44444444-4444-4444-8444-444444444442', '44444444-4444-4444-8444-444444444443'];
const store = new etp.Etp12Store({ applicationName: 'OpenWITSML ETP 1.2 store (WITSML 2.1)', supportedDataObjects: ['witsml21.*', 'eml23.*'] });
const wellUri = `eml:///witsml21.Well(${W})`, wbUri = `eml:///witsml21.Wellbore(${WB})`, csUri = `eml:///witsml21.ChannelSet(${CS})`;
store.addObject({ uri: wellUri, name: 'Noor-SIM-1', active: true, data: `<Well xmlns="http://www.energistics.org/energyml/data/witsmlv2" uuid="${W}"><Citation xmlns="http://www.energistics.org/energyml/data/commonv2"><Title>Noor-SIM-1</Title></Citation></Well>` });
store.addObject({ uri: wbUri, name: 'Noor-SIM-1-WB1', parent: wellUri, active: true, data: `<Wellbore xmlns="http://www.energistics.org/energyml/data/witsmlv2" uuid="${WB}"><Citation xmlns="http://www.energistics.org/energyml/data/commonv2"><Title>Noor-SIM-1-WB1</Title></Citation></Wellbore>` });
store.addObject({ uri: csUri, name: 'TIME-SIM', parent: wbUri, active: true, data: `<ChannelSet xmlns="http://www.energistics.org/energyml/data/witsmlv2" uuid="${CS}"><Citation xmlns="http://www.energistics.org/energyml/data/commonv2"><Title>TIME-SIM</Title></Citation></ChannelSet>` });
const names = [['ROP', 'm/h'], ['WOB', 'kN'], ['HKLD', 'kN']];
const t0 = Date.now() * 1000 - 300 * 1_000_000;
const ids = names.map(([n, u], i) => store.addChannel({ id: 0, uri: `eml:///witsml21.Channel(${CH[i]})`, name: n, uom: u, indexKind: 'DateTime', indexUom: 'us', parent: csUri, data: Array.from({ length: 300 }, (_, k) => ({ index: t0 + k * 1_000_000, value: 10 + i + Math.sin(k / 20) })) }));
await store.listen(port, '127.0.0.1');
console.log(`store on ws://127.0.0.1:${port}/  channelSet ${csUri}  well ${wellUri}`);
setInterval(() => store.append(ids.map((id, i) => ({ channelId: id, index: Date.now() * 1000, value: 10 + i + Math.random() }))), 1000);
