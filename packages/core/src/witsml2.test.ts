import { describe, expect, it } from 'vitest';
import { indexTypeOf, isWitsml2, parseWitsml2, referenceOf, toLogHeader, typeLogDataOf, witsml2Family, type Channel2, type ChannelSet2, type Log2, type Trajectory2, type Well2, type Wellbore2 } from './witsml2.js';

const NS20 = 'xmlns="http://www.energistics.org/energyml/data/witsmlv2" xmlns:eml="http://www.energistics.org/energyml/data/commonv2" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"';
const NS21 = NS20;

const well20 = `<?xml version="1.0" encoding="UTF-8"?>
<Well ${NS20} uuid="6ba7b810-9dad-11d1-80b4-00c04fd430c8" schemaVersion="2.0" objectVersion="3">
  <eml:Citation><eml:Title>Noor-01</eml:Title><eml:Originator>Example Operator</eml:Originator><eml:Creation>2026-10-01T06:00:00Z</eml:Creation><eml:Format>OpenWITSML</eml:Format><eml:LastUpdate>2026-10-31T09:00:00Z</eml:LastUpdate></eml:Citation>
  <eml:Aliases><eml:Identifier>Noor-1</eml:Identifier><eml:Authority>DGH</eml:Authority></eml:Aliases>
  <NameLegal>Noor-01</NameLegal><NumLicense>PEL-23</NumLicense><Field>Jorhat</Field><Country>India</Country><State>Assam</State><TimeZone>+05:30</TimeZone>
  <Operator>Example Operator</Operator><StatusWell>drilling</StatusWell><PurposeWell>exploration</PurposeWell><FluidWell>gas</FluidWell><DirectionWell>producer</DirectionWell>
  <DTimSpud>2026-10-02T00:00:00Z</DTimSpud><WaterDepth uom="m">0</WaterDepth>
  <GeographicLocationWGS84><Latitude uom="dega">26.75</Latitude><Longitude uom="dega">94.2</Longitude><Crs xsi:type="eml:GeodeticEpsgCrs"><eml:EpsgCode>4326</eml:EpsgCode></Crs></GeographicLocationWGS84>
  <WellheadElevation uom="m" datum="MSL">102.4</WellheadElevation>
</Well>`;

const wellbore21 = `<Wellbore ${NS21} uuid="22222222-2222-4222-8222-222222222222" schemaVersion="2.1">
  <eml:Citation><eml:Title>Noor-01-WB1</eml:Title></eml:Citation>
  <Number>1</Number><StatusWellbore>drilling</StatusWellbore><IsActive>true</IsActive><TypeWellbore>initial</TypeWellbore><Shape>deviated</Shape>
  <Md uom="m" datum="KB">1830.5</Md><Tvd uom="m" datum="KB">1790.2</Tvd><MdBit uom="m">1830.5</MdBit><MdPlanned uom="m">3200</MdPlanned>
  <Well><eml:Uuid>6ba7b810-9dad-11d1-80b4-00c04fd430c8</eml:Uuid><eml:Title>Noor-01</eml:Title><eml:QualifiedType>witsml21.Well</eml:QualifiedType></Well>
</Wellbore>`;

