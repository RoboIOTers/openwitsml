import { describe, expect, it } from 'vitest';
import type { LogDataBlock } from '@openwitsml/core';
import { MemoryCheckpointStore } from './checkpoints.js';
import { SyncJobRunner } from './job.js';
import type { EtpOpenLog, EtpRowWriter, SyncJobConfig } from './types.js';
import { fakeStore } from '../test/fake-store.js';

const t0 = Date.parse('2026-10-31T08:00:00Z');
const iso = (i: number) => new Date(t0 + i * 1000).toISOString();

function config(writeVia: 'soap' | 'etp' | undefined): SyncJobConfig {
  return {
    id: 'job-etp',
    name: 'rig to town over ETP',
    source: { url: 'rig', uidWell: 'W', uidWellbore: 'B' },
    gapScan: { enabled: false },
    targets: [{ id: 'town', name: 'town', store: { url: 'town' }, writeVia, timeLog: { sourceUid: 'TIME-1', targetUid: 'TIME-T', channels: [{ source: 'ROP' }, { source: 'SPP', target: 'SPPA', targetUnit: 'psi' }], batch: { maxRows: 4 } } }],
  };
}

/** A row writer that keeps what it was asked to open and write; `endIndex` is the newest index written, like a store's channel metadata. */
function fakeWriter(opts: { failWrites?: number } = {}) {
  const opened: Array<{ uid: string; mnemonics: string[]; indexMnemonic: string; indexType?: string }> = [];
  const written: LogDataBlock[] = [];
  let closed = 0;
  let failures = opts.failWrites ?? 0;
  const writer: EtpRowWriter = {
    async open(log, mnemonics, indexMnemonic, indexType) {
      opened.push({ uid: log.uid, mnemonics, indexMnemonic, indexType });
      const open: EtpOpenLog = {
        url: 'ws://town/etp',
        async write(blocks) {
          if (failures > 0) {
            failures--;
            throw new Error('socket closed');
          }
          written.push(...blocks);
          return blocks.reduce((n, b) => n + b.rows.length * (b.mnemonics.length - 1), 0);
        },
        async endIndex() {
          const all = written.flatMap((b) => b.rows.map((r) => r[b.mnemonics.indexOf(indexMnemonic)]));
          return all.length ? all.reduce((a, b) => (Date.parse(b) > Date.parse(a) ? b : a)) : undefined;
        },
        async close() {
          closed++;
        },
      };
      return open;
    },
  };
  return { writer, opened, written, closed: () => closed };
}

function stores() {
  const rig = fakeStore('rig');
  const town = fakeStore('town');
  rig.wells.set('W', '');
  rig.wellbores.set('B', '');
  rig.logs.set('TIME-1', { curves: ['TIME', 'ROP', 'SPP', 'WOB'], units: ['unitless', 'm/h', 'kPa', 'klbf'], rows: Array.from({ length: 10 }, (_, i) => [iso(i), String(10 + i), '17850', '18']) });
  return { rig, town };
}

