import { parseCapabilities } from './capabilities.js';
import { describeReturnCode, HttpError, SoapFaultError, WitsmlError } from './errors.js';
import { formatOptionsIn, type OptionsIn } from './optionsIn.js';
import { parseLogs, parseMudLogs, parseObjectRefs, parseTrajectories, parseWellbores, parseWells } from './parsers.js';
import * as q from './queries.js';
import {
  buildEnvelope,
  looksLikeSoap,
  parseEnvelope,
  soapAction,
  type SoapTransport,
  type WmlsOperation,
  type WmlsParams,
  type WmlsRawResponse,
} from './soap.js';
import { fetchTransport } from './transport-fetch.js';
import type { Log, MudLog, ObjectRef, ServerCapabilities, Trajectory, Well, Wellbore } from './types.js';
import { parseVersionList, preferredVersion, type WitsmlVersion } from './version.js';

export const CLIENT_VERSION = '0.3.3';

/** Emitted for every SOAP round-trip — the hook behind query tracing / request logs. */
export interface CallLog {
  operation: WmlsOperation;
  params: WmlsParams;
  response?: WmlsRawResponse;
  error?: unknown;
  elapsedMs: number;
}

export interface WitsmlEndpoint {
  /** Store endpoint, e.g. https://host/witsml/store.asmx or .../WitsmlStore.svc */
  url: string;
  username?: string;
  password?: string;
  /** Preferred schema version. Negotiated via GetVersion when omitted. */
  version?: WitsmlVersion;
  /** Default 60 s. Rig links are slow; long logs are slower. */
  timeoutMs?: number;
  /** Accept self-signed certificates. Needs `transport: nodeTransport` from `@openwitsml/core/node`. */
  insecureTls?: boolean;
  headers?: Record<string, string>;
  userAgent?: string;
  /** OptionsIn merged into every typed query (a per-server default). */
  defaultOptionsIn?: OptionsIn | string;
  quirks?: {
    /** Some stores reject `<logCurveInfo/>` in limits queries. */
    logLimitsWithoutCurveList?: boolean;
  };
  transport?: SoapTransport;
  onCall?: (log: CallLog) => void;
}

export interface CallOptions {
  /** Default true: a non-success Result throws WitsmlError. */
  throwOnError?: boolean;
}

export interface StoreResponse {
  result: number;
  /** Result 2: growing-object data was truncated by the server. */
  partial: boolean;
  xmlOut: string;
  suppMsgOut?: string;
  elapsedMs: number;
}

export interface WriteResponse {
  result: number;
  suppMsgOut?: string;
  elapsedMs: number;
}

export interface ConnectionInfo {
  url: string;
  versions: WitsmlVersion[];
  version: WitsmlVersion;
  capabilities: ServerCapabilities;
  capabilitiesXml: string;
}

export interface LogDataRequest extends Omit<q.LogDataQuery, 'indexType'> {
  /** Looked up from the log header when omitted. */
  indexType?: q.IndexType;
  maxReturnNodes?: number;
  requestLatestValues?: number;
}

export interface LogDataResult {
  log: Log | undefined;
  partial: boolean;
  elapsedMs: number;
}

