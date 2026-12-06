import { describe, expect, it } from 'vitest';
import { StateDb } from './index.js';

describe('retention and usage', () => {
  it('trims a spool to its newest rows and reports counts', () => {
    const s = new StateDb(':memory:');
    s.spoolAdd('f1', Array.from({ length: 10 }, (_, i) => ({ time: `t${i}`, values: [String(i)] })));
    s.spoolAdd('f2', [{ time: 'x', values: ['1'] }]);
    expect(s.spoolTrim('f1', 4)).toBe(6);
    expect(s.spoolPeek('f1', 10).map((r) => r.time)).toEqual(['t6', 't7', 't8', 't9']);
    expect(s.spoolTrim('f1', 4)).toBe(0);
    expect(s.spoolCount('f2')).toBe(1);
    expect(s.usage()).toMatchObject({ spool: 5, audit: 0, bytes: 0 });
  });

  it('keeps a delivery ledger per day, job, target and object', () => {
    const s = new StateDb(':memory:');
    s.deliveryAdd({ at: '2026-10-28T10:00:00Z', jobId: 'j1', targetId: 'town', object: 'timeLog', rows: 100, upTo: '2026-10-28T10:00:00Z' });
    s.deliveryAdd({ at: '2026-10-28T11:00:00Z', jobId: 'j1', targetId: 'town', object: 'timeLog', rows: 50, upTo: '2026-10-28T11:00:00Z' });
    s.deliveryAdd({ at: '2026-10-29T00:00:05Z', jobId: 'j1', targetId: 'town', object: 'timeLog', rows: 1, upTo: '2026-10-29T00:00:05Z' });
    s.deliveryAdd({ at: '2026-10-28T12:00:00Z', jobId: 'j1', targetId: 'town', object: 'trajectory', rows: 12 });
    const all = s.delivery({ jobId: 'j1' });
    expect(all.map((r) => `${r.day} ${r.object} ${r.rows}`)).toEqual(['2026-10-29 timeLog 1', '2026-10-28 timeLog 150', '2026-10-28 trajectory 12']);
    expect(all[1]).toMatchObject({ firstIndex: '2026-10-28T10:00:00Z', lastIndex: '2026-10-28T11:00:00Z' });
    expect(s.delivery({ from: '2026-10-29' })).toHaveLength(1);
    const cps = s.checkpointStore();
    cps.set({ jobId: 'j1', targetId: 'town', object: 'timeLog', rowsWrittenTotal: 1, updatedAt: 'x' });
    cps.delete('j1', 'town', 'timeLog');
    expect(cps.get('j1', 'town', 'timeLog')).toBeUndefined();
  });

  it('prunes audit entries only when asked', () => {
    const s = new StateDb(':memory:');
    s.audit({ at: '2026-01-01T00:00:00Z', origin: 'api', action: 'old', ok: true });
    s.audit({ origin: 'api', action: 'new', ok: true });
    expect(s.pruneAudit(30)).toBe(1);
    expect(s.auditEntries().map((a) => a.action)).toEqual(['new']);
  });
});

describe('maintenance', () => {
  it('checkpoints and truncates the WAL on a file database and is a no-op in memory', async () => {
    const { mkdtempSync, statSync, existsSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const dir = mkdtempSync(join(tmpdir(), 'ow-state-'));
    const s = new StateDb(join(dir, 'openwitsml.db'));
    s.spoolAdd('f', Array.from({ length: 2000 }, (_, i) => ({ time: `t${i}`, values: ['1', '2', '3'] })));
    expect(s.spoolCount('f')).toBe(2000);
    const wal = join(dir, 'openwitsml.db-wal');
    expect(existsSync(wal)).toBe(true);
    s.maintain();
    expect(statSync(wal).size).toBe(0);
    // Prepared statements are reused, not re-prepared: the second call runs the same cached statement.
    expect(s.spoolPeek('f', 2)).toHaveLength(2);
    expect(s.spoolPeek('f', 2)).toHaveLength(2);
    s.close();
    const mem = new StateDb(':memory:');
    expect(() => mem.maintain()).not.toThrow();
    mem.close();
  });
});
