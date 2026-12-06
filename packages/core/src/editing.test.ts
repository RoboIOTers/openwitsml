import { describe, expect, it } from 'vitest';
import { newObjectTemplate, parseElementTree, planUpdate, serializeElementTree, stripServerManaged, validateWriteDocument } from './editing.js';
import { parseCapabilities } from './capabilities.js';

const NS = 'xmlns="http://www.witsml.org/schemas/1series" version="1.4.1.1"';

const LOG_BEFORE = `<?xml version="1.0"?>
<logs ${NS}>
  <log uidWell="W" uidWellbore="B" uid="L">
    <nameWell>W</nameWell>
    <nameWellbore>B</nameWellbore>
    <name>Depth Log</name>
    <objectGrowing>false</objectGrowing>
    <indexType>measured depth</indexType>
    <startIndex uom="m">1</startIndex>
    <indexCurve>DEPT</indexCurve>
    <logCurveInfo uid="DEPT"><mnemonic>DEPT</mnemonic><unit>m</unit><typeLogData>double</typeLogData></logCurveInfo>
    <logCurveInfo uid="GR"><mnemonic>GR</mnemonic><unit>gAPI</unit><curveDescription>Gamma</curveDescription><typeLogData>double</typeLogData></logCurveInfo>
    <logCurveInfo uid="ROP"><mnemonic>ROP</mnemonic><unit>m/h</unit><typeLogData>double</typeLogData></logCurveInfo>
    <commonData><dTimLastChange>2026-10-24T00:00:00Z</dTimLastChange><comments>old</comments></commonData>
  </log>
</logs>`;

describe('element tree', () => {
  it('round-trips order, attributes and escaping', () => {
    const xml = `<a x="1"><b>t &amp; u</b><c/><b uid="2">v</b></a>`;
    const el = parseElementTree(xml);
    expect(el.children.map((c) => c.tag)).toEqual(['b', 'c', 'b']);
    expect(serializeElementTree(el, false)).toBe(`<a x="1"><b>t &amp; u</b><c/><b uid="2">v</b></a>`);
  });
});

describe('planUpdate', () => {
  it('sends only changed leaves, keyed recurring elements and additions', () => {
    const after = LOG_BEFORE.replace('<name>Depth Log</name>', '<name>Depth Log (edited)</name>')
      .replace('<unit>gAPI</unit><curveDescription>Gamma</curveDescription>', '<unit>gAPI</unit><curveDescription>Gamma ray</curveDescription>')
      .replace('<comments>old</comments>', '<comments>old</comments><serviceCategory>LWD</serviceCategory>')
      // server-managed differences must be ignored
      .replace('<startIndex uom="m">1</startIndex>', '<startIndex uom="m">5</startIndex>')
      .replace('2026-10-24T00:00:00Z', '2026-10-25T00:00:00Z');
    const plan = planUpdate(LOG_BEFORE, after);
    expect(plan.deleteXml).toBeNull();
    expect(plan.changes.map((c) => `${c.kind} ${c.path}`)).toEqual(['changed name', 'changed logCurveInfo[GR]/curveDescription', 'added commonData/serviceCategory']);
    const upd = parseElementTree(plan.updateXml as string);
    expect(upd.attrs.version).toBe('1.4.1.1');
    const log = upd.children[0];
    expect(log.attrs).toEqual({ uidWell: 'W', uidWellbore: 'B', uid: 'L' });
    expect(log.children.map((c) => c.tag)).toEqual(['name', 'logCurveInfo', 'commonData']);
    expect(serializeElementTree(log.children[1], false)).toBe('<logCurveInfo uid="GR"><curveDescription>Gamma ray</curveDescription></logCurveInfo>');
  });

  it('turns removals into a partial delete', () => {
    const after = LOG_BEFORE.replace(/<logCurveInfo uid="ROP">.*?<\/logCurveInfo>/, '').replace('<curveDescription>Gamma</curveDescription>', '');
    const plan = planUpdate(LOG_BEFORE, after);
    expect(plan.updateXml).toBeNull();
    const del = parseElementTree(plan.deleteXml as string).children[0];
    expect(serializeElementTree(del, false)).toBe('<log uidWell="W" uidWellbore="B" uid="L"><logCurveInfo uid="GR"><curveDescription/></logCurveInfo><logCurveInfo uid="ROP"/></log>');
    expect(plan.changes.filter((c) => c.kind === 'removed').map((c) => c.path)).toEqual(['logCurveInfo[GR]/curveDescription', 'logCurveInfo[ROP]']);
  });

  it('reports a uom change on a measure and refuses identity changes', () => {
    const b = `<wells ${NS}><well uid="W"><name>W</name><groundElevation uom="m">10</groundElevation></well></wells>`;
    const plan = planUpdate(b, b.replace('uom="m">10', 'uom="ft">32.8'));
    expect(plan.changes[0]).toMatchObject({ kind: 'changed', path: 'groundElevation', before: '10 [uom=m]', after: '32.8 [uom=ft]' });
    expect(() => planUpdate(b, b.replace('uid="W"', 'uid="X"'))).toThrow(/identity/);
  });

  it('expands a removed container into its leaves and ignores one holding only server fields (PDS -419)', () => {
    const b = `<wells ${NS}><well uid="W"><name>W</name><commonData><dTimCreation>t</dTimCreation><dTimLastChange>t</dTimLastChange></commonData></well></wells>`;
    expect(planUpdate(b, `<wells ${NS}><well uid="W"><name>W</name></well></wells>`).changes).toEqual([]);
    const withComments = b.replace('<dTimCreation>', '<comments>c</comments><dTimCreation>');
    const plan = planUpdate(withComments, `<wells ${NS}><well uid="W"><name>W</name></well></wells>`);
    expect(serializeElementTree(parseElementTree(plan.deleteXml as string).children[0], false)).toBe('<well uid="W"><commonData><comments/></commonData></well>');
    expect(validateWriteDocument('delete', `<wells ${NS}><well uid="W"><commonData/></well></wells>`).issues[0].code).toBe(-419);
  });

  it('returns nothing when only server-managed elements differ', () => {
    const plan = planUpdate(LOG_BEFORE, LOG_BEFORE.replace('<objectGrowing>false</objectGrowing>', '<objectGrowing>true</objectGrowing>'));
    expect(plan).toEqual({ updateXml: null, deleteXml: null, changes: [] });
  });
});

