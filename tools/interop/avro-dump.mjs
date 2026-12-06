// Writes a deterministic set of ETP 1.2 messages, encoded with OpenWITSML's compiled Avro codec, for
// an independent Avro implementation to check byte for byte (tools/interop/avro_fastavro_check.py).
//   pnpm -r build && node tools/interop/avro-dump.mjs <out.json> [--items 1500]
// Values use three JSON markers: { "$bytes": base64 } for bytes/fixed, { "$num": "NaN" | "Infinity" |
// "-Infinity" } for non-finite doubles and { "$branch": name, "value": v } to name a union branch.
import { writeFileSync } from 'node:fs';
import { decodeMessage12, encodeMessage12, registry, uuidFromString } from '../../packages/etp/dist/v12/messages.js';
import { AvroReader, AvroWriter, compile } from '../../packages/etp/dist/avro.js';
import { ETP12_MESSAGES } from '../../packages/etp/dist/v12/schema.js';

const out = process.argv[2];
if (!out) {
  console.error('usage: node tools/interop/avro-dump.mjs <out.json> [--items N]');
  process.exit(2);
}
const itemsArg = process.argv.indexOf('--items');
const ITEMS = itemsArg > 0 ? Number(process.argv[itemsArg + 1]) : 1500;

// A small seeded generator, so the fixture is the same on every run.
let seed = 0x2545f491;
function rnd() {
  seed ^= seed << 13;
  seed ^= seed >>> 17;
  seed ^= seed << 5;
  return ((seed >>> 0) % 1_000_000) / 1_000_000;
}
const pick = (arr) => arr[Math.floor(rnd() * arr.length)];

const D = 'Energistics.Etp.v12.Datatypes';
const br = (name, value) => ({ $branch: name, value });
const long = (v) => br('long', v);
const dbl = (v) => br('double', v);
const bytes = (arr) => ({ $bytes: Buffer.from(arr).toString('base64') });
const uuid = (s) => bytes(uuidFromString(s));
const dv = (item) => ({ item });

const T0 = 1_761_900_000_000_000; // 2025-10-31T08:40:00Z in microseconds

const cases = [];
function body(name, value) {
  cases.push({ kind: 'body', name, record: ETP12_MESSAGES[name].record, write: value });
}
function frame(name, value, header, extension) {
  cases.push({ kind: 'frame', name, record: ETP12_MESSAGES[name].record, write: value, header, extension });
}

