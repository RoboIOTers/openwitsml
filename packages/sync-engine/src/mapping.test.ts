import type { Log } from '@openwitsml/core';
import { describe, expect, it } from 'vitest';
import { convertDocument, parseElementTree, parseLogs, validateWriteDocument, type El } from '@openwitsml/core';
import { logDataXml, lookupDictionary, mapBlock, parseDictionaryCsv, planChannels, previewMapping, reconcileWithTarget, targetLogHeaderFromSource, targetLogHeaderXml } from './mapping.js';

const sourceLog: Log = {
  uid: 'TIME-1',
  uidWell: 'W',
  uidWellbore: 'B',
  name: 'Rig Time Log',
  indexType: 'date time',
  indexCurve: 'TIME',
  nullValue: '-999.25',
  curves: [
    { mnemonic: 'TIME', unit: 'unitless', typeLogData: 'date time' },
    { mnemonic: 'DEPT', unit: 'm', typeLogData: 'double', classWitsml: 'bit depth' },
    { mnemonic: 'ROP', unit: 'm/h', typeLogData: 'double' },
    { mnemonic: 'SPP', unit: 'kPa', typeLogData: 'double', curveDescription: 'Standpipe pressure' },
    { mnemonic: 'RPM', unit: 'rpm', typeLogData: 'double' },
  ],
  data: [],
  raw: undefined,
};

const block = {
  mnemonics: ['TIME', 'DEPT', 'ROP', 'SPP', 'RPM'],
  units: ['unitless', 'm', 'm/h', 'kPa', 'rpm'],
  rows: [
    ['2026-10-24T08:00:00Z', '1250', '12.4', '17850', '120'],
    ['2026-10-24T08:00:01Z', '1250.5', '', '-999.25', '121'],
  ],
};

describe('planChannels', () => {
  it('selects, renames and converts per mapping; index curve always first', () => {
    const plan = planChannels(sourceLog, {
      sourceUid: 'TIME-1',
      channels: [
        { source: 'SPP', target: 'SPPA', targetUnit: 'psi' },
        { source: 'DEPT', target: 'BDEP', targetUnit: 'ft' },
        { source: 'RPM', enabled: false },
      ],
    });
    expect(plan.selectAll).toBe(false);
    expect(plan.indexTarget).toBe('TIME');
    expect(plan.columns.map((c) => `${c.source}>${c.target}[${c.targetUnit}]`)).toEqual(['TIME>TIME[unitless]', 'SPP>SPPA[psi]', 'DEPT>BDEP[ft]']);
  });

  it('defaults to all curves 1:1 when no channels are listed', () => {
    const plan = planChannels(sourceLog, { sourceUid: 'TIME-1' });
    expect(plan.selectAll).toBe(true);
    expect(plan.columns.map((c) => c.target)).toEqual(['TIME', 'DEPT', 'ROP', 'SPP', 'RPM']);
  });

  it('writes an explicit target unit in dictionary spelling', () => {
    const plan = planChannels(sourceLog, { sourceUid: 'TIME-1', channels: [{ source: 'ROP', targetUnit: 'FT/HR' }] });
    const rop = plan.columns.find((c) => c.source === 'ROP');
    expect(rop?.targetUnit).toBe('ft/h');
    expect(rop?.convert?.(12.4)).toBeCloseTo(40.6824, 4);
  });

  it('fails fast on unknown curves and impossible conversions', () => {
    expect(() => planChannels(sourceLog, { sourceUid: 'TIME-1', channels: [{ source: 'HKLD' }] })).toThrow(/HKLD.*not on source log/);
    expect(() => planChannels(sourceLog, { sourceUid: 'TIME-1', channels: [{ source: 'ROP', targetUnit: 'psi' }] })).toThrow(/Cannot convert m\/h \(length per time\) to psi \(pressure\)/);
  });
});

