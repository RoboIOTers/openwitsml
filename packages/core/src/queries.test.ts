import { describe, expect, it } from 'vitest';
import { formatOptionsIn, parseOptionsIn } from './optionsIn.js';
import { idOnlyQuery, logDataQuery, logHeaderQuery, logLimitsQuery, trajectoryQuery, wellsQuery } from './queries.js';

describe('query builders', () => {
  it('uses the right namespace and version attribute per schema version', () => {
    expect(wellsQuery('1.4.1.1')).toContain('<wells xmlns="http://www.witsml.org/schemas/1series"');
    expect(wellsQuery('1.4.1.1')).toContain('version="1.4.1.1"');
    expect(wellsQuery('1.3.1.1')).toContain('<wells xmlns="http://www.witsml.org/schemas/131"');
    expect(wellsQuery('1.3.1.1')).toContain('version="1.3.1.1"');
  });

  it('filters active wells only when asked', () => {
    expect(wellsQuery('1.4.1.1', { activeOnly: true })).toContain('<statusWell>active</statusWell>');
    expect(wellsQuery('1.4.1.1')).toContain('<statusWell/>');
  });

  it('spells out ids with empty-string wildcards', () => {
    expect(idOnlyQuery('1.4.1.1', 'trajectory', { uidWell: 'W1', uidWellbore: 'B1' })).toContain('<trajectory uidWell="W1" uidWellbore="B1" uid=""/>');
    expect(idOnlyQuery('1.4.1.1', 'well')).toContain('<well uid=""/>');
    expect(idOnlyQuery('1.3.1.1', 'wellbore', { uidWell: 'W1' })).toContain('<wellbore uidWell="W1" uid=""/>');
  });

  it('adds uid="" only for 1.4.1.1, and uom="" on measures in both versions', () => {
    const h141 = logHeaderQuery('1.4.1.1', { uidWell: 'W', uidWellbore: 'B' });
    const h131 = logHeaderQuery('1.3.1.1', { uidWell: 'W', uidWellbore: 'B' });
    expect(h141).toContain('<logCurveInfo uid="">');
    expect(h141).toContain('<startIndex uom=""/>');
    expect(h141).toContain('<objectGrowing/>');
    expect(h131).toContain('<logCurveInfo>');
    expect(h131).toContain('<startIndex uom=""/>');
    expect(h131).toContain('<minIndex uom=""/>'); // PDS 1.3.1.1: a bare <minIndex/> → -1002
    expect(h131).toContain('<columnIndex/>');
    expect(h131).not.toContain('objectGrowing');
  });

  it('builds a time-indexed open-ended data query with a curve subset', () => {
    const xml = logDataQuery('1.4.1.1', {
      uidWell: 'W',
      uidWellbore: 'B',
      uid: 'L',
      indexType: 'date time',
      startDateTimeIndex: '2026-10-24T00:00:00Z',
      mnemonics: ['ROP', 'WOB'],
    });
    expect(xml).toContain('<indexType>date time</indexType>');
    expect(xml).toContain('<startDateTimeIndex>2026-10-24T00:00:00Z</startDateTimeIndex>');
    expect(xml).toContain('<endDateTimeIndex/>');
    expect(xml).toContain('<logCurveInfo uid="">\n      <mnemonic>ROP</mnemonic>');
    expect(xml).toContain('<mnemonicList/>');
    expect(xml).toContain('<unitList/>');
  });

  it('builds a depth-indexed 1.3.1.1 data query without mnemonicList', () => {
    const xml = logDataQuery('1.3.1.1', { uidWell: 'W', uidWellbore: 'B', uid: 'L', indexType: 'measured depth', startIndex: 1000, endIndex: 1500 });
    expect(xml).toContain('<startIndex>1000</startIndex>');
    expect(xml).toContain('<endIndex>1500</endIndex>');
    expect(xml).not.toContain('mnemonicList');
    expect(xml).toContain('<logData>\n      <data/>\n    </logData>');
    // positional data: the reply's column order comes from the columnIndex the query asks for
    expect(xml).toContain('<logCurveInfo>\n      <mnemonic/>\n      <unit/>\n      <columnIndex/>\n    </logCurveInfo>');
    const some = logDataQuery('1.3.1.1', { uidWell: 'W', uidWellbore: 'B', uid: 'L', indexType: 'measured depth', mnemonics: ['DEPT', 'GR'] });
    expect(some.match(/<columnIndex\/>/g)).toHaveLength(2);
    expect(some).toContain('<mnemonic>GR</mnemonic>');
  });

  it('asks for curve mnemonics in limits queries (spec -461) unless turned off for stores that refuse it', () => {
    expect(logLimitsQuery('1.4.1.1', { uidWell: 'W', uidWellbore: 'B' })).toContain('<logCurveInfo uid="">\n      <mnemonic/>\n      <unit/>\n    </logCurveInfo>');
    expect(logLimitsQuery('1.3.1.1', { uidWell: 'W', uidWellbore: 'B' })).toContain('<logCurveInfo>\n      <mnemonic/>\n      <unit/>\n    </logCurveInfo>');
    expect(logLimitsQuery('1.4.1.1', { uidWell: 'W', uidWellbore: 'B', includeCurveInfo: false })).not.toContain('logCurveInfo');
  });

  it('puts datum on depth coordinates of trajectories in 1.4.1.1', () => {
    expect(trajectoryQuery('1.4.1.1', { uidWell: 'W', uidWellbore: 'B' })).toContain('<md uom="" datum=""/>');
    expect(trajectoryQuery('1.3.1.1', { uidWell: 'W', uidWellbore: 'B' })).toContain('<md uom=""/>');
  });
});

describe('OptionsIn', () => {
  it('formats and parses keyword=value lists', () => {
    expect(formatOptionsIn({ returnElements: 'id-only', maxReturnNodes: 1000, cascadedDelete: true })).toBe('returnElements=id-only;maxReturnNodes=1000;cascadedDelete=true');
    expect(formatOptionsIn(undefined)).toBe('');
    expect(formatOptionsIn('returnElements=all')).toBe('returnElements=all');
    expect(parseOptionsIn('returnElements=all; compressionMethod=gzip')).toEqual({ returnElements: 'all', compressionMethod: 'gzip' });
  });
});