body('Core.Acknowledge', {});
body('Core.Ping', { currentDateTime: T0 });
body('Core.Pong', { currentDateTime: 0 });
body('Core.RequestSession', {
  applicationName: 'OpenWITSML',
  applicationVersion: '0.1.0',
  clientInstanceId: uuid('6ba7b810-9dad-11d1-80b4-00c04fd430c8'),
  requestedProtocols: [
    { protocol: 0, protocolVersion: { major: 1, minor: 2, revision: 0, patch: 0 }, role: 'server', protocolCapabilities: {} },
    { protocol: 21, protocolVersion: { major: 1, minor: 2, revision: 0, patch: 0 }, role: 'producer', protocolCapabilities: { MaxDataItemCount: dv(long(10_000)) } },
  ],
  supportedDataObjects: [
    { qualifiedType: 'witsml14.*', dataObjectCapabilities: {} },
    { qualifiedType: 'witsml21.Log', dataObjectCapabilities: { SupportsGet: dv(br('boolean', true)) } },
  ],
  supportedCompression: ['gzip'],
  supportedFormats: ['xml', 'json'],
  currentDateTime: T0,
  earliestRetainedChangeTime: 0,
  serverAuthorizationRequired: false,
  endpointCapabilities: {
    MaxWebSocketMessagePayloadSize: dv(long(16 * 1024 * 1024)),
    SupportsAlternateRequestUris: dv(br('boolean', false)),
    Name: dv(br('string', 'rig-pc – Jorhat ❄')),
    Precision: dv(dbl(0.1)),
    Small: dv(br('int', -2_147_483_648)),
    Big: dv(long(9_007_199_254_740_991)),
    Neg: dv(long(-9_007_199_254_740_991)),
    Edge: dv(br(`${D}.ArrayOfLong`, { values: [4_503_599_627_370_495, -4_503_599_627_370_496, 4_503_599_627_370_497, -4_503_599_627_370_497, 9_007_199_254_740_992, -9_007_199_254_740_992, 127, -128, 64, -64, 63, -65] })),
    Single: dv(br('float', 0.1)),
    Nothing: dv(null),
    Blob: dv(br('bytes', bytes([0, 1, 2, 255]))),
    Doubles: dv(br(`${D}.ArrayOfDouble`, { values: [1.5, -2.25, 1e300, 5e-324] })),
    Longs: dv(br(`${D}.ArrayOfLong`, { values: [0, -1, 1, 4_503_599_627_370_496] })),
    Strings: dv(br(`${D}.ArrayOfString`, { values: ['', 'a', 'ß', '日本語'] })),
    Bools: dv(br(`${D}.ArrayOfBoolean`, { values: [true, false] })),
  },
});
body('Core.OpenSession', {
  applicationName: 'Etp12Store',
  applicationVersion: '0.1.0',
  serverInstanceId: uuid('00000000-0000-4000-8000-000000000001'),
  supportedProtocols: [{ protocol: 3, protocolVersion: { major: 1, minor: 2, revision: 0, patch: 0 }, role: 'store', protocolCapabilities: {} }],
  supportedDataObjects: [{ qualifiedType: 'witsml14.log', dataObjectCapabilities: {} }],
  supportedCompression: 'gzip',
  supportedFormats: ['xml'],
  currentDateTime: T0 + 1,
  earliestRetainedChangeTime: T0 - 86_400_000_000,
  sessionId: uuid('6ba7b811-9dad-11d1-80b4-00c04fd430c8'),
  endpointCapabilities: {},
});
body('Core.ProtocolException', { error: br(`${D}.ErrorInfo`, { message: 'ENOT_FOUND: eml:///witsml14.well(x)', code: 11 }), errors: { 'eml:///witsml14.well(y)': { message: 'not found', code: 11 }, '': { message: '', code: 0 } } });
body('Core.ProtocolException', { error: null, errors: {} });
body('Discovery.GetResources', { context: { uri: 'eml:///', depth: 1, dataObjectTypes: ['witsml14.well'], navigableEdges: 'Primary', includeSecondaryTargets: false, includeSecondarySources: true }, scope: 'targetsOrSelf', countObjects: true, storeLastWriteFilter: long(T0), activeStatusFilter: br(`${D}.Object.ActiveStatusKind`, 'Active'), includeEdges: false });
body('Discovery.GetResources', { context: { uri: 'eml:///dataspace(rig)', depth: 2, dataObjectTypes: [], navigableEdges: 'Both', includeSecondaryTargets: true, includeSecondarySources: false }, scope: 'sources', countObjects: false, storeLastWriteFilter: null, activeStatusFilter: null, includeEdges: true });
body('Discovery.GetResourcesResponse', {
  resources: [
    { uri: 'eml:///witsml14.well(Noor-SIM-1)', alternateUris: ['eml:///witsml14.well(uuid)'], name: 'Noor-SIM-1', sourceCount: br('int', 0), targetCount: br('int', 3), lastChanged: T0, storeLastWrite: T0, storeCreated: T0 - 1000, activeStatus: 'Active', customData: { depthDatum: dv(br('string', 'KB')) } },
    // Fields with schema defaults left out on purpose: both codecs must fill them.
    { uri: 'eml:///witsml14.well(Noor-SIM-1)/witsml14.wellbore(Noor-SIM-1-WB1)', name: 'Noor-SIM-1-WB1', lastChanged: 0, storeLastWrite: 0, storeCreated: 0, activeStatus: 'Inactive' },
  ],
});
body('Discovery.GetResourcesResponse', { resources: [] });
body('Store.GetDataObjects', { uris: { 0: 'eml:///witsml14.well(Noor-SIM-1)', 1: 'eml:///witsml14.well(Noor-SIM-1)/witsml14.wellbore(Noor-SIM-1-WB1)/witsml14.log(TIME-SIM)' }, format: 'xml' });
body('Store.GetDataObjectsResponse', {
  dataObjects: {
    0: {
      resource: { uri: 'eml:///witsml14.well(Noor-SIM-1)', alternateUris: [], name: 'Noor-SIM-1', sourceCount: null, targetCount: null, lastChanged: T0, storeLastWrite: T0, storeCreated: T0, activeStatus: 'Active', customData: {} },
      format: 'xml',
      blobId: null,
      data: bytes(Buffer.from('<wells xmlns="http://www.witsml.org/schemas/1series" version="1.4.1.1"><well uid="Noor-SIM-1"><name>Noor-SIM-1 – Jorhat</name></well></wells>', 'utf8')),
    },
    1: {
      resource: { uri: 'eml:///witsml14.well(Noor-SIM-1)/witsml14.wellbore(Noor-SIM-1-WB1)', alternateUris: [], name: 'Noor-SIM-1-WB1', sourceCount: null, targetCount: br('int', 1), lastChanged: T0, storeLastWrite: T0, storeCreated: T0, activeStatus: 'Active', customData: {} },
      format: 'json',
      blobId: br(`${D}.Uuid`, uuid('6ba7b812-9dad-11d1-80b4-00c04fd430c8')),
      data: bytes([]),
    },
  },
});
body('ChannelSubscribe.GetChannelMetadataResponse', {
  metadata: {
    0: {
      uri: 'eml:///witsml14.well(Noor-SIM-1)/witsml14.wellbore(Noor-SIM-1-WB1)/witsml14.log(TIME-SIM)/witsml14.logCurveInfo(DMEA)',
      id: 1,
      indexes: [{ indexKind: 'DateTime', interval: { startIndex: { item: long(T0) }, endIndex: { item: long(T0 + 60_000_000) }, uom: 'us', depthDatum: '' }, direction: 'Increasing', name: 'TIME', uom: 'us', depthDatum: '', indexPropertyKindUri: '', filterable: true }],
      channelName: 'DMEA',
      dataKind: 'typeDouble',
      uom: 'm',
      depthDatum: 'KB',
      channelClassUri: '',
      status: 'Active',
      source: 'rig simulator',
      axisVectorLengths: [],
      attributeMetadata: [{ attributeId: 0, attributeName: 'quality', dataKind: 'typeInt', uom: '', depthDatum: '', attributePropertyKindUri: '', axisVectorLengths: [1, 2] }],
      customData: { mnemonic: dv(br('string', 'DMEA')) },
    },
    1: {
      uri: 'eml:///witsml21.Channel(0f4c3b2a-1111-4222-8333-444455556666)',
      id: 2,
      indexes: [{ indexKind: 'MeasuredDepth', interval: { startIndex: { item: dbl(1000.5) }, endIndex: { item: dbl(1028.75) }, uom: 'm', depthDatum: 'KB' }, direction: 'Decreasing', name: 'MD', uom: 'm', depthDatum: 'KB', indexPropertyKindUri: 'eml:///eml23.PropertyKind(md)', filterable: false }],
      channelName: 'GAS',
      dataKind: 'typeFloat',
      uom: '%',
      depthDatum: 'KB',
      channelClassUri: '',
      status: 'Inactive',
      source: '',
      axisVectorLengths: [3],
      attributeMetadata: [],
      customData: {},
    },
  },
});
body('ChannelSubscribe.SubscribeChannels', {
  channels: {
    0: { channelId: 1, startIndex: { item: long(T0) }, dataChanges: true, requestLatestIndexCount: br('int', 500) },
    1: { channelId: 2, startIndex: { item: dbl(1000.5) }, dataChanges: false, requestLatestIndexCount: null },
    2: { channelId: 3, startIndex: { item: null }, dataChanges: true, requestLatestIndexCount: null },
  },
});

