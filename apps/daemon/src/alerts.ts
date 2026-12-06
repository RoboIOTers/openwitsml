import nodemailer from 'nodemailer';
import type { StateDb } from '@openwitsml/state';
import type { JobView } from './jobs.js';
import { isSealed, type SecretBox } from './secrets.js';
import type { WitsStatus } from './wits.js';

/**
 * Alerts: conditions the town office must hear about without watching the screen. Each rule is
 * evaluated every 30 s and must hold for its `forMinutes` before anything is sent; a notification
 * goes out when an alert opens, again every `repeatMinutes` while it stays open, and once when it
 * clears. Channels: a webhook (Microsoft Teams, Slack and Google Chat accept the `text` field) and
 * email over SMTP.
 */

export type AlertRule = 'syncError' | 'syncLag' | 'syncDepthLag' | 'syncStale' | 'dataQuality' | 'witsSilent' | 'witsStoreDown';

/** Which channels hear about one job or feed; an alert without a matching route goes to every channel. */
export interface AlertRoute {
  jobId?: string;
  feedId?: string;
  channelIds: string[];
}

export interface AlertChannel {
  id: string;
  name: string;
  kind: 'webhook' | 'email';
  /** webhook: the URL to POST to. Sealed at rest: a Teams/Slack webhook URL lets anyone post as us. */
  url?: string;
  /** API replies only: a URL is saved (its host, for recognition) and is never sent back. */
  hasUrl?: boolean;
  urlHost?: string;
  /** email: SMTP server and addresses. The password is sealed at rest like connection passwords. */
  smtp?: { host: string; port?: number; secure?: boolean; user?: string; password?: string; from: string; to: string[] };
}

export interface AlertSettings {
  enabled: boolean;
  channels: AlertChannel[];
  /** Per-rule switch and how long the condition must last (minutes). */
  rules: Record<AlertRule, { enabled: boolean; forMinutes: number }>;
  /** Town may trail the rig by this much before syncLag fires (seconds, time logs). */
  maxLagSeconds: number;
  /** Same for depth logs, in index units (metres or feet as the log is indexed). */
  maxDepthLag: number;
  repeatMinutes: number;
  /** Per-job or per-feed channel routing; jobs and feeds without a route alert every channel. */
  routes?: AlertRoute[];
}

export interface Alert {
  key: string;
  rule: AlertRule;
  /** What it is about: a job and target, or a WITS0 feed. */
  subject: string;
  message: string;
  /** The job or feed behind it, for routing and the screen. */
  jobId?: string;
  feedId?: string;
  /** When the condition was first seen. */
  since: string;
  /** Opened = notified (the condition outlasted forMinutes). */
  openedAt?: string;
  notifiedAt?: string;
  /** Acknowledged: no reminders until then (the RESOLVED message still goes out). */
  snoozedUntil?: string;
  snoozedBy?: string;
}

export const DEFAULT_ALERTS: AlertSettings = {
  enabled: true,
  channels: [],
  rules: {
    syncError: { enabled: true, forMinutes: 2 },
    syncLag: { enabled: true, forMinutes: 5 },
    syncDepthLag: { enabled: true, forMinutes: 10 },
    syncStale: { enabled: true, forMinutes: 10 },
    dataQuality: { enabled: true, forMinutes: 15 },
    witsSilent: { enabled: true, forMinutes: 2 },
    witsStoreDown: { enabled: true, forMinutes: 5 },
  },
  maxLagSeconds: 300,
  maxDepthLag: 50,
  repeatMinutes: 60,
  routes: [],
};

const RULE_TEXT: Record<AlertRule, string> = {
  syncError: 'Sync job failing',
  syncLag: 'Town is behind the rig',
  syncDepthLag: 'Town depth log is behind the rig',
  syncStale: 'Sync job not completing',
  dataQuality: 'Suspect data from the rig',
  witsSilent: 'WITS0 feed silent',
  witsStoreDown: 'WITS0 feed cannot write to its store',
};

type Logger = (level: 'debug' | 'info' | 'warn' | 'error', message: string) => void;

export interface AlertSources {
  jobs: () => JobView[];
  feeds: () => Array<{ id: string; name: string; status: WitsStatus }>;
}

export class AlertManager {
  private readonly current = new Map<string, Alert>();
  private timer?: NodeJS.Timeout;

