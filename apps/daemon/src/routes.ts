import type { FastifyInstance } from 'fastify';
import { parseElementTree, type IndexType, type WitsmlClient } from '@openwitsml/core';
import type { StateDb } from '@openwitsml/state';
import { importLas, type LasImportRequest } from '@openwitsml/sync-engine';
import { redact, type ConnectionInput, type ConnectionStore } from './connections.js';
import { DAEMON_VERSION } from './version.js';
import { processInfo } from './health.js';
import { labPicture } from './layout.js';
import { requester } from './who.js';
import { latestRows } from './latest.js';

type IdParams = { id: string };
type WellParams = IdParams & { uidWell: string };
type WellboreParams = WellParams & { uidWellbore: string };
type ObjectParams = WellboreParams & { uid: string };
type TypeParams = WellboreParams & { type: string };

interface RawQueryBody {
  type: string;
  query: string;
  optionsIn?: string;
}

interface WriteBody {
  type: string;
  xml: string;
  optionsIn?: string;
}

class NotFound extends Error {
  statusCode = 404;
}

class BadRequest extends Error {
  statusCode = 400;
}

function validateInput(body: Partial<ConnectionInput>, requireAll: boolean): void {
  if (requireAll && (!body.name || (!body.url && !body.etpUrl))) throw new BadRequest('name and url (or etpUrl) are required');
  if (body.url && !/^https?:\/\//i.test(body.url)) throw new BadRequest('url must start with http:// or https://');
  if (body.etpUrl && !/^wss?:\/\//i.test(body.etpUrl)) throw new BadRequest('etpUrl must start with ws:// or wss://');
  if (body.etpVersion !== undefined && body.etpVersion !== null && body.etpVersion !== '1.1' && body.etpVersion !== '1.2') throw new BadRequest('etpVersion must be 1.1 or 1.2');
  if (body.etpAuth !== undefined && body.etpAuth !== null && !['basic', 'bearer', 'oauth2'].includes(body.etpAuth)) throw new BadRequest('etpAuth must be basic, bearer or oauth2');
  if (body.etpTokenUrl && !/^https?:\/\//i.test(body.etpTokenUrl)) throw new BadRequest('etpTokenUrl must start with http:// or https://');
  if (body.etpAuth === 'oauth2' && requireAll && (!body.etpTokenUrl || !body.etpClientId)) throw new BadRequest('OAuth 2.0 sign-in needs etpTokenUrl and etpClientId');
  if (body.etpAuth === 'bearer' && requireAll && !body.etpSecret) throw new BadRequest('Bearer sign-in needs etpSecret (the access token)');
  if (body.version !== undefined && body.version !== '1.3.1.1' && body.version !== '1.4.1.1') {
    throw new BadRequest('version must be 1.3.1.1 or 1.4.1.1');
  }
}

/** uidWell / uidWellbore / uid of the first object in a write document, for the audit trail. */
function identityOf(xml: string): { uidWell?: string; uidWellbore?: string; uid?: string } {
  try {
    const obj = parseElementTree(xml).children[0];
    if (!obj) return {};
    const a = obj.attrs;
    return obj.tag === 'well' ? { uidWell: a.uid } : obj.tag === 'wellbore' ? { uidWell: a.uidWell, uidWellbore: a.uid } : { uidWell: a.uidWell, uidWellbore: a.uidWellbore, uid: a.uid };
  } catch {
    return {};
  }
}

export async function registerRoutes(app: FastifyInstance, store: ConnectionStore, state: StateDb): Promise<void> {
  const clientFor = (id: string): WitsmlClient => {
    const p = store.get(id);
    if (!p) throw new NotFound(`No connection ${id}`);
    if (!p.url) throw new BadRequest(`Connection ${p.name} has no WITSML (SOAP) URL; it is browsed over ETP (/connections/${id}/etp/…)`);
    const c = store.client(id);
    if (!c) throw new NotFound(`No connection ${id}`);
    return c;
  };

  app.get('/health', async () => ({ ok: true, service: 'openwitsml-daemon', version: DAEMON_VERSION, time: new Date().toISOString(), ...processInfo() }));

  /** The Layout tab: the practice stores and the rig simulator on this PC (docs/LAB.md). */
  app.get('/layout', async () => ({ ...(await labPicture()), version: DAEMON_VERSION }));

  /** Disk and row counts of the state database (dashboard footer). */
  app.get('/state/usage', async () => state.usage());

  // ---------------------------------------------------------------- profiles

  app.get('/connections', async () => store.list());

  app.post<{ Body: ConnectionInput }>('/connections', async (req, reply) => {
    validateInput(req.body, true);
    const created = store.create(req.body);
    state.audit({ ...requester(req), action: 'connection.create', store: created.name, storeUrl: created.url, ok: true });
    return reply.status(201).send(redact(created));
  });

  app.put<{ Params: IdParams; Body: Partial<ConnectionInput> }>('/connections/:id', async (req) => {
    // An optional field sent as null or "" is cleared (JSON has no undefined).
    const body = (req.body ?? {}) as Record<string, unknown>;
    for (const k of ['username', 'version', 'etpUrl', 'etpVersion', 'etpAuth', 'etpTokenUrl', 'etpClientId', 'etpScope']) if (k in body && (body[k] === null || body[k] === '')) body[k] = undefined;
    for (const k of ['password', 'etpSecret']) if (body[k] === null) body[k] = undefined;
    validateInput(req.body, false);
    const before = store.get(req.params.id);
    if (before) {
      const next = { ...before, ...req.body };
      if (!next.url && !next.etpUrl) throw new BadRequest('a connection needs a WITSML url or an etpUrl');
    }
    const updated = store.update(req.params.id, req.body);
    if (!updated) throw new NotFound(`No connection ${req.params.id}`);
    const changed = Object.keys(req.body ?? {}).join(', ');
    state.audit({ ...requester(req), action: 'connection.update', store: updated.name, storeUrl: updated.url, ok: true, message: changed ? `changed ${changed}` : undefined });
    return redact(updated);
  });

  app.delete<{ Params: IdParams }>('/connections/:id', async (req, reply) => {
    const before = store.get(req.params.id);
    if (!store.remove(req.params.id)) throw new NotFound(`No connection ${req.params.id}`);
    state.audit({ ...requester(req), action: 'connection.delete', store: before?.name, storeUrl: before?.url, ok: true });
    return reply.status(204).send();
  });

  /** GetVersion + GetCap: the "Test connection" button. */
  app.post<{ Params: IdParams }>('/connections/:id/test', async (req) => {
    const info = await clientFor(req.params.id).connect();
    return { url: info.url, versions: info.versions, version: info.version, capabilities: info.capabilities };
  });

  // ------------------------------------------------------------------ browse

  app.get<{ Params: IdParams; Querystring: { active?: string } }>('/connections/:id/wells', async (req) =>
    clientFor(req.params.id).getWells({ activeOnly: req.query.active === '1' || req.query.active === 'true' }),
  );

  /** One well with its surface location (wellLocation), for anti-collision between wells. */
  app.get<{ Params: WellParams }>('/connections/:id/wells/:uidWell/location', async (req) => {
    const w = await clientFor(req.params.id).getWellWithLocation(req.params.uidWell);
    if (!w) throw new NotFound(`Well ${req.params.uidWell} not found`);
    return { uid: w.uid, name: w.name, location: w.location ?? null };
  });

  app.get<{ Params: WellParams }>('/connections/:id/wells/:uidWell/wellbores', async (req) =>
    clientFor(req.params.id).getWellbores({ uidWell: req.params.uidWell }),
  );

  app.get<{ Params: TypeParams }>('/connections/:id/wells/:uidWell/wellbores/:uidWellbore/objects/:type', async (req) =>
    clientFor(req.params.id).listObjects(req.params.type, { uidWell: req.params.uidWell, uidWellbore: req.params.uidWellbore }),
  );

  app.get<{ Params: WellboreParams }>('/connections/:id/wells/:uidWell/wellbores/:uidWellbore/logs', async (req) =>
    clientFor(req.params.id).getLogLimits({ uidWell: req.params.uidWell, uidWellbore: req.params.uidWellbore }),
  );

  app.get<{ Params: ObjectParams }>('/connections/:id/wells/:uidWell/wellbores/:uidWellbore/logs/:uid', async (req) => {
    const [log] = await clientFor(req.params.id).getLogHeaders({ uidWell: req.params.uidWell, uidWellbore: req.params.uidWellbore, uid: req.params.uid });
    if (!log) throw new NotFound('Log not found');
    return log;
  });

  app.get<{
    Params: ObjectParams;
    Querystring: { start?: string; end?: string; mnemonics?: string; maxReturnNodes?: string; latest?: string; indexType?: string };
  }>('/connections/:id/wells/:uidWell/wellbores/:uidWellbore/logs/:uid/data', async (req) => {
    const client = clientFor(req.params.id);
    const ids = { uidWell: req.params.uidWell, uidWellbore: req.params.uidWellbore, uid: req.params.uid };
    let indexType = req.query.indexType as IndexType | undefined;
    if (!indexType) {
      const [limits] = await client.getLogLimits({ ...ids, includeCurveInfo: false });
      if (!limits) throw new NotFound('Log not found');
      indexType = (limits.indexType as IndexType | undefined) ?? 'measured depth';
    }
    const isTime = indexType === 'date time';
    const mnemonics = req.query.mnemonics?.split(',').map((m) => m.trim()).filter(Boolean);
    const latest = req.query.latest ? Number(req.query.latest) : 0;
    if (latest > 0) return latestRows(client, ids, indexType, mnemonics, latest, (why) => req.log.warn({ log: ids.uid }, why));
    return client.getLogData({
      ...ids,
      indexType,
      ...(isTime ? { startDateTimeIndex: req.query.start, endDateTimeIndex: req.query.end } : { startIndex: req.query.start, endIndex: req.query.end }),
      mnemonics,
      maxReturnNodes: req.query.maxReturnNodes ? Number(req.query.maxReturnNodes) : undefined,
    });
  });

  app.get<{ Params: ObjectParams }>('/connections/:id/wells/:uidWell/wellbores/:uidWellbore/trajectories/:uid', async (req) => {
    const [t] = await clientFor(req.params.id).getTrajectories({ uidWell: req.params.uidWell, uidWellbore: req.params.uidWellbore, uid: req.params.uid });
    if (!t) throw new NotFound('Trajectory not found');
    return t;
  });

  app.get<{ Params: ObjectParams }>('/connections/:id/wells/:uidWell/wellbores/:uidWellbore/mudlogs/:uid', async (req) => {
    const [m] = await clientFor(req.params.id).getMudLogs({ uidWell: req.params.uidWell, uidWellbore: req.params.uidWellbore, uid: req.params.uid });
    if (!m) throw new NotFound('MudLog not found');
    return m;
  });

  /** One object as an editable document (header-only for logs). */
  app.get<{ Params: IdParams & { type: string }; Querystring: { uidWell?: string; uidWellbore?: string; uid?: string } }>('/connections/:id/xml/:type', async (req) => {
    const { uidWell, uidWellbore, uid } = req.query;
    if (!uid && !uidWell) throw new BadRequest('uid (or uidWell for a well) is required');
    const xml = await clientFor(req.params.id).getObjectXml(req.params.type, { uidWell, uidWellbore, uid });
    if (!xml) throw new NotFound(`${req.params.type} ${uid ?? uidWell} not found`);
    return { xml };
  });

  // ----------------------------------------------------------- raw console

  app.post<{ Params: IdParams; Body: RawQueryBody }>('/connections/:id/query', async (req) => {
    if (!req.body?.type || !req.body?.query) throw new BadRequest('type and query are required');
    const client = clientFor(req.params.id);
    if (!client.version) await client.connect();
    return client.getFromStore(req.body.type, req.body.query, req.body.optionsIn, { throwOnError: false });
  });

  app.post<{ Params: IdParams & { op: 'add' | 'update' | 'delete' }; Body: WriteBody }>('/connections/:id/store/:op', async (req) => {
    if (!req.body?.type || !req.body?.xml) throw new BadRequest('type and xml are required');
    const client = clientFor(req.params.id);
    const { type, xml, optionsIn } = req.body;
    const op = req.params.op;
    if (op !== 'add' && op !== 'update' && op !== 'delete') throw new BadRequest('op must be add, update or delete');
    const profile = store.get(req.params.id);
    const audit = (result: number | undefined, message?: string) =>
      state.audit({ ...requester(req), action: op, store: profile?.name, storeUrl: profile?.url, objectType: type, ...identityOf(xml), result, ok: result !== undefined && result > 0, message, document: xml });
    try {
      const r = op === 'add' ? await client.addToStore(type, xml, optionsIn, { throwOnError: false }) : op === 'update' ? await client.updateInStore(type, xml, optionsIn, { throwOnError: false }) : await client.deleteFromStore(type, xml, optionsIn, { throwOnError: false });
      audit(r.result, r.suppMsgOut || (optionsIn ? `OptionsIn ${optionsIn}` : undefined));
      return r;
    } catch (e) {
      audit(undefined, (e as Error).message);
      throw e;
    }
  });

  /**
   * LAS import: the file's text (`las`) becomes a log under an existing wellbore, or extends one
   * (`existing: 'append'`); `dryRun` reports the plan. Editor role; the real run is audited.
   */
  app.post<{ Params: IdParams; Body: LasImportRequest }>('/connections/:id/import/las', async (req) => {
    const b = req.body;
    if (!b?.las || !b.uidWell || !b.uidWellbore) throw new BadRequest('las, uidWell and uidWellbore are required');
    if (b.indexType !== undefined && b.indexType !== 'measured depth' && b.indexType !== 'date time') throw new BadRequest('indexType must be measured depth or date time');
    if (b.existing !== undefined && b.existing !== 'fail' && b.existing !== 'append') throw new BadRequest('existing must be fail or append');
    const client = clientFor(req.params.id);
    const profile = store.get(req.params.id);
    try {
      const r = await importLas(client, b);
      if (!b.dryRun) state.audit({ ...requester(req), action: r.created ? 'add' : 'update', store: profile?.name, storeUrl: profile?.url, objectType: 'log', uidWell: r.log.uidWell, uidWellbore: r.log.uidWellbore, uid: r.log.uid, ok: true, message: `LAS import: ${r.rows} row(s), ${r.curves.length} curve(s)${r.created ? ', log created' : r.curvesAdded.length ? `, added ${r.curvesAdded.join(', ')}` : ''}` });
      return r;
    } catch (e) {
      if (!b.dryRun) state.audit({ ...requester(req), action: 'add', store: profile?.name, storeUrl: profile?.url, objectType: 'log', uidWell: b.uidWell, uidWellbore: b.uidWellbore, uid: b.uid, ok: false, message: `LAS import failed: ${(e as Error).message}` });
      throw e;
    }
  });

  /** The audit trail: newest first; `before` pages back by id. */
  app.get<{ Querystring: { limit?: string; before?: string; uidWell?: string; action?: string; origin?: string } }>('/audit', async (req) =>
    state.auditEntries({
      limit: req.query.limit ? Number(req.query.limit) : undefined,
      before: req.query.before ? Number(req.query.before) : undefined,
      uidWell: req.query.uidWell || undefined,
      action: req.query.action || undefined,
      origin: (req.query.origin || undefined) as never,
    }),
  );

  app.get<{ Params: IdParams & { code: string } }>('/connections/:id/explain/:code', async (req) => ({
    code: Number(req.params.code),
    message: await clientFor(req.params.id).explain(Number(req.params.code)),
  }));
}
