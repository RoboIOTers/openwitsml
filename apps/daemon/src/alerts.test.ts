import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { StateDb } from '@openwitsml/state';
import { AlertManager, type AlertChannel } from './alerts.js';
import type { JobView } from './jobs.js';
import { openSecretBox } from './secrets.js';
import type { WitsStatus } from './wits.js';

const box = () => openSecretBox(join(mkdtempSync(join(tmpdir(), 'owml-alerts-')), 'secret.key'), { protection: 'file' });
const T0 = Date.parse('2026-10-25T08:00:00Z');
const at = (min: number) => new Date(T0 + min * 60_000);

function job(lag: number | undefined, phase: 'realtime' | 'error' = 'realtime', lastRunMin = 0): JobView {
  return {
    config: { id: 'j1', name: 'Noor-01 rig to town' } as JobView['config'],
    running: true,
    status: { jobId: 'j1', phase, runs: 5, lastRunAt: at(lastRunMin).toISOString(), targets: [{ targetId: 'town', phase, timeLog: { lag, rowsWrittenTotal: 0, rowsWrittenLastRun: 0 }, lastError: phase === 'error' ? { at: at(0).toISOString(), message: 'link down' } : undefined }] },
  };
}

function setup() {
  const state = new StateDb(':memory:');
  const sent: Array<{ channel: string; subject: string }> = [];
  let jobs: JobView[] = [];
  let feeds: Array<{ id: string; name: string; status: WitsStatus }> = [];
  const alerts = new AlertManager(state, box(), { jobs: () => jobs, feeds: () => feeds }, () => {}, async (ch, subject) => void sent.push({ channel: ch.name, subject }));
  const hook: AlertChannel = { id: 'teams', name: 'Town Teams', kind: 'webhook', url: 'https://example.invalid/hook' };
  alerts.saveSettings({ ...alerts.settings(), channels: [hook], repeatMinutes: 60 });
  return { state, sent, alerts, setJobs: (j: JobView[]) => (jobs = j), setFeeds: (f: typeof feeds) => (feeds = f) };
}

