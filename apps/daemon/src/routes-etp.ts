import type { FastifyInstance } from 'fastify';
import type { EtpHub } from './etp.js';

export async function registerEtpRoutes(app: FastifyInstance, hub: EtpHub): Promise<void> {
  /**
   * Opens (or reuses) the connection's ETP session and reports the version in use, what the server
   * advertises in its `.well-known` document and what it granted.
   */
  app.post<{ Params: { id: string } }>('/connections/:id/etp/test', async (req) => {
    const [capabilities, session] = await Promise.all([hub.capabilities(req.params.id), hub.session(req.params.id)]);
    return { url: hub.urlOf(req.params.id), version: session.version, advertised: capabilities?.versions ?? [], capabilities, session };
  });

  /**
   * Discovery over ETP 1.2: the resources around a URI (default the top level). `scope` is targets
   * (below, default), sources (above), self, targetsOrSelf or sourcesOrSelf; `depth` how many levels;
   * `count=1` asks for how many objects sit below each.
   */
  app.get<{ Params: { id: string }; Querystring: { uri?: string; scope?: string; depth?: string; count?: string } }>('/connections/:id/etp/resources', async (req) => {
    const scope = req.query.scope as 'self' | 'sources' | 'targets' | 'sourcesOrSelf' | 'targetsOrSelf' | undefined;
    if (scope && !['self', 'sources', 'targets', 'sourcesOrSelf', 'targetsOrSelf'].includes(scope)) throw Object.assign(new Error('scope must be self, sources, targets, sourcesOrSelf or targetsOrSelf'), { statusCode: 400 });
    const depth = req.query.depth ? Number(req.query.depth) : undefined;
    if (depth !== undefined && !(Number.isInteger(depth) && depth >= 1 && depth <= 10)) throw Object.assign(new Error('depth must be 1..10'), { statusCode: 400 });
    return hub.resources(req.params.id, req.query.uri || 'eml:///', { scope, depth, countObjects: req.query.count === '1' || req.query.count === 'true' });
  });

  /**
   * Data objects over ETP 1.2 by URI (`uri` may repeat), parsed: WITSML 2.0/2.1 objects become typed
   * JSON (`family`, `parsed`), 1.x documents go through the 1.x parsers; `xml=1` adds the document text.
   * Objects the store does not have come back in `errors`, not as a failure.
   */
  app.get<{ Params: { id: string }; Querystring: { uri?: string | string[]; xml?: string } }>('/connections/:id/etp/objects', async (req) => {
    const uris = (Array.isArray(req.query.uri) ? req.query.uri : req.query.uri ? [req.query.uri] : []).filter(Boolean);
    if (!uris.length) throw Object.assign(new Error('at least one uri is required'), { statusCode: 400 });
    if (uris.length > 200) throw Object.assign(new Error('at most 200 uris per request'), { statusCode: 400 });
    return hub.objects(req.params.id, uris, req.query.xml === '1' || req.query.xml === 'true');
  });

  /**
   * Live rows of a log pushed over ETP, as a server-sent-event stream: first `event: meta` (index and
   * channel layout), then `event: rows` batches as the store receives data. The log is named by its
   * 1.x uids or by an ETP URI (`uri=`, a 2.x ChannelSet or any log URI the store lists). Read it with fetch (so
   * the session token stays in a header); EventSource works too while sign-in is off.
   */
  app.get<{ Params: { id: string }; Querystring: { uidWell?: string; uidWellbore?: string; uid?: string; uri?: string } }>('/connections/:id/etp/log', async (req, reply) => {
    const { uidWell, uidWellbore, uid, uri } = req.query;
    if (!uri && (!uidWell || !uidWellbore || !uid)) throw Object.assign(new Error('uidWell, uidWellbore and uid are required (or an ETP uri)'), { statusCode: 400 });
    const raw = reply.raw;
    const send = (event: string, data: unknown) => raw.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    // The reader may leave while the log is still being described; then nothing must stay subscribed.
    let gone = false;
    let end: (() => void) | undefined;
    req.raw.on('close', () => {
      gone = true;
      end?.();
    });
    const { meta, stop } = await hub.follow(req.params.id, uri ? { uri } : { uidWell: uidWell!, uidWellbore: uidWellbore!, uid: uid! }, (rows) => {
      if (!gone) send('rows', rows);
    });
    if (gone) {
      stop();
      return reply;
    }
    reply.hijack();
    raw.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache', connection: 'keep-alive', 'access-control-allow-origin': String(req.headers.origin ?? '*') });
    send('meta', meta);
    const beat = setInterval(() => raw.write(': keep-alive\n\n'), 15_000);
    end = () => {
      clearInterval(beat);
      stop();
    };
    if (gone) end();
  });
}
