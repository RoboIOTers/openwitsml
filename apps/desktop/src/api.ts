import type { WellLocation, Log, LogDataResult, MudLog, ObjectRef, ServerCapabilities, StoreResponse, Well, Trajectory, Wellbore, WitsmlVersion, WriteResponse } from '@openwitsml/core';
import type { WitsChannel, WitsInputMapping, WitsOutputChannel } from '@openwitsml/wits';
import type { DictionaryEntry } from '@openwitsml/sync-engine';
import type { CopyReport, CopyRequest, LasImportReport, LasImportRequest, MappingPreview, QaqcOperation, RepairRequest, RepairResult, SyncCheckpoint, SyncEvent, SyncJobConfig, SyncJobStatus } from '@openwitsml/sync-engine';

export type { RepairRequest, RepairResult };

/** One line of the delivery ledger: rows written per day, job, target and object. */
export interface DeliveryRow {
  day: string;
  jobId: string;
  targetId: string;
  object: string;
  rows: number;
  firstIndex?: string;
  lastIndex?: string;
  updatedAt: string;
}

export interface DictionaryInfo {
  id: string;
  name: string;
  version: number;
  entries: number;
  updatedAt?: string;
  updatedBy?: string;
}

export interface JobView {
  config: SyncJobConfig;
  running: boolean;
  status?: SyncJobStatus;
}

/** `POST /sync/preview`: a log's mapping dry-run, with whether the town log exists (and could be read). */
export type MappingPreviewResult = MappingPreview & { target?: { uid: string; exists: boolean; unchecked?: string } };

/**
 * Where the daemon is. Served by the daemon itself (http://127.0.0.1:7391/) the screen uses its own
 * origin; under the Vite dev server (:5173) it calls the daemon's default port.
 */
const servedByDaemon = typeof location !== 'undefined' && location.protocol.startsWith('http') && location.port !== '5173' && location.port !== '5174';
export const DAEMON_URL: string = import.meta.env.VITE_DAEMON_URL ?? (servedByDaemon ? location.origin : 'http://127.0.0.1:7391');

export interface ConnectionProfile {
  id: string;
  name: string;
  url: string;
  username?: string;
  hasPassword: boolean;
  /** The stored password was sealed with a key this daemon cannot unlock. */
  passwordUnreadable?: boolean;
  version?: WitsmlVersion;
  insecureTls?: boolean;
  limitsWithoutCurveList?: boolean;
  defaultOptionsIn?: string;
  etpUrl?: string;
  etpVersion?: '1.1' | '1.2';
  /** ETP sign-in: the store's username/password (basic, default), a fixed Bearer token, or OAuth 2.0 client credentials. */
  etpAuth?: EtpAuthKind;
  etpTokenUrl?: string;
  etpClientId?: string;
  etpScope?: string;
  /** A Bearer token or OAuth 2.0 client secret is saved (never returned). */
  hasEtpSecret: boolean;
  etpSecretUnreadable?: boolean;
  createdAt: string;
  updatedAt: string;
}

export type EtpAuthKind = 'basic' | 'bearer' | 'oauth2';

export interface ConnectionInput {
  name: string;
  url: string;
  username?: string;
  password?: string;
  version?: WitsmlVersion;
  insecureTls?: boolean;
  limitsWithoutCurveList?: boolean;
  defaultOptionsIn?: string;
  etpUrl?: string;
  etpVersion?: '1.1' | '1.2';
  etpAuth?: EtpAuthKind;
  etpTokenUrl?: string;
  etpClientId?: string;
  etpScope?: string;
  /** The Bearer token or the OAuth 2.0 client secret. */
  etpSecret?: string;
}

export interface EtpResource {
  uri: string;
  name: string;
  dataObjectType?: string;
  alternateUris: string[];
  sourceCount: number | null;
  targetCount: number | null;
  lastChanged: number;
  storeLastWrite: number;
  storeCreated: number;
  activeStatus: 'Active' | 'Inactive';
  customData: Record<string, unknown>;
}

export interface EtpObject {
  uri: string;
  name: string;
  dataObjectType?: string;
  format: string;
  bytes: number;
  family: 'witsml13' | 'witsml14' | 'witsml20' | 'witsml21' | 'unknown';
  parsed: Record<string, unknown> | null;
  xml?: string;
}