describe('validateWriteDocument', () => {
  const caps = parseCapabilities(`<capServers xmlns="http://www.witsml.org/api/141" apiVers="1.4.1"><capServer apiVers="1.4.1">
    <schemaVersion>1.4.1.1</schemaVersion>
    <function name="WMLS_AddToStore"><dataObject maxDataNodes="2" maxDataPoints="100">log</dataObject><dataObject>well</dataObject></function>
    <function name="WMLS_UpdateInStore"><dataObject>log</dataObject></function>
  </capServer></capServers>`);

  it('accepts a valid template', () => {
    const xml = newObjectTemplate('1.4.1.1', 'well', { uid: 'W9', name: 'New well' });
    const r = validateWriteDocument('add', xml, { version: '1.4.1.1', capabilities: caps });
    expect(r.issues.filter((i) => i.level !== 'info')).toEqual([]);
    expect(r.ok).toBe(true);
  });

  it('catches malformed XML, wrong root/namespace, several objects and unsupported functions', () => {
    expect(validateWriteDocument('add', '<wells><well>', {}).issues[0].code).toBe(-409);
    const r = validateWriteDocument('add', `<well xmlns="http://example.com" version="1.4.1.1"><well uid="a"/><well uid="b"/></well>`, { type: 'wellbore', version: '1.4.1.1', capabilities: caps });
    const codes = r.issues.filter((i) => i.level === 'error').map((i) => i.code);
    expect(codes).toEqual(expect.arrayContaining([-401, -403, -424]));
    const two = validateWriteDocument('update', `<wells ${NS}><well uid="a"><name>x</name></well><well uid="b"><name>y</name></well></wells>`, { capabilities: caps });
    expect(two.issues.map((i) => i.code)).toEqual(expect.arrayContaining([-444, -424]));
  });

  it('needs parent uids and recurring-element uids on update', () => {
    const r = validateWriteDocument('update', `<logs ${NS}><log uidWell="W" uid="L"><logCurveInfo><mnemonic>GR</mnemonic></logCurveInfo></log></logs>`, { capabilities: caps });
    expect(r.issues.filter((i) => i.level === 'error').map((i) => i.code)).toEqual([-408, -445]);
  });

  it('enforces GetCap data limits on log writes', () => {
    const xml = `<logs ${NS}><log uidWell="W" uidWellbore="B" uid="L"><name>x</name><logData><mnemonicList>A,B</mnemonicList><data>1,2</data><data>2,3</data><data>3,4</data></logData></log></logs>`;
    const r = validateWriteDocument('add', xml, { capabilities: caps });
    expect(r.issues.find((i) => i.code === -446)?.message).toMatch(/3 data rows exceed .*maxDataNodes=2/);
  });

  it('describes partial and whole deletes', () => {
    expect(validateWriteDocument('delete', `<logs ${NS}><log uidWell="W" uidWellbore="B" uid="L"><logCurveInfo uid="GR"/></log></logs>`).issues[0].message).toMatch(/Partial delete: removes logCurveInfo uid="GR"/);
    expect(validateWriteDocument('delete', `<wells ${NS}><well uid="W"/></wells>`).issues.map((i) => i.message).join(' ')).toMatch(/whole well W.*-432/);
  });
});

describe('templates and stripping', () => {
  it('builds 1.3.1.1 logs with columnIndex and the 131 namespace', () => {
    const xml = newObjectTemplate('1.3.1.1', 'log', { uidWell: 'W', uidWellbore: 'B', uid: 'L', name: 'n' });
    expect(xml).toContain('xmlns="http://www.witsml.org/schemas/131"');
    expect(xml).toContain('<indexCurve columnIndex="1">DEPT</indexCurve>');
    expect(xml).toContain('<columnIndex>2</columnIndex>');
    expect(validateWriteDocument('add', xml, { version: '1.3.1.1' }).ok).toBe(true);
  });

  it('strips server-managed elements but keeps the rest in order', () => {
    const out = stripServerManaged(LOG_BEFORE, 'log');
    expect(out).not.toMatch(/objectGrowing|startIndex|dTimLastChange/);
    expect(out).toMatch(/<name>Depth Log<\/name>[\s\S]*<indexType>[\s\S]*<comments>old<\/comments>/);
  });
});
