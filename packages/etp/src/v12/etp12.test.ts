import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { AvroReader, AvroRegistry, AvroWriter, compile } from '../avro.js';
import { Etp12Client, EtpError, fetchServerCapabilities, type DataItem12 } from './client.js';
import { FLAGS, decodeMessage12, encodeMessage12, etp12TimeToIso, isFinalPart, isoToEtp12Time, newUuid, registry, uuidFromString, uuidToString, type EtpHeader } from './messages.js';
import { ETP12_MESSAGES, ETP12_PROTOCOLS, ETP12_TYPES } from './schema.js';
import { Etp12Store } from './server.js';
import { dataObjectTypeOf, objectUri, parseEtp12Uri, witsml1xLogUri } from './uri.js';

describe('ETP 1.2 schema catalogue', () => {
  it('is the published v1.2 set: 18 protocols, 138 messages, 212 types', () => {
    expect(Object.keys(ETP12_PROTOCOLS)).toHaveLength(18);
    expect(Object.keys(ETP12_MESSAGES)).toHaveLength(138);
    expect(ETP12_TYPES).toHaveLength(212);
    expect(ETP12_MESSAGES['Core.RequestSession']).toMatchObject({ protocol: 0, type: 1 });
    expect(ETP12_MESSAGES['ChannelSubscribe.ChannelData']).toMatchObject({ protocol: 21, type: 4 });
    expect(ETP12_MESSAGES['Store.GetDataObjects']).toMatchObject({ protocol: 4, type: 1 });
    expect(ETP12_MESSAGES['Core.Authorize']).toMatchObject({ protocol: 0, type: 6 });
  });

  it('every type compiles and the three Chunk records resolve by full name', () => {
    for (const t of ETP12_TYPES) expect(compile(t as never, registry)).toBeTruthy();
    expect(ETP12_MESSAGES['Store.Chunk'].record).toBe('Energistics.Etp.v12.Protocol.Store.Chunk');
    expect(ETP12_MESSAGES['StoreQuery.Chunk'].record).toBe('Energistics.Etp.v12.Protocol.StoreQuery.Chunk');
  });

  it('knows which replies may be multi-part', () => {
    expect(isFinalPart('Core.OpenSession', 0)).toBe(true);
    expect(isFinalPart('Discovery.GetResourcesResponse', 0)).toBe(false);
    expect(isFinalPart('Discovery.GetResourcesResponse', FLAGS.MULTIPART)).toBe(false);
    expect(isFinalPart('Discovery.GetResourcesResponse', FLAGS.MULTIPART | FLAGS.FINAL)).toBe(true);
  });
});

describe('compiled Avro codec', () => {
  it('matches the schema-walking codec on records, unions, maps, fixed and defaults', () => {
    const reg = new AvroRegistry();
    const schema = {
      type: 'record',
      name: 'T',
      namespace: 'N',
      fields: [
        { name: 'id', type: { type: 'fixed', name: 'U', size: 4 } },
        { name: 'v', type: ['null', 'long', 'double', 'string', { type: 'record', name: 'Arr', fields: [{ name: 'values', type: { type: 'array', items: 'double' } }] }] },
        { name: 'm', type: { type: 'map', values: 'N.Arr' }, default: {} },
        { name: 'e', type: { type: 'enum', name: 'E', symbols: ['A', 'B'] }, default: 'B' },
        { name: 'again', type: 'N.T' },
      ],
    } as const;
    // `again` is recursive; give it a null-able wrapper to terminate.
    const rec = { ...schema, fields: [...schema.fields.slice(0, 4), { name: 'again', type: ['null', 'N.T'] }] };
    reg.register(rec as never);
    const c = compile(rec as never, reg);
    const w = new AvroWriter();
    c.write(w, { id: new Uint8Array([1, 2, 3, 4]), v: { $branch: 'Arr', value: { values: [1.5, 2] } }, m: { k: { values: [3] } }, again: { id: new Uint8Array(4), v: 7, again: null } });
    const out = c.read(new AvroReader(w.bytes())) as Record<string, unknown>;
    expect(out).toEqual({ id: new Uint8Array([1, 2, 3, 4]), v: { values: [1.5, 2] }, m: { k: { values: [3] } }, e: 'B', again: { id: new Uint8Array(4), v: 7, m: {}, e: 'B', again: null } });
  });

  it('writes non-ASCII strings and reads them back', () => {
    const w = new AvroWriter();
    w.string('Ølen – 深度 ✓');
    w.string('plain');
    const r = new AvroReader(w.bytes());
    expect(r.string()).toBe('Ølen – 深度 ✓');
    expect(r.string()).toBe('plain');
  });

  it('refuses an ambiguous object branch without a hint', () => {
    const reg = new AvroRegistry();
    const u = [{ type: 'record', name: 'A', fields: [{ name: 'x', type: 'int' }] }, { type: 'record', name: 'B', fields: [{ name: 'x', type: 'int' }] }];
    reg.register(u as never);
    const c = compile(u as never, reg);
    expect(() => c.write(new AvroWriter(), { x: 1 })).toThrow(/ambiguous/);
    const w = new AvroWriter();
    c.write(w, { $branch: 'B', value: { x: 1 } });
    expect([...w.bytes()]).toEqual([2, 2]);
  });
});