describe('mapBlock', () => {
  it('reorders, renames, converts values and leaves nulls / sentinels alone', () => {
    const plan = planChannels(sourceLog, { sourceUid: 'TIME-1', channels: [{ source: 'SPP', target: 'SPPA', targetUnit: 'psi' }, { source: 'ROP', targetUnit: 'ft/h' }] });
    const out = mapBlock(block, plan, '-999.25');
    expect(out.mnemonics).toEqual(['TIME', 'SPPA', 'ROP']);
    expect(out.units).toEqual(['unitless', 'psi', 'ft/h']);
    expect(out.rows[0][0]).toBe('2026-10-24T08:00:00Z');
    expect(Number(out.rows[0][1])).toBeCloseTo(2588.92, 2);
    expect(Number(out.rows[0][2])).toBeCloseTo(40.6824, 3);
    expect(out.rows[1][1]).toBe('-999.25'); // sentinel untouched
    expect(out.rows[1][2]).toBe(''); // null untouched
  });
});

describe('xml builders', () => {
  const ids = { uidWell: 'TW', uidWellbore: 'TB', uid: 'TIME-1', nameWell: 'Town Well', nameWellbore: 'Town WB', name: 'Town Time Log' };

  it('builds a 1.4.1.1 header with mapped curves and no server-computed limits', () => {
    const plan = planChannels(sourceLog, { sourceUid: 'TIME-1', channels: [{ source: 'SPP', target: 'SPPA', targetUnit: 'psi', targetDescription: 'SPP (psi)' }] });
    const xml = targetLogHeaderXml('1.4.1.1', sourceLog, plan, ids);
    expect(xml).toContain('<log uidWell="TW" uidWellbore="TB" uid="TIME-1">');
    expect(xml).toContain('<name>Town Time Log</name>');
    expect(xml).toContain('<indexCurve>TIME</indexCurve>');
    expect(xml).toContain('<logCurveInfo uid="SPPA">');
    expect(xml).toContain('<unit>psi</unit>');
    expect(xml).toContain('<curveDescription>SPP (psi)</curveDescription>');
    expect(xml).not.toContain('startDateTimeIndex');
    expect(xml).not.toContain('<logData>');
  });

  it('builds 1.4.1.1 data with mnemonicList/unitList and 1.3.1.1 data with columnIndex', () => {
    const b = { mnemonics: ['TIME', 'SPPA'], units: ['unitless', 'psi'], rows: [['2026-10-24T08:00:00Z', '2588.92']] };
    const v141 = logDataXml('1.4.1.1', ids, [b], 'date time');
    expect(v141).toContain('<mnemonicList>TIME,SPPA</mnemonicList>');
    expect(v141).toContain('<unitList>unitless,psi</unitList>');
    expect(v141).toContain('<data>2026-10-24T08:00:00Z,2588.92</data>');
    const v131 = logDataXml('1.3.1.1', ids, [b], 'date time');
    expect(v131).toContain('<indexCurve columnIndex="1">TIME</indexCurve>');
    expect(v131).toContain('<columnIndex>2</columnIndex>');
    expect(v131).not.toContain('mnemonicList');
  });
});

