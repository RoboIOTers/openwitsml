import type { FastifyInstance } from 'fastify';
import type { StateDb } from '@openwitsml/state';
import type { AlertManager, AlertSettings } from './alerts.js';
import { requester } from './who.js';

export async function registerAlertRoutes(app: FastifyInstance, alerts: AlertManager, state: StateDb): Promise<void> {
  /** Alerts open right now (the condition outlasted its wait and a notification went out). */
  app.get('/alerts', async () => alerts.open());

  app.get('/alerts/settings', async () => alerts.publicSettings());

  app.put<{ Body: AlertSettings }>('/alerts/settings', async (req) => {
    const saved = alerts.saveSettings(req.body);
    state.audit({ ...requester(req), action: 'alerts.update', ok: true, message: `${saved.channels.length} channel(s); ${saved.enabled ? 'enabled' : 'disabled'}` });
    return saved;
  });

  /** Sends a test message on every channel, or on `channelId`. */
  app.post<{ Body: { channelId?: string } | undefined }>('/alerts/test', async (req) => alerts.test(req.body?.channelId));

  /** Acknowledge an open alert: no reminders for `minutes` (default 60). */
  app.post<{ Params: { key: string }; Body: { minutes?: number } | undefined }>('/alerts/:key/ack', async (req) => {
    const who = requester(req);
    const a = alerts.snooze(req.params.key, req.body?.minutes, who.actor);
    state.audit({ ...who, action: 'alert.ack', ok: true, message: `${a.key} (${a.subject}) until ${a.snoozedUntil}` });
    return a;
  });
}
