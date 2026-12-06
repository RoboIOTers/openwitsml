import { describe, expect, it } from 'vitest';
import { parseCapabilities, supportsFunction } from './capabilities.js';
import { parseDocument, parseLogDataBlocks, parseLogs, parseObjectRefs, parseTrajectories, parseWellbores, parseWells } from './parsers.js';

const WELLS_141 = `<?xml version="1.0" encoding="utf-8"?>
<wells xmlns="http://www.witsml.org/schemas/1series" version="1.4.1.1">
  <well uid="W-001"><name>Noor-01</name><field>Jorhat</field><timeZone>+05:30</timeZone><statusWell>active</statusWell>
    <commonData><dTimCreation>2026-01-01T00:00:00Z</dTimCreation></commonData></well>
  <well uid="0042"><name>Legacy</name></well>
</wells>`;

const LOG_141 = `<logs xmlns="http://www.witsml.org/schemas/1series" version="1.4.1.1">
  <log uidWell="W-001" uidWellbore="B-001" uid="TIME">
    <nameWell>Noor-01</nameWell><name>Time Log</name><objectGrowing>true</objectGrowing><dataRowCount>3</dataRowCount>
    <indexType>date time</indexType><startDateTimeIndex>2026-10-24T10:00:00Z</startDateTimeIndex><endDateTimeIndex>2026-10-24T10:00:02Z</endDateTimeIndex>
    <indexCurve>TIME</indexCurve>
    <logCurveInfo uid="TIME"><mnemonic>TIME</mnemonic><unit>unitless</unit><typeLogData>date time</typeLogData></logCurveInfo>
    <logCurveInfo uid="ROP"><mnemonic namingSystem="RIG">ROP</mnemonic><unit>m/h</unit><nullValue>-999.25</nullValue><typeLogData>double</typeLogData></logCurveInfo>
    <logCurveInfo uid="WOB"><mnemonic>WOB</mnemonic><unit>klbf</unit></logCurveInfo>
    <logData>
      <mnemonicList>TIME,ROP,WOB</mnemonicList><unitList>unitless,m/h,klbf</unitList>
      <data>2026-10-24T10:00:00Z,12.5,18.2</data>
      <data>2026-10-24T10:00:01Z,,18.4</data>
    </logData>
    <logData>
      <mnemonicList>TIME,ROP</mnemonicList><unitList>unitless,m/h</unitList>
      <data>2026-10-24T10:00:02Z,13.1</data>
    </logData>
  </log>
</logs>`;

const LOG_131 = `<logs xmlns="http://www.witsml.org/schemas/131" version="1.3.1.1">
  <log uidWell="W-001" uidWellbore="B-001" uid="DEPTH">
    <name>Depth Log</name><indexType>measured depth</indexType>
    <startIndex uom="m">1000</startIndex><endIndex uom="m">1001</endIndex><indexCurve columnIndex="1">DEPT</indexCurve>
    <logCurveInfo><mnemonic>ROP</mnemonic><unit>m/h</unit><columnIndex>2</columnIndex></logCurveInfo>
    <logCurveInfo><mnemonic>DEPT</mnemonic><unit>m</unit><columnIndex>1</columnIndex></logCurveInfo>
    <logData><data>1000,10.1</data><data>1001,10.4</data></logData>
  </log>
</logs>`;

const TRAJ_141 = `<trajectorys xmlns="http://www.witsml.org/schemas/1series" version="1.4.1.1">
  <trajectory uidWell="W-001" uidWellbore="B-001" uid="T1"><name>Def Survey</name><aziRef>grid north</aziRef>
    <trajectoryStation uid="S1"><typeTrajStation>tie in point</typeTrajStation><md uom="m" datum="KB">0</md><tvd uom="m">0</tvd><incl uom="dega">0</incl><azi uom="dega">0</azi></trajectoryStation>
    <trajectoryStation uid="S2"><md uom="m">500</md><tvd uom="m">499.5</tvd><incl uom="dega">2.5</incl><azi uom="dega">135</azi></trajectoryStation>
  </trajectory>
</trajectorys>`;

const CAPS_141 = `<capServers xmlns="http://www.witsml.org/api/141" version="1.4.1.1">
  <capServer apiVers="1.4.1">
    <contact><name>Ops</name><email>ops@example.com</email></contact>
    <description>Test store</description><name>OpenStore</name><vendor>Example</vendor><version>2.1</version>
    <schemaVersion>1.3.1.1,1.4.1.1</schemaVersion>
    <changeDetectionPeriod>60</changeDetectionPeriod>
    <growingTimeoutPeriod dataObject="log">900</growingTimeoutPeriod>
    <growingTimeoutPeriod dataObject="trajectory">3600</growingTimeoutPeriod>
    <maxRequestLatestValues>1000</maxRequestLatestValues>
    <cascadedDeleteOs>true</cascadedDeleteOs>
    <compressionMethod>gzip</compressionMethod>
    <function name="WMLS_GetFromStore"><dataObject maxDataNodes="10000" maxDataPoints="1000000">log</dataObject><dataObject>well</dataObject></function>
    <function name="WMLS_AddToStore"><dataObject>well</dataObject></function>
  </capServer>
</capServers>`;