export interface EtpTestResult {
  url: string;
  version: '1.1' | '1.2';
  advertised: string[];
  session: { sessionId?: string; applicationName: string; applicationVersion?: string; compression?: string; protocols: Array<{ protocol: number; name?: string; role: string; version: string }> };
}

export interface TestResult {
  url: string;
  versions: WitsmlVersion[];
  version: WitsmlVersion;
  capabilities: ServerCapabilities;
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly kind: string,
    message: string,
    readonly detail?: Record<string, unknown>,
  ) {
    super(message);
  }
}

// ------------------------------------------------------------------ session

const TOKEN_KEY = 'openwitsml.session';

function readToken(): string | null {
  try {
    return localStorage.getItem(TOKEN_KEY);
  } catch {
    return null;
  }
}

let sessionToken: string | null = readToken();

/** Keeps the daemon session token for this browser (localStorage when allowed, else memory only). */
export function setSessionToken(t: string | null): void {
  sessionToken = t;
  try {
    if (t) localStorage.setItem(TOKEN_KEY, t);
    else localStorage.removeItem(TOKEN_KEY);
  } catch {
    // private window or blocked storage: the token lives until the page closes
  }
}

/** Fires 'signin' when the daemon answers 401: the session is missing or expired. */
export const authEvents = new EventTarget();

export type Role = 'viewer' | 'operator' | 'editor' | 'admin';

export interface PublicUser {
  id: string;
  username: string;
  displayName?: string;
  role: Role;
  disabled?: boolean;
  createdAt: string;
}

export interface AuthStatus {
  authRequired: boolean;
  user: PublicUser | null;
  roles: Role[];
}

async function http<T>(path: string, init: RequestInit = {}): Promise<T> {
  let res: Response;
  try {
    // Only declare a JSON body when there is one: Fastify rejects an empty body that claims application/json.
    // x-openwitsml-origin tells the daemon's audit trail that a change came from this screen.
    const headers: Record<string, string> = { 'x-openwitsml-origin': 'ui', ...(sessionToken ? { Authorization: `Bearer ${sessionToken}` } : {}), ...(init.body !== undefined ? { 'Content-Type': 'application/json' } : {}) };
    res = await fetch(`${DAEMON_URL}${path}`, { ...init, headers: { ...headers, ...(init.headers as Record<string, string> | undefined) } });
  } catch {
    throw new ApiError(0, 'daemon', `Cannot reach the openwitsml daemon at ${DAEMON_URL}. Start it with "pnpm dev:daemon".`);
  }
  if (res.status === 204) return undefined as T;
  const body = (await res.json().catch(() => ({}))) as { error?: { kind?: string; message?: string } & Record<string, unknown> };
  if (res.status === 401 && body.error?.kind === 'auth' && !path.startsWith('/auth/login')) {
    setSessionToken(null);
    authEvents.dispatchEvent(new Event('signin'));
  }
  if (!res.ok) {
    const err = body.error ?? {};
    throw new ApiError(res.status, err.kind ?? 'unknown', err.message ?? `HTTP ${res.status}`, err);
  }
  return body as T;
}

const enc = encodeURIComponent;
const wb = (id: string, uidWell: string, uidWellbore: string) => `/connections/${enc(id)}/wells/${enc(uidWell)}/wellbores/${enc(uidWellbore)}`;

export type WitsTransport =
  | { kind: 'tcp-server'; port: number; host?: string }
  | { kind: 'tcp-client'; host: string; port: number }
  | { kind: 'udp'; port: number; host?: string; listen?: string }
  | { kind: 'serial'; path: string; baudRate?: number; dataBits?: 5 | 6 | 7 | 8; stopBits?: 1 | 2; parity?: 'none' | 'even' | 'odd' | 'mark' | 'space'; rtscts?: boolean };

export interface WitsRecordTable {
  record: string;
  name: string;
  index: 'time' | 'depth' | 'cycle';
  channels: WitsChannel[];
}

export interface SerialPortInfo {
  path: string;
  manufacturer?: string;
  friendlyName?: string;
}