const channelSet20 = `<ChannelSet ${NS20} uuid="33333333-3333-4333-8333-333333333333" schemaVersion="2.0">
  <eml:Citation><eml:Title>TIME-SIM</eml:Title></eml:Citation>
  <Index><IndexType>date time</IndexType><Uom>s</Uom><Direction>increasing</Direction><Mnemonic>TIME</Mnemonic></Index>
  <Channel uuid="44444444-4444-4444-8444-444444444441" schemaVersion="2.0">
    <eml:Citation><eml:Title>Rate of penetration</eml:Title></eml:Citation>
    <Mnemonic>ROP</Mnemonic><DataType>double</DataType><Uom>m/h</Uom><GrowingStatus>active</GrowingStatus><Source>rig simulator</Source>
    <StartIndex xsi:type="TimeIndexValue"><Time>2026-10-31T08:00:00Z</Time></StartIndex><EndIndex xsi:type="TimeIndexValue"><Time>2026-10-31T08:05:00Z</Time></EndIndex>
    <Index><IndexType>date time</IndexType><Uom>s</Uom><Direction>increasing</Direction><Mnemonic>TIME</Mnemonic></Index>
    <PointMetadata><Name>quality</Name><EtpDataType>int</EtpDataType></PointMetadata>
  </Channel>
  <Channel uuid="44444444-4444-4444-8444-444444444442" schemaVersion="2.0">
    <eml:Citation><eml:Title>WOB</eml:Title></eml:Citation>
    <Mnemonic>WOB</Mnemonic><DataType>double</DataType><Uom>kN</Uom><GrowingStatus>active</GrowingStatus>
    <StartIndex xsi:type="TimeIndexValue"><Time>2026-10-31T07:59:00Z</Time></StartIndex><EndIndex xsi:type="TimeIndexValue"><Time>2026-10-31T08:04:00Z</Time></EndIndex>
  </Channel>
  <Data><Data><![CDATA[[["2026-10-31T08:00:00Z", 12.5, 40], ["2026-10-31T08:00:01Z", 12.6, null]]]]></Data></Data>
  <TimeDepth>time</TimeDepth><RunNumber>3</RunNumber><LoggingCompanyName>OpenWITSML</LoggingCompanyName>
  <Wellbore><eml:ContentType>application/x-witsml+xml;version=2.0;type=Wellbore</eml:ContentType><eml:Title>Noor-01-WB1</eml:Title><eml:Uuid>22222222-2222-4222-8222-222222222222</eml:Uuid></Wellbore>
</ChannelSet>`;

const channel21 = `<Channel ${NS21} uuid="44444444-4444-4444-8444-444444444443" schemaVersion="2.1">
  <eml:Citation><eml:Title>GAS</eml:Title></eml:Citation>
  <Mnemonic>GAS</Mnemonic><DataKind>double</DataKind><Uom>%</Uom><IsActive>true</IsActive>
  <Index><IndexKind>measured depth</IndexKind><IndexPropertyKind><eml:Uuid>e1</eml:Uuid><eml:Title>measured depth</eml:Title><eml:QualifiedType>eml23.PropertyKind</eml:QualifiedType></IndexPropertyKind><Uom>m</Uom><Direction>decreasing</Direction><Mnemonic>DEPT</Mnemonic><DatumReference>KB</DatumReference></Index>
  <StartIndex xsi:type="DepthIndexValue"><Depth uom="m">1028.75</Depth></StartIndex><EndIndex xsi:type="DepthIndexValue"><Depth uom="m">1000.5</Depth></EndIndex>
  <DerivedFrom><eml:Uuid>44444444-4444-4444-8444-444444444441</eml:Uuid><eml:QualifiedType>witsml21.Channel</eml:QualifiedType></DerivedFrom>
</Channel>`;

const log20 = `<Log ${NS20} uuid="55555555-5555-4555-8555-555555555555" schemaVersion="2.0"><eml:Citation><eml:Title>Run 3</eml:Title></eml:Citation>${channelSet20.replace(/^<ChannelSet [^>]*uuid/, '<ChannelSet uuid').replace('</ChannelSet>', '</ChannelSet>')}</Log>`;

