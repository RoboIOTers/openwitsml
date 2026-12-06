import { describe, expect, it } from 'vitest';
import { fakeStore } from '../test/fake-store.js';
import { copyObjects, type CopyRequest } from './copy.js';

const t0 = Date.parse('2026-10-24T08:00:00Z');
const iso = (i: number) => new Date(t0 + i * 1000).toISOString();
const traj = (stations: number) =>
  `<trajectorys xmlns="http://www.witsml.org/schemas/1series" version="1.4.1.1"><trajectory uidWell="W" uidWellbore="B" uid="TRAJ-1"><nameWell>Rig Well</nameWell><nameWellbore>Rig WB</nameWellbore><name>Survey</name>` +
  Array.from({ length: stations }, (_, i) => `<trajectoryStation uid="S${i}"><md uom="m">${i * 100}</md></trajectoryStation>`).join('') +
  `</trajectory></trajectorys>`;

function setup() {
  const rig = fakeStore('rig');
  const town = fakeStore('town');
  rig.wells.set('W', '');
  rig.wellbores.set('B', '');
  rig.logs.set('TIME-1', { curves: ['TIME', 'ROP'], units: ['unitless', 'm/h'], rows: Array.from({ length: 10 }, (_, i) => [iso(i), String(10 + i)]) });
  rig.objects.set('trajectory:TRAJ-1', traj(3));
  rig.objects.set('message:MSG-1', `<messages xmlns="http://www.witsml.org/schemas/1series" version="1.4.1.1"><message uidWell="W" uidWellbore="B" uid="MSG-1"><nameWell>Rig Well</nameWell><nameWellbore>Rig WB</nameWellbore><name>Note</name></message></messages>`);
  const clientFor = (ref: CopyRequest['source']) => ('url' in ref && ref.url === 'rig' ? rig.client : town.client);
  const req: CopyRequest = { source: { url: 'rig' }, target: { url: 'town' }, uidWell: 'W', well: { uid: 'TW', name: 'Town Well' }, types: ['log', 'trajectory', 'message'] };
  return { rig, town, clientFor, req };
}

const summary = (items: Array<{ type: string; uid: string; action: string; status: string }>) => items.map((i) => `${i.type}:${i.uid}:${i.action}:${i.status}`);

describe('copyObjects', () => {
  it('dry-runs without writing, then copies parents, log data and documents', async () => {
    const { town, clientFor, req } = setup();
    const dry = await copyObjects({ ...req, dryRun: true }, { clientFor });
    expect(summary(dry.items)).toEqual(['well:W:create:planned', 'wellbore:B:create:planned', 'log:TIME-1:create:planned', 'trajectory:TRAJ-1:create:planned', 'message:MSG-1:create:planned']);
    expect(town.calls.filter((c) => c.startsWith('add') || c.startsWith('update'))).toEqual([]);

    const report = await copyObjects(req, { clientFor });
    expect(report.errors).toBe(0);
    expect(summary(report.items)).toEqual(['well:W:create:done', 'wellbore:B:create:done', 'log:TIME-1:create:done', 'trajectory:TRAJ-1:create:done', 'message:MSG-1:create:done']);
    expect(town.wells.get('TW')).toContain('<name>Town Well</name>');
    expect(town.logs.get('TIME-1')?.rows).toHaveLength(10);
    expect(report.items[2].rows).toBe(10);
    expect(town.objects.get('trajectory:TRAJ-1')).toContain('uidWell="TW"');
    expect(town.objects.get('message:MSG-1')).toContain('<nameWell>Town Well</nameWell>');
  });

  it('skips existing objects by default and merges changes in update mode', async () => {
    const { rig, town, clientFor, req } = setup();
    await copyObjects(req, { clientFor });

    rig.logs.get('TIME-1')?.rows.push([iso(10), '30'], [iso(11), '31']);
    rig.objects.set('trajectory:TRAJ-1', traj(4));

    const skip = await copyObjects(req, { clientFor });
    expect(skip.items.every((i) => i.action === 'skip')).toBe(true);
    expect(town.logs.get('TIME-1')?.rows).toHaveLength(10);

    const upd = await copyObjects({ ...req, existing: 'update' }, { clientFor });
    expect(summary(upd.items)).toEqual(['well:W:unchanged:done', 'wellbore:B:unchanged:done', 'log:TIME-1:update:done', 'trajectory:TRAJ-1:update:done', 'message:MSG-1:unchanged:done']);
    expect(upd.items[2].rows).toBe(2);
    expect(town.logs.get('TIME-1')?.rows).toHaveLength(12);
    // Only the new station goes over the wire, not the whole survey.
    const trajUpdate = town.updates.find((u) => u.includes('<trajectory '));
    expect(trajUpdate).toContain('<trajectoryStation uid="S3">');
    expect(trajUpdate).not.toContain('uid="S0"');
  });

  it('records per-object failures and carries on', async () => {
    const { town, clientFor, req } = setup();
    const add = town.client.addToStore.bind(town.client);
    town.client.addToStore = (async (type: string, xml: string) => {
      if (type === 'trajectory') throw new Error('-1002 rejected');
      return add(type, xml);
    }) as typeof town.client.addToStore;
    const report = await copyObjects(req, { clientFor });
    expect(report.errors).toBe(1);
    expect(report.items.find((i) => i.type === 'trajectory')).toMatchObject({ status: 'error', message: '-1002 rejected' });
    expect(report.items.find((i) => i.type === 'message')?.status).toBe('done');
  });
});