describe('ETP 1.2 messages', () => {
  it('round-trips a RequestSession with uuid, defaults, compression flag and header extension', () => {
    const uuid = newUuid();
    const bytes = encodeMessage12(
      'Core.RequestSession',
      { applicationName: 'OpenWITSML', applicationVersion: '0.1.0', clientInstanceId: uuid, requestedProtocols: [{ protocol: 21, protocolVersion: { major: 1, minor: 2 }, role: 'store' }], supportedDataObjects: [{ qualifiedType: 'witsml20.*' }], currentDateTime: 1_761_400_000_000_000, earliestRetainedChangeTime: 0 },
      { correlationId: 0, messageId: 1, messageFlags: 0 },
      { extension: { trace: 'abc', hop: 2 } },
    );
    const m = decodeMessage12(bytes);
    expect(m.name).toBe('Core.RequestSession');
    expect(m.header).toEqual({ protocol: 0, messageType: 1, correlationId: 0, messageId: 1, messageFlags: FLAGS.HEADER_EXTENSION });
    expect(m.extension).toEqual({ trace: 'abc', hop: 2 });
    expect(m.body).toMatchObject({ applicationName: 'OpenWITSML', supportedCompression: [], supportedFormats: ['xml'], serverAuthorizationRequired: false, endpointCapabilities: {}, currentDateTime: 1_761_400_000_000_000 });
    expect(uuidToString(m.body.clientInstanceId as Uint8Array)).toBe(uuidToString(uuid));
  });

  it('gzips large bodies when asked and decodes them transparently', () => {
    const data = Array.from({ length: 2000 }, (_, i) => ({ channelId: 1, indexes: [{ item: { $branch: 'long', value: 1_761_400_000_000_000 + i * 1_000_000 } }], value: { item: 100 + i / 10 }, valueAttributes: [] }));
    const plain = encodeMessage12('ChannelSubscribe.ChannelData', { data }, { correlationId: 0, messageId: 5, messageFlags: 0 });
    const zipped = encodeMessage12('ChannelSubscribe.ChannelData', { data }, { correlationId: 0, messageId: 5, messageFlags: 0 }, { compress: true });
    expect(zipped.length).toBeLessThan(plain.length / 2);
    const m = decodeMessage12(zipped);
    expect(m.header.messageFlags & FLAGS.COMPRESSED).toBeTruthy();
    expect((m.body.data as unknown[]).length).toBe(2000);
    expect(decodeMessage12(plain).body).toEqual(m.body);
  });

  it('uuid and time helpers', () => {
    const u = uuidFromString('0b7e6b1a-3c4d-4e5f-8a9b-0c1d2e3f4a5b');
    expect(uuidToString(u)).toBe('0b7e6b1a-3c4d-4e5f-8a9b-0c1d2e3f4a5b');
    expect(() => uuidFromString('nope')).toThrow();
    expect(etp12TimeToIso(isoToEtp12Time('2026-10-25T08:00:01.250Z'))).toBe('2026-10-25T08:00:01.250Z');
  });

  it('URIs: root, dataspace, 2.x objects and 1.x hierarchies', () => {
    expect(objectUri('witsml20', 'Well', 'abc')).toBe('eml:///witsml20.Well(abc)');
    expect(objectUri('witsml21', 'ChannelSet', 'abc', 'rig-1')).toBe("eml:///dataspace('rig-1')/witsml21.ChannelSet(abc)");
    expect(witsml1xLogUri('W-1', 'B-1', 'L-1')).toBe('eml:///witsml14.well(W-1)/witsml14.wellbore(B-1)/witsml14.log(L-1)');
    expect(parseEtp12Uri("eml:///dataspace('a''b')/witsml20.Well(uuid=x)/witsml20.Wellbore(y)?q=1")).toEqual({ dataspace: "a'b", segments: [{ family: 'witsml20', type: 'Well', id: 'x' }, { family: 'witsml20', type: 'Wellbore', id: 'y' }], query: 'q=1' });
    expect(dataObjectTypeOf('eml:///witsml14.well(W/1)/witsml14.log(L)')).toBe('witsml14.log');
    expect(parseEtp12Uri('eml://witsml14/well(x)')).toBeUndefined();
  });
});

