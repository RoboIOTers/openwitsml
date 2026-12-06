import { describe, expect, it } from 'vitest';
import type { AlertManager } from './alerts.js';
import type { JobView } from './jobs.js';
import { renderMetrics } from './metrics.js';

describe('Prometheus metrics', () => {
  it('renders jobs, feeds, alerts and state with escaped labels', () => {
    const now = Date.parse('2026-10-29T10:00:00Z');
    const jobs: JobView[] = [
      {
        config: { id: 'j1', name: 'Rig "12" → Town', source: { connectionId: 'c', uidWell: 'W', uidWellbore: 'B' }, targets: [{ id: 'town', name: 'town', store: { connectionId: 't' } }] },
        running: true,
        status: {
          jobId: 'j1',
          phase: 'realtime',
          runs: 10,
          lastRunAt: '2026-10-29T09:59:30Z',
          consecutiveFailures: 2,
          backoffMs: 20_000,
          targets: [{ targetId: 'town', phase: 'error', timeLog: { lag: 42, rowsWrittenTotal: 1000, rowsWrittenLastRun: 0, gapsFilled: 3, extraOnTarget: 1 }, lastError: { at: 'x', message: 'down', side: 'target' } }],
        },
      },
    ];
    const text = renderMetrics(
      {
        jobs: () => jobs,
        feeds: () => [{ id: 'f1', name: 'EDR', status: { running: true, records: 500, rowsWritten: 480, rowsSpooled: 20, lastRecordAt: '2026-10-29T09:59:55Z', lastError: 'store down' } as never }],
        alerts: { open: () => [{ rule: 'syncLag' }, { rule: 'syncLag' }] } as unknown as AlertManager,
        usage: () => ({ bytes: 4_000_000, spool: 20, audit: 39, events: 87 }),
        version: '0.1.0',
      },
      now,
    );
    expect(text).toContain('openwitsml_up{version="0.1.0"} 1');
    expect(text).toContain('openwitsml_sync_job_running{job="j1",name="Rig \\"12\\" → Town"} 1');
    expect(text).toContain('openwitsml_sync_job_consecutive_failures{job="j1",name="Rig \\"12\\" → Town"} 2');
    expect(text).toContain('openwitsml_sync_job_backoff_seconds{job="j1",name="Rig \\"12\\" → Town"} 20');
    expect(text).toContain('openwitsml_sync_job_last_pass_age_seconds{job="j1",name="Rig \\"12\\" → Town"} 30');
    expect(text).toContain('openwitsml_sync_target_error{job="j1",name="Rig \\"12\\" → Town",target="town",side="target"} 1');
    expect(text).toContain('openwitsml_sync_lag_seconds{job="j1",name="Rig \\"12\\" → Town",target="town"} 42');
    expect(text).toContain('openwitsml_sync_rows_written_total{job="j1",name="Rig \\"12\\" → Town",target="town",kind="timeLog"} 1000');
    expect(text).toContain('openwitsml_wits_feed_rows_spooled{feed="f1",name="EDR"} 20');
    expect(text).toContain('openwitsml_wits_feed_last_record_age_seconds{feed="f1",name="EDR"} 5');
    expect(text).toContain('openwitsml_alerts_open{rule="syncLag"} 2');
    expect(text).toContain('openwitsml_alerts_open{rule="syncError"} 0');
    expect(text).toContain('openwitsml_state_bytes 4000000');
    expect(text).toMatch(/# TYPE openwitsml_sync_rows_written_total counter/);
  });
});