const trajectory20 = `<Trajectory ${NS20} uuid="66666666-6666-4666-8666-666666666666" schemaVersion="2.0">
  <eml:Citation><eml:Title>Definitive survey</eml:Title></eml:Citation>
  <GrowingStatus>active</GrowingStatus><DTimTrajStart>2026-10-02T00:00:00Z</DTimTrajStart><MdMn uom="m">0</MdMn><MdMx uom="m">1830.5</MdMx><ServiceCompany>Example Services</ServiceCompany><MagDeclUsed uom="dega">-0.4</MagDeclUsed><AziRef>true north</AziRef><Definitive>true</Definitive>
  <TrajectoryStation uid="s1"><DTimStn>2026-10-02T06:00:00Z</DTimStn><TypeTrajStation>tie in point</TypeTrajStation><Md uom="m">0</Md><Tvd uom="m">0</Tvd><Incl uom="dega">0</Incl><Azi uom="dega">0</Azi></TrajectoryStation>
  <TrajectoryStation uid="s2"><TypeTrajStation>magnetic MWD</TypeTrajStation><TypeSurveyTool>MWD</TypeSurveyTool><Md uom="m">1830.5</Md><Tvd uom="m">1790.2</Tvd><Incl uom="dega">12.5</Incl><Azi uom="dega">245.1</Azi><Dls uom="dega/m">0.05</Dls><Valid><MagTotalFieldCalc uom="nT">47320</MagTotalFieldCalc><GravTotalFieldCalc uom="m/s2">9.807</GravTotalFieldCalc></Valid></TrajectoryStation>
  <Wellbore><eml:ContentType>application/x-witsml+xml;version=2.0;type=Wellbore</eml:ContentType><eml:Uuid>22222222-2222-4222-8222-222222222222</eml:Uuid></Wellbore>
</Trajectory>`;