describe('ETP 1.2 client against the in-memory store', () => {
  const store = new Etp12Store({ maxChunkBytes: 1024, maxItemsPerPart: 100, maxResourcesPerPart: 2, credentials: { username: 'rig', password: 'pw' } });
  let url = '';
  const wellUri = 'eml:///witsml20.Well(w1)';
  const wellboreUri = 'eml:///witsml20.Wellbore(wb1)';
  const setUri = 'eml:///witsml20.ChannelSet(cs1)';
  const t0 = isoToEtp12Time('2026-10-25T08:00:00Z');
  let ropId = 0;
  let wobId = 0;

  beforeAll(async () => {
    store.addObject({ uri: wellUri, name: 'Noor-01', data: '<Well uuid="w1"><Citation><Title>Noor-01</Title></Citation></Well>', active: true });
    store.addObject({ uri: wellboreUri, name: 'Noor-01-WB1', parent: wellUri, data: '<Wellbore uuid="wb1"/>' });
    store.addObject({ uri: 'eml:///witsml20.Trajectory(tj1)', name: 'TRAJ', parent: wellboreUri, data: `<Trajectory uuid="tj1">${'<TrajectoryStation/>'.repeat(300)}</Trajectory>` });
    store.addObject({ uri: setUri, name: 'TIME-LOG', parent: wellboreUri, data: '<ChannelSet uuid="cs1"/>', active: true });
    ropId = store.addChannel({ id: 0, uri: 'eml:///witsml20.Channel(rop)', name: 'ROP', uom: 'm/h', parent: setUri, data: Array.from({ length: 250 }, (_, i) => ({ index: t0 + i * 1_000_000, value: 10 + i })) });
    wobId = store.addChannel({ id: 0, uri: 'eml:///witsml20.Channel(wob)', name: 'WOB', uom: 'kN', parent: setUri, data: Array.from({ length: 250 }, (_, i) => ({ index: t0 + i * 1_000_000, value: 50 + i }), undefined) });
    const port = await store.listen(0);
    url = `ws://127.0.0.1:${port}/etp`;
  });

  afterAll(async () => {
    await store.close();
  });

  it('refuses bad credentials and reports what the server speaks', async () => {
    const bad = new Etp12Client({ url, username: 'rig', password: 'wrong', timeoutMs: 2000 });
    await expect(bad.connect()).rejects.toBeInstanceOf(EtpError);
    const caps = await fetchServerCapabilities(url, { username: 'rig', password: 'pw' });
    expect(caps.versions).toEqual(['etp12.energistics.org']);
    expect(caps.supportedProtocols?.map((p) => p.name)).toContain('ChannelSubscribe');
    expect(caps.supportedCompression).toEqual(['gzip']);
  });

  it('opens a gzip session, discovers, reads objects (chunked), writes and deletes', async () => {
    const c = new Etp12Client({ url, username: 'rig', password: 'pw', pingIntervalMs: 0 });
    const s = await c.connect();
    expect(s.compression).toBe('gzip');
    expect(s.sessionId).toMatch(/^[0-9a-f-]{36}$/);
    expect(s.protocols.map((p) => p.name).sort()).toEqual(['ChannelDataLoad', 'ChannelSubscribe', 'Dataspace', 'Discovery', 'Store', 'SupportedTypes']);
    expect(c.supports(ETP12_PROTOCOLS.Store)).toBe(true);
    expect(c.supports(ETP12_PROTOCOLS.GrowingObject)).toBe(false);

    expect((await c.getDataspaces()).map((d) => d.uri)).toEqual(['eml:///']);
    expect(await c.getSupportedTypes()).toEqual([{ dataObjectType: 'witsml20.Well', objectCount: 1, relationshipKind: 'Primary' }]);

    const wells = await c.getResources('eml:///', { countObjects: true });
    expect(wells).toHaveLength(1);
    expect(wells[0]).toMatchObject({ uri: wellUri, name: 'Noor-01', dataObjectType: 'witsml20.Well', targetCount: 1, activeStatus: 'Active' });
    // 3 children with 2 per part → two multi-part messages joined.
    const underWellbore = await c.getResources(wellboreUri);
    expect(underWellbore.map((r) => r.dataObjectType).sort()).toEqual(['witsml20.ChannelSet', 'witsml20.Trajectory']);
    const channels = await c.getResources(setUri, { dataObjectTypes: ['witsml20.Channel'] });
    expect(channels.map((r) => r.name).sort()).toEqual(['ROP', 'WOB']);
    expect(await c.getResources(setUri, { scope: 'sources' })).toMatchObject([{ uri: wellboreUri }]);
    await expect(c.getResources('eml:///witsml20.Well(nope)')).rejects.toMatchObject({ code: 11 });

    const { objects, errors } = await c.getDataObjects([wellUri, 'eml:///witsml20.Trajectory(tj1)', 'eml:///witsml20.Well(missing)']);
    expect(objects.get(wellUri)?.data).toContain('<Title>Noor-01</Title>');
    expect(objects.get('eml:///witsml20.Trajectory(tj1)')?.data.length).toBe(`<Trajectory uuid="tj1">${'<TrajectoryStation/>'.repeat(300)}</Trajectory>`.length); // 6 chunks of 1 KiB
    expect(errors['eml:///witsml20.Well(missing)']).toMatchObject({ code: 11 });

    const put = await c.putDataObjects([{ uri: 'eml:///witsml20.Well(w2)', name: 'Noor-02', data: '<Well uuid="w2"/>' }]);
    expect(put).toEqual([{ uri: 'eml:///witsml20.Well(w2)', ok: true, error: undefined, created: [], deleted: [] }]);
    expect((await c.getResources('eml:///')).map((r) => r.name).sort()).toEqual(['Noor-01', 'Noor-02']);
    const del = await c.deleteDataObjects(['eml:///witsml20.Well(w2)', 'eml:///witsml20.Well(w3)']);
    expect(del.deleted).toEqual(['eml:///witsml20.Well(w2)']);
    expect(del.errors['eml:///witsml20.Well(w3)']).toMatchObject({ code: 11 });
    expect(c.stats.messagesIn).toBeGreaterThan(10);
    await c.close();
    expect(c.isClosed).toBe(true);
  });

  it('describes channels, replays history, streams live pushes and unsubscribes', async () => {
    const c = new Etp12Client({ url, username: 'rig', password: 'pw', pingIntervalMs: 0 });
    await c.connect();
    const meta = await c.getChannelMetadata([setUri]);
    expect(meta.map((m) => m.name).sort()).toEqual(['ROP', 'WOB']);
    const rop = meta.find((m) => m.name === 'ROP')!;
    expect(rop).toMatchObject({ id: ropId, uom: 'm/h', dataKind: 'typeDouble', status: 'Active' });
    expect(rop.indexes[0]).toMatchObject({ kind: 'DateTime', uom: 'us', start: t0, end: t0 + 249 * 1_000_000 });

    const received: DataItem12[] = [];
    c.onData((items) => received.push(...items));
    // From an index: 250 values each across 2 channels = 500 items, in parts of 100.
    const ok = await c.subscribe([{ channelId: ropId, startIndex: t0 + 240 * 1_000_000 }, { channelId: wobId, latestCount: 3 }]);
    expect(ok.sort()).toEqual([ropId, wobId].sort());
    await waitFor(() => received.length >= 13);
    expect(received.filter((d) => d.channelId === ropId).map((d) => d.value)).toEqual([250, 251, 252, 253, 254, 255, 256, 257, 258, 259]);
    expect(received.filter((d) => d.channelId === wobId).map((d) => etp12TimeToIso(d.index))).toEqual(['2026-10-25T08:04:07.000Z', '2026-10-25T08:04:08.000Z', '2026-10-25T08:04:09.000Z']);

    received.length = 0;
    store.append([{ channelId: ropId, index: t0 + 250 * 1_000_000, value: 260 }, { channelId: wobId, index: t0 + 250 * 1_000_000, value: 300 }]);
    await waitFor(() => received.length >= 2);
    expect(received.map((d) => [d.channelId, d.value])).toEqual([[ropId, 260], [wobId, 300]]);

    const history = await c.getRanges([{ channelIds: [ropId, wobId], start: t0, end: t0 + 149 * 1_000_000 }]);
    expect(history).toHaveLength(300);
    expect(history[0]).toMatchObject({ channelId: ropId, index: t0, value: 10 });

    await c.unsubscribe([ropId]);
    received.length = 0;
    store.append([{ channelId: ropId, index: t0 + 251 * 1_000_000, value: 261 }, { channelId: wobId, index: t0 + 251 * 1_000_000, value: 301 }]);
    await waitFor(() => received.length >= 1);
    await new Promise((r) => setTimeout(r, 30));
    expect(received.map((d) => d.channelId)).toEqual([wobId]);
    await expect(c.subscribe([{ channelId: 9999 }])).rejects.toMatchObject({ code: 6001 });
    await c.close();
  });

  it('loads data into the store through ChannelDataLoad and a subscriber sees it', async () => {
    const writer = new Etp12Client({ url, username: 'rig', password: 'pw', pingIntervalMs: 0 });
    const reader = new Etp12Client({ url, username: 'rig', password: 'pw', pingIntervalMs: 0 });
    await Promise.all([writer.connect(), reader.connect()]);
    const opened = await writer.openChannels([{ requestId: 1, uri: 'eml:///witsml20.Channel(rop)' }, { requestId: 2, uri: 'eml:///witsml20.Channel(gas)' }]);
    expect(opened.map((o) => o.metadata.name)).toEqual(['ROP', 'gas']);
    const gasId = opened[1].metadata.id;
    const seen: DataItem12[] = [];
    reader.onData((items) => seen.push(...items));
    await reader.getChannelMetadata(['eml:///witsml20.Channel(gas)']);
    await reader.subscribe([{ channelId: gasId }]);
    await writer.sendChannelData([{ channelId: gasId, index: t0, indexes: [t0], value: 1.5 }]);
    await waitFor(() => seen.length >= 1);
    expect(seen[0]).toMatchObject({ channelId: gasId, index: t0, value: 1.5 });
    await writer.closeChannels([gasId]);
    await Promise.all([writer.close(), reader.close()]);
  });

  it('notices a dead peer: a dropped connection rejects pending requests and fires onClose', async () => {
    const c = new Etp12Client({ url, username: 'rig', password: 'pw', pingIntervalMs: 0, timeoutMs: 3000 });
    await c.connect();
    let closed: [number, string] | undefined;
    c.onClose((code, reason) => (closed = [code, reason]));
    store.dropAllConnections();
    await waitFor(() => closed !== undefined);
    expect(c.isClosed).toBe(true);
    await expect(c.getDataspaces()).rejects.toMatchObject({ code: 8 });
  });

  it('keepalive: a server that never answers Ping is closed within the deadline', async () => {
    const silent = new Etp12Store({ protocols: [ETP12_PROTOCOLS.Discovery] });
    // Swallow pings by handling messages before the store does: easiest is a store whose Pong is suppressed.
    (silent as unknown as { send: (...a: unknown[]) => void }).send = ((orig) =>
      function (this: unknown, s: unknown, name: string, ...rest: unknown[]) {
        if (name === 'Core.Pong') return;
        return orig.call(this, s, name, ...rest);
      })((silent as unknown as { send: (...a: unknown[]) => void }).send);
    const port = await silent.listen(0);
    const c = new Etp12Client({ url: `ws://127.0.0.1:${port}/`, pingIntervalMs: 100, timeoutMs: 150 });
    await c.connect();
    let reason = '';
    c.onClose((_, r) => (reason = r));
    await waitFor(() => c.isClosed, 2000);
    expect(reason).toMatch(/Pong/);
    await silent.close();
  });
});

