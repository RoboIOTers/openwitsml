import { OAuth2Error } from '@openwitsml/etp';
import cors, { type FastifyCorsOptions } from '@fastify/cors';
import Fastify, { LogController, type FastifyRequest, type FastifyServerOptions } from 'fastify';
import { join } from 'node:path';
import { HttpError, SoapFaultError, TransportError, WitsmlError } from '@openwitsml/core';
import { StateDb } from '@openwitsml/state';
import { AlertManager } from './alerts.js';
import { AuthService, registerAuth } from './auth.js';
import { ConnectionStore, defaultDataDir } from './connections.js';
import { JobManager } from './jobs.js';
import { registerAlertRoutes } from './routes-alerts.js';
import { registerSyncRoutes } from './routes-sync.js';
import { registerWitsRoutes } from './routes-wits.js';
import { registerRoutes } from './routes.js';
import { openSecretBox, type SecretBox } from './secrets.js';
import { EtpHub } from './etp.js';
import { registerEtpRoutes } from './routes-etp.js';
import { registerMetrics } from './metrics.js';
import { allowedOrigin, extraOrigins } from './origins.js';
import { registerUi } from './ui.js';
import { DAEMON_VERSION } from './version.js';
import { WitsManager } from './wits.js';
import { watchEventLoop } from './health.js';

/** A request slower than this is logged at warn level even when it succeeds. */
const SLOW_REQUEST_MS = 5_000;

export interface AppOptions {
  dataDir?: string;
  /** Inject for tests: an in-memory database, a file-protected secret box, a quiet logger. */
  state?: StateDb;
  secrets?: SecretBox;
  logger?: FastifyServerOptions['logger'];
}

