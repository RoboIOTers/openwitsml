import type { FastifyInstance } from 'fastify';
import { WITS_RECORD_1, WITS_RECORDS } from '@openwitsml/wits';
import { requester } from './who.js';
import { listSerialPorts, type WitsFeedConfig, type WitsManager, type WitsOutputConfig } from './wits.js';

type IdParams = { id: string };

function notFound(id: string): Error & { statusCode: number } {
  return Object.assign(new Error(`No WITS0 feed or output ${id}`), { statusCode: 404 });
}

export async function registerWitsRoutes(app: FastifyInstance, wits: WitsManager): Promise<void> {
  /** The default record 1 channel table, for the UI's mapping editor. */
  app.get('/wits/record1', async () => WITS_RECORD_1);
  /** Every pre-defined record table (1, 2, 8, 12) for the feed editor. */
  app.get('/wits/records', async () => WITS_RECORDS);
  /** COM ports on this PC, for the serial transport. */
  app.get('/wits/serial-ports', async () => listSerialPorts());

  app.get('/wits/feeds', async () => wits.listFeeds());
  app.post<{ Body: Omit<WitsFeedConfig, 'id'> & { id?: string } }>('/wits/feeds', async (req, reply) => reply.status(201).send(wits.saveFeed(req.body, requester(req))));
  app.put<{ Params: IdParams; Body: Omit<WitsFeedConfig, 'id'> }>('/wits/feeds/:id', async (req) => {
    const running = wits.listFeeds().find((f) => f.id === req.params.id)?.status.running;
    if (running) await wits.stopFeed(req.params.id);
    const saved = wits.saveFeed({ ...req.body, id: req.params.id }, requester(req));
    if (running) await wits.startFeed(req.params.id);
    return saved;
  });
  app.delete<{ Params: IdParams }>('/wits/feeds/:id', async (req, reply) => {
    if (!(await wits.removeFeed(req.params.id, requester(req)))) throw notFound(req.params.id);
    return reply.status(204).send();
  });
  app.post<{ Params: IdParams }>('/wits/feeds/:id/start', async (req) => wits.startFeed(req.params.id));
  app.post<{ Params: IdParams }>('/wits/feeds/:id/stop', async (req) => wits.stopFeed(req.params.id));

  app.get('/wits/outputs', async () => wits.listOutputs());
  app.post<{ Body: Omit<WitsOutputConfig, 'id'> & { id?: string } }>('/wits/outputs', async (req, reply) => reply.status(201).send(wits.saveOutput(req.body, requester(req))));
  app.put<{ Params: IdParams; Body: Omit<WitsOutputConfig, 'id'> }>('/wits/outputs/:id', async (req) => {
    const running = wits.listOutputs().find((o) => o.id === req.params.id)?.status.running;
    if (running) await wits.stopOutput(req.params.id);
    const saved = wits.saveOutput({ ...req.body, id: req.params.id }, requester(req));
    if (running) await wits.startOutput(req.params.id);
    return saved;
  });
  app.delete<{ Params: IdParams }>('/wits/outputs/:id', async (req, reply) => {
    if (!(await wits.removeOutput(req.params.id, requester(req)))) throw notFound(req.params.id);
    return reply.status(204).send();
  });
  app.post<{ Params: IdParams }>('/wits/outputs/:id/start', async (req) => wits.startOutput(req.params.id));
  app.post<{ Params: IdParams }>('/wits/outputs/:id/stop', async (req) => wits.stopOutput(req.params.id));
}