async function waitFor(cond: () => boolean, ms = 3000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 5));
  }
}

describe('ETP 1.2 session negotiation of data object types', () => {
  const store = new Etp12Store({ supportedDataObjects: ['witsml21.*', 'eml23.*'] });
  let url = '';
  beforeAll(async () => {
    url = `ws://127.0.0.1:${await store.listen(0)}/`;
  });
  afterAll(() => store.close());

  it('the well-known document lists everything the store serves', async () => {
    const caps = await fetchServerCapabilities(url);
    expect(caps.supportedDataObjects).toEqual(['witsml21.*', 'eml23.*']);
  });

  it('OpenSession keeps only the types both sides listed, resolving family wildcards', async () => {
    const etp = new Etp12Client({ url, supportedDataObjects: ['witsml21.Well', 'witsml21.ChannelSet', 'resqml20.*'], pingIntervalMs: 0 });
    const session = await etp.connect();
    expect(session.supportedDataObjects.map((d) => d.type)).toEqual(['witsml21.Well', 'witsml21.ChannelSet']);
    await etp.close();
  });

  it('a client offering a whole family gets the family back; one offering none gets the full list', async () => {
    const a = new Etp12Client({ url, supportedDataObjects: ['witsml21.*', 'witsml14.*'], pingIntervalMs: 0 });
    expect((await a.connect()).supportedDataObjects.map((d) => d.type)).toEqual(['witsml21.*']);
    await a.close();
    const b = new Etp12Client({ url, supportedDataObjects: [], pingIntervalMs: 0 });
    expect((await b.connect()).supportedDataObjects.map((d) => d.type)).toEqual(['witsml21.*', 'eml23.*']);
    await b.close();
  });
});

