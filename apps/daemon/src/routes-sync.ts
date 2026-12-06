import type { FastifyInstance } from 'fastify';
import { OTHER_OBJECT_TYPES, QAQC_OPERATIONS, parseDictionaryCsv, type CopyRequest, type DictionaryEntry, type QaqcOperation, type RepairRequest, type SyncJobConfig } from '@openwitsml/sync-engine';
import type { StateDb } from '@openwitsml/state';
import type { JobManager, MappingPreviewRequest } from './jobs.js';
import { requester } from './who.js';

type IdParams = { id: string };

function notFound(id: string): Error & { statusCode: number } {
  return Object.assign(new Error(`No job ${id}`), { statusCode: 404 });
}

export async function registerSyncRoutes(app: FastifyInstance, jobs: JobManager, state: StateDb): Promise<void> {
  app.get('/jobs', async () => jobs.list());

  /** Object types a target's `objects` list may name. */
  app.get('/sync/object-types', async () => OTHER_OBJECT_TYPES);

  /** The company mnemonic dictionary. PUT takes `{ entries }` or `{ csv }` (mnemonic,aliases|…,unit,description). */
  app.get('/dictionary', async () => jobs.dictionary());
  app.put<{ Body: { entries?: DictionaryEntry[]; csv?: string } }>('/dictionary', async (req) => jobs.saveDictionary(req.body?.csv !== undefined ? parseDictionaryCsv(req.body.csv) : (req.body?.entries ?? []), requester(req)));

  /** Named dictionaries (`company` included): list, read, save with a version bump, history, delete. */
  app.get('/dictionaries', async () => jobs.dictionaries());
  app.get<{ Params: IdParams }>('/dictionaries/:id', async (req) => ({ id: req.params.id, entries: jobs.dictionary(req.params.id), versions: jobs.dictionaryVersions(req.params.id) }));
  app.put<{ Params: IdParams; Body: { name?: string; entries?: DictionaryEntry[]; csv?: string } }>('/dictionaries/:id', async (req) =>
    jobs.saveDictionary(req.body?.csv !== undefined ? parseDictionaryCsv(req.body.csv) : (req.body?.entries ?? []), requester(req), req.params.id, req.body?.name),
  );
  app.delete<{ Params: IdParams }>('/dictionaries/:id', async (req, reply) => {
    if (!jobs.deleteDictionary(req.params.id, requester(req))) throw Object.assign(new Error(`No dictionary ${req.params.id}`), { statusCode: 404 });
    return reply.status(204).send();
  });

  /** Rows delivered per day per target per log (the delivery ledger); `format=csv` for a spreadsheet. */
  app.get<{ Querystring: { jobId?: string; targetId?: string; from?: string; to?: string; format?: string } }>('/delivery', async (req, reply) => {
    const rows = jobs.delivery({ jobId: req.query.jobId || undefined, targetId: req.query.targetId || undefined, from: req.query.from || undefined, to: req.query.to || undefined });
    if (req.query.format !== 'csv') return rows;
    const esc = (v: unknown) => (v === undefined || v === null ? '' : /[",\n]/.test(String(v)) ? `"${String(v).replaceAll('"', '""')}"` : String(v));
    const csv = ['day,job,target,object,rows,first_index,last_index,updated_at', ...rows.map((r) => [r.day, jobs.get(r.jobId)?.config.name ?? r.jobId, r.targetId, r.object, r.rows, r.firstIndex, r.lastIndex, r.updatedAt].map(esc).join(','))].join('\r\n');
    return reply.header('content-disposition', `attachment; filename="openwitsml-delivery${req.query.jobId ? `-${req.query.jobId}` : ''}.csv"`).type('text/csv; charset=utf-8').send(csv + '\r\n');
  });

  /**
   * The QA/QC catalogue on logs: `analyse` (coverage, gaps, header checks) and `compare` (two logs side
   * by side) read only and are viewer routes; `trim`, `offset`, `splice` and `prune-curves` change a
   * store (editor), take `dryRun: true` to report only, and are audited. Bodies are the request types
   * of `@openwitsml/sync-engine`'s qaqc module.
   */
  app.post<{ Params: { op: string }; Body: Record<string, unknown> }>('/qaqc/:op', async (req) => {
    const op = req.params.op as QaqcOperation;
    if (!QAQC_OPERATIONS.includes(op)) throw Object.assign(new Error(`QA/QC operation must be one of ${QAQC_OPERATIONS.join(', ')}`), { statusCode: 404 });
    return jobs.qaqc(op, req.body ?? {}, requester(req));
  });

  /** Bulk copy of a well / wellbores / objects between two stores; `dryRun` returns the plan only. */
  app.post<{ Body: CopyRequest }>('/copy', async (req) => jobs.copy(req.body, requester(req)));

  /** Dry run of a log's channel mapping: plan, notes, town units that win, newest rows as town would get them. Writes nothing. */
  app.post<{ Body: MappingPreviewRequest }>('/sync/preview', async (req) => jobs.previewMapping(req.body));

  app.post<{ Body: Omit<SyncJobConfig, 'id'> & { id?: string } }>('/jobs', async (req, reply) => reply.status(201).send(jobs.create(req.body, requester(req))));

  app.get<{ Params: IdParams }>('/jobs/:id', async (req) => jobs.get(req.params.id) ?? Promise.reject(notFound(req.params.id)));

  app.put<{ Params: IdParams; Body: Omit<SyncJobConfig, 'id'> }>('/jobs/:id', async (req) => (await jobs.update(req.params.id, req.body, requester(req))) ?? Promise.reject(notFound(req.params.id)));

  app.delete<{ Params: IdParams }>('/jobs/:id', async (req, reply) => {
    if (!(await jobs.remove(req.params.id, requester(req)))) throw notFound(req.params.id);
    return reply.status(204).send();
  });

  app.post<{ Params: IdParams }>('/jobs/:id/start', async (req) => (await jobs.start(req.params.id, requester(req))) ?? Promise.reject(notFound(req.params.id)));
  app.post<{ Params: IdParams }>('/jobs/:id/stop', async (req) => (await jobs.stop(req.params.id, requester(req))) ?? Promise.reject(notFound(req.params.id)));
  app.post<{ Params: IdParams }>('/jobs/:id/run-once', async (req) => (await jobs.runOnce(req.params.id)) ?? Promise.reject(notFound(req.params.id)));

  /** Repair one target object: rescan / resend a window, or replace the target copy (see RepairRequest). */
  app.post<{ Params: IdParams; Body: RepairRequest }>('/jobs/:id/repair', async (req) => (await jobs.repair(req.params.id, req.body, requester(req))) ?? Promise.reject(notFound(req.params.id)));

  /** Check the rig's active well now (jobs with source.followActiveWell). */
  app.post<{ Params: IdParams }>('/jobs/:id/follow', async (req) => {
    if (!jobs.get(req.params.id)) throw notFound(req.params.id);
    return (await jobs.followActiveWells(req.params.id))[0] ?? { jobId: req.params.id, moved: false, reason: 'this job does not follow the active well' };
  });

  app.delete<{ Params: IdParams; Querystring: { targetId?: string; object?: string } }>('/jobs/:id/checkpoints', async (req) => ({ forgotten: await jobs.forgetCheckpoints(req.params.id, req.query.targetId || undefined, req.query.object || undefined, requester(req)) }));

  app.get<{ Params: IdParams }>('/jobs/:id/status', async (req) => {
    const v = jobs.get(req.params.id);
    if (!v) throw notFound(req.params.id);
    return { running: v.running, status: v.status ?? null };
  });

  app.get<{ Params: IdParams; Querystring: { limit?: string } }>('/jobs/:id/events', async (req) => {
    if (!jobs.get(req.params.id)) throw notFound(req.params.id);
    return jobs.events(req.params.id, req.query.limit ? Number(req.query.limit) : undefined);
  });

  /** Stored sync events across all jobs (debug excluded), oldest first: the dashboard's feed. */
  app.get<{ Querystring: { jobId?: string; minLevel?: string; since?: string; limit?: string } }>('/events', async (req) =>
    state.events({ jobId: req.query.jobId || undefined, minLevel: (req.query.minLevel || undefined) as never, since: req.query.since || undefined, limit: req.query.limit ? Number(req.query.limit) : undefined }),
  );

  app.get<{ Params: IdParams }>('/jobs/:id/checkpoints', async (req) => {
    if (!jobs.get(req.params.id)) throw notFound(req.params.id);
    return jobs.checkpointsFor(req.params.id);
  });
}