describe('targetLogHeaderFromSource', () => {
  const HDR = `<?xml version="1.0"?><logs xmlns="http://www.witsml.org/schemas/1series" version="1.4.1.1"><log uidWell="W" uidWellbore="B" uid="D1">
    <nameWell>W</nameWell><nameWellbore>B</nameWellbore><name>Depth</name><objectGrowing>true</objectGrowing>
    <serviceCompany>Mudlogger</serviceCompany><description>MWD run 3</description>
    <indexType>measured depth</indexType><startIndex uom="m">1000</startIndex><endIndex uom="m">1250</endIndex>
    <stepIncrement uom="m">0.5</stepIncrement><direction>increasing</direction><indexCurve>DEPT</indexCurve>
    <logParam index="1" name="BIT" uom="in">8.5</logParam>
    <logCurveInfo uid="DEPT"><mnemonic>DEPT</mnemonic><unit>m</unit><minIndex uom="m">1000</minIndex><typeLogData>double</typeLogData></logCurveInfo>
    <logCurveInfo uid="GR"><mnemonic>GR</mnemonic><mnemAlias>GAMMA</mnemAlias><unit>gAPI</unit><curveDescription>Gamma</curveDescription><sensorOffset uom="m">12.3</sensorOffset><typeLogData>double</typeLogData></logCurveInfo>
    <logCurveInfo uid="ROP"><mnemonic>ROP</mnemonic><unit>m/h</unit><typeLogData>double</typeLogData></logCurveInfo>
    <commonData><dTimLastChange>2026-10-24T00:00:00Z</dTimLastChange><comments>keep me</comments></commonData>
  </log></logs>`;
  const ids = { uidWell: 'T', uidWellbore: 'TB', uid: 'D1T', nameWell: 'Town', nameWellbore: 'Town WB', name: 'Depth (town)' };
  const parsed = parseLogs(HDR)[0];
  const plan = planChannels(parsed, { sourceUid: 'D1', channels: [{ source: 'DEPT', targetUnit: 'ft' }, { source: 'GR', target: 'GRC' }] });
  const kids = (el: El, tag: string) => el.children.filter((c) => c.tag === tag);

  it('keeps every header field, re-identifies, and applies the channel plan', () => {
    const xml = targetLogHeaderFromSource(HDR, plan, ids);
    const log = parseElementTree(xml).children[0];
    expect(log.attrs).toEqual({ uidWell: 'T', uidWellbore: 'TB', uid: 'D1T' });
    const text = (tag: string) => log.children.find((c) => c.tag === tag)?.text;
    expect([text('nameWell'), text('nameWellbore'), text('name'), text('description'), text('serviceCompany')]).toEqual(['Town', 'Town WB', 'Depth (town)', 'MWD run 3', 'Mudlogger']);
    expect(log.children.find((c) => c.tag === 'stepIncrement')).toMatchObject({ attrs: { uom: 'ft' }, text: '1.640419948' });
    expect(kids(log, 'logParam')).toHaveLength(1);
    expect(xml).not.toMatch(/objectGrowing|startIndex|minIndex|dTimLastChange/);
    expect(xml).toContain('<comments>keep me</comments>');
    const curves = kids(log, 'logCurveInfo');
    expect(curves.map((c) => c.attrs.uid)).toEqual(['DEPT', 'GRC']); // ROP is not in the plan
    const gr = curves[1];
    expect(gr.children.map((g) => g.tag)).toEqual(['mnemonic', 'unit', 'mnemAlias', 'curveDescription', 'sensorOffset', 'typeLogData']); // 1.4.1.1 sequence order
    expect(gr.children.find((g) => g.tag === 'mnemonic')?.text).toBe('GRC');
    expect(curves[0].children.find((g) => g.tag === 'unit')?.text).toBe('ft');
    expect(validateWriteDocument('add', xml, { type: 'log', version: '1.4.1.1' }).issues.filter((i) => i.level === 'error')).toEqual([]);
  });

  it('numbers columns for a 1.3.1.1 source and converts cleanly either way', () => {
    const h131 = convertDocument(HDR, 'log', '1.3.1.1').xml;
    const xml = targetLogHeaderFromSource(h131, plan, ids);
    const log = parseElementTree(xml).children[0];
    expect(log.children.find((c) => c.tag === 'indexCurve')?.attrs).toEqual({ columnIndex: '1' });
    expect(kids(log, 'logCurveInfo').map((c) => c.children.find((g) => g.tag === 'columnIndex')?.text)).toEqual(['1', '2']);
    const to141 = convertDocument(xml, 'log', '1.4.1.1');
    expect(to141.issues.filter((i) => i.level === 'warning')).toEqual([]);
    expect(validateWriteDocument('add', to141.xml, { type: 'log', version: '1.4.1.1' }).issues.filter((i) => i.level === 'error')).toEqual([]);
  });
});

