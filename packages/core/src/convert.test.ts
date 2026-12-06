import { describe, expect, it } from 'vitest';
import { convertDocument, documentVersion, schemaTables } from './convert.js';
import { parseElementTree, validateWriteDocument, type El } from './editing.js';

const NS131 = 'xmlns="http://www.witsml.org/schemas/131" version="1.3.1.1"';
const NS141 = 'xmlns="http://www.witsml.org/schemas/1series" version="1.4.1.1"';

const find = (el: El, tag: string): El | undefined => el.children.find((c) => c.tag === tag);
const all = (el: El, tag: string): El[] => el.children.filter((c) => c.tag === tag);
const tags = (el: El) => el.children.map((c) => c.tag);

const LOG131 = `<logs ${NS131}><log uidWell="W" uidWellbore="B" uid="L">
  <nameWell>W</nameWell><nameWellbore>B</nameWellbore><name>Depth</name>
  <objectGrowing>false</objectGrowing><dataRowCount>2</dataRowCount>
  <indexType>measured depth</indexType>
  <indexCurve columnIndex="1">DEPT</indexCurve>
  <logCurveInfo uid="GR"><mnemonic>GR</mnemonic><unit>gAPI</unit><columnIndex>3</columnIndex><typeLogData>double</typeLogData></logCurveInfo>
  <logCurveInfo uid="DEPT"><mnemonic>DEPT</mnemonic><unit>m</unit><columnIndex>1</columnIndex><typeLogData>double</typeLogData></logCurveInfo>
  <logCurveInfo uid="ROP"><mnemonic>ROP</mnemonic><unit>m/h</unit><columnIndex>2</columnIndex><curveDescription>Rate</curveDescription><typeLogData>double</typeLogData></logCurveInfo>
  <logData><data>1000,12.5,60</data><data>1000.5,13,61</data></logData>
  <commonData><comments>c</comments></commonData>
</log></logs>`;

describe('schema tables', () => {
  it('are generated for both versions with the objects a rig client needs', () => {
    for (const v of ['1.3.1.1', '1.4.1.1'] as const) {
      const t = schemaTables(v);
      for (const o of ['well', 'wellbore', 'log', 'trajectory', 'mudLog', 'message', 'rig', 'bhaRun', 'tubular', 'wbGeometry']) expect(t.roots[o], `${v} ${o}`).toBeDefined();
    }
    expect(schemaTables('1.4.1.1').roots.attachment).toBeDefined();
    expect(schemaTables('1.3.1.1').roots.attachment).toBeUndefined();
  });
});

describe('convertDocument 1.3.1.1 → 1.4.1.1', () => {
  it('restructures a log: columnIndex order becomes mnemonicList/unitList', () => {
    const r = convertDocument(LOG131, 'log', '1.4.1.1');
    expect(r.from).toBe('1.3.1.1');
    const root = parseElementTree(r.xml);
    expect(root.attrs).toMatchObject({ xmlns: 'http://www.witsml.org/schemas/1series', version: '1.4.1.1' });
    const log = root.children[0];
    expect(log.attrs).toEqual({ uidWell: 'W', uidWellbore: 'B', uid: 'L' });
    expect(find(log, 'dataRowCount')).toBeUndefined();
    expect(find(log, 'indexCurve')).toEqual({ tag: 'indexCurve', attrs: {}, children: [], text: 'DEPT' });
    expect(r.xml).not.toContain('columnIndex');
    const data = find(log, 'logData') as El;
    expect(find(data, 'mnemonicList')?.text).toBe('DEPT,ROP,GR');
    expect(find(data, 'unitList')?.text).toBe('m,m/h,gAPI');
    expect(all(data, 'data').map((d) => d.text)).toEqual(['1000,12.5,60', '1000.5,13,61']);
    // logCurveInfo keeps header order; children follow the 1.4.1.1 sequence
    expect(all(log, 'logCurveInfo').map((c) => c.attrs.uid)).toEqual(['GR', 'DEPT', 'ROP']);
    expect(tags(log)).toEqual(['nameWell', 'nameWellbore', 'name', 'objectGrowing', 'indexType', 'indexCurve', 'logCurveInfo', 'logCurveInfo', 'logCurveInfo', 'logData', 'commonData']);
    expect(r.issues.filter((i) => i.level === 'warning')).toEqual([]);
    expect(r.issues.find((i) => i.path.endsWith('dataRowCount'))?.level).toBe('info');
    expect(validateWriteDocument('add', r.xml, { type: 'log', version: '1.4.1.1' }).issues.filter((i) => i.level === 'error')).toEqual([]);
  });

  it('renames wellbore mdCurrent/tvdCurrent to md/tvd in sequence position', () => {
    const xml = `<wellbores ${NS131}><wellbore uidWell="W" uid="B"><nameWell>W</nameWell><name>B</name><statusWellbore>active</statusWellbore>
      <mdCurrent uom="m" datum="KB">1250</mdCurrent><tvdCurrent uom="m" datum="KB">1200</tvdCurrent><mdKickoff uom="m">300</mdKickoff></wellbore></wellbores>`;
    const r = convertDocument(xml, 'wellbore', '1.4.1.1');
    const wb = parseElementTree(r.xml).children[0];
    expect(tags(wb)).toEqual(['nameWell', 'name', 'statusWellbore', 'md', 'tvd', 'mdKickoff']);
    expect(find(wb, 'md')).toMatchObject({ attrs: { uom: 'm', datum: 'KB' }, text: '1250' });
    expect(r.issues.map((i) => i.message)).toEqual(expect.arrayContaining(['renamed mdCurrent → md (1.4.1.1)']));
  });

  it('drops enumeration values the target does not have, and says so', () => {
    const xml = `<trajectorys ${NS131}><trajectory uidWell="W" uidWellbore="B" uid="T"><nameWell>W</nameWell><nameWellbore>B</nameWellbore><name>T</name>
      <trajectoryStation uid="S1"><typeTrajStation>magnetic MWD</typeTrajStation><md uom="m">100</md><statusTrajStation>valid</statusTrajStation></trajectoryStation></trajectory></trajectorys>`;
    const r = convertDocument(xml, 'trajectory', '1.4.1.1');
    const st = parseElementTree(r.xml).children[0].children.find((c) => c.tag === 'trajectoryStation') as El;
    expect(tags(st)).toEqual(['typeTrajStation', 'md']);
    expect(r.issues).toContainEqual({ level: 'warning', path: 'trajectory[T]/trajectoryStation[S1]/statusTrajStation', message: 'dropped statusTrajStation="valid": not a 1.4.1.1 TrajStationStatus value' });
  });
});

