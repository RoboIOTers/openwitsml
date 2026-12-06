import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { StateDb } from './index.js';

const tmp = () => mkdtempSync(join(tmpdir(), 'owml-state-'));

describe('StateDb', () => {
  it('keeps records by kind, updates in place and deletes', () => {
    const s = new StateDb(':memory:');
    s.putRecord('connection', 'a', { id: 'a', name: 'A' });
    s.putRecord('connection', 'b', { id: 'b', name: 'B' });
    s.putRecord('job', 'a', { id: 'a', name: 'job A' });
    s.putRecord('connection', 'a', { id: 'a', name: 'A2' });
    expect(s.records<{ name: string }>('connection').map((r) => r.name)).toEqual(['A2', 'B']);
    expect(s.deleteRecord('connection', 'b')).toBe(true);
    expect(s.deleteRecord('connection', 'b')).toBe(false);
    expect(s.records('job')).toHaveLength(1);
    s.replaceRecords('connection', [{ id: 'c', value: { id: 'c', name: 'C' } }]);
    expect(s.records<{ id: string }>('connection').map((r) => r.id)).toEqual(['c']);
  });

  it('is a checkpoint store that survives reopening the file', () => {
    const file = join(tmp(), 'openwitsml.db');
    const s = new StateDb(file);
    const cps = s.checkpointStore();
    cps.set({ jobId: 'j', targetId: 't', object: 'timeLog', lastTargetIndex: '2026-10-24T08:00:11Z', rowsWrittenTotal: 12, updatedAt: '2026-10-24T08:00:12Z' });
    cps.set({ jobId: 'j', targetId: 't', object: 'timeLog', lastTargetIndex: '2026-10-24T08:00:20Z', rowsWrittenTotal: 21, updatedAt: '2026-10-24T08:00:21Z' });
    s.close();
    const again = new StateDb(file).checkpointStore();
    expect(again.get('j', 't', 'timeLog')).toMatchObject({ lastTargetIndex: '2026-10-24T08:00:20Z', rowsWrittenTotal: 21 });
    expect(again.list('j')).toHaveLength(1);
    expect(again.get('j', 't', 'depthLog')).toBeUndefined();
  });

  it('records an audit trail newest first, filters it, and truncates huge documents', () => {
    const s = new StateDb(':memory:');
    s.audit({ origin: 'ui', action: 'update', store: 'PDS local', objectType: 'well', uidWell: 'W1', result: 1, ok: true, document: '<wells/>', actor: 'chief' });
    s.audit({ origin: 'cli', action: 'delete', objectType: 'log', uidWell: 'W2', uidWellbore: 'B', uid: 'L', result: -433, ok: false, message: 'not found', document: 'x'.repeat(200_000) });
    const all = s.auditEntries();
    expect(all.map((a) => a.action)).toEqual(['delete', 'update']);
    expect(all[1]).toMatchObject({ actor: 'chief', origin: 'ui', store: 'PDS local', ok: true, result: 1 });
    expect(all[0].document?.length).toBeLessThan(70_000);
    expect(all[0].document).toMatch(/truncated: 200000 characters/);
    expect(s.auditEntries({ uidWell: 'W1' })).toHaveLength(1);
    expect(s.auditEntries({ okOnly: true }).map((a) => a.uidWell)).toEqual(['W1']);
    expect(s.auditEntries({ before: all[0].id }).map((a) => a.action)).toEqual(['update']);
  });

  it('keeps sync events (not debug) in order, filters by level and prunes old ones', () => {
    const s = new StateDb(':memory:');
    const old = new Date(Date.now() - 40 * 864e5).toISOString();
    s.event({ at: old, jobId: 'j', level: 'info', message: 'old' });
    s.event({ at: new Date().toISOString(), jobId: 'j', level: 'debug', message: 'noise' });
    s.event({ at: new Date().toISOString(), jobId: 'j', level: 'warn', message: 'gap found', data: { rows: 3 } });
    s.event({ at: new Date().toISOString(), jobId: 'k', level: 'error', message: 'link down' });
    expect(s.events({ jobId: 'j' }).map((e) => e.message)).toEqual(['old', 'gap found']);
    expect(s.events({ minLevel: 'warn' }).map((e) => e.message)).toEqual(['gap found', 'link down']);
    expect(s.events({ jobId: 'j', minLevel: 'warn' })[0].data).toEqual({ rows: 3 });
    expect(s.pruneEvents(30)).toBe(1);
    expect(s.events().map((e) => e.message)).toEqual(['gap found', 'link down']);
  });

  it('spools WITS0 rows durably until they are dropped', () => {
    const file = join(tmp(), 'openwitsml.db');
    const s = new StateDb(file);
    s.spoolAdd('feed', [
      { time: '2026-10-25T08:00:00Z', values: ['1250', ''] },
      { time: '2026-10-25T08:00:01Z', values: ['1250.1', '18'] },
      { time: '2026-10-25T08:00:02Z', values: ['1250.2', '19'] },
    ]);
    s.spoolAdd('other', [{ time: 't', values: [] }]);
    s.close();
    const again = new StateDb(file);
    const first = again.spoolPeek('feed', 2);
    expect(first.map((r) => r.values[0])).toEqual(['1250', '1250.1']);
    again.spoolDrop('feed', first[1].id);
    expect(again.spoolCount('feed')).toBe(1);
    expect(again.spoolCount('other')).toBe(1);
    expect(again.spoolPeek('feed', 10)[0].values).toEqual(['1250.2', '19']);
  });

  it('imports the JSON files earlier versions wrote, once', () => {
    const dir = tmp();
    writeFileSync(join(dir, 'connections.json'), JSON.stringify({ connections: [{ id: 'c1', name: 'PDS', url: 'http://x', password: 'enc:v1:abc', createdAt: '', updatedAt: '' }] }));
    writeFileSync(join(dir, 'jobs.json'), JSON.stringify({ jobs: [{ id: 'j1', name: 'rig to town', source: { connectionId: 'c1', uidWell: 'W', uidWellbore: 'B' }, targets: [] }] }));
    writeFileSync(join(dir, 'checkpoints.json'), JSON.stringify({ checkpoints: [{ jobId: 'j1', targetId: 't', object: 'depthLog', lastTargetIndex: '1250', rowsWrittenTotal: 11, updatedAt: 'now' }] }));
    const s = StateDb.open(dir);
    expect(s.records<{ password: string }>('connection')[0].password).toBe('enc:v1:abc');
    expect(s.records('job')).toHaveLength(1);
    expect(s.checkpointStore().get('j1', 't', 'depthLog')?.lastTargetIndex).toBe('1250');
    expect(existsSync(join(dir, 'connections.json'))).toBe(false);
    expect(existsSync(join(dir, 'connections.imported.json'))).toBe(true);
    s.close();
    expect(StateDb.open(dir).records('connection')).toHaveLength(1); // not imported twice
  });
});