// The hot path: a ChannelData with many items of every DataValue shape ETP channels use.
const CURVES = 19;
const items = [];
for (let i = 0; i < ITEMS; i++) {
  const channelId = i % CURVES;
  const t = T0 + Math.floor(i / CURVES) * 1_000_000;
  const kind = rnd();
  let value;
  if (kind < 0.62) value = dbl(Math.round((rnd() * 4000 - 100) * 1e6) / 1e6);
  else if (kind < 0.72) value = long(Math.floor(rnd() * 2 ** 40) - 2 ** 39);
  else if (kind < 0.78) value = br('int', Math.floor(rnd() * 65536) - 32768);
  else if (kind < 0.83) value = br('float', Math.fround(rnd() * 100));
  else if (kind < 0.88) value = br('string', pick(['', 'DRILLING', 'TRIPPING', 'Ø 12¼"', 'شريط', 'a'.repeat(200)]));
  else if (kind < 0.92) value = br('boolean', rnd() < 0.5);
  else if (kind < 0.95) value = null;
  else if (kind < 0.98) value = br(`${D}.ArrayOfDouble`, { values: Array.from({ length: 1 + Math.floor(rnd() * 5) }, () => rnd() * 1e5) });
  else value = br('bytes', bytes(Array.from({ length: Math.floor(rnd() * 8) }, () => Math.floor(rnd() * 256))));
  const indexes = channelId === 2 ? [{ item: dbl(1000 + i / 100) }] : channelId === 7 ? [{ item: long(t) }, { item: dbl(1000 + i / 100) }] : [{ item: long(t) }];
  const item = { channelId, indexes, value: dv(value), valueAttributes: [] };
  if (kind > 0.995) item.valueAttributes = [{ attributeId: 0, attributeValue: dv(br('int', 3)) }];
  items.push(item);
}
// Non-finite doubles at the end, where a wrong NaN encoding would show.
items.push({ channelId: 0, indexes: [{ item: long(T0) }], value: dv(dbl({ $num: 'NaN' })), valueAttributes: [] });
items.push({ channelId: 0, indexes: [{ item: long(T0) }], value: dv(dbl({ $num: 'Infinity' })), valueAttributes: [] });
items.push({ channelId: 0, indexes: [{ item: long(T0) }], value: dv(dbl({ $num: '-Infinity' })), valueAttributes: [] });
items.push({ channelId: 0, indexes: [{ item: long(T0) }], value: dv(dbl({ $num: '-0' })), valueAttributes: [] }); // JSON has no -0
body('ChannelSubscribe.ChannelData', { data: items });
body('ChannelSubscribe.ChannelData', { data: [] });