describe('parseWells', () => {
  it('maps fields and keeps numeric-looking uids as strings', () => {
    const wells = parseWells(WELLS_141);
    expect(wells).toHaveLength(2);
    expect(wells[0]).toMatchObject({ uid: 'W-001', name: 'Noor-01', field: 'Jorhat', timeZone: '+05:30', statusWell: 'active' });
    expect(wells[0].commonData?.dTimCreation).toBe('2026-01-01T00:00:00Z');
    expect(wells[1].uid).toBe('0042');
  });

  it('handles empty result documents', () => {
    expect(parseWells('<wells xmlns="http://www.witsml.org/schemas/1series" version="1.4.1.1"/>')).toEqual([]);
    expect(parseWells('')).toEqual([]);
  });
});

describe('parseLogs', () => {
  it('reads a 1.4.1.1 log with multiple logData blocks and nulls', () => {
    const [log] = parseLogs(LOG_141);
    expect(log.uid).toBe('TIME');
    expect(log.objectGrowing).toBe(true);
    expect(log.dataRowCount).toBe(3);
    expect(log.curves.map((c) => c.mnemonic)).toEqual(['TIME', 'ROP', 'WOB']);
    expect(log.curves[1].nullValue).toBe('-999.25');
    expect(log.data).toHaveLength(2);
    expect(log.data[0].mnemonics).toEqual(['TIME', 'ROP', 'WOB']);
    expect(log.data[0].units).toEqual(['unitless', 'm/h', 'klbf']);
    expect(log.data[0].rows[1]).toEqual(['2026-10-24T10:00:01Z', '', '18.4']);
    expect(log.data[1].rows).toEqual([['2026-10-24T10:00:02Z', '13.1']]);
  });

  it('orders 1.3.1.1 columns by columnIndex', () => {
    const [log] = parseLogs(LOG_131);
    expect(log.startIndex).toEqual({ value: '1000', uom: 'm' });
    expect(log.indexCurve).toBe('DEPT');
    expect(log.data[0].mnemonics).toEqual(['DEPT', 'ROP']);
    expect(log.data[0].units).toEqual(['m', 'm/h']);
    expect(log.data[0].rows).toEqual([['1000', '10.1'], ['1001', '10.4']]);
  });
});

describe('parseTrajectories / parseWellbores / parseObjectRefs', () => {
  it('reads stations with measures', () => {
    const [t] = parseTrajectories(TRAJ_141);
    expect(t.stations).toHaveLength(2);
    expect(t.stations[0].md).toEqual({ value: '0', uom: 'm', datum: 'KB' });
    expect(t.stations[1].azi).toEqual({ value: '135', uom: 'dega' });
  });

  it('extracts identities generically', () => {
    const refs = parseObjectRefs(TRAJ_141);
    expect(refs).toEqual([{ type: 'trajectory', uid: 'T1', uidWell: 'W-001', uidWellbore: 'B-001', name: 'Def Survey', nameWell: undefined, nameWellbore: undefined }]);
    const wb = parseWellbores('<wellbores xmlns="http://www.witsml.org/schemas/131" version="1.3.1.1"><wellbore uidWell="W" uid="B"><name>Main</name></wellbore></wellbores>');
    expect(wb[0]).toMatchObject({ uid: 'B', uidWell: 'W', name: 'Main' });
  });
});

describe('parseCapabilities', () => {
  it('reads a 1.4.1.1 capServers document', () => {
    const caps = parseCapabilities(CAPS_141);
    expect(caps.apiVersion).toBe('1.4.1');
    expect(caps.name).toBe('OpenStore');
    expect(caps.schemaVersions).toEqual(['1.3.1.1', '1.4.1.1']);
    expect(caps.growingTimeoutPeriod).toEqual({ log: 900, trajectory: 3600 });
    expect(caps.maxRequestLatestValues).toBe(1000);
    expect(caps.cascadedDeleteOs).toBe(true);
    expect(caps.functions[0].dataObjects[0]).toEqual({ name: 'log', maxDataNodes: 10000, maxDataPoints: 1000000 });
    expect(supportsFunction(caps, 'WMLS_GetFromStore', 'log')).toBe(true);
    expect(supportsFunction(caps, 'WMLS_AddToStore', 'log')).toBe(false);
    expect(supportsFunction(caps, 'WMLS_DeleteFromStore')).toBe(false);
  });

  it('tolerates an empty capabilities string', () => {
    expect(parseCapabilities('').functions).toEqual([]);
  });
});

