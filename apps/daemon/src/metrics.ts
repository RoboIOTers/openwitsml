import type { FastifyInstance } from 'fastify';
import type { AlertManager } from './alerts.js';
import type { JobView } from './jobs.js';
import type { WitsStatus } from './wits.js';
import { processInfo } from './health.js';

/**
 * Prometheus exposition of what the dashboard shows, for a NOC that scrapes rather than watches:
 * sync lag and rows per target, errors, backoff, WITS0 feed activity and spool depth, open alerts,
 * state database size. Text format 0.0.4; labels are escaped.
 */

export interface MetricsSources {
  jobs: () => JobView[];
  feeds: () => Array<{ id: string; name: string; status: WitsStatus }>;
  alerts: AlertManager;
  usage: () => { bytes: number; spool: number; audit: number; events: number };
  version: string;
  /** Event-loop delay over the last minute (see health.ts); absent in tests. */
  loop?: () => { p99Ms: number; maxMs: number };
}

const esc = (v: string) => v.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');
const labels = (l: Record<string, string | undefined>) =>
  Object.entries(l)
    .filter(([, v]) => v !== undefined)
    .map(([k, v]) => `${k}="${esc(String(v))}"`)
    .join(',');

export function renderMetrics(s: MetricsSources, now = Date.now()): string {
  const out: string[] = [];
  const help = (name: string, type: 'gauge' | 'counter', text: string) => out.push(`# HELP ${name} ${text}`, `# TYPE ${name} ${type}`);
  const line = (name: string, l: Record<string, string | undefined>, v: number | undefined) => {
    if (v === undefined || !Number.isFinite(v)) return;
    out.push(`${name}{${labels(l)}} ${v}`);
  };

  help('openwitsml_up', 'gauge', 'The daemon answers.');
  out.push(`openwitsml_up{${labels({ version: s.version })}} 1`);

  const jobs = s.jobs();
  help('openwitsml_sync_job_running', 'gauge', '1 while the sync job loop runs.');
  help('openwitsml_sync_job_consecutive_failures', 'gauge', 'Failed passes in a row (0 when healthy).');
  help('openwitsml_sync_job_backoff_seconds', 'gauge', 'Wait before the next attempt while passes fail.');
  help('openwitsml_sync_job_last_pass_age_seconds', 'gauge', 'Seconds since the last completed pass.');
  for (const j of jobs) {
    const l = { job: j.config.id, name: j.config.name };
    line('openwitsml_sync_job_running', l, j.running ? 1 : 0);
    line('openwitsml_sync_job_consecutive_failures', l, j.status?.consecutiveFailures ?? 0);
    line('openwitsml_sync_job_backoff_seconds', l, (j.status?.backoffMs ?? 0) / 1000);
    if (j.status?.lastRunAt) line('openwitsml_sync_job_last_pass_age_seconds', l, Math.max(0, (now - Date.parse(j.status.lastRunAt)) / 1000));
  }
  help('openwitsml_sync_target_error', 'gauge', '1 while the target is in error; side says which store failed.');
  help('openwitsml_sync_lag_seconds', 'gauge', 'Time log: how far the target trails the source.');
  help('openwitsml_sync_depth_lag', 'gauge', 'Depth log: index units the target trails the source.');
  help('openwitsml_sync_rows_written_total', 'counter', 'Rows written to the target since the job was created.');
  help('openwitsml_sync_gaps_filled_total', 'counter', 'Rows the gap scanner re-sent.');
  help('openwitsml_sync_extra_on_target', 'gauge', 'Rows the target has in the scanned window that the source does not.');
  for (const j of jobs) {
    for (const t of j.status?.targets ?? []) {
      const l = { job: j.config.id, name: j.config.name, target: t.targetId };
      line('openwitsml_sync_target_error', { ...l, side: t.lastError?.side }, t.lastError ? 1 : 0);
      if (t.timeLog?.lag !== undefined) line('openwitsml_sync_lag_seconds', l, t.timeLog.lag);
      if (t.depthLog?.lag !== undefined) line('openwitsml_sync_depth_lag', l, t.depthLog.lag);
      for (const kind of ['timeLog', 'depthLog', 'trajectory', 'mudLog'] as const) {
        const o = t[kind];
        if (!o) continue;
        line('openwitsml_sync_rows_written_total', { ...l, kind }, o.rowsWrittenTotal);
        if (o.gapsFilled !== undefined) line('openwitsml_sync_gaps_filled_total', { ...l, kind }, o.gapsFilled);
        if (o.extraOnTarget !== undefined) line('openwitsml_sync_extra_on_target', { ...l, kind }, o.extraOnTarget);
      }
    }
  }

  const feeds = s.feeds();
  help('openwitsml_wits_feed_running', 'gauge', '1 while the WITS0 feed listens.');
  help('openwitsml_wits_feed_records_total', 'counter', 'WITS0 records received since the feed started.');
  help('openwitsml_wits_feed_rows_written_total', 'counter', 'Rows written to the store since the feed started.');
  help('openwitsml_wits_feed_rows_spooled', 'gauge', 'Rows waiting in the spool (store unreachable or behind).');
  help('openwitsml_wits_feed_last_record_age_seconds', 'gauge', 'Seconds since the last WITS0 record arrived.');
  help('openwitsml_wits_feed_error', 'gauge', '1 while the feed cannot write to its store.');
  for (const f of feeds) {
    const l = { feed: f.id, name: f.name };
    line('openwitsml_wits_feed_running', l, f.status.running ? 1 : 0);
    line('openwitsml_wits_feed_records_total', l, f.status.records);
    line('openwitsml_wits_feed_rows_written_total', l, f.status.rowsWritten);
    line('openwitsml_wits_feed_rows_spooled', l, f.status.rowsSpooled);
    if (f.status.lastRecordAt) line('openwitsml_wits_feed_last_record_age_seconds', l, Math.max(0, (now - Date.parse(f.status.lastRecordAt)) / 1000));
    line('openwitsml_wits_feed_error', l, f.status.lastError ? 1 : 0);
  }

  help('openwitsml_alerts_open', 'gauge', 'Alerts open right now, by rule.');
  const byRule = new Map<string, number>();
  for (const a of s.alerts.open()) byRule.set(a.rule, (byRule.get(a.rule) ?? 0) + 1);
  for (const rule of ['syncError', 'syncLag', 'syncDepthLag', 'syncStale', 'dataQuality', 'witsSilent', 'witsStoreDown']) line('openwitsml_alerts_open', { rule }, byRule.get(rule) ?? 0);
  help('openwitsml_sync_quality_issues', 'gauge', 'Curves flagged on the last pass (frozen, mostly null or spiky) plus duplicate-index findings.');
  for (const j of jobs) {
    for (const t of j.status?.targets ?? []) {
      for (const kind of ['timeLog', 'depthLog'] as const) {
        const q = t[kind]?.quality;
        if (q) line('openwitsml_sync_quality_issues', { job: j.config.id, name: j.config.name, target: t.targetId, kind }, q.issues.length);
      }
    }
  }

  const u = s.usage();
  help('openwitsml_state_bytes', 'gauge', 'Size of the state database and its WAL on disk.');
  help('openwitsml_state_rows', 'gauge', 'Rows in the state database, by table.');
  out.push(`openwitsml_state_bytes ${u.bytes}`);
  line('openwitsml_state_rows', { table: 'wits_spool' }, u.spool);
  line('openwitsml_state_rows', { table: 'audit' }, u.audit);
  line('openwitsml_state_rows', { table: 'events' }, u.events);

  const p = processInfo();
  help('openwitsml_process_uptime_seconds', 'gauge', 'Seconds since the daemon started.');
  help('openwitsml_process_resident_bytes', 'gauge', 'Resident set size of the daemon process.');
  help('openwitsml_process_heap_used_bytes', 'gauge', 'V8 heap in use.');
  help('openwitsml_process_heap_limit_bytes', 'gauge', 'V8 heap limit (NODE_OPTIONS --max-old-space-size).');
  out.push(`openwitsml_process_uptime_seconds ${p.uptimeSeconds}`, `openwitsml_process_resident_bytes ${p.rssBytes}`, `openwitsml_process_heap_used_bytes ${p.heapUsedBytes}`);
  if (p.heapLimitBytes) out.push(`openwitsml_process_heap_limit_bytes ${p.heapLimitBytes}`);
  if (s.loop) {
    const l = s.loop();
    help('openwitsml_event_loop_delay_seconds', 'gauge', 'Event-loop delay over the last minute: p99 and the longest stall.');
    line('openwitsml_event_loop_delay_seconds', { quantile: '0.99' }, l.p99Ms / 1000);
    line('openwitsml_event_loop_delay_seconds', { quantile: 'max' }, l.maxMs / 1000);
  }
  return out.join('\n') + '\n';
}

export async function registerMetrics(app: FastifyInstance, sources: MetricsSources): Promise<void> {
  app.get('/metrics', async (_req, reply) => reply.type('text/plain; version=0.0.4; charset=utf-8').send(renderMetrics(sources)));
}
