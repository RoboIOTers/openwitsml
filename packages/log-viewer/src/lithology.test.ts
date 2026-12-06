import { describe, expect, it } from 'vitest';
import { intervalsInUnit } from './lithology.js';
describe('intervalsInUnit', () => {
  it('re-expresses metre intervals in a feet-indexed log and leaves metres alone', () => {
    const iv = [{ top: 1000, bottom: 1020, components: [] }];
    expect(intervalsInUnit(iv, 'm')).toBe(iv);
    expect(intervalsInUnit(iv, 'psi')).toBe(iv);
    const ft = intervalsInUnit(iv, 'ft');
    expect(ft[0].top).toBeCloseTo(3280.84, 2);
    expect(ft[0].bottom).toBeCloseTo(3346.46, 2);
  });
});