/** The daemon without listening: every route, manager and hook. index.ts starts it; tests inject requests. */
export async function buildApp(opts: AppOptions = {}) {
  const dataDir = opts.dataDir ?? defaultDataDir();
  const app = Fastify({
    logger: opts.logger ?? { level: process.env.OPENWITSML_LOG_LEVEL ?? 'info' },
    bodyLimit: 64 * 1024 * 1024, // AddToStore of a long log can be big
    // Two log lines per request at info level were the daemon's main disk writer: the screen asks
    // several routes every 3-5 s for as long as it is open. Failed and slow requests are still
    // logged (hook below); every request is, at debug level.
    logController: new LogController({ disableRequestLogging: true }),
  });
  app.addHook('onResponse', (req, reply, done) => {
    const ms = Math.round(reply.elapsedTime);
    const status = reply.statusCode;
    const data = { method: req.method, url: req.url, status, ms, remote: req.ip };
    if (status >= 500) app.log.error(data, 'request failed');
    else if (status >= 400) app.log.info(data, 'request refused');
    else if (ms >= SLOW_REQUEST_MS) app.log.warn(data, 'slow request');
    else app.log.debug(data, 'request');
    done();
  });
  const loop = watchEventLoop((level, message, data) => app.log[level](data, message));
  app.addHook('onClose', (_instance, done) => {
    loop.stop();
    done();
  });

  const secrets = opts.secrets ?? openSecretBox(join(dataDir, 'secret.key'));
  const state = opts.state ?? StateDb.open(dataDir);
  const store = new ConnectionStore(state, secrets, (connectionId, call) => {
    app.log.debug({ connectionId, op: call.operation, ms: call.elapsedMs, result: call.response?.result, error: call.error ? String(call.error) : undefined }, 'wmls');
  });

  // CORS only for the daemon's own screen, local dev servers and the Tauri shell: any other web page
  // open on this PC gets no CORS headers, so the browser blocks it (see origins.ts).
  const extra = extraOrigins();
  await app.register(cors, () => (req: FastifyRequest, cb: (err: Error | null, options: FastifyCorsOptions) => void) => cb(null, { origin: allowedOrigin(req.headers.origin, req.headers.host, extra) }));
  // A text/plain POST needs no CORS preflight, so a refused page could still send one; without a
  // parser for it the request stops at 415 instead of reaching a route with a string body.
  app.removeContentTypeParser('text/plain');

  const auth = new AuthService(state);
  await registerAuth(app, auth, state);

  // Tolerate an empty body whatever content type the client claims for it: PowerShell's Invoke-RestMethod
  // and `curl -X POST -d ''` send application/x-www-form-urlencoded, browsers send application/json.
  app.removeContentTypeParser('application/json');
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (_req, body, done) => {
    const text = typeof body === 'string' ? body : body.toString('utf8');
    if (text.trim() === '') return done(null, undefined);
    try {
      done(null, JSON.parse(text));
    } catch (e) {
      const err = e as Error & { statusCode?: number };
      err.statusCode = 400;
      done(err, undefined);
    }
  });
  app.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string' }, (_req, body, done) => {
    const text = typeof body === 'string' ? body : body.toString('utf8');
    if (text.trim() === '') return done(null, undefined);
    const err = new Error('Send JSON (application/json); form encoding is not supported') as Error & { statusCode?: number };
    err.statusCode = 415;
    done(err, undefined);
  });

  // Strip the verbose `raw` parse trees from every JSON reply.
  app.setReplySerializer((payload) => JSON.stringify(payload, (key, value) => (key === 'raw' ? undefined : value)));

  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof WitsmlError) {
      return reply.status(502).send({ error: { kind: 'witsml', operation: err.operation, code: err.code, suppMsg: err.suppMsg, message: err.message, objectType: err.request?.type, optionsIn: err.request?.optionsIn, asked: askedFor(err.request?.query) } });
    }
    if (err instanceof HttpError) {
      return reply.status(502).send({ error: { kind: 'http', status: err.status, message: err.message } });
    }
    if (err instanceof SoapFaultError) {
      return reply.status(502).send({ error: { kind: 'soap', faultCode: err.faultCode, message: err.message } });
    }
    if (err instanceof TransportError) {
      return reply.status(504).send({ error: { kind: 'transport', message: err.message } });
    }
    if (err instanceof OAuth2Error) {
      // The token endpoint refused or failed: the operator needs its words, not a generic 500.
      return reply.status(502).send({ error: { kind: 'oauth2', status: err.status, code: err.error, message: err.message } });
    }
    // What an ETP store answered (a protocol exception, no reply, a closed session) is the operator's
    // to read, like a WITSML error: it is the store's word, not a fault inside this service.
    if ((err as { statusCode?: number }).statusCode === undefined && err instanceof Error && ((err as { etpCode?: number }).etpCode !== undefined || /^ETP\b/.test(err.message))) {
      app.log.warn({ reqId: _req.id }, err.message);
      return reply.status(502).send({ error: { kind: 'etp', code: (err as { etpCode?: number }).etpCode, message: err.message } });
    }
    const status = (err as { statusCode?: number }).statusCode ?? 500;
    // 501 is "this store or session cannot do that", said in words meant for the operator.
    if (status >= 500 && status !== 501) {
      // The detail goes to the log, not to the caller.
      app.log.error(err);
      return reply.status(status).send({ error: { kind: 'internal', message: `Internal error (request ${_req.id}); see the daemon log` } });
    }
    return reply.status(status).send({ error: { kind: 'request', message: err instanceof Error ? err.message : String(err) } });
  });

  const jobs = new JobManager(state, store, secrets, (level, message, data) => app.log[level]({ ...data }, message));

  await registerRoutes(app, store, state);
  await registerSyncRoutes(app, jobs, state);
  const wits = new WitsManager(state, store, (level, message, data) => app.log[level]({ ...data }, message));
  await registerWitsRoutes(app, wits);
  const alerts = new AlertManager(state, secrets, { jobs: () => jobs.list(), feeds: () => wits.listFeeds() }, (level, message) => app.log[level](message));
  await registerAlertRoutes(app, alerts, state);
  await registerMetrics(app, { jobs: () => jobs.list(), feeds: () => wits.listFeeds(), alerts, usage: () => state.usage(), version: DAEMON_VERSION, loop: () => loop.snapshot() });

  // Sync events are kept 30 days; the audit trail for ever unless OPENWITSML_AUDIT_DAYS says otherwise.
  const auditDays = Number(process.env.OPENWITSML_AUDIT_DAYS) || 0;
  const prune = () => {
    state.pruneEvents(30);
    if (auditDays > 0) state.pruneAudit(auditDays);
    try {
      state.maintain();
    } catch (e) {
      app.log.warn({ err: e }, 'state maintenance skipped');
    }
  };
  prune();
  setInterval(prune, 6 * 3600_000).unref();

  const etp = new EtpHub(store, (level, message) => app.log[level](message));
  await registerEtpRoutes(app, etp);
  jobs.attachEtp(etp);

  const ui = registerUi(app);

  return { app, state, secrets, store, jobs, wits, alerts, auth, etp, dataDir, ui };
}

/** The element names of a refused query, in order and once each: enough to tell which request it was without the uids. */
function askedFor(query: string | undefined): string | undefined {
  if (!query) return undefined;
  const names = [...query.matchAll(/<([A-Za-z][A-Za-z0-9]*)[\s/>]/g)].map((m) => m[1]);
  const unique = [...new Set(names.slice(2))];
  return unique.length ? unique.slice(0, 40).join(', ') : 'identity only';
}
