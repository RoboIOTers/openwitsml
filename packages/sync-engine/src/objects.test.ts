import { describe, expect, it } from 'vitest';
import { fakeStore } from '../test/fake-store.js';
import { MemoryCheckpointStore } from './checkpoints.js';
import { SyncJobRunner } from './job.js';
import type { SyncJobConfig } from './types.js';

const msg = (uid: string, text: string, changed: string) =>
  `<messages xmlns="http://www.witsml.org/schemas/1series" version="1.4.1.1"><message uidWell="W" uidWellbore="B" uid="${uid}"><nameWell>Rig Well</nameWell><nameWellbore>Rig WB</nameWellbore><name>${text}</name><commonData><dTimLastChange>${changed}</dTimLastChange></commonData></message></messages>`;

describe('other objects (messages, BHA runs, …)', () => {
  it('creates every object of the listed types, skips unchanged ones, updates changed ones and picks up new ones', async () => {
    const rig = fakeStore('rig');
    const town = fakeStore('town');
    rig.wells.set('W', '');
    rig.wellbores.set('B', '');
    rig.objects.set('message:M1', msg('M1', 'Bit trip at 1250 m', '2026-10-25T08:00:00Z'));
    rig.objects.set('message:M2', msg('M2', 'Losses observed', '2026-10-25T08:05:00Z'));
    const cfg: SyncJobConfig = { id: 'j', name: 'objects', source: { url: 'rig', uidWell: 'W', uidWellbore: 'B' }, targets: [{ id: 't', name: 'town', store: { url: 'town' }, well: { uid: 'TW' }, objects: { types: ['message', 'bhaRun'] } }], gapScan: { enabled: false } };
    const checkpoints = new MemoryCheckpointStore();
    const runner = new SyncJobRunner(cfg, { clientFor: (ref) => ('url' in ref && ref.url === 'rig' ? rig.client : town.client), checkpoints });
    const writes = () => town.calls.filter((c) => /^(add|update) (message|bhaRun)/.test(c));

    await runner.runOnce();
    expect(writes()).toEqual(['add message', 'add message']);
    expect(town.objects.get('message:M1')).toContain('uidWell="TW"');
    expect(runner.status.targets[0].objects).toMatchObject({ message: { count: 2, written: 2 }, bhaRun: { count: 0 } });

    await runner.runOnce();
    expect(writes()).toHaveLength(2); // nothing changed on the rig

    rig.objects.set('message:M1', msg('M1', 'Bit trip at 1250 m (corrected)', '2026-10-25T09:00:00Z'));
    rig.objects.set('message:M3', msg('M3', 'Resumed drilling', '2026-10-25T09:10:00Z'));
    await runner.runOnce();
    expect(writes().slice(2)).toEqual(['update message', 'add message']);
    expect(runner.status.targets[0].objects?.message).toMatchObject({ count: 3, written: 4 });
    expect(checkpoints.get('j', 't', 'obj:message:M1')?.lastTargetIndex).toBe('2026-10-25T09:00:00Z');
  });
});
