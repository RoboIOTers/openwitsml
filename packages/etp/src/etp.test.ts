import { describe, expect, it } from 'vitest';
import { AvroReader, AvroRegistry, AvroWriter, decode, encode } from './avro.js';
import { decodeMessage, encodeMessage, etpDepth, etpTimeToIso } from './client.js';
import { ETP11_MESSAGES } from './schema-v11.js';

describe('Avro', () => {
  it('zig-zag longs are exact beyond 32 bits (ETP microsecond times)', () => {
    for (const v of [0, 1, -1, 63, -64, 64, 300, -300, 2 ** 31, -(2 ** 31) - 1, 1_761_400_000_000_000, -(2 ** 52), 2 ** 52 - 1]) {
      const w = new AvroWriter();
      w.long(v);
      expect(new AvroReader(w.bytes()).long()).toBe(v);
    }
    const w = new AvroWriter();
    w.long(1);
    expect([...w.bytes()]).toEqual([2]); // zig-zag 1 → 2
  });

  it('round-trips records, unions, arrays, maps and enums, resolving named references', () => {
    const reg = new AvroRegistry();
    const schema = {
      type: 'record',
      name: 'Outer',
      namespace: 'T',
      fields: [
        { name: 'kind', type: { type: 'enum', name: 'Kind', symbols: ['A', 'B'] } },
        { name: 'v', type: { type: 'record', name: 'Val', fields: [{ name: 'item', type: ['null', 'double', 'long', 'string'] }] } },
        { name: 'again', type: 'T.Val' },
        { name: 'list', type: { type: 'array', items: 'string' } },
        { name: 'm', type: { type: 'map', values: 'T.Val' } },
      ],
    };
    reg.register(schema);
    const value = { kind: 'B', v: { item: 1.5 }, again: { item: { $branch: 'long', value: 42 } }, list: ['x', 'yz'], m: { a: { item: null }, b: { item: 'txt' } } };
    const bytes = encode(schema, value, reg).bytes();
    expect(decode(schema, new AvroReader(bytes), reg)).toEqual({ kind: 'B', v: { item: 1.5 }, again: { item: 42 }, list: ['x', 'yz'], m: { a: { item: null }, b: { item: 'txt' } } });
  });
});

describe('ETP 1.1 messages', () => {
  it('has the catalogue from the DevKit', () => {
    expect(ETP11_MESSAGES['Core.RequestSession']).toMatchObject({ protocol: 0, type: 1 });
    expect(ETP11_MESSAGES['ChannelStreaming.ChannelData']).toMatchObject({ protocol: 1, type: 3 });
    expect(Object.keys(ETP11_MESSAGES)).toHaveLength(54);
  });

  it('encodes a RequestSession and decodes it back with its header', () => {
    const bytes = encodeMessage(
      'Core.RequestSession',
      {
        applicationName: 'OpenWITSML',
        applicationVersion: '0.1.0',
        requestedProtocols: [{ protocol: 1, protocolVersion: { major: 1, minor: 1, revision: 0, patch: 0 }, role: 'producer', protocolCapabilities: { maxDataItems: { item: { $branch: 'int', value: 1000 } } } }],
        supportedObjects: [],
      },
      { correlationId: 0, messageId: 7, messageFlags: 0 },
    );
    const m = decodeMessage(bytes);
    expect(m.name).toBe('Core.RequestSession');
    expect(m.header).toEqual({ protocol: 0, messageType: 1, correlationId: 0, messageId: 7, messageFlags: 0 });
    expect(m.body).toMatchObject({ applicationName: 'OpenWITSML', requestedProtocols: [{ protocol: 1, role: 'producer', protocolCapabilities: { maxDataItems: { item: 1000 } } }] });
  });

  it('decodes channel data with microsecond time indexes', () => {
    const t = Date.parse('2026-10-25T08:00:01Z') * 1000;
    const bytes = encodeMessage(
      'ChannelStreaming.ChannelData',
      { data: [{ indexes: [t], channelId: 3, value: { item: 1250.5 }, valueAttributes: [] }, { indexes: [t], channelId: 4, value: { item: 'N/A' }, valueAttributes: [] }] },
      { correlationId: 0, messageId: 99, messageFlags: 0 },
    );
    const m = decodeMessage(bytes);
    const data = m.body.data as Array<{ channelId: number; indexes: number[]; value: { item: unknown } }>;
    expect(data.map((d) => [d.channelId, etpTimeToIso(d.indexes[0]), d.value.item])).toEqual([
      [3, '2026-10-25T08:00:01.000Z', 1250.5],
      [4, '2026-10-25T08:00:01.000Z', 'N/A'],
    ]);
    expect(etpDepth(125050, 2)).toBe(1250.5);
  });
});