/** A practice store on this PC (the Practice Store program), for the Layout tab. */
export interface LabStore {
  state: 'running' | 'stopped' | 'absent';
  soapUrl: string;
  etpUrl: string;
}
/** The practice set-up on this PC: the Rig Simulator's two feeds and the two practice stores. */
export interface LabPicture {
  etp: { running: boolean; url?: string; well?: string; mirror?: boolean };
  wits: { running: boolean; mode?: 'server' | 'client' | 'udp'; address?: string };
  rig: LabStore;
  town: LabStore;
  /** This daemon's version. */
  version?: string;
}

export interface StateUsage {
  file: string;
  bytes: number;
  records: number;
  checkpoints: number;
  audit: number;
  events: number;
  spool: number;
}

export interface WitsStatus {
  id: string;
  running: boolean;
  startedAt?: string;
  peers: number;
  records: number;
  badLines: number;
  rowsSpooled: number;
  rowsWritten: number;
  lastRecordAt?: string;
  lastWriteAt?: string;
  lastError?: string;
}

/** A WITS0 feed into a WITSML log (mirrors the daemon's WitsFeedConfig). */
export interface WitsFeed {
  id: string;
  name: string;
  enabled: boolean;
  transport: WitsTransport;
  mapping: WitsInputMapping;
  target: { connectionId: string; uidWell: string; wellName?: string; uidWellbore: string; wellboreName?: string; uidLog: string; logName?: string };
  flushMs?: number;
  status?: WitsStatus;
}

/** A WITSML log sent out as WITS0 (mirrors the daemon's WitsOutputConfig). */
export interface WitsOutput {
  id: string;
  name: string;
  enabled: boolean;
  transport: WitsTransport;
  source: { connectionId: string; uidWell: string; uidWellbore: string; uidLog: string };
  channels: WitsOutputChannel[];
  pollMs?: number;
  dateTime?: boolean;
  status?: WitsStatus;
}

export type AlertRule = 'syncError' | 'syncLag' | 'syncDepthLag' | 'syncStale' | 'dataQuality' | 'witsSilent' | 'witsStoreDown';

export interface AlertChannel {
  id: string;
  name: string;
  kind: 'webhook' | 'email';
  /** Never returned by the daemon; send it to set or replace, omit to keep. */
  url?: string;
  hasUrl?: boolean;
  urlHost?: string;
  smtp?: { host: string; port?: number; secure?: boolean; user?: string; password?: string; hasPassword?: boolean; from: string; to: string[] };
}

/** Which channels hear about one job or feed; without a route every channel does. */
export interface AlertRoute {
  jobId?: string;
  feedId?: string;
  channelIds: string[];
}

export interface AlertSettings {
  enabled: boolean;
  channels: AlertChannel[];
  rules: Record<AlertRule, { enabled: boolean; forMinutes: number }>;
  maxLagSeconds: number;
  maxDepthLag: number;
  repeatMinutes: number;
  routes?: AlertRoute[];
}

export interface OpenAlert {
  key: string;
  rule: AlertRule;
  subject: string;
  message: string;
  jobId?: string;
  feedId?: string;
  since: string;
  openedAt?: string;
  snoozedUntil?: string;
  snoozedBy?: string;
}

export interface EtpLiveMeta {
  indexMnemonic: string;
  indexType: 'Time' | 'Depth';
  indexUom: string;
  channels: Array<{ mnemonic: string; uom: string }>;
}

export interface EtpLiveRow {
  index: string;
  values: Record<string, unknown>;
}

/** One audit-trail row (see @openwitsml/state). */
export interface AuditEntry {
  id: number;
  at: string;
  actor: string;
  origin: 'ui' | 'cli' | 'api' | 'sync' | 'copy';
  action: string;
  store?: string;
  storeUrl?: string;
  objectType?: string;
  uidWell?: string;
  uidWellbore?: string;
  uid?: string;
  result?: number;
  ok: boolean;
  message?: string;
  document?: string;
}