  constructor(
    private readonly state: StateDb,
    private readonly box: SecretBox,
    private readonly sources: AlertSources,
    private readonly log: Logger,
    private readonly send: (ch: AlertChannel, subject: string, text: string, payload: Record<string, unknown>) => Promise<void> = deliver,
  ) {}

  start(everyMs = 30_000): void {
    this.timer = setInterval(() => void this.evaluate(), everyMs);
    this.timer.unref();
  }

  stop(): void {
    clearInterval(this.timer);
  }

  // -------------------------------------------------------------- settings

  settings(): AlertSettings {
    const stored = this.state.records<AlertSettings & { id: string }>('alertSettings')[0];
    if (!stored) return structuredClone(DEFAULT_ALERTS);
    const { id: _id, ...s } = stored;
    return {
      ...DEFAULT_ALERTS,
      ...s,
      rules: { ...DEFAULT_ALERTS.rules, ...s.rules },
      channels: s.channels.map((c) => ({
        ...c,
        url: c.url && isSealed(c.url) ? this.openOrDrop(c.url) : c.url,
        smtp: c.smtp?.password && isSealed(c.smtp.password) ? { ...c.smtp, password: this.openOrDrop(c.smtp.password) } : c.smtp,
      })),
    };
  }

  /** Settings for the API: webhook URLs and SMTP passwords replaced by hasUrl/urlHost and hasPassword. */
  publicSettings(): AlertSettings {
    const s = this.settings();
    return {
      ...s,
      channels: s.channels.map((c) => ({
        ...c,
        url: undefined,
        hasUrl: Boolean(c.url),
        urlHost: c.url ? hostOf(c.url) : undefined,
        smtp: c.smtp ? ({ ...c.smtp, password: undefined, hasPassword: Boolean(c.smtp.password) } as AlertChannel['smtp']) : undefined,
      })),
    };
  }

