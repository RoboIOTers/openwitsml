import { describe, expect, it } from 'vitest';
import { canConvert, compatibleUnits, convertValue, converter, knownUnit, normalizeUnit, parseUnit, quantityOf } from './uom.js';

describe('uom', () => {
  it('converts the units a rig streams', () => {
    expect(convertValue(1, 'm', 'ft')).toBeCloseTo(3.28084, 5);
    expect(convertValue(12.4, 'm/h', 'ft/h')).toBeCloseTo(40.6824, 4);
    expect(convertValue(17850, 'kPa', 'psi')).toBeCloseTo(2588.92, 2);
    expect(convertValue(18.2, 'klbf', 'kN')).toBeCloseTo(80.9576, 4);
    expect(convertValue(1.21, 'g/cm3', 'lbm/galUS')).toBeCloseTo(10.0979, 4);
    expect(convertValue(100, 'degC', 'degF')).toBeCloseTo(212, 9);
    expect(convertValue(-40, 'degF', 'degC')).toBeCloseTo(-40, 9);
    expect(convertValue(1000, 'L/min', 'galUS/min')).toBeCloseTo(264.172, 3);
    expect(convertValue(1, 'bbl', 'm3')).toBeCloseTo(0.158987294928, 12);
    expect(convertValue(25, 'kft.lbf', 'kN.m')).toBeCloseTo(33.8954, 4);
  });

  it('handles compounds the old table could not', () => {
    expect(convertValue(3, 'dega/30m', 'dega/100ft')).toBeCloseTo(3.048, 9);
    expect(convertValue(0.052, 'psi/ft', 'kPa/m')).toBeCloseTo(1.17627, 4); // 1 psi/ft = 22.6206 kPa/m
    expect(convertValue(100, 'us/ft', 'us/m')).toBeCloseTo(328.084, 3);
    expect(convertValue(12, 'lbf/100ft2', 'Pa')).toBeCloseTo(5.74563, 4);
    expect(convertValue(1, 'cP', 'Pa.s')).toBeCloseTo(0.001, 12);
    expect(convertValue(120, 'rpm', 'rad/s')).toBeCloseTo(12.566, 3);
    expect(convertValue(1, 'kg/(m.s)', 'Pa.s')).toBeCloseTo(1, 12);
    expect(convertValue(2.5, 'degF/100ft', 'degC/100m')).toBeCloseTo(4.5567, 4); // a gradient: no offset
    expect(convertValue(50, '%', 'Euc')).toBe(0.5);
    expect(convertValue(1, 'm3/m3', 'Euc')).toBe(1);
    expect(convertValue(1500, 'mD', 'D')).toBeCloseTo(1.5, 12);
    expect(convertValue(48000, 'nT', 'gauss')).toBeCloseTo(0.48, 12);
  });

  it('normalises rig-system spellings to dictionary symbols', () => {
    expect(normalizeUnit('ft/hr')).toBe('ft/h');
    expect(normalizeUnit('M/HR')).toBe('m/h');
    expect(normalizeUnit('klbs')).toBe('klbf');
    expect(normalizeUnit('KLBF')).toBe('klbf');
    expect(normalizeUnit('gpm')).toBe('galUS/min');
    expect(normalizeUnit('SPM')).toBe('1/min');
    expect(normalizeUnit('ppg')).toBe('lbm/galUS');
    expect(normalizeUnit('PSI')).toBe('psi');
    expect(normalizeUnit('FT')).toBe('ft');
    expect(normalizeUnit('kft-lbs')).toBe('kft.lbf');
    expect(normalizeUnit('DEGC')).toBe('degC');
    expect(normalizeUnit('API')).toBe('gAPI');
    expect(convertValue(10, 'ppg', 'sg')).toBeCloseTo(1.19826, 5);
    expect(convertValue(500, 'gpm', 'L/min')).toBeCloseTo(1892.71, 2);
  });

  it('keeps SI symbols distinct and refuses ambiguity', () => {
    expect(parseUnit('nm')?.factor).toBeCloseTo(1e-9, 20); // nanometre, not N.m
    expect(convertValue(1, 'mPa', 'Pa')).toBeCloseTo(0.001, 12);
    expect(convertValue(1, 'MPa', 'Pa')).toBe(1e6);
    expect(knownUnit('MPA')).toBe(false);
    expect(knownUnit('Pa')).toBe(true);
    expect(knownUnit('min')).toBe(true);
    expect(convertValue(1, 'min', 's')).toBe(60);
    expect(convertValue(1, 'daN', 'N')).toBe(10);
    expect(knownUnit('kdega')).toBe(false); // no prefixes on customary atoms beyond k/M where allowed
    expect(knownUnit('furlong')).toBe(false);
  });

  it('is identity for the same symbol and refuses cross-quantity conversions', () => {
    expect(convertValue(5, 'rpm', 'rpm')).toBe(5);
    expect(converter('m', 'm')).toBeUndefined();
    expect(converter('ft/hr', 'ft/h')).toBeUndefined(); // alias only: nothing to compute
    expect(canConvert('m', 'psi')).toBe(false);
    expect(canConvert('gAPI', 'Euc')).toBe(false);
    expect(canConvert('N.m', 'J')).toBe(true);
    expect(() => convertValue(1, 'm', 'psi')).toThrow(/Cannot convert m \(length\) to psi \(pressure\)/);
    expect(() => converter('furlong', 'm')).toThrow(/Unknown unit "furlong"/);
  });

  it('names quantities and lists compatible units for pickers', () => {
    expect(quantityOf('ft/h')).toBe('length per time');
    expect(quantityOf('klbs')).toBe('force');
    expect(quantityOf('furlong')).toBe('unknown');
    const list = compatibleUnits('ppg');
    expect(list[0]).toBe('lbm/galUS');
    expect(list).toEqual(expect.arrayContaining(['kg/m3', 'g/cm3']));
    expect(compatibleUnits('furlong')).toEqual([]);
  });
});