describe('sync jobs writing over ETP', () => {
  it('sends mapped rows through the ETP writer, verifies by its end index and leaves SOAP for headers only', async () => {
    const { rig, town } = stores();
    const w = fakeWriter();
    const events: string[] = [];
    const runner = new SyncJobRunner(config('etp'), {
      clientFor: (ref) => ('url' in ref && ref.url === 'rig' ? rig.client : town.client),
      etpWriterFor: async () => w.writer,
      checkpoints: new MemoryCheckpointStore(),
      onEvent: (e) => events.push(`${e.level}: ${e.message}`),
    });
    await runner.runOnce();
    // Header and parents over SOAP, rows over ETP: the fake town store never saw a logData update.
    expect(town.calls.filter((c) => c === 'update log')).toHaveLength(0);
    expect(town.logs.get('TIME-T')?.rows ?? []).toHaveLength(0);
    expect(w.opened).toEqual([{ uid: 'TIME-T', mnemonics: ['TIME', 'ROP', 'SPPA'], indexMnemonic: 'TIME', indexType: 'date time' }]);
    expect(w.written.reduce((n, b) => n + b.rows.length, 0)).toBe(10);
    expect(w.written[0].mnemonics).toEqual(['TIME', 'ROP', 'SPPA']);
    expect(w.written[0].units).toEqual(['unitless', 'm/h', 'psi']);
    expect(w.written[0].rows[0].slice(0, 2)).toEqual([iso(0), '10']);
    expect(Number(w.written[0].rows[0][2])).toBeCloseTo(2588.92, 2); // kPa -> psi on the way
    const st = runner.status.targets[0].timeLog!;
    expect(st).toMatchObject({ writeVia: 'etp', rowsWrittenTotal: 10, lastTargetIndex: iso(9), lag: 0 });
    expect(events).toContain('info: timeLog: rows go over ETP 1.2 (ChannelDataLoad) to ws://town/etp');
    expect(events.some((e) => e.includes('wrote 4 rows'))).toBe(true);

    // The channels stay open across passes; nothing new is sent when the rig has nothing new.
    await runner.runOnce();
    expect(w.opened).toHaveLength(1);
    expect(w.written.reduce((n, b) => n + b.rows.length, 0)).toBe(10);
    await runner.stop();
    expect(w.closed()).toBe(1);
  });

  it('falls back to SOAP, saying so once, when the store has no ETP writer', async () => {
    const { rig, town } = stores();
    const events: string[] = [];
    const runner = new SyncJobRunner(config('etp'), {
      clientFor: (ref) => ('url' in ref && ref.url === 'rig' ? rig.client : town.client),
      etpWriterFor: async () => undefined,
      checkpoints: new MemoryCheckpointStore(),
      onEvent: (e) => events.push(`${e.level}: ${e.message}`),
    });
    await runner.runOnce();
    await runner.runOnce();
    expect(town.logs.get('TIME-T')?.rows).toHaveLength(10);
    expect(runner.status.targets[0].timeLog).toMatchObject({ writeVia: 'soap', rowsWrittenTotal: 10 });
    expect(events.filter((e) => e.startsWith('warn: timeLog: writeVia is etp but'))).toHaveLength(1);
    expect(events[events.findIndex((e) => e.startsWith('warn: timeLog: writeVia is etp'))]).toContain('writing over SOAP');
  });

  it('never touches the writer for a SOAP target', async () => {
    const { rig, town } = stores();
    const w = fakeWriter();
    const runner = new SyncJobRunner(config(undefined), { clientFor: (ref) => ('url' in ref && ref.url === 'rig' ? rig.client : town.client), etpWriterFor: async () => w.writer, checkpoints: new MemoryCheckpointStore() });
    await runner.runOnce();
    expect(w.opened).toHaveLength(0);
    expect(town.logs.get('TIME-T')?.rows).toHaveLength(10);
    expect(runner.status.targets[0].timeLog?.writeVia).toBe('soap');
  });

  it('a failed ETP write fails the pass with the reason and reopens the channels on the next pass', async () => {
    const { rig, town } = stores();
    const w = fakeWriter({ failWrites: 1 });
    const events: string[] = [];
    const runner = new SyncJobRunner(config('etp'), {
      clientFor: (ref) => ('url' in ref && ref.url === 'rig' ? rig.client : town.client),
      etpWriterFor: async () => w.writer,
      checkpoints: new MemoryCheckpointStore(),
      onEvent: (e) => events.push(`${e.level}: ${e.message}`),
    });
    await expect(runner.runOnce()).rejects.toThrow('ETP write to ws://town/etp failed: socket closed');
    expect(runner.status.targets[0].lastError?.message).toContain('socket closed');
    expect(w.closed()).toBe(1);
    await runner.runOnce();
    expect(w.opened).toHaveLength(2);
    expect(w.written.reduce((n, b) => n + b.rows.length, 0)).toBe(10);
    expect(runner.status.targets[0].timeLog).toMatchObject({ writeVia: 'etp', rowsWrittenTotal: 10 });
    expect(runner.status.targets[0].lastError).toBeUndefined();
  });
});