/** Reads the daemon's server-sent-event stream of pushed rows: `meta` first, then `rows` batches. */
async function etpStream(id: string, query: URLSearchParams, onMeta: (m: EtpLiveMeta) => void, onRows: (rows: EtpLiveRow[]) => void, signal: AbortSignal): Promise<void> {
    const res = await fetch(`${DAEMON_URL}/connections/${enc(id)}/etp/log?${query}`, {
      headers: { 'x-openwitsml-origin': 'ui', ...(sessionToken ? { Authorization: `Bearer ${sessionToken}` } : {}) },
      signal,
    });
    if (!res.ok || !res.body) {
      const body = (await res.json().catch(() => ({}))) as { error?: { kind?: string; message?: string } };
      throw new ApiError(res.status, body.error?.kind ?? 'etp', body.error?.message ?? `HTTP ${res.status}`);
    }
    const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
    let buf = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return;
      buf += value;
      let cut: number;
      while ((cut = buf.indexOf('\n\n')) >= 0) {
        const frame = buf.slice(0, cut);
        buf = buf.slice(cut + 2);
        const event = /^event: (.*)$/m.exec(frame)?.[1];
        const data = /^data: (.*)$/m.exec(frame)?.[1];
        if (!event || !data) continue;
        if (event === 'meta') onMeta(JSON.parse(data) as EtpLiveMeta);
        if (event === 'rows') onRows(JSON.parse(data) as EtpLiveRow[]);
      }
    }
}

