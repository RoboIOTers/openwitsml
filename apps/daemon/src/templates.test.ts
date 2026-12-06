import { describe, expect, it } from 'vitest';
import type { SyncJobConfig } from '@openwitsml/sync-engine';
import { hasTemplate, resolveTemplates, slug, targetKeys } from './templates.js';

const cfg: SyncJobConfig = {
  id: 'j',
  name: 'Rig 12 → Town',
  source: { connectionId: 'c1', uidWell: 'Noor-01', uidWellbore: 'Noor-01-WB1' },
  targets: [
    {
      id: 'town',
      name: 'town',
      store: { connectionId: 'c2' },
      well: { uid: '{uid}-{rig}', name: '{uid} ({rig})' },
      wellbore: { uid: '{uid}-{rig}' },
      timeLog: { sourceUid: 'TIME-1', targetUid: '{uid}-{job}', targetName: 'Time log {rig}' },
      trajectory: { sourceUid: 'TRAJ-1', targetUid: '{uid}' },
    },
  ],
};

describe('naming templates', () => {
  it('fills {uid}, {rig} and {job} per object', () => {
    const r = resolveTemplates(cfg, 'Rig 12 EDR');
    expect(slug('Rig 12 EDR')).toBe('rig-12-edr');
    expect(r.targets[0].well).toEqual({ uid: 'Noor-01-rig-12-edr', name: 'Noor-01 (rig-12-edr)' });
    expect(r.targets[0].wellbore).toEqual({ uid: 'Noor-01-WB1-rig-12-edr', name: undefined });
    expect(r.targets[0].timeLog).toMatchObject({ targetUid: 'TIME-1-rig-12-town', targetName: 'Time log rig-12-edr' });
    expect(r.targets[0].trajectory).toMatchObject({ targetUid: 'TRAJ-1' });
    expect(hasTemplate('{uid}-x')).toBe(true);
    expect(hasTemplate('plain')).toBe(false);
    // the stored config is untouched
    expect(cfg.targets[0].well?.uid).toBe('{uid}-{rig}');
  });

  it('reports the store and uids a job writes to', () => {
    expect(targetKeys(cfg, 'Rig 12 EDR')).toEqual([{ targetId: 'town', store: 'c2', uidWell: 'Noor-01-rig-12-edr', uidWellbore: 'Noor-01-WB1-rig-12-edr' }]);
    const bare: SyncJobConfig = { ...cfg, targets: [{ id: 't', name: 't', store: { url: 'http://town/x' } }] };
    expect(targetKeys(bare, undefined)).toEqual([{ targetId: 't', store: 'http://town/x', uidWell: 'Noor-01', uidWellbore: 'Noor-01-WB1' }]);
  });
});