  saveSettings(next: AlertSettings): AlertSettings {
    const prev = this.settings();
    const stored = (c: AlertChannel) => prev.channels.find((p) => p.id === c.id);
    for (const c of next.channels ?? []) {
      if (!c.id || !c.name) throw badRequest('each channel needs an id and a name');
      // An omitted or blank URL keeps the stored one (the UI never receives it).
      if (c.kind === 'webhook' && !c.url && !stored(c)?.url) throw badRequest(`channel ${c.name}: webhook needs a URL`);
      if (c.kind === 'webhook' && c.url && !/^https?:\/\//i.test(c.url)) throw badRequest(`channel ${c.name}: webhook url must be http(s)`);
      if (c.kind === 'email' && (!c.smtp?.host || !c.smtp.from || !c.smtp.to?.length)) throw badRequest(`channel ${c.name}: email needs smtp host, from and at least one to`);
    }
    const channels = (next.channels ?? []).map((c) => {
      const { hasUrl: _u, urlHost: _uh, ...rest } = c;
      const url = c.kind === 'webhook' ? (c.url || stored(c)?.url) : undefined;
      const out: AlertChannel = { ...rest, url: url ? this.box.seal(url) : undefined };
      if (!c.smtp) return out;
      // Same for the SMTP password.
      const keep = c.smtp.password === undefined ? stored(c)?.smtp?.password : c.smtp.password;
      const { hasPassword: _h, ...smtp } = c.smtp as typeof c.smtp & { hasPassword?: boolean };
      return { ...out, smtp: { ...smtp, password: keep ? this.box.seal(keep) : undefined } };
    });
    const merged: AlertSettings = { ...DEFAULT_ALERTS, ...next, rules: { ...DEFAULT_ALERTS.rules, ...next.rules }, channels };
    this.state.putRecord('alertSettings', 'settings', { id: 'settings', ...merged });
    return this.publicSettings();
  }

  open(): Alert[] {
    return [...this.current.values()].filter((a) => a.openedAt).sort((a, b) => a.since.localeCompare(b.since));
  }

  /** Acknowledges an open alert: no reminder for `minutes` (default 60). It still clears on its own. */
  snooze(key: string, minutes = 60, by?: string, now = new Date()): Alert {
    const a = this.current.get(key);
    if (!a || !a.openedAt) throw Object.assign(new Error(`No open alert ${key}`), { statusCode: 404 });
    a.snoozedUntil = new Date(now.getTime() + Math.max(1, Math.min(minutes || 60, 7 * 24 * 60)) * 60_000).toISOString();
    a.snoozedBy = by;
    this.log('info', `alert ${key} snoozed until ${a.snoozedUntil}${by ? ` by ${by}` : ''}`);
    return a;
  }

  /** Sends a test message on one channel (or all), so set-up mistakes show at once. */
  async test(channelId?: string): Promise<Array<{ channel: string; ok: boolean; error?: string }>> {
    const s = this.settings();
    const chans = s.channels.filter((c) => !channelId || c.id === channelId);
    if (!chans.length) throw badRequest('no alert channel configured');
    return Promise.all(
      chans.map(async (c) => {
        try {
          await this.send(c, '[OpenWITSML] Test alert', 'This is a test message from OpenWITSML. Alerts will arrive here.', { kind: 'test' });
          return { channel: c.name, ok: true };
        } catch (e) {
          return { channel: c.name, ok: false, error: (e as Error).message };
        }
      }),
    );
  }

  // ------------------------------------------------------------- evaluate

  /** One pass: what is wrong now, what opened, what cleared. Exposed for tests. */
  async evaluate(now = new Date()): Promise<void> {
    const s = this.settings();
    if (!s.enabled) return;
    const seen = new Map<string, Omit<Alert, 'since'>>();
    const flag = (rule: AlertRule, key: string, subject: string, message: string, scope: { jobId?: string; feedId?: string }) => {
      if (s.rules[rule]?.enabled) seen.set(`${rule}:${key}`, { key: `${rule}:${key}`, rule, subject, message, ...scope });
    };

    for (const j of this.sources.jobs()) {
      if (!j.running || !j.status) continue;
      const name = j.config.name;
      const scope = { jobId: j.config.id };
      const last = j.status.lastRunAt ? Date.parse(j.status.lastRunAt) : j.status.startedAt ? Date.parse(j.status.startedAt) : undefined;
      if (last !== undefined && now.getTime() - last > s.rules.syncStale.forMinutes * 60_000) {
        flag('syncStale', j.config.id, `job "${name}"`, `no completed sync pass since ${new Date(last).toISOString()}`, scope);
      }
      for (const t of j.status.targets) {
        const where = `job "${name}" → ${t.targetId}`;
        if (t.phase === 'error' || t.lastError) {
          const side = t.lastError?.side === 'source' ? 'rig store: ' : t.lastError?.side === 'target' ? 'town store: ' : '';
          flag('syncError', `${j.config.id}:${t.targetId}`, where, `${side}${t.lastError?.message ?? 'target in error'}`, scope);
        }
        const lag = t.timeLog?.lag;
        if (lag !== undefined && lag > s.maxLagSeconds) flag('syncLag', `${j.config.id}:${t.targetId}`, where, `time log is ${Math.round(lag / 60)} min behind the rig (limit ${Math.round(s.maxLagSeconds / 60)} min)`, scope);
        const dlag = t.depthLog?.lag;
        if (dlag !== undefined && dlag > s.maxDepthLag) flag('syncDepthLag', `${j.config.id}:${t.targetId}`, where, `depth log is ${Number(dlag.toFixed(2))} behind the rig (limit ${s.maxDepthLag})`, scope);
        // A stuck or dead sensor: the rows are moving, but what they carry is not what town wants.
        const suspect = [t.timeLog, t.depthLog].flatMap((o) => (o?.quality && (o.quality.frozen.length || o.quality.mostlyNull.length) ? o.quality.issues.filter((i) => /frozen|null/.test(i)) : []));
        if (suspect.length) flag('dataQuality', `${j.config.id}:${t.targetId}`, where, suspect.join('; '), scope);
      }
    }
    for (const f of this.sources.feeds()) {
      if (!f.status.running) continue;
      const scope = { feedId: f.id };
      const lastRec = f.status.lastRecordAt ? Date.parse(f.status.lastRecordAt) : undefined;
      const quietSince = lastRec ?? (f.status.startedAt ? Date.parse(f.status.startedAt) : now.getTime());
      if (now.getTime() - quietSince > s.rules.witsSilent.forMinutes * 60_000) {
        flag('witsSilent', f.id, `WITS0 feed "${f.name}"`, lastRec === undefined ? `no record received since it started ${new Date(quietSince).toISOString()}` : `no record since ${new Date(lastRec).toISOString()} (${f.status.peers} sender(s) connected)`, scope);
      }
      if (f.status.lastError && f.status.rowsSpooled > 0) flag('witsStoreDown', f.id, `WITS0 feed "${f.name}"`, `${f.status.rowsSpooled} row(s) waiting: ${f.status.lastError}`, scope);
    }

    // Open what has lasted long enough; clear what is gone.
    for (const [key, a] of seen) {
      const prev = this.current.get(key);
      const since = prev?.since ?? now.toISOString();
      const alert: Alert = { ...a, since, openedAt: prev?.openedAt, notifiedAt: prev?.notifiedAt, snoozedUntil: prev?.snoozedUntil, snoozedBy: prev?.snoozedBy };
      this.current.set(key, alert);
      // Rules measured as elapsed time already include their wait.
      const wait = a.rule === 'syncStale' || a.rule === 'witsSilent' ? 0 : s.rules[a.rule].forMinutes * 60_000;
      const snoozed = alert.snoozedUntil !== undefined && Date.parse(alert.snoozedUntil) > now.getTime();
      if (!alert.openedAt && now.getTime() - Date.parse(since) >= wait) {
        alert.openedAt = now.toISOString();
        await this.notify(s, alert, 'ALERT', now);
      } else if (alert.openedAt && alert.notifiedAt && !snoozed && now.getTime() - Date.parse(alert.notifiedAt) >= s.repeatMinutes * 60_000) {
        await this.notify(s, alert, 'STILL OPEN', now);
      }
    }
    for (const [key, a] of this.current) {
      if (seen.has(key)) continue;
      this.current.delete(key);
      if (a.openedAt) await this.notify(s, a, 'RESOLVED', now);
    }
  }

  private async notify(s: AlertSettings, a: Alert, what: 'ALERT' | 'STILL OPEN' | 'RESOLVED', now: Date): Promise<void> {
    a.notifiedAt = now.toISOString();
    const subject = `[OpenWITSML] ${what}: ${RULE_TEXT[a.rule]} — ${a.subject}`;
    const text = `${what}: ${RULE_TEXT[a.rule]}\n${a.subject}\n${a.message}\nsince ${a.since}${what === 'RESOLVED' ? `, cleared ${now.toISOString()}` : ''}`;
    this.state.event({ at: now.toISOString(), jobId: 'alerts', level: what === 'RESOLVED' ? 'info' : 'warn', message: `${what}: ${RULE_TEXT[a.rule]} — ${a.subject}: ${a.message}`, data: { rule: a.rule, key: a.key } });
    this.log(what === 'RESOLVED' ? 'info' : 'warn', subject);
    for (const ch of channelsFor(s, a)) {
      try {
        await this.send(ch, subject, text, { status: what, rule: a.rule, subject: a.subject, message: a.message, since: a.since });
      } catch (e) {
        this.log('error', `alert channel ${ch.name} failed: ${(e as Error).message}`);
        this.state.event({ at: now.toISOString(), jobId: 'alerts', level: 'error', message: `could not deliver to ${ch.name}: ${(e as Error).message}` });
      }
    }
  }

  private openOrDrop(sealed: string): string | undefined {
    try {
      return this.box.open(sealed);
    } catch {
      return undefined;
    }
  }
}

/** The channels an alert goes to: those of a matching route, else every channel. */
export function channelsFor(s: AlertSettings, a: Pick<Alert, 'jobId' | 'feedId'>): AlertChannel[] {
  const route = (s.routes ?? []).find((r) => (a.jobId && r.jobId === a.jobId) || (a.feedId && r.feedId === a.feedId));
  if (!route) return s.channels;
  return s.channels.filter((c) => route.channelIds.includes(c.id));
}

/** Default delivery: webhook POST or SMTP email. */
async function deliver(ch: AlertChannel, subject: string, text: string, payload: Record<string, unknown>): Promise<void> {
  if (ch.kind === 'webhook') {
    const res = await fetch(ch.url as string, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: `**${subject}**\n\n${text.replace(/\n/g, '\n\n')}`, title: subject, ...payload }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) throw new Error(`webhook answered HTTP ${res.status}`);
    return;
  }
  const smtp = ch.smtp as NonNullable<AlertChannel['smtp']>;
  const transport = nodemailer.createTransport({ host: smtp.host, port: smtp.port ?? 587, secure: smtp.secure ?? smtp.port === 465, auth: smtp.user ? { user: smtp.user, pass: smtp.password ?? '' } : undefined });
  await transport.sendMail({ from: smtp.from, to: smtp.to.join(', '), subject, text });
}

function badRequest(message: string): Error & { statusCode: number } {
  return Object.assign(new Error(message), { statusCode: 400 });
}

function hostOf(url: string): string | undefined {
  try {
    return new URL(url).host;
  } catch {
    return undefined;
  }
}
