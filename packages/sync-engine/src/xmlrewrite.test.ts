import { describe, expect, it } from 'vitest';
import { rewriteObjectDocument } from './xmlrewrite.js';

const WELL = `<?xml version="1.0" encoding="utf-8"?>
<wells xmlns="http://www.witsml.org/schemas/1series" version="1.4.1.1">
  <well uid="Noor-01">
    <name>Noor-01</name>
    <field>Example Field</field>
    <country>India</country>
    <timeZone>+05:30</timeZone>
    <commonData>
      <dTimCreation>2026-10-24T16:46:21.37+00:00</dTimCreation>
      <dTimLastChange>2026-10-24T16:46:21.37+00:00</dTimLastChange>
      <itemState>actual</itemState>
      <comments>Seed &amp; test</comments>
    </commonData>
  </well>
</wells>`;

const WELLBORE = `<wellbores xmlns="http://www.witsml.org/schemas/1series" version="1.4.1.1"><wellbore uidWell="Noor-01" uid="Noor-01-WB1"><nameWell>Noor-01</nameWell><name>Noor-01 WB1</name><md uom="m">1250</md></wellbore></wellbores>`;

describe('rewriteObjectDocument', () => {
  it('re-uids and renames a well while preserving element order and stripping server timestamps', () => {
    const out = rewriteObjectDocument(WELL, 'well', { uid: 'Noor-01-TOWN', name: 'Noor-01 (town)' });
    expect(out).toContain('<well uid="Noor-01-TOWN">');
    expect(out).toContain('<name>Noor-01 (town)</name>');
    expect(out).not.toContain('dTimCreation');
    expect(out).not.toContain('dTimLastChange');
    expect(out).toContain('<itemState>actual</itemState>');
    expect(out).toContain('<comments>Seed &amp; test</comments>');
    expect(out.indexOf('<name>')).toBeLessThan(out.indexOf('<field>'));
    expect(out.indexOf('<country>')).toBeLessThan(out.indexOf('<timeZone>'));
    expect(out).toContain('xmlns="http://www.witsml.org/schemas/1series"');
    expect(out).not.toContain('<?xml');
  });

  it('rewrites parent pointers on a wellbore and keeps measure attributes', () => {
    const out = rewriteObjectDocument(WELLBORE, 'wellbore', { uidWell: 'TW', uid: 'TB', nameWell: 'Town Well', name: 'Town WB' });
    expect(out).toContain('<wellbore uidWell="TW" uid="TB">');
    expect(out).toContain('<nameWell>Town Well</nameWell>');
    expect(out).toContain('<name>Town WB</name>');
    expect(out).toContain('<md uom="m">1250</md>');
  });

  it('rejects documents without the expected object', () => {
    expect(() => rewriteObjectDocument(WELLBORE, 'well', { uid: 'x' })).toThrow(/no <well> element/);
  });
});
