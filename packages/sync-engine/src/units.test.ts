import { describe, expect, it } from 'vitest';
import { canConvert, convertValue, converter, tidy } from './units.js';

describe('units', () => {
  it('converts common rig units', () => {
    expect(convertValue(1, 'm', 'ft')).toBeCloseTo(3.28084, 5);
    expect(convertValue(12.4, 'm/h', 'ft/h')).toBeCloseTo(40.6824, 4);
    expect(convertValue(17850, 'kPa', 'psi')).toBeCloseTo(2588.92, 2);
    expect(convertValue(18.2, 'klbf', 'kN')).toBeCloseTo(80.9576, 4);
    expect(convertValue(1.21, 'g/cm3', 'ppg')).toBeCloseTo(10.0979, 4);
    expect(convertValue(100, 'degC', 'degF')).toBeCloseTo(212, 9);
    expect(convertValue(-40, 'degF', 'degC')).toBeCloseTo(-40, 9);
    expect(convertValue(1000, 'L/min', 'galUS/min')).toBeCloseTo(264.172, 3);
  });

  it('is identity for the same symbol and refuses cross-quantity conversions', () => {
    expect(convertValue(5, 'rpm', 'rpm')).toBe(5);
    expect(converter('m', 'm')).toBeUndefined();
    expect(canConvert('m', 'psi')).toBe(false);
    expect(() => convertValue(1, 'm', 'psi')).toThrow(/Cannot convert/);
    expect(() => convertValue(1, 'furlong', 'm')).toThrow(/Unknown unit/);
  });

  it('tidies floating noise', () => {
    expect(tidy(40.68241469816273)).toBe('40.6824147');
    expect(tidy(1250)).toBe('1250');
  });
});