describe('convertDocument 1.4.1.1 → 1.3.1.1', () => {
  it('round-trips the log back with columnIndex in the 1.3.1.1 sequence', () => {
    const there = convertDocument(LOG131, 'log', '1.4.1.1');
    const back = convertDocument(there.xml, 'log', '1.3.1.1');
    const log = parseElementTree(back.xml).children[0];
    expect(find(log, 'indexCurve')?.attrs).toEqual({ columnIndex: '1' });
    const rop = all(log, 'logCurveInfo').find((c) => c.attrs.uid === 'ROP') as El;
    expect(tags(rop)).toEqual(['mnemonic', 'unit', 'columnIndex', 'curveDescription', 'typeLogData']);
    expect(find(rop, 'columnIndex')?.text).toBe('2');
    expect(all(find(log, 'logData') as El, 'data').map((d) => d.text)).toEqual(['1000,12.5,60', '1000.5,13,61']);
    expect(back.xml).not.toMatch(/mnemonicList|unitList/);
    expect(validateWriteDocument('add', back.xml, { type: 'log', version: '1.3.1.1' }).issues.filter((i) => i.level === 'error')).toEqual([]);
  });

  it('merges several logData blocks into the full column set', () => {
    const xml = `<logs ${NS141}><log uidWell="W" uidWellbore="B" uid="L"><nameWell>W</nameWell><nameWellbore>B</nameWellbore><name>n</name>
      <indexType>measured depth</indexType><indexCurve>DEPT</indexCurve>
      <logCurveInfo uid="DEPT"><mnemonic>DEPT</mnemonic><unit>m</unit><typeLogData>double</typeLogData></logCurveInfo>
      <logCurveInfo uid="A"><mnemonic>A</mnemonic><unit>m</unit><typeLogData>double</typeLogData></logCurveInfo>
      <logCurveInfo uid="B"><mnemonic>B</mnemonic><unit>m</unit><typeLogData>double</typeLogData></logCurveInfo>
      <logData><mnemonicList>DEPT,A</mnemonicList><unitList>m,m</unitList><data>1,10</data></logData>
      <logData><mnemonicList>DEPT,B</mnemonicList><unitList>m,m</unitList><data>2,20</data></logData></log></logs>`;
    const r = convertDocument(xml, 'log', '1.3.1.1');
    const log = parseElementTree(r.xml).children[0];
    expect(all(log, 'logData')).toHaveLength(1);
    expect(all(find(log, 'logData') as El, 'data').map((d) => d.text)).toEqual(['1,10,', '2,,20']);
    expect(all(log, 'logCurveInfo').map((c) => find(c, 'columnIndex')?.text)).toEqual(['1', '2', '3']);
  });

  it('reverses the wellbore rename, drops what 1.3.1.1 lacks, keeps customData as-is', () => {
    const xml = `<wellbores ${NS141}><wellbore uidWell="W" uid="B"><nameWell>W</nameWell><name>B</name><isActive>true</isActive>
      <md uom="m">1250</md><mdBit uom="m">1249</mdBit><customData><rig:note xmlns:rig="urn:x">hi</rig:note></customData></wellbore></wellbores>`;
    const r = convertDocument(xml, 'wellbore', '1.3.1.1');
    const wb = parseElementTree(r.xml).children[0];
    expect(tags(wb)).toEqual(['nameWell', 'name', 'mdCurrent', 'customData']);
    expect(r.issues.find((i) => i.path.endsWith('isActive'))?.level).toBe('info'); // server-managed
    expect(r.issues.find((i) => i.path.endsWith('mdBit'))).toMatchObject({ level: 'warning', message: 'dropped <mdBit>: not in 1.3.1.1 Wellbore' });
    expect(r.xml).toContain('<rig:note xmlns:rig="urn:x">hi</rig:note>');
  });

  it('refuses objects the target version does not have, and passes same-version input through', () => {
    expect(() => convertDocument(`<attachments ${NS141}><attachment uidWell="W" uid="A"/></attachments>`, 'attachment', '1.3.1.1')).toThrow(/does not exist in WITSML 1.3.1.1/);
    expect(convertDocument(LOG131, 'log', '1.3.1.1')).toEqual({ xml: LOG131, from: '1.3.1.1', to: '1.3.1.1', issues: [] });
    expect(documentVersion(`<wells xmlns="http://www.witsml.org/schemas/131"/>`)).toBe('1.3.1.1');
  });
});