describe('Avro long edges', () => {
  it('every integer up to ±2^53 round-trips, with the reference zig-zag bytes at the edges', () => {
    const edges = [0, 1, -1, 63, 64, -64, -65, 127, -128, 2 ** 31 - 1, -(2 ** 31), 2 ** 52 - 1, 2 ** 52, -(2 ** 52), 2 ** 52 + 1, -(2 ** 52) - 1, 2 ** 53 - 1, -(2 ** 53) + 1, 2 ** 53, -(2 ** 53)];
    const w = new AvroWriter();
    for (const v of edges) w.long(v);
    const r = new AvroReader(w.bytes());
    expect(edges.map(() => r.long())).toEqual(edges);
    // zig-zag(-(2^53 - 1)) = 2^54 - 3: seven 0xff-ish bytes then 0x1f; the first byte is 0xfd, not 0xfc.
    const one = new AvroWriter();
    one.long(-(2 ** 53) + 1);
    expect([...one.bytes()]).toEqual([0xfd, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x1f]);
    const max = new AvroWriter();
    max.long(2 ** 53 - 1);
    expect([...max.bytes()]).toEqual([0xfe, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x1f]);
  });
});

describe('fastavro cross-check (fixtures/fastavro.json, written by tools/interop/avro_fastavro_check.py)', () => {
  interface Case {
    kind: 'body' | 'frame';
    name: string;
    record: string;
    write: unknown;
    header?: EtpHeader;
    extension?: Record<string, unknown> | null;
    bytes: string;
    decoded: unknown;
  }
  const fixture = JSON.parse(readFileSync(new URL('./fixtures/fastavro.json', import.meta.url), 'utf8')) as { fastavro: string; cases: Case[] };

  /** Fixture markers → codec values: { $bytes }, { $num }, { $branch, value }. */
  const toCodec = (v: unknown): unknown => {
    if (v === null || typeof v !== 'object') return v;
    if (Array.isArray(v)) return v.map(toCodec);
    const o = v as Record<string, unknown>;
    if (typeof o.$bytes === 'string') return new Uint8Array(Buffer.from(o.$bytes, 'base64'));
    if (typeof o.$num === 'string') return Number(o.$num);
    if (typeof o.$branch === 'string') return { $branch: o.$branch, value: toCodec(o.value) };
    return Object.fromEntries(Object.entries(o).map(([k, x]) => [k, toCodec(x)]));
  };
  const fromCodec = (v: unknown): unknown => {
    if (v === null || v === undefined) return null;
    if (typeof v === 'number') return Number.isNaN(v) ? { $num: 'NaN' } : v === Infinity ? { $num: 'Infinity' } : v === -Infinity ? { $num: '-Infinity' } : v === 0 ? 0 : v;
    if (typeof v !== 'object') return v;
    if (v instanceof Uint8Array) return { $bytes: Buffer.from(v).toString('base64') };
    if (Array.isArray(v)) return v.map(fromCodec);
    return Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, x]) => [k, fromCodec(x)]));
  };

  it('has the 20 cases and a ChannelData of a few hundred items', () => {
    expect(fixture.cases).toHaveLength(20);
    expect(fixture.cases.some((c) => c.name === 'ChannelSubscribe.ChannelData' && (c.decoded as { data: unknown[] }).data.length > 300)).toBe(true);
  });

  it('encodes every case to exactly the bytes fastavro wrote', () => {
    for (const c of fixture.cases) {
      const expected = Buffer.from(c.bytes, 'base64');
      let ours: Uint8Array;
      if (c.kind === 'body') {
        const w = new AvroWriter();
        compile(c.record, registry).write(w, toCodec(c.write));
        ours = w.bytes();
      } else {
        const h = c.header!;
        ours = encodeMessage12(c.name, toCodec(c.write), { correlationId: h.correlationId, messageId: h.messageId, messageFlags: h.messageFlags & ~FLAGS.HEADER_EXTENSION }, c.extension ? { extension: c.extension } : {});
      }
      expect(Buffer.from(ours).equals(expected), `${c.kind} ${c.name}`).toBe(true);
    }
  });

  it('decodes the bytes fastavro wrote to the values fastavro read', () => {
    for (const c of fixture.cases) {
      const bytes = new Uint8Array(Buffer.from(c.bytes, 'base64'));
      if (c.kind === 'body') {
        expect(fromCodec(compile(c.record, registry).read(new AvroReader(bytes))), c.name).toEqual(c.decoded);
      } else {
        const m = decodeMessage12(bytes);
        expect(m.name).toBe(c.name);
        expect(m.header).toEqual(c.header);
        expect(m.extension ?? null).toEqual(c.extension ?? null);
        expect(fromCodec(m.body), c.name).toEqual(c.decoded);
      }
    }
  });
});