function toBase64(s: string): string {
  const bytes = new TextEncoder().encode(s);
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

/**
 * A connection to one WITSML 1.x store. Stateless apart from the negotiated version,
 * cached capabilities and a GetBaseMsg cache, so one instance per server is the norm.
 */
export class WitsmlClient {
  readonly url: string;
  version: WitsmlVersion | undefined;
  supportedVersions: WitsmlVersion[] = [];
  capabilities: ServerCapabilities | undefined;

  private readonly endpoint: WitsmlEndpoint;
  private readonly transport: SoapTransport;
  private readonly baseMsgCache = new Map<number, string>();

  constructor(endpoint: WitsmlEndpoint) {
    this.endpoint = endpoint;
    this.url = endpoint.url;
    this.version = endpoint.version;
    this.transport = endpoint.transport ?? fetchTransport;
  }

  // ---------------------------------------------------------------- transport

  private headers(op: WmlsOperation): Record<string, string> {
    const h: Record<string, string> = {
      'Content-Type': 'text/xml; charset=utf-8',
      SOAPAction: `"${soapAction(op)}"`,
      Accept: 'text/xml',
      'Accept-Encoding': 'gzip, deflate',
      'User-Agent': this.endpoint.userAgent ?? `openwitsml/${CLIENT_VERSION}`,
      ...this.endpoint.headers,
    };
    if (this.endpoint.username !== undefined) {
      h.Authorization = `Basic ${toBase64(`${this.endpoint.username}:${this.endpoint.password ?? ''}`)}`;
    }
    return h;
  }

  /** Low-level WMLS call. Throws on transport/HTTP/SOAP failures; does NOT interpret the WITSML Result. */
  async call(op: WmlsOperation, params: WmlsParams): Promise<WmlsRawResponse> {
    const started = performance.now();
    let response: WmlsRawResponse | undefined;
    let error: unknown;
    try {
      const res = await this.transport({
        url: this.url,
        body: buildEnvelope(op, params),
        headers: this.headers(op),
        timeoutMs: this.endpoint.timeoutMs ?? 60_000,
        insecureTls: this.endpoint.insecureTls ?? false,
      });
      const elapsedMs = Math.round(performance.now() - started);
      if (res.status === 401 || res.status === 403) {
        throw new HttpError(res.status, `Authentication failed (HTTP ${res.status}) for ${this.url}`, res.body);
      }
      if (!looksLikeSoap(res.body)) {
        const why = res.status >= 400 ? `HTTP ${res.status}` : 'non-SOAP response';
        throw new HttpError(res.status, `${why} from ${this.url} — check that the URL is the WITSML Store endpoint`, res.body);
      }
      response = parseEnvelope(op, res.body, res.status, elapsedMs);
      return response;
    } catch (e) {
      error = e;
      throw e;
    } finally {
      this.endpoint.onCall?.({ operation: op, params, response, error, elapsedMs: Math.round(performance.now() - started) });
    }
  }

  // ------------------------------------------------------------ WMLS surface

  async getVersion(): Promise<WitsmlVersion[]> {
    const r = await this.call('WMLS_GetVersion', []);
    this.supportedVersions = parseVersionList(r.value ?? '');
    return this.supportedVersions;
  }

  async getCap(dataVersion: WitsmlVersion = this.version ?? '1.4.1.1'): Promise<{ raw: string; capabilities: ServerCapabilities }> {
    const r = await this.call('WMLS_GetCap', [['OptionsIn', formatOptionsIn({ dataVersion })]]);
    if (r.result < 1) throw new WitsmlError('WMLS_GetCap', r.result, r.suppMsgOut, { optionsIn: `dataVersion=${dataVersion}` });
    const raw = r.capabilitiesOut ?? '';
    return { raw, capabilities: parseCapabilities(raw) };
  }

  async getBaseMsg(code: number): Promise<string> {
    const cached = this.baseMsgCache.get(code);
    if (cached !== undefined) return cached;
    const r = await this.call('WMLS_GetBaseMsg', [['ReturnValueIn', code]]);
    const msg = r.value ?? '';
    this.baseMsgCache.set(code, msg);
    return msg;
  }

  /** Human text for a return code: the server's own GetBaseMsg, falling back to our table. */
  async explain(code: number): Promise<string> {
    try {
      const msg = await this.getBaseMsg(code);
      if (msg) return msg;
    } catch {
      /* fall through */
    }
    return describeReturnCode(code) ?? `Unknown return code ${code}`;
  }

  async getFromStore(type: string, queryXml: string, optionsIn?: OptionsIn | string, opts: CallOptions = {}): Promise<StoreResponse> {
    const optionsStr = formatOptionsIn(optionsIn);
    const r = await this.call('WMLS_GetFromStore', [
      ['WMLtypeIn', type],
      ['QueryIn', queryXml],
      ['OptionsIn', optionsStr],
      ['CapabilitiesIn', ''],
    ]);
    if (r.result < 1 && opts.throwOnError !== false) {
      throw new WitsmlError('WMLS_GetFromStore', r.result, r.suppMsgOut, { type, query: queryXml, optionsIn: optionsStr });
    }
    return { result: r.result, partial: r.result === 2, xmlOut: r.xmlOut ?? '', suppMsgOut: r.suppMsgOut, elapsedMs: r.elapsedMs };
  }

  async addToStore(type: string, xmlIn: string, optionsIn?: OptionsIn | string, opts: CallOptions = {}): Promise<WriteResponse> {
    return this.write('WMLS_AddToStore', 'XMLin', type, xmlIn, optionsIn, opts);
  }

  async updateInStore(type: string, xmlIn: string, optionsIn?: OptionsIn | string, opts: CallOptions = {}): Promise<WriteResponse> {
    return this.write('WMLS_UpdateInStore', 'XMLin', type, xmlIn, optionsIn, opts);
  }

  async deleteFromStore(type: string, queryXml: string, optionsIn?: OptionsIn | string, opts: CallOptions = {}): Promise<WriteResponse> {
    return this.write('WMLS_DeleteFromStore', 'QueryIn', type, queryXml, optionsIn, opts);
  }

  private async write(
    op: 'WMLS_AddToStore' | 'WMLS_UpdateInStore' | 'WMLS_DeleteFromStore',
    xmlParam: 'XMLin' | 'QueryIn',
    type: string,
    xml: string,
    optionsIn?: OptionsIn | string,
    opts: CallOptions = {},
  ): Promise<WriteResponse> {
    const optionsStr = formatOptionsIn(optionsIn);
    const r = await this.call(op, [
      ['WMLtypeIn', type],
      [xmlParam, xml],
      ['OptionsIn', optionsStr],
      ['CapabilitiesIn', ''],
    ]);
    if (r.result < 1 && opts.throwOnError !== false) {
      throw new WitsmlError(op, r.result, r.suppMsgOut, { type, query: xml, optionsIn: optionsStr });
    }
    return { result: r.result, suppMsgOut: r.suppMsgOut, elapsedMs: r.elapsedMs };
  }

  // ------------------------------------------------------------- negotiation

  /** GetVersion → pick schema version → GetCap. Safe to call repeatedly. */
  async connect(preferred: WitsmlVersion | undefined = this.endpoint.version): Promise<ConnectionInfo> {
    let versions: WitsmlVersion[] = [];
    try {
      versions = await this.getVersion();
    } catch (e) {
      // GetVersion is mandatory in the spec, but a few stores answer it with a SOAP fault.
      // Only that case falls through to GetCap; dead links and auth failures surface immediately.
      if (!(e instanceof SoapFaultError)) throw e;
    }
    const version = preferredVersion(versions, preferred);
    this.version = version;
    const cap = await this.getCap(version);
    this.capabilities = cap.capabilities;
    if (versions.length === 0 && cap.capabilities.schemaVersions.length > 0) {
      this.supportedVersions = parseVersionList(cap.capabilities.schemaVersions.join(','));
    }
    return { url: this.url, versions: this.supportedVersions, version, capabilities: cap.capabilities, capabilitiesXml: cap.raw };
  }

  private async ensureVersion(): Promise<WitsmlVersion> {
    if (!this.version) await this.connect();
    return this.version as WitsmlVersion;
  }

  private options(extra?: OptionsIn): string {
    return [formatOptionsIn(this.endpoint.defaultOptionsIn), formatOptionsIn(extra)].filter(Boolean).join(';');
  }

  // ---------------------------------------------------------- typed queries

  async getWells(o: q.WellsQuery = {}): Promise<Well[]> {
    const v = await this.ensureVersion();
    const r = await this.getFromStore('well', q.wellsQuery(v, o), this.options());
    return parseWells(r.xmlOut);
  }

  /**
   * One well with its surface location, for anti-collision between wells. Reads the whole well
   * (returnElements=all) because the default well listing leaves wellLocation out.
   */
  async getWellWithLocation(uidWell: string): Promise<Well | undefined> {
    const v = await this.ensureVersion();
    const r = await this.getFromStore('well', q.idOnlyQuery(v, 'well', { uidWell }), { returnElements: 'all' });
    return parseWells(r.xmlOut)[0];
  }

  /**
   * Which wellbore listing this store answers: 0 the full template (number, status, type, shape,
   * change times), 1 names only, 2 identities only (returnElements=id-only, 1.4.1.1). Some stores
   * fail with a server error on an element of the full template; the first shape that works is kept.
   */
  private wellboreShape = 0;

  async getWellbores(o: q.WellboresQuery): Promise<Wellbore[]> {
    const v = await this.ensureVersion();
    const filtered = Boolean(o.name || o.nameWell);
    const shapes: Array<() => Promise<{ xmlOut: string }>> = [
      () => this.getFromStore('wellbore', q.wellboresQuery(v, o), this.options()),
      () => this.getFromStore('wellbore', q.wellboreNamesQuery(v, o), this.options()),
    ];
    if (v === '1.4.1.1') shapes.push(() => this.getFromStore('wellbore', q.idOnlyQuery(v, 'wellbore', { uidWell: o.uidWell, uidWellbore: o.uidWellbore }), this.options({ returnElements: 'id-only' })));
    let first: unknown;
    // A name filter only exists in the full template, so a filtered call does not fall back.
    for (let i = filtered ? 0 : Math.min(this.wellboreShape, shapes.length - 1); i < shapes.length; i++) {
      try {
        const r = await shapes[i]();
        if (!filtered) this.wellboreShape = i;
        return parseWellbores(r.xmlOut);
      } catch (e) {
        if (!(e instanceof WitsmlError) || filtered) throw e;
        first ??= e;
      }
    }
    throw first;
  }

  /** Identities of any data-object type under a well/wellbore (returnElements=id-only). */
  async listObjects(type: string, ids: q.ObjectIds = {}): Promise<ObjectRef[]> {
    const v = await this.ensureVersion();
    const r = await this.getFromStore(type, q.idOnlyQuery(v, type, ids), this.options({ returnElements: 'id-only' }));
    return parseObjectRefs(r.xmlOut);
  }

  /** Full headers incl. curve metadata; `data` is always empty here. */
  async getLogHeaders(o: q.LogHeaderQuery = {}): Promise<Log[]> {
    const v = await this.ensureVersion();
    if (!this.plainLogRequests) {
      try {
        return parseLogs((await this.getFromStore('log', q.logHeaderQuery(v, o), this.options())).xmlOut);
      } catch (e) {
        if (!(e instanceof WitsmlError) || v !== '1.4.1.1' || !o.uid) throw e;
      }
    }
    const logs = await this.logHeaderOnly(o);
    this.plainLogRequests = true;
    return logs;
  }

  /**
   * Set once a store has failed on a spelled-out log template and answered the plain form: the log's
   * identity with returnElements (1.4.1.1). Later log requests then start with the plain form.
   */
  private plainLogRequests = false;

  /** One log's header the standard 1.4.1.1 way: its identity and returnElements=header-only. */
  private async logHeaderOnly(o: q.ObjectIds): Promise<Log[]> {
    const v = await this.ensureVersion();
    const r = await this.getFromStore('log', q.idOnlyQuery(v, 'log', o), this.options({ returnElements: 'header-only' }));
    return parseLogs(r.xmlOut);
  }

  /** Index limits + row count (+ curve list unless the store refuses it). */
  /**
   * Which log listing this store answers: 0 limits with the curve list, 1 limits without it,
   * 2 identities only (returnElements=id-only). See getLogLimits.
   */
  private logListShape = 0;

  /**
   * Index limits and row counts, no data. With a log uid: that log. Without one: every log of the
   * wellbore, which is what a tree shows. Stores differ in how much of that listing they answer:
   * some fail on the curve list, some return nothing for the limits template, so a listing that
   * errors or comes back empty is asked again without the curve list and then as identities only
   * (uid and name; limits then come when a log is opened). The shape that worked is kept.
   */
  async getLogLimits(o: q.LogLimitsQuery = {}): Promise<Log[]> {
    const v = await this.ensureVersion();
    const includeCurveInfo = o.includeCurveInfo ?? !this.endpoint.quirks?.logLimitsWithoutCurveList;
    const limits = async (curveInfo: boolean) => parseLogs((await this.getFromStore('log', q.logLimitsQuery(v, { ...o, includeCurveInfo: curveInfo }), this.options())).xmlOut);
    if (o.uid || o.name) {
      // One log: an empty answer means it is not there. Only a store error is worth a second try.
      if (o.uid && this.plainLogRequests) return this.logHeaderOnly(o);
      let first: unknown;
      for (const curveInfo of includeCurveInfo ? [true, false] : [false]) {
        try {
          return await limits(curveInfo);
        } catch (e) {
          if (!(e instanceof WitsmlError)) throw e;
          first ??= e;
        }
      }
      if (v !== '1.4.1.1' || !o.uid) throw first;
      const logs = await this.logHeaderOnly(o).catch(() => {
        throw first;
      });
      this.plainLogRequests = true;
      return logs;
    }
    const shapes: Array<() => Promise<Log[]>> = [
      () => limits(true),
      () => limits(false),
      async () => (await this.listObjects('log', { uidWell: o.uidWell, uidWellbore: o.uidWellbore })).map((r) => ({ uid: r.uid, uidWell: r.uidWell ?? o.uidWell ?? '', uidWellbore: r.uidWellbore ?? o.uidWellbore ?? '', name: r.name, nameWell: r.nameWell, nameWellbore: r.nameWellbore, curves: [], data: [], raw: undefined })),
    ];
    let first: unknown;
    let answered = false;
    for (let i = Math.max(this.logListShape, includeCurveInfo ? 0 : 1); i < shapes.length; i++) {
      try {
        const logs = await shapes[i]();
        answered = true;
        // A request that worked after one the store refused is the one to start with next time,
        // even when this wellbore has no logs.
        if (logs.length || first) this.logListShape = i;
        if (logs.length) return logs;
      } catch (e) {
        if (!(e instanceof WitsmlError)) throw e;
        first ??= e;
      }
    }
    // An empty answer from any request means an empty wellbore; an error only when all were refused.
    if (!answered && first) throw first;
    return [];
  }

  async getLogData(o: LogDataRequest): Promise<LogDataResult> {
    const v = await this.ensureVersion();
    let indexType = o.indexType;
    if (!indexType) {
      const [limits] = await this.getLogLimits({ uidWell: o.uidWell, uidWellbore: o.uidWellbore, uid: o.uid, includeCurveInfo: false });
      indexType = (limits?.indexType as q.IndexType | undefined) ?? 'measured depth';
    }
    const extra: OptionsIn = {};
    if (o.maxReturnNodes) extra.maxReturnNodes = o.maxReturnNodes;
    if (o.requestLatestValues) extra.requestLatestValues = o.requestLatestValues;
    const { maxReturnNodes: _m, requestLatestValues: _r, ...query } = o;
    const plain = () => this.getFromStore('log', q.logDataMinimalQuery(v, { ...query, indexType }), this.options({ ...extra, returnElements: 'data-only' }));
    let r: Awaited<ReturnType<typeof plain>>;
    if (this.plainLogRequests && v === '1.4.1.1') r = await plain();
    else {
      try {
        r = await this.getFromStore('log', q.logDataQuery(v, { ...query, indexType }), this.options(extra));
      } catch (e) {
        // A store that fails on the spelled-out template: ask the standard 1.4.1.1 way instead.
        if (!(e instanceof WitsmlError) || v !== '1.4.1.1' || !o.uid) throw e;
        r = await plain().catch(() => {
          throw e;
        });
        this.plainLogRequests = true;
      }
    }
    return { log: parseLogs(r.xmlOut)[0], partial: r.partial, elapsedMs: r.elapsedMs };
  }

  async getTrajectories(o: q.TrajectoryQuery = {}): Promise<Trajectory[]> {
    const v = await this.ensureVersion();
    const r = await this.getFromStore('trajectory', q.trajectoryQuery(v, o), this.options());
    return parseTrajectories(r.xmlOut);
  }

  /**
   * Fetched with returnElements=all on an id-only template rather than the spelled-out
   * `mudLogQuery`: PDS WITSMLstudio Store answers -1002 to any `geologyInterval` sub-template
   * (a server-side projection fault), and returnElements=all is standard on every 1.x store.
   */
  async getMudLogs(o: q.MudLogQuery = {}): Promise<MudLog[]> {
    const v = await this.ensureVersion();
    const r = await this.getFromStore('mudLog', q.idOnlyQuery(v, 'mudLog', o), this.options({ returnElements: 'all' }));
    return parseMudLogs(r.xmlOut);
  }

  /**
   * One object as an editable document: header-only for logs (bulk data is edited through
   * log-data writes, not the editor), everything for other types. Returns null when absent.
   */
  async getObjectXml(type: string, ids: q.ObjectIds): Promise<string | null> {
    const v = await this.ensureVersion();
    const r = await this.getFromStore(type, q.idOnlyQuery(v, type, ids), this.options({ returnElements: type === 'log' ? 'header-only' : 'all' }));
    return parseObjectRefs(r.xmlOut).length ? r.xmlOut : null;
  }
}
