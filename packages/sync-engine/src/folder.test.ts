import { appendFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { MemoryCheckpointStore } from './checkpoints.js';
import { FolderLogWriter, safeName } from './folder.js';
import { SyncJobRunner } from './job.js';
import { applyJobDefaults, type SyncJobConfig } from './types.js';
import { fakeStore } from '../test/fake-store.js';

const dirs: string[] = [];
const scratch = () => {
  const d = mkdtempSync(join(tmpdir(), 'ow-folder-'));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const t0 = Date.parse('2026-10-24T23:59:57Z');
const iso = (i: number) => new Date(t0 + i * 1000).toISOString();
const lines = (path: string) => readFileSync(path, 'utf8').split('\r\n').filter(Boolean);

describe('FolderLogWriter', () => {
  it('appends CSV rows, rolls per UTC day and reads the head back', () => {
    const dir = scratch();
    const w = new FolderLogWriter({ dir, base: 'TIME-1', format: 'csv', rollDaily: true, isTime: true });
    expect(w.head()).toBeUndefined();
    // Index given as the second column: it is written first.
    w.append(['ROP', 'TIME'], ['m/h', ''], [['10', iso(0)], ['11', iso(1)], ['12', iso(4)]], 1);
    expect(readdirSync(dir).sort()).toEqual(['TIME-1_2026-10-24.csv', 'TIME-1_2026-10-25.csv']);
    expect(lines(join(dir, 'TIME-1_2026-10-24.csv'))).toEqual(['TIME,ROP', ',m/h', `${iso(0)},10`, `${iso(1)},11`]);
    expect(w.head()).toBe(iso(4));
    w.append(['ROP', 'TIME'], ['m/h', ''], [['13', iso(5)]], 1);
    expect(lines(join(dir, 'TIME-1_2026-10-25.csv'))).toEqual(['TIME,ROP', ',m/h', `${iso(4)},12`, `${iso(5)},13`]);
  });

  it('starts a new part when the columns change and drops a row cut short by a crash', () => {
    const dir = scratch();
    const w = new FolderLogWriter({ dir, base: 'D', format: 'csv', rollDaily: true, isTime: false });
    w.append(['DEPTH', 'GR'], ['m', 'gAPI'], [['100', '50'], ['101', '51']], 0);
    appendFileSync(join(dir, 'D.csv'), '102,5'); // no line end: a write that never finished
    expect(w.head()).toBe('101');
    w.append(['DEPTH', 'GR'], ['m', 'gAPI'], [['102', '52']], 0);
    expect(lines(join(dir, 'D.csv'))).toEqual(['DEPTH,GR', 'm,gAPI', '100,50', '101,51', '102,52']);
    w.append(['DEPTH', 'GR', 'RES'], ['m', 'gAPI', 'ohm.m'], [['103', '53', '2']], 0);
    expect(readdirSync(dir).sort()).toEqual(['D.csv', 'D_p2.csv']);
    expect(w.head()).toBe('103');
    expect(w.remove()).toBe(2);
    expect(w.head()).toBeUndefined();
  });

  it('writes LAS with a STOP that follows the last row', () => {
    const dir = scratch();
    const w = new FolderLogWriter({ dir, base: 'T', format: 'las', rollDaily: false, isTime: true, meta: { well: 'Noor-01' } });
    w.append(['TIME', 'ROP', 'HKLD'], ['', 'm/h', 'kN'], [[iso(0), '10', ''], [iso(1), '11', '900']], 0);
    w.append(['TIME', 'ROP', 'HKLD'], ['', 'm/h', 'kN'], [[iso(5), '12', '901']], 0);
    expect(readdirSync(dir)).toEqual(['T.las']);
    const text = lines(join(dir, 'T.las'));
    expect(text.find((l) => l.startsWith('STRT'))).toMatch(/^STRT \.S\s+0\.000\s/);
    expect(text.find((l) => l.startsWith('STOP'))).toMatch(/^STOP \.S\s+5\.000\s/);
    expect(text.find((l) => l.startsWith('WELL'))).toContain('Noor-01');
    const data = text.slice(text.indexOf('~ASCII') + 1).map((l) => l.trim().split(/\s+/));
    expect(data).toEqual([
      ['0.000', '10', '-999.25', iso(0)],
      ['1.000', '11', '900', iso(1)],
      ['5.000', '12', '901', iso(5)],
    ]);
    expect(w.head()).toBe(iso(5));
  });

  it('keeps names inside the folder', () => {
    expect(safeName('../..\\evil:name')).toBe('__.._evil_name'); // no separators left: one plain name
    expect(safeName('..')).toBe('_');
    expect(safeName('Noor-01 WB.1')).toBe('Noor-01_WB.1');
  });
});

describe('sync job with a folder target', () => {
  const config = (path: string): SyncJobConfig => ({
    id: 'job1',
    name: 'rig to folder',
    source: { url: 'rig', uidWell: 'W', uidWellbore: 'B' },
    targets: [{ id: 'files', name: 'files', folder: { path }, timeLog: { sourceUid: 'TIME-1', channels: [{ source: 'ROP', targetUnit: 'ft/h' }, { source: 'SPP', target: 'SPPA' }], batch: { maxRows: 4 } } }],
  });

  it('needs a store or a folder, not both and not neither', () => {
    expect(() => applyJobDefaults({ ...config('x'), targets: [{ id: 't', name: 't' }] })).toThrow(/store or a folder/);
    expect(() => applyJobDefaults({ ...config('x'), targets: [{ id: 't', name: 't', store: { url: 'u' }, folder: { path: 'x' } }] })).toThrow(/store or a folder/);
  });

  it('backfills, follows new rows, resumes without duplicates and rebuilds on replace', async () => {
    const path = scratch();
    const rig = fakeStore('rig');
    rig.wells.set('W', '');
    rig.wellbores.set('B', '');
    const rows = (n: number) => Array.from({ length: n }, (_, i) => [iso(i), String(10 + i), '17850', '18']);
    rig.logs.set('TIME-1', { curves: ['TIME', 'ROP', 'SPP', 'WOB'], units: ['unitless', 'm/h', 'kPa', 'klbf'], rows: rows(10) });
    const checkpoints = new MemoryCheckpointStore();
    const deps = { clientFor: () => rig.client, checkpoints };
    const runner = new SyncJobRunner(config(path), deps);

    await runner.runOnce();
    const dir = join(path, 'W', 'B');
    const all = () => readdirSync(dir).sort().flatMap((f) => lines(join(dir, f)).slice(2));
    expect(readdirSync(dir).sort()).toEqual(['TIME-1_2026-10-24.csv', 'TIME-1_2026-10-25.csv']);
    expect(lines(join(dir, 'TIME-1_2026-10-24.csv')).slice(0, 2)).toEqual(['TIME,ROP,SPPA', 'unitless,ft/h,kPa']);
    expect(all().map((l) => l.split(',')[0])).toEqual(Array.from({ length: 10 }, (_, i) => iso(i)));
    expect(Number(all()[0].split(',')[1])).toBeCloseTo(32.8084, 3);
    expect(runner.status.targets[0].timeLog).toMatchObject({ rowsWrittenTotal: 10, writeVia: 'file', lag: 0 });
    expect(rig.calls.some((c) => c.startsWith('add ') || c.startsWith('update '))).toBe(false);

    // New rows on the rig; a fresh runner (a restart) carries on from the file.
    rig.logs.get('TIME-1')?.rows.push(...rows(13).slice(10));
    await new SyncJobRunner(config(path), deps).runOnce();
    expect(all()).toHaveLength(13);

    // Files moved to an archive: the checkpoint keeps the place, nothing is written twice.
    rmSync(dir, { recursive: true });
    rig.logs.get('TIME-1')?.rows.push(...rows(14).slice(13));
    const third = new SyncJobRunner(config(path), deps);
    await third.runOnce();
    expect(all().map((l) => l.split(',')[0])).toEqual([iso(13)]);

    await expect(third.repair({ targetId: 'files', kind: 'timeLog', mode: 'rescan' })).rejects.toThrow(/only appended/);
    const res = await third.repair({ targetId: 'files', kind: 'timeLog', mode: 'replace' });
    expect(res.replaced).toBe(true);
    expect(existsSync(join(dir, 'TIME-1_2026-10-25.csv'))).toBe(false);
    await third.runOnce();
    expect(all()).toHaveLength(14);
  });
});