describe('company mnemonic dictionary', () => {
  const dictionary = parseDictionaryCsv(`mnemonic,aliases,unit,description
# rig names on the left of the bar are matched without regard to case
ROPA,ROP|rop_avg,ft/h,Rate of penetration (average)
SPPA,SPP|STANDPIPE,,Standpipe pressure
WOBA,WOB,psi,impossible unit is ignored`);

  it('parses the CSV form', () => {
    expect(dictionary).toHaveLength(3);
    expect(dictionary[0]).toEqual({ mnemonic: 'ROPA', aliases: ['ROP', 'rop_avg'], unit: 'ft/h', description: 'Rate of penetration (average)' });
    expect(lookupDictionary(dictionary, 'standpipe')?.mnemonic).toBe('SPPA');
  });

  it('renames unmapped curves, converts when the unit allows, and lets explicit mappings win', () => {
    const plan = planChannels(sourceLog, { sourceUid: 'TIME-1', useDictionary: true, channels: [] }, dictionary);
    const t = (src: string) => plan.columns.find((c) => c.source === src);
    expect(t('ROP')).toMatchObject({ target: 'ROPA', targetUnit: 'ft/h', description: 'Rate of penetration (average)' });
    expect(t('ROP')?.convert?.(12.4)).toBeCloseTo(40.68, 2);
    expect(t('SPP')).toMatchObject({ target: 'SPPA', targetUnit: 'kPa' });
    expect(t('DEPT')?.target).toBe('DEPT'); // not in the dictionary

    const explicit = planChannels(sourceLog, { sourceUid: 'TIME-1', useDictionary: true, selectAllCurves: true, channels: [{ source: 'ROP', target: 'ROP_TOWN' }] }, dictionary);
    expect(explicit.columns.find((c) => c.source === 'ROP')?.target).toBe('ROP_TOWN');
    expect(explicit.columns.find((c) => c.source === 'SPP')?.target).toBe('SPPA');

    // the screen saves every selected curve as a bare channel: those still take the dictionary name
    const bare = planChannels(sourceLog, { sourceUid: 'TIME-1', useDictionary: true, channels: [{ source: 'ROP' }, { source: 'SPP' }] }, dictionary);
    expect(bare.columns.map((c) => c.target)).toEqual(['TIME', 'ROPA', 'SPPA']);

    const off = planChannels(sourceLog, { sourceUid: 'TIME-1' }, dictionary);
    expect(off.columns.find((c) => c.source === 'ROP')?.target).toBe('ROP');
  });

  it('says what it could not do: an unreachable dictionary unit, a name already taken', () => {
    // WOB is a force (kN on this rig): the dictionary's psi cannot be reached, so the rig unit stays and the plan says so.
    const rig: Log = { ...sourceLog, curves: [...sourceLog.curves, { mnemonic: 'WOB', unit: 'kN', typeLogData: 'double' }, { mnemonic: 'ROP_AVG', unit: 'm/h', typeLogData: 'double' }] };
    const plan = planChannels(rig, { sourceUid: 'TIME-1', useDictionary: true }, dictionary);
    expect(plan.columns.find((c) => c.source === 'WOB')).toMatchObject({ target: 'WOBA', targetUnit: 'kN', via: 'dictionary' });
    expect(plan.notes).toEqual([
      'WOB: dictionary unit psi cannot be reached from the rig unit kN; kept kN',
      'ROP_AVG: dictionary name ROPA is already taken on this log; kept as ROP_AVG',
    ]);
    expect(plan.columns.find((c) => c.source === 'ROP_AVG')).toMatchObject({ target: 'ROP_AVG', via: 'none' });
    expect(plan.columns.find((c) => c.source === 'DEPT')?.via).toBe('none');
  });
});