describe('long replies', () => {
  it('parses a 5000-row reply whose every line carries &#xD; (PDS) and still bounds DOCTYPE entities', () => {
    const rows = Array.from({ length: 5000 }, (_, i) => `<data>2026-10-01T00:${String(Math.floor(i / 60) % 60).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}Z,${i}</data>&#xD;\n`).join('');
    const xml = `<logs xmlns="http://www.witsml.org/schemas/1series" version="1.4.1.1">&#xD;\n<log uidWell="W" uidWellbore="B" uid="L">&#xD;\n<indexType>date time</indexType><indexCurve>TIME</indexCurve><logCurveInfo uid="TIME"><mnemonic>TIME</mnemonic><unit>unitless</unit></logCurveInfo><logCurveInfo uid="A"><mnemonic>A</mnemonic><unit>m</unit></logCurveInfo><logData><mnemonicList>TIME,A</mnemonicList><unitList>unitless,m</unitList>&#xD;\n${rows}</logData></log></logs>`;
    expect(parseLogs(xml)[0].data[0].rows).toHaveLength(5000);
    // 50 references to a 5000-character entity: 250 000 characters of growth, over the 100 000 cap
    const bomb = `<?xml version="1.0"?><!DOCTYPE x [<!ENTITY a "${'x'.repeat(5000)}">]><logs><log uid="L"><name>${'&a;'.repeat(50)}</name></log></logs>`;
    expect(() => parseLogs(bomb)).toThrow();
  });
});

describe('well location', () => {
  it('reads the first wellLocation (geographic and projected)', () => {
    const [w] = parseWells(`<wells xmlns="http://www.witsml.org/schemas/1series" version="1.4.1.1"><well uid="W"><name>W</name>
      <wellLocation uid="L1"><wellCRS uidRef="WGS84">WGS 84</wellCRS><latitude uom="dega">26.75</latitude><longitude uom="dega">94.2</longitude></wellLocation>
      <wellLocation uid="L2"><wellCRS uidRef="UTM46N">UTM</wellCRS><easting uom="m">520000</easting><northing uom="m">2958000</northing></wellLocation></well></wells>`);
    expect(w.location).toEqual({ latitude: { value: '26.75', uom: 'dega' }, longitude: { value: '94.2', uom: 'dega' }, easting: undefined, northing: undefined, crs: 'WGS84', description: undefined });
    expect(parseWells(`<wells><well uid="X"><name>X</name></well></wells>`)[0].location).toBeUndefined();
  });
});

describe('log data scanning path', () => {
  it('reads prefixed tags, comments, entities and empty blocks the way the tree parser does', () => {
    const xml = `<w:logs xmlns:w="http://www.witsml.org/schemas/1series" version="1.4.1.1">
      <w:log uidWell="W" uidWellbore="B" uid="L"><w:name>Scan</w:name><w:indexType>date time</w:indexType>
        <w:logCurveInfo uid="TIME"><w:mnemonic>TIME</w:mnemonic></w:logCurveInfo><w:logCurveInfo uid="MSG"><w:mnemonic>MSG</w:mnemonic></w:logCurveInfo>
        <w:logData>
          <!-- a comment with <data>never,read</data> inside -->
          <w:mnemonicList>TIME,MSG</w:mnemonicList><w:unitList>unitless,unitless</w:unitList>
          <w:data> 2026-10-24T10:00:00Z,a &amp; b &lt;c&gt; </w:data>&#xD;
          <w:data></w:data>
          <w:data>2026-10-24T10:00:01Z,&#x41;&#66;</w:data>
        </w:logData>
        <w:logData/>
        <w:logData attr="x"><w:mnemonicList>TIME</w:mnemonicList><w:unitList>unitless</w:unitList></w:logData>
        <w:commonData><w:dTimCreation>2026-01-01T00:00:00Z</w:dTimCreation></w:commonData>
      </w:log>
    </w:logs>`;
    const [log] = parseLogs(xml);
    expect(log.name).toBe('Scan');
    expect(log.commonData?.dTimCreation).toBe('2026-01-01T00:00:00Z');
    expect(log.data).toHaveLength(3);
    expect(log.data[0].mnemonics).toEqual(['TIME', 'MSG']);
    expect(log.data[0].rows).toEqual([
      ['2026-10-24T10:00:00Z', 'a & b <c>'],
      ['2026-10-24T10:00:01Z', 'AB'],
    ]);
    expect(log.data[1].rows).toEqual([]);
    expect(log.data[2]).toEqual({ mnemonics: ['TIME'], units: ['unitless'], rows: [] });
  });

  it('matches the tree parser on the fixtures', () => {
    for (const xml of [LOG_141, LOG_131]) {
      const scanned = parseLogs(xml);
      const tree = parseDocument(xml).items.map((l, i) => parseLogDataBlocks(l, scanned[i].curves));
      expect(scanned.map((l) => l.data)).toEqual(tree);
      expect(scanned[0].data.flatMap((b) => b.rows).length).toBeGreaterThan(0);
    }
  });

  it('leaves a document without a closing logData tag to the tree parser', () => {
    const [log] = parseLogs('<logs version="1.4.1.1"><log uid="L"><logData><data>1,2</data></log></logs>');
    expect(log.data[0].rows).toEqual([['1', '2']]);
  });
});
