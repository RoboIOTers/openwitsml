import { describe, expect, it } from 'vitest';
import { assessRows, foldQuality, newQualityState, qualitySummary } from './quality.js';

const iso = (i: number) => new Date(Date.UTC(2026, 9, 29, 0, 0, i)).toISOString();

describe('data quality', () => {
  it('finds dead, frozen and spiky curves and duplicate indices', () => {
    const mnemonics = ['TIME', 'ROP', 'WOB', 'SPP', 'GAS'];
    const rows = Array.from({ length: 100 }, (_, i) => [iso(i), i < 10 ? String(10 + i) : '', '18', String(17850 + (i === 50 ? 500_000 : i % 3)), String(Math.sin(i / 7) * 10)]);
    rows.push([iso(99), '1', '18', '17850', '0']); // duplicated index
    const r = assessRows(mnemonics, rows, 0, newQualityState());
    expect(r.rows).toBe(101);
    expect(r.duplicateIndices).toBe(1);
    expect(r.mostlyNull).toEqual(['ROP']);
    expect(r.frozen).toEqual(['WOB']);
    expect(r.spiky).toEqual(['SPP']);
    expect(r.issues).toEqual(['ROP: 89% null', 'WOB: frozen for 101 samples', 'SPP: 2 spike(s)', '1 duplicate index value(s)']);
  });

  it('carries a frozen run across batches and says nothing about good data', () => {
    const state = newQualityState();
    const mnemonics = ['TIME', 'ROP'];
    const a = assessRows(mnemonics, Array.from({ length: 40 }, (_, i) => [iso(i), '12']), 0, state);
    expect(a.frozen).toEqual([]);
    const b = assessRows(mnemonics, Array.from({ length: 40 }, (_, i) => [iso(40 + i), '12']), 0, state);
    expect(b.frozen).toEqual(['ROP']);
    expect(b.issues).toEqual(['ROP: frozen for 80 samples']);
    const good = assessRows(mnemonics, Array.from({ length: 100 }, (_, i) => [iso(100 + i), String(12 + Math.sin(i))]), 0, state);
    expect(good.issues).toEqual([]);
    // a constant channel is not "spiky", and small rows are not judged for nulls
    const few = assessRows(mnemonics, Array.from({ length: 5 }, (_, i) => [iso(300 + i), '']), 0, newQualityState());
    expect(few.mostlyNull).toEqual([]);
  });

  it('folds batches into one pass report', () => {
    const mnemonics = ['TIME', 'ROP'];
    const s = newQualityState();
    const a = assessRows(mnemonics, Array.from({ length: 30 }, (_, i) => [iso(i), i < 5 ? '1' : '']), 0, s);
    const b = assessRows(mnemonics, Array.from({ length: 30 }, (_, i) => [iso(30 + i), '']), 0, s);
    const pass = foldQuality(a, b);
    expect(pass.rows).toBe(60);
    expect(pass.curves[0]).toMatchObject({ mnemonic: 'ROP', rows: 60, nulls: 55 });
    expect(pass.issues).toEqual(['ROP: 92% null']);
    expect(qualitySummary(pass)).toEqual({ rows: 60, issues: ['ROP: 92% null'], mostlyNull: ['ROP'], frozen: [], spiky: [], duplicateIndices: 0 });
  });
});