frame('Core.Ping', { currentDateTime: T0 }, { correlationId: 0, messageId: 7, messageFlags: 0 });
frame('Discovery.GetResourcesResponse', { resources: [] }, { correlationId: 5, messageId: 8, messageFlags: 0x3 }, { traceId: 'abc', hop: 2 });
frame('ChannelSubscribe.ChannelData', { data: items.slice(0, 40) }, { correlationId: 3, messageId: 9, messageFlags: 0 });

// ----------------------------------------------------------------- marker handling

function toCodecValue(v) {
  if (v === null || typeof v !== 'object') return v;
  if (Array.isArray(v)) return v.map(toCodecValue);
  if ('$bytes' in v) return new Uint8Array(Buffer.from(v.$bytes, 'base64'));
  if ('$num' in v) return Number(v.$num);
  if ('$branch' in v) return { $branch: v.$branch, value: toCodecValue(v.value) };
  const out = {};
  for (const [k, x] of Object.entries(v)) out[k] = toCodecValue(x);
  return out;
}

function fromCodecValue(v) {
  if (v === null || v === undefined) return null;
  if (typeof v === 'number') {
    if (Number.isNaN(v)) return { $num: 'NaN' };
    if (v === Infinity) return { $num: 'Infinity' };
    if (v === -Infinity) return { $num: '-Infinity' };
    return v;
  }
  if (typeof v !== 'object') return v;
  if (v instanceof Uint8Array) return { $bytes: Buffer.from(v).toString('base64') };
  if (Array.isArray(v)) return v.map(fromCodecValue);
  const out = {};
  for (const [k, x] of Object.entries(v)) out[k] = fromCodecValue(x);
  return out;
}

const HEADER = `${D}.MessageHeader`;
const EXTENSION = `${D}.MessageHeaderExtension`;
const result = [];
for (const c of cases) {
  const codec = compile(c.record, registry);
  if (c.kind === 'body') {
    const w = new AvroWriter();
    codec.write(w, toCodecValue(c.write));
    const b = w.bytes();
    result.push({ ...c, bytes: Buffer.from(b).toString('base64'), decoded: fromCodecValue(codec.read(new AvroReader(b))) });
  } else {
    // `extension` is what the client API takes (plain values; integers become the long branch);
    // `extensionWrite` is the same map spelled as the MessageHeaderExtension record for the other codec.
    const b = encodeMessage12(c.name, toCodecValue(c.write), c.header, c.extension ? { extension: c.extension } : {});
    const m = decodeMessage12(b);
    const info = ETP12_MESSAGES[c.name];
    const extensionWrite = c.extension ? { extension: Object.fromEntries(Object.entries(c.extension).map(([k, v]) => [k, dv(Number.isInteger(v) ? long(v) : v)])) } : undefined;
    result.push({ ...c, extensionWrite, headerRecord: HEADER, extensionRecord: EXTENSION, header: { protocol: info.protocol, messageType: info.type, ...c.header, messageFlags: c.header.messageFlags | (c.extension ? 0x20 : 0) }, bytes: Buffer.from(b).toString('base64'), decoded: fromCodecValue(m.body), decodedHeader: m.header, decodedExtension: m.extension ?? null });
  }
}
writeFileSync(out, JSON.stringify({ generated: new Date().toISOString(), items: ITEMS, cases: result }));
console.log(`${result.length} cases, ${result.reduce((n, c) => n + Buffer.from(c.bytes, 'base64').length, 0)} bytes of Avro -> ${out}`);