describe('AlertManager', () => {
  it('opens a lag alert only after it lasts, reminds hourly, and resolves once', async () => {
    const { sent, alerts, setJobs, state } = setup();
    // 15 min behind (limit 5 min, must last 5 min); the job keeps completing passes meanwhile
    const tick = async (min: number, lag: number) => {
      setJobs([job(lag, 'realtime', min)]);
      await alerts.evaluate(at(min));
    };
    await tick(0, 900);
    await tick(4, 900);
    expect(sent).toEqual([]);
    await tick(5, 900);
    expect(sent.map((s) => s.subject)).toEqual(['[OpenWITSML] ALERT: Town is behind the rig — job "Noor-01 rig to town" → town']);
    expect(alerts.open()).toHaveLength(1);
    await tick(30, 900);
    expect(sent).toHaveLength(1);
    await tick(66, 900);
    expect(sent.at(-1)?.subject).toMatch(/^\[OpenWITSML\] STILL OPEN/);
    await tick(67, 20);
    expect(sent.at(-1)?.subject).toMatch(/^\[OpenWITSML\] RESOLVED: Town is behind the rig/);
    expect(sent).toHaveLength(3);
    expect(alerts.open()).toEqual([]);
    expect(state.events({ jobId: 'alerts' }).map((e) => e.message.split(':')[0])).toEqual(['ALERT', 'STILL OPEN', 'RESOLVED']);
  });

  it('flags a job that stops completing passes', async () => {
    const { sent, alerts, setJobs } = setup();
    setJobs([job(10, 'realtime', 0)]);
    await alerts.evaluate(at(9));
    expect(sent).toEqual([]);
    await alerts.evaluate(at(11));
    expect(sent.map((s) => s.subject)).toEqual(['[OpenWITSML] ALERT: Sync job not completing — job "Noor-01 rig to town"']);
  });

  it('never notifies a blip shorter than the wait', async () => {
    const { sent, alerts, setJobs } = setup();
    setJobs([job(undefined, 'error', 0)]);
    await alerts.evaluate(at(0));
    setJobs([job(undefined, 'realtime', 1)]);
    await alerts.evaluate(at(1));
    setJobs([job(undefined, 'realtime', 9)]);
    await alerts.evaluate(at(9));
    expect(sent).toEqual([]);
  });

  it('gives a feed that has just started time to receive its first record', async () => {
    const { sent, alerts, setFeeds } = setup();
    setFeeds([{ id: 'f1', name: 'Rig WITS0', status: { id: 'f1', running: true, peers: 0, records: 0, badLines: 0, rowsSpooled: 0, rowsWritten: 0, startedAt: at(0).toISOString() } }]);
    await alerts.evaluate(at(1));
    expect(sent).toEqual([]);
    await alerts.evaluate(at(3));
    expect(sent.map((s) => s.subject)).toEqual(['[OpenWITSML] ALERT: WITS0 feed silent — WITS0 feed "Rig WITS0"']);
  });

  it('flags a silent WITS0 feed and a feed whose store is down', async () => {
    const { sent, alerts, setFeeds } = setup();
    const status: WitsStatus = { id: 'f1', running: true, peers: 1, records: 10, badLines: 0, rowsSpooled: 40, rowsWritten: 10, lastRecordAt: at(0).toISOString(), lastError: 'ECONNRESET' };
    setFeeds([{ id: 'f1', name: 'Rig WITS0', status }]);
    await alerts.evaluate(at(0));
    await alerts.evaluate(at(3)); // silent for 3 min (> 2) → opens at once
    expect(sent.map((s) => s.subject)).toEqual(['[OpenWITSML] ALERT: WITS0 feed silent — WITS0 feed "Rig WITS0"']);
    await alerts.evaluate(at(5)); // store down since minute 0, 5 min wait
    expect(sent.at(-1)?.subject).toMatch(/cannot write to its store/);
  });

  it('routes a job to its own channels, snoozes reminders, and watches depth lag', async () => {
    const { sent, alerts, setJobs } = setup();
    const s = alerts.settings();
    alerts.saveSettings({
      ...s,
      channels: [...s.channels, { id: 'ops', name: 'Ops mail', kind: 'webhook', url: 'https://example.invalid/ops' }],
      routes: [{ jobId: 'j1', channelIds: ['ops'] }],
      maxDepthLag: 10,
    });
    const depthJob = (lag: number, min: number): JobView => {
      const j = job(0, 'realtime', min);
      j.status!.targets[0].depthLog = { lag, rowsWrittenTotal: 0, rowsWrittenLastRun: 0 };
      return j;
    };
    // depth lag 25 > 10, must last 10 min
    setJobs([depthJob(25, 0)]);
    await alerts.evaluate(at(0));
    expect(sent).toHaveLength(0);
    setJobs([depthJob(25, 11)]);
    await alerts.evaluate(at(11));
    expect(sent).toEqual([{ channel: 'Ops mail', subject: expect.stringContaining('ALERT: Town depth log is behind the rig') }]);
    const open = alerts.open();
    expect(open[0]).toMatchObject({ rule: 'syncDepthLag', jobId: 'j1' });
    // snoozed: no reminder after repeatMinutes; a second job without a route still goes to every channel
    alerts.snooze(open[0].key, 180, 'boss', at(11));
    setJobs([depthJob(25, 80)]);
    await alerts.evaluate(at(80));
    expect(sent).toHaveLength(1);
    setJobs([depthJob(25, 200)]);
    await alerts.evaluate(at(200));
    expect(sent).toHaveLength(2);
    expect(sent[1].subject).toContain('STILL OPEN');
    expect(() => alerts.snooze('nope', 5)).toThrow(/No open alert/);
  });

  it('keeps SMTP passwords sealed and out of the API view', () => {
    const { alerts, state } = setup();
    alerts.saveSettings({ ...alerts.settings(), channels: [{ id: 'mail', name: 'Ops mail', kind: 'email', smtp: { host: 'smtp.example.com', from: 'rig@example.com', to: ['ops@example.com'], user: 'rig', password: 's3cret' } }] });
    expect(JSON.stringify(state.records('alertSettings'))).not.toContain('s3cret');
    expect(alerts.settings().channels[0].smtp?.password).toBe('s3cret');
    expect(JSON.stringify(alerts.publicSettings())).not.toContain('s3cret');
    // saving again without a password keeps it
    const pub = alerts.publicSettings();
    alerts.saveSettings(pub);
    expect(alerts.settings().channels[0].smtp?.password).toBe('s3cret');
    expect(() => alerts.saveSettings({ ...pub, channels: [{ id: 'x', name: 'bad', kind: 'webhook', url: 'ftp://nope' }] })).toThrow(/http\(s\)/);
  });

  it('keeps webhook URLs sealed and shows only their host', () => {
    const { alerts, state } = setup();
    const secret = 'https://acme.webhook.office.com/webhookb2/aaaa-bbbb/IncomingWebhook/cccc';
    alerts.saveSettings({ ...alerts.settings(), channels: [{ id: 'teams', name: 'Town Teams', kind: 'webhook', url: secret }] });
    expect(JSON.stringify(state.records('alertSettings'))).not.toContain('webhookb2');
    expect(alerts.settings().channels[0].url).toBe(secret);
    const pub = alerts.publicSettings();
    expect(JSON.stringify(pub)).not.toContain('webhookb2');
    expect(pub.channels[0]).toMatchObject({ hasUrl: true, urlHost: 'acme.webhook.office.com' });
    // saving the public view back keeps the URL; a blank one too; a new one replaces it
    alerts.saveSettings(pub);
    expect(alerts.settings().channels[0].url).toBe(secret);
    alerts.saveSettings({ ...pub, channels: [{ ...pub.channels[0], url: '' }] });
    expect(alerts.settings().channels[0].url).toBe(secret);
    alerts.saveSettings({ ...pub, channels: [{ ...pub.channels[0], url: 'https://hooks.slack.com/services/x' }] });
    expect(alerts.settings().channels[0].url).toBe('https://hooks.slack.com/services/x');
    expect(() => alerts.saveSettings({ ...pub, channels: [{ id: 'new', name: 'empty', kind: 'webhook' }] })).toThrow(/needs a URL/);
  });
});