export const api = {
  health: () => http<{ ok: boolean; version: string }>('/health'),
  authStatus: () => http<AuthStatus>('/auth/status'),
  login: (username: string, password: string) => http<{ token: string; user: PublicUser }>('/auth/login', { method: 'POST', body: JSON.stringify({ username, password }) }),
  setupAdmin: (username: string, password: string, displayName?: string) => http<{ token: string; user: PublicUser }>('/auth/setup', { method: 'POST', body: JSON.stringify({ username, password, displayName }) }),
  logout: () => http<void>('/auth/logout', { method: 'POST' }),
  changePassword: (current: string, next: string) => http<{ token: string }>('/auth/password', { method: 'POST', body: JSON.stringify({ current, next }) }),
  users: () => http<PublicUser[]>('/users'),
  createUser: (u: { username: string; password: string; role: Role; displayName?: string }) => http<PublicUser>('/users', { method: 'POST', body: JSON.stringify(u) }),
  updateUser: (id: string, patch: { role?: Role; displayName?: string; disabled?: boolean; password?: string }) => http<PublicUser>(`/users/${enc(id)}`, { method: 'PUT', body: JSON.stringify(patch) }),
  deleteUser: (id: string) => http<void>(`/users/${enc(id)}`, { method: 'DELETE' }),
  listConnections: () => http<ConnectionProfile[]>('/connections'),
  createConnection: (input: ConnectionInput) => http<ConnectionProfile>('/connections', { method: 'POST', body: JSON.stringify(input) }),
  /** Changes a saved connection. A field left out keeps its saved value (passwords and secrets included); null clears an optional one. */
  updateConnection: (id: string, patch: { [K in keyof ConnectionInput]?: ConnectionInput[K] | null }) => http<ConnectionProfile>(`/connections/${enc(id)}`, { method: 'PUT', body: JSON.stringify(patch) }),
  deleteConnection: (id: string) => http<void>(`/connections/${enc(id)}`, { method: 'DELETE' }),
  testConnection: (id: string) => http<TestResult>(`/connections/${enc(id)}/test`, { method: 'POST' }),
  wells: (id: string, activeOnly = false) => http<Well[]>(`/connections/${enc(id)}/wells${activeOnly ? '?active=1' : ''}`),
  wellbores: (id: string, uidWell: string) => http<Wellbore[]>(`/connections/${enc(id)}/wells/${enc(uidWell)}/wellbores`),
  /** Live rows of a log pushed over ETP (server-sent events read through fetch, so the token stays in a header). */
  etpLogStream: (id: string, uidWell: string, uidWellbore: string, uid: string, onMeta: (m: EtpLiveMeta) => void, onRows: (rows: EtpLiveRow[]) => void, signal: AbortSignal): Promise<void> =>
    etpStream(id, new URLSearchParams({ uidWell, uidWellbore, uid }), onMeta, onRows, signal),
  /** The same for a log or channel set named by its ETP URI (a 2.x store). */
  etpLogStreamByUri: (id: string, uri: string, onMeta: (m: EtpLiveMeta) => void, onRows: (rows: EtpLiveRow[]) => void, signal: AbortSignal): Promise<void> => etpStream(id, new URLSearchParams({ uri }), onMeta, onRows, signal),
  etpTest: (id: string) => http<EtpTestResult>(`/connections/${enc(id)}/etp/test`, { method: 'POST' }),
  /** Discovery over ETP 1.2 around a URI (default the top level). */
  etpResources: (id: string, uri = 'eml:///', opts: { scope?: string; depth?: number; count?: boolean } = {}) =>
    http<EtpResource[]>(`/connections/${enc(id)}/etp/resources?uri=${enc(uri)}${opts.scope ? `&scope=${enc(opts.scope)}` : ''}${opts.depth ? `&depth=${opts.depth}` : ''}${opts.count ? '&count=1' : ''}`),
  /** Data objects over ETP 1.2, parsed (WITSML 2.x typed, 1.x through the usual parsers). */
  etpObjects: (id: string, uris: string[], xml = false) => http<{ objects: EtpObject[]; errors: Record<string, { code: number; message: string }> }>(`/connections/${enc(id)}/etp/objects?${uris.map((u) => `uri=${enc(u)}`).join('&')}${xml ? '&xml=1' : ''}`),
  wellLocation: (id: string, uidWell: string) => http<{ uid: string; name?: string; location: WellLocation | null }>(`/connections/${enc(id)}/wells/${enc(uidWell)}/location`),
  objects: (id: string, uidWell: string, uidWellbore: string, type: string) => http<ObjectRef[]>(`${wb(id, uidWell, uidWellbore)}/objects/${enc(type)}`),
  logs: (id: string, uidWell: string, uidWellbore: string) => http<Log[]>(`${wb(id, uidWell, uidWellbore)}/logs`),
  log: (id: string, uidWell: string, uidWellbore: string, uid: string) => http<Log>(`${wb(id, uidWell, uidWellbore)}/logs/${enc(uid)}`),
  logData: (id: string, uidWell: string, uidWellbore: string, uid: string, params: Record<string, string | undefined>) => {
    const qs = Object.entries(params)
      .filter(([, v]) => v !== undefined && v !== '')
      .map(([k, v]) => `${enc(k)}=${enc(v as string)}`)
      .join('&');
    return http<LogDataResult>(`${wb(id, uidWell, uidWellbore)}/logs/${enc(uid)}/data${qs ? `?${qs}` : ''}`);
  },
  trajectory: (id: string, uidWell: string, uidWellbore: string, uid: string) => http<Trajectory>(`${wb(id, uidWell, uidWellbore)}/trajectories/${enc(uid)}`),
  mudLog: (id: string, uidWell: string, uidWellbore: string, uid: string) => http<MudLog>(`${wb(id, uidWell, uidWellbore)}/mudlogs/${enc(uid)}`),
  objectXml: (id: string, type: string, ids: { uidWell?: string; uidWellbore?: string; uid?: string }) => {
    const qs = Object.entries(ids)
      .filter(([, v]) => v)
      .map(([k, v]) => `${k}=${enc(v as string)}`)
      .join('&');
    return http<{ xml: string }>(`/connections/${enc(id)}/xml/${enc(type)}?${qs}`);
  },
  write: (id: string, op: 'add' | 'update' | 'delete', type: string, xml: string, optionsIn?: string) =>
    http<WriteResponse>(`/connections/${enc(id)}/store/${op}`, { method: 'POST', body: JSON.stringify({ type, xml, optionsIn }) }),
  explain: (id: string, code: number) => http<{ code: number; message: string }>(`/connections/${enc(id)}/explain/${code}`),
  audit: (q: { limit?: number; before?: number; uidWell?: string; action?: string; origin?: string } = {}) => {
    const qs = new URLSearchParams(Object.entries(q).filter(([, v]) => v !== undefined && v !== '').map(([k, v]) => [k, String(v)]));
    return http<AuditEntry[]>(`/audit${qs.size ? `?${qs}` : ''}`);
  },
  witsRecord1: () => http<WitsChannel[]>('/wits/record1'),
  witsRecords: () => http<WitsRecordTable[]>('/wits/records'),
  serialPorts: () => http<SerialPortInfo[]>('/wits/serial-ports'),
  layout: () => http<LabPicture>('/layout'),
  stateUsage: () => http<StateUsage>('/state/usage'),
  witsFeeds: () => http<WitsFeed[]>('/wits/feeds'),
  saveWitsFeed: (f: Omit<WitsFeed, 'id' | 'status'> & { id?: string }) =>
    f.id ? http<WitsFeed>(`/wits/feeds/${f.id}`, { method: 'PUT', body: JSON.stringify(f) }) : http<WitsFeed>('/wits/feeds', { method: 'POST', body: JSON.stringify(f) }),
  deleteWitsFeed: (id: string) => http<void>(`/wits/feeds/${id}`, { method: 'DELETE' }),
  witsFeedAction: (id: string, action: 'start' | 'stop') => http<WitsStatus>(`/wits/feeds/${id}/${action}`, { method: 'POST' }),
  witsOutputs: () => http<WitsOutput[]>('/wits/outputs'),
  saveWitsOutput: (o: Omit<WitsOutput, 'id' | 'status'> & { id?: string }) =>
    o.id ? http<WitsOutput>(`/wits/outputs/${o.id}`, { method: 'PUT', body: JSON.stringify(o) }) : http<WitsOutput>('/wits/outputs', { method: 'POST', body: JSON.stringify(o) }),
  deleteWitsOutput: (id: string) => http<void>(`/wits/outputs/${id}`, { method: 'DELETE' }),
  witsOutputAction: (id: string, action: 'start' | 'stop') => http<WitsStatus>(`/wits/outputs/${id}/${action}`, { method: 'POST' }),
  dictionary: () => http<DictionaryEntry[]>('/dictionary'),
  saveDictionaryCsv: (csv: string) => http<DictionaryEntry[]>('/dictionary', { method: 'PUT', body: JSON.stringify({ csv }) }),
  syncObjectTypes: () => http<string[]>('/sync/object-types'),
  alerts: () => http<OpenAlert[]>('/alerts'),
  ackAlert: (key: string, minutes = 60) => http<OpenAlert>(`/alerts/${enc(key)}/ack`, { method: 'POST', body: JSON.stringify({ minutes }) }),
  alertSettings: () => http<AlertSettings>('/alerts/settings'),
  saveAlertSettings: (s: AlertSettings) => http<AlertSettings>('/alerts/settings', { method: 'PUT', body: JSON.stringify(s) }),
  testAlerts: (channelId?: string) => http<Array<{ channel: string; ok: boolean; error?: string }>>('/alerts/test', { method: 'POST', body: JSON.stringify({ channelId }) }),
  events: (q: { jobId?: string; minLevel?: string; since?: string; limit?: number } = {}) => {
    const qs = new URLSearchParams(Object.entries(q).filter(([, v]) => v !== undefined && v !== '').map(([k, v]) => [k, String(v)]));
    return http<SyncEvent[]>(`/events${qs.size ? `?${qs}` : ''}`);
  },
  copy: (req: CopyRequest) => http<CopyReport>('/copy', { method: 'POST', body: JSON.stringify(req) }),
  /** LAS import under a wellbore of this connection; `dryRun` reports the plan. */
  importLas: (id: string, req: LasImportRequest) => http<LasImportReport>(`/connections/${enc(id)}/import/las`, { method: 'POST', body: JSON.stringify(req) }),
  /** The QA/QC catalogue on logs: analyse, compare, trim, offset, splice, prune-curves (bodies as in @openwitsml/sync-engine's qaqc module). */
  qaqc: <T>(op: QaqcOperation, body: Record<string, unknown>) => http<T>(`/qaqc/${op}`, { method: 'POST', body: JSON.stringify(body) }),
  syncPreview: (job: Omit<SyncJobConfig, 'id'> & { id?: string }, kind: 'timeLog' | 'depthLog', rows = 5) =>
    http<MappingPreviewResult>('/sync/preview', { method: 'POST', body: JSON.stringify({ job, kind, rows }) }),
  query: (id: string, type: string, query: string, optionsIn?: string) =>
    http<StoreResponse>(`/connections/${enc(id)}/query`, { method: 'POST', body: JSON.stringify({ type, query, optionsIn }) }),
  jobs: {
    list: () => http<JobView[]>('/jobs'),
    create: (cfg: Omit<SyncJobConfig, 'id'> & { id?: string }) => http<JobView>('/jobs', { method: 'POST', body: JSON.stringify(cfg) }),
    update: (id: string, cfg: Omit<SyncJobConfig, 'id'>) => http<JobView>(`/jobs/${enc(id)}`, { method: 'PUT', body: JSON.stringify(cfg) }),
    remove: (id: string) => http<void>(`/jobs/${enc(id)}`, { method: 'DELETE' }),
    start: (id: string) => http<JobView>(`/jobs/${enc(id)}/start`, { method: 'POST' }),
    stop: (id: string) => http<JobView>(`/jobs/${enc(id)}/stop`, { method: 'POST' }),
    runOnce: (id: string) => http<JobView>(`/jobs/${enc(id)}/run-once`, { method: 'POST' }),
    events: (id: string, limit = 100) => http<SyncEvent[]>(`/jobs/${enc(id)}/events?limit=${limit}`),
    checkpoints: (id: string) => http<SyncCheckpoint[]>(`/jobs/${enc(id)}/checkpoints`),
    repair: (id: string, req: RepairRequest) => http<RepairResult>(`/jobs/${enc(id)}/repair`, { method: 'POST', body: JSON.stringify(req) }),
    forgetCheckpoints: (id: string, targetId?: string, object?: string) => {
      const qs = new URLSearchParams(Object.entries({ targetId, object }).filter(([, v]) => v).map(([k, v]) => [k, String(v)]));
      return http<{ forgotten: number }>(`/jobs/${enc(id)}/checkpoints${qs.size ? `?${qs}` : ''}`, { method: 'DELETE' });
    },
  },
  delivery: (q: { jobId?: string; targetId?: string; from?: string; to?: string } = {}) => {
    const qs = new URLSearchParams(Object.entries(q).filter(([, v]) => v).map(([k, v]) => [k, String(v)]));
    return http<DeliveryRow[]>(`/delivery${qs.size ? `?${qs}` : ''}`);
  },
  /** The ledger as CSV text (fetched with the session, so it can be saved from the screen). */
  deliveryCsv: async (q: { jobId?: string; from?: string; to?: string } = {}) => {
    const qs = new URLSearchParams(Object.entries({ ...q, format: 'csv' }).filter(([, v]) => v).map(([k, v]) => [k, String(v)]));
    const r = await fetch(`${DAEMON_URL}/delivery?${qs}`, { headers: { 'x-openwitsml-origin': 'ui', ...(sessionToken ? { Authorization: `Bearer ${sessionToken}` } : {}) } });
    if (!r.ok) throw new ApiError(r.status, 'request', `Delivery export failed (HTTP ${r.status})`);
    return r.text();
  },
  dictionaries: () => http<DictionaryInfo[]>('/dictionaries'),
  dictionaryById: (id: string) => http<{ id: string; entries: DictionaryEntry[]; versions: Array<{ version: number; updatedAt?: string; updatedBy?: string; entries: number }> }>(`/dictionaries/${enc(id)}`),
  saveDictionaryById: (id: string, body: { name?: string; csv?: string; entries?: DictionaryEntry[] }) => http<DictionaryEntry[]>(`/dictionaries/${enc(id)}`, { method: 'PUT', body: JSON.stringify(body) }),
  deleteDictionary: (id: string) => http<void>(`/dictionaries/${enc(id)}`, { method: 'DELETE' }),
};

export function describe(e: unknown): string {
  if (e instanceof ApiError) return e.kind === 'witsml' ? `WITSML ${String(e.detail?.code)}: ${String(e.detail?.suppMsg || e.message)}${witsmlWhere(e.detail)}` : e.message;
  return (e as Error).message ?? String(e);
}

/** Which request the store refused, so an error report says more than the store's own text. */
function witsmlWhere(d: Record<string, unknown> | undefined): string {
  if (!d?.operation) return '';
  const parts = [String(d.operation), d.objectType ? String(d.objectType) : '', d.optionsIn ? `options ${String(d.optionsIn)}` : ''].filter(Boolean);
  return ` (request: ${parts.join(', ')}${d.asked ? `; asked for: ${String(d.asked)}` : ''})`;
}