describe('WITSML 2.x parsing', () => {
  it('recognises the energyml namespace and the family from schemaVersion', () => {
    expect(isWitsml2(well20)).toBe(true);
    expect(isWitsml2('<wells xmlns="http://www.witsml.org/schemas/1series" version="1.4.1.1"/>')).toBe(false);
    expect(witsml2Family('2.0')).toBe('witsml20');
    expect(witsml2Family('2.1')).toBe('witsml21');
    expect(witsml2Family(undefined)).toBe('witsml20');
  });

  it('reads a 2.0 Well: citation, aliases, location and measures with datum', () => {
    const w = parseWitsml2(well20) as Well2;
    expect(w.type).toBe('Well');
    expect(w.family).toBe('witsml20');
    expect(w.uuid).toBe('6ba7b810-9dad-11d1-80b4-00c04fd430c8');
    expect(w.objectVersion).toBe('3');
    expect(w.title).toBe('Noor-01');
    expect(w.citation).toMatchObject({ originator: 'Example Operator', creation: '2026-10-01T06:00:00Z', lastUpdate: '2026-10-31T09:00:00Z', format: 'OpenWITSML' });
    expect(w.aliases).toEqual(['Noor-1']);
    expect(w).toMatchObject({ nameLegal: 'Noor-01', numLicense: 'PEL-23', field: 'Jorhat', country: 'India', state: 'Assam', timeZone: '+05:30', operator: 'Example Operator', statusWell: 'drilling', purposeWell: 'exploration', fluidWell: 'gas', directionWell: 'producer', dTimSpud: '2026-10-02T00:00:00Z' });
    expect(w.waterDepth).toEqual({ value: '0', uom: 'm' });
    expect(w.wellheadElevation).toEqual({ value: '102.4', uom: 'm', datum: 'MSL' });
    expect(w.location).toMatchObject({ latitude: { value: '26.75', uom: 'dega' }, longitude: { value: '94.2', uom: 'dega' } });
  });

  it('reads a 2.1 Wellbore with its Well reference (QualifiedType) and depths', () => {
    const wb = parseWitsml2(wellbore21) as Wellbore2;
    expect(wb.type).toBe('Wellbore');
    expect(wb.family).toBe('witsml21');
    expect(wb.title).toBe('Noor-01-WB1');
    expect(wb).toMatchObject({ number: '1', statusWellbore: 'drilling', isActive: true, typeWellbore: 'initial', shape: 'deviated' });
    expect(wb.md).toEqual({ value: '1830.5', uom: 'm', datum: 'KB' });
    expect(wb.mdPlanned).toEqual({ value: '3200', uom: 'm' });
    expect(wb.well).toEqual({ uuid: '6ba7b810-9dad-11d1-80b4-00c04fd430c8', title: 'Noor-01', qualifiedType: 'witsml21.Well', type: 'Well', contentType: undefined, uri: undefined, versionString: undefined });
  });

  it('reads a 2.0 ChannelSet: index, nested channels with start/end, data rows, wellbore reference (ContentType)', () => {
    const cs = parseWitsml2(channelSet20) as ChannelSet2;
    expect(cs.type).toBe('ChannelSet');
    expect(cs.title).toBe('TIME-SIM');
    expect(cs.indexes).toEqual([{ kind: 'date time', uom: 's', direction: 'increasing', mnemonic: 'TIME', datumReference: undefined, propertyKind: undefined }]);
    expect(cs.channels).toHaveLength(2);
    const rop = cs.channels[0];
    expect(rop).toMatchObject({ type: 'Channel', uuid: '44444444-4444-4444-8444-444444444441', title: 'Rate of penetration', mnemonic: 'ROP', dataKind: 'double', uom: 'm/h', growingStatus: 'active', source: 'rig simulator', startIndex: '2026-10-31T08:00:00Z', endIndex: '2026-10-31T08:05:00Z' });
    expect(rop.indexes[0].mnemonic).toBe('TIME');
    expect(rop.pointMetadata).toEqual([{ name: 'quality', etpDataType: 'int', description: undefined }]);
    expect(cs.data?.rows).toEqual([
      ['2026-10-31T08:00:00Z', 12.5, 40],
      ['2026-10-31T08:00:01Z', 12.6, null],
    ]);
    expect(cs).toMatchObject({ timeDepth: 'time', runNumber: '3', loggingCompanyName: 'OpenWITSML' });
    expect(cs.wellbore).toMatchObject({ uuid: '22222222-2222-4222-8222-222222222222', title: 'Noor-01-WB1', type: 'Wellbore' });
  });

  it('reads a 2.1 Channel: DataKind, IsActive, a depth index with property kind, depth start/end, DerivedFrom', () => {
    const c = parseWitsml2(channel21) as Channel2;
    expect(c.family).toBe('witsml21');
    expect(c).toMatchObject({ mnemonic: 'GAS', dataKind: 'double', uom: '%', isActive: true, startIndex: '1028.75', endIndex: '1000.5' });
    expect(c.indexes[0]).toMatchObject({ kind: 'measured depth', uom: 'm', direction: 'decreasing', mnemonic: 'DEPT', datumReference: 'KB' });
    expect(c.indexes[0].propertyKind).toMatchObject({ title: 'measured depth', type: 'PropertyKind' });
    expect(c.derivedFrom).toEqual([{ uuid: '44444444-4444-4444-8444-444444444441', qualifiedType: 'witsml21.Channel', type: 'Channel', title: undefined, contentType: undefined, uri: undefined, versionString: undefined }]);
  });

  it('reads a 2.0 Log with its ChannelSet inside', () => {
    const l = parseWitsml2(log20) as Log2;
    expect(l.type).toBe('Log');
    expect(l.title).toBe('Run 3');
    expect(l.channelSets).toHaveLength(1);
    expect(l.channelSets[0].channels.map((c) => c.mnemonic)).toEqual(['ROP', 'WOB']);
  });

  it('reads a 2.0 Trajectory with stations in the 1.x station shape', () => {
    const t = parseWitsml2(trajectory20) as Trajectory2;
    expect(t.type).toBe('Trajectory');
    expect(t).toMatchObject({ title: 'Definitive survey', growingStatus: 'active', serviceCompany: 'Example Services', aziRef: 'true north', definitive: true });
    expect(t.mdMx).toEqual({ value: '1830.5', uom: 'm' });
    expect(t.magDeclUsed).toEqual({ value: '-0.4', uom: 'dega' });
    expect(t.stations).toHaveLength(2);
    expect(t.stations[1]).toMatchObject({ uid: 's2', typeTrajStation: 'magnetic MWD', typeSurveyTool: 'MWD', md: { value: '1830.5', uom: 'm' }, incl: { value: '12.5', uom: 'dega' }, azi: { value: '245.1', uom: 'dega' }, dls: { value: '0.05', uom: 'dega/m' } });
    expect(t.stations[1].valid).toMatchObject({ magTotalFieldCalc: { value: '47320', uom: 'nT' } });
    expect(t.wellbore?.uuid).toBe('22222222-2222-4222-8222-222222222222');
  });

  it('keeps an unknown witsmlv2 object as the generic shape', () => {
    const o = parseWitsml2(`<BhaRun ${NS20} uuid="77777777-7777-4777-8777-777777777777" schemaVersion="2.0"><eml:Citation><eml:Title>Run 1</eml:Title></eml:Citation><NumStringRun>1</NumStringRun></BhaRun>`);
    expect(o).toMatchObject({ type: 'BhaRun', uuid: '77777777-7777-4777-8777-777777777777', title: 'Run 1', family: 'witsml20' });
    expect((o.raw as Record<string, unknown>).NumStringRun).toBe('1');
    expect(() => parseWitsml2('')).toThrow();
  });

  it('presents a ChannelSet as a 1.x log header', () => {
    const h = toLogHeader(parseWitsml2(channelSet20) as ChannelSet2, { uidWell: 'W', uidWellbore: 'B' });
    expect(h).toMatchObject({ uid: '33333333-3333-4333-8333-333333333333', uidWell: 'W', uidWellbore: 'B', name: 'TIME-SIM', nameWellbore: 'Noor-01-WB1', indexType: 'date time', indexCurve: 'TIME', direction: 'increasing', objectGrowing: true, serviceCompany: 'OpenWITSML', runNumber: '3' });
    expect(h.curves.map((c) => c.mnemonic)).toEqual(['TIME', 'ROP', 'WOB']);
    expect(h.curves[1]).toMatchObject({ unit: 'm/h', typeLogData: 'double', curveDescription: 'Rate of penetration', minDateTimeIndex: '2026-10-31T08:00:00Z', maxDateTimeIndex: '2026-10-31T08:05:00Z' });
    expect(h.startDateTimeIndex).toBe('2026-10-31T07:59:00Z'); // earliest channel start
    expect(h.endDateTimeIndex).toBe('2026-10-31T08:05:00Z'); // latest channel end
    const d = toLogHeader({ ...(parseWitsml2(channelSet20) as ChannelSet2), indexes: [{ kind: 'measured depth', uom: 'ft', mnemonic: 'DEPT', direction: 'decreasing' }], channels: [{ ...(parseWitsml2(channel21) as Channel2) }] });
    expect(d).toMatchObject({ indexType: 'measured depth', indexCurve: 'DEPT', startIndex: { value: '1028.75', uom: 'ft' }, endIndex: { value: '1000.5', uom: 'ft' } });
    expect(d.curves[1].minIndex).toEqual({ value: '1028.75', uom: 'ft' });
    expect(toLogHeader(parseWitsml2(log20) as Log2).uidWellbore).toBe('22222222-2222-4222-8222-222222222222');
    expect(() => toLogHeader({ ...(parseWitsml2(log20) as Log2), channelSets: [] })).toThrow(/no ChannelSet/);
  });

  it('maps index and data kinds to 1.x names', () => {
    expect(indexTypeOf('date time')).toBe('date time');
    expect(indexTypeOf('measured depth')).toBe('measured depth');
    expect(indexTypeOf('true vertical depth')).toBe('vertical depth');
    expect(indexTypeOf('pass indexed depth')).toBe('measured depth');
    expect(indexTypeOf(undefined)).toBeUndefined();
    expect(typeLogDataOf('float')).toBe('double');
    expect(typeLogDataOf('int')).toBe('long');
    expect(typeLogDataOf('bytes')).toBe('bytes');
    expect(referenceOf(undefined)).toBeUndefined();
  });
});