describe('reconcileWithTarget', () => {
  const spec = { sourceUid: 'TIME-1', channels: [{ source: 'ROP', targetUnit: 'ft/h' }, { source: 'SPP', target: 'SPPA', targetUnit: 'psi' }, { source: 'RPM' }] };

  it('writes the unit the town log already has, and says so', () => {
    const plan = planChannels(sourceLog, spec);
    // Town created SPPA in bar months ago and ROP in m/h; the job's psi and ft/h would mix units in one column.
    const town = { uid: 'TIME-T', curves: [{ mnemonic: 'TIME', unit: 'unitless' }, { mnemonic: 'ROP', unit: 'm/h' }, { mnemonic: 'SPPA', unit: 'bar' }] };
    const fitted = reconcileWithTarget(plan, town);
    const spp = fitted.columns.find((c) => c.target === 'SPPA');
    expect(spp).toMatchObject({ targetUnit: 'bar', via: 'target' });
    expect(spp?.convert?.(17850)).toBeCloseTo(178.5, 3);
    const rop = fitted.columns.find((c) => c.target === 'ROP');
    expect(rop?.targetUnit).toBe('m/h');
    expect(rop?.convert).toBeUndefined();
    expect(fitted.notes).toEqual([
      'ROP: town log TIME-T already has this curve in m/h; writing m/h instead of ft/h',
      'SPPA: town log TIME-T already has this curve in bar; writing bar instead of psi',
    ]);
    // RPM is new on the town log: left as planned.
    expect(fitted.columns.find((c) => c.target === 'RPM')).toMatchObject({ targetUnit: 'rpm', via: 'none' });
    // Same unit in another spelling is not a change.
    expect(reconcileWithTarget(plan, { uid: 'T', curves: [{ mnemonic: 'ROP', unit: 'ft/hr' }] }).notes).toEqual([]);
  });

  it('refuses a town unit the rig unit cannot reach', () => {
    const plan = planChannels(sourceLog, spec);
    expect(() => reconcileWithTarget(plan, { uid: 'TIME-T', curves: [{ mnemonic: 'SPPA', unit: 'm/h' }] })).toThrow(/SPPA: town log TIME-T has it in m\/h, Cannot convert kPa/);
  });
});

describe('previewMapping', () => {
  it('shows the plan, the notes and sample rows as the target would get them', () => {
    const dictionary = parseDictionaryCsv('ROPA,ROP,ft/h,Rate of penetration\nWOBA,WOB,psi,');
    const p = previewMapping(sourceLog, { sourceUid: 'TIME-1', useDictionary: true, channels: [{ source: 'SPP', target: 'SPPA', targetUnit: 'psi' }, { source: 'ROP' }, { source: 'DEPT' }] }, dictionary, block, {
      uid: 'TIME-T',
      curves: [{ mnemonic: 'TIME', unit: 'unitless' }, { mnemonic: 'SPPA', unit: 'bar' }],
    });
    expect(p.error).toBeUndefined();
    expect(p.columns.map((c) => `${c.source} ${c.sourceUnit} → ${c.target} ${c.targetUnit} ${c.via}${c.converted ? ' *' : ''}`)).toEqual([
      'TIME unitless → TIME unitless none',
      'SPP kPa → SPPA bar target *',
      'ROP m/h → ROPA ft/h dictionary *',
      'DEPT m → DEPT m none',
    ]);
    expect(p.wouldAdd).toEqual(['ROPA', 'DEPT']);
    expect(p.notes).toEqual(['SPPA: town log TIME-T already has this curve in bar; writing bar instead of psi']);
    expect(p.sample?.mapped.mnemonics).toEqual(['TIME', 'SPPA', 'ROPA', 'DEPT']);
    expect(p.sample?.mapped.rows[0]).toEqual(['2026-10-24T08:00:00Z', '178.5', '40.6824147', '1250']);
    expect(p.sample?.mapped.rows[1][1]).toBe('-999.25');
  });

  it('reports the error the job would stop with instead of throwing', () => {
    const p = previewMapping(sourceLog, { sourceUid: 'TIME-1', channels: [{ source: 'ROP', targetUnit: 'psi' }] });
    expect(p.columns).toEqual([]);
    expect(p.error).toMatch(/Channel mapping invalid: ROP: Cannot convert m\/h/);
  });
});
