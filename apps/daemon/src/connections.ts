import { randomUUID } from 'node:crypto';
import { WitsmlClient, type CallLog, type WitsmlVersion } from '@openwitsml/core';
import { nodeTransport } from '@openwitsml/core/node';
import type { StateDb } from '@openwitsml/state';
import { isSealed, type SecretBox } from './secrets.js';

/** How the ETP handshake signs in. */
export type EtpAuthKind = 'basic' | 'bearer' | 'oauth2';

export interface ConnectionProfile {
  id: string;
  name: string;
  url: string;
  username?: string;
  password?: string;
  version?: WitsmlVersion;
  insecureTls?: boolean;
  /** Leave the curve list out of log-limits queries, for stores that refuse it there. */
  limitsWithoutCurveList?: boolean;
  /** Raw OptionsIn appended to every typed query, e.g. "compressionMethod=gzip". */
  defaultOptionsIn?: string;
  /** ETP WebSocket endpoint for live push (e.g. ws://host/api/etp on PDS). Optional. */
  etpUrl?: string;
  /** Pin the ETP version; unset = ask the server (1.2 when advertised and working, else 1.1). */
  etpVersion?: '1.1' | '1.2';
  /**
   * ETP sign-in: `basic` (default) sends the store's username and password; `bearer` sends `etpSecret`
   * as a fixed access token; `oauth2` fetches a token from `etpTokenUrl` with the client-credentials
   * grant (`etpClientId`, `etpSecret` as the client secret, optional `etpScope`).
   */
  etpAuth?: EtpAuthKind;
  etpTokenUrl?: string;
  etpClientId?: string;
  etpScope?: string;
  /** The Bearer token or the OAuth 2.0 client secret. Sealed at rest like the password. */
  etpSecret?: string;
  createdAt: string;
  updatedAt: string;
}

export type ConnectionInput = Omit<ConnectionProfile, 'id' | 'createdAt' | 'updatedAt'>;

/** The fields sealed in the state database and never handed out by the API. */
const SECRET_FIELDS = ['password', 'etpSecret'] as const;
type SecretField = (typeof SECRET_FIELDS)[number];

/** What the API hands out: never a secret itself, only whether one is set and whether this daemon can read it. */
export type PublicProfile = Omit<ConnectionProfile, SecretField> & {
  hasPassword: boolean;
  passwordUnreadable?: boolean;
  hasEtpSecret: boolean;
  etpSecretUnreadable?: boolean;
};

export { defaultDataDir } from '@openwitsml/state';

export function redact(p: ConnectionProfile): PublicProfile {
  const { password, etpSecret, ...rest } = p;
  return { ...rest, hasPassword: Boolean(password), hasEtpSecret: Boolean(etpSecret) };
}

/**
 * Connection registry (kept in the state database) with a client cache. Secrets (the store password,
 * the ETP token or client secret) are held in clear only in memory; stored, they are sealed with the
 * data directory's key (see secrets.ts), and plaintext values from older registries are sealed on
 * first load.
 */
export class ConnectionStore {
  private profiles: ConnectionProfile[] = [];
  private readonly clients = new Map<string, WitsmlClient>();
  /** Sealed secrets this key cannot open, by profile id and field; written back untouched until replaced. */
  private readonly unreadable = new Map<string, Partial<Record<SecretField, string>>>();

  constructor(
    private readonly state: StateDb,
    private readonly box: SecretBox,
    private readonly onCall?: (connectionId: string, log: CallLog) => void,
  ) {
    this.load();
  }

  list(): PublicProfile[] {
    return this.profiles.map((p) => {
      const out = redact(p);
      const u = this.unreadable.get(p.id);
      if (u?.password) Object.assign(out, { hasPassword: true, passwordUnreadable: true });
      if (u?.etpSecret) Object.assign(out, { hasEtpSecret: true, etpSecretUnreadable: true });
      return out;
    });
  }

  get(id: string): ConnectionProfile | undefined {
    return this.profiles.find((p) => p.id === id);
  }

  create(input: ConnectionInput): ConnectionProfile {
    const now = new Date().toISOString();
    const profile: ConnectionProfile = { ...input, id: randomUUID(), createdAt: now, updatedAt: now };
    this.profiles.push(profile);
    this.save();
    return profile;
  }

  update(id: string, patch: Partial<ConnectionInput>): ConnectionProfile | undefined {
    const current = this.get(id);
    if (!current) return undefined;
    const next: ConnectionProfile = { ...current, ...patch, id, updatedAt: new Date().toISOString() };
    const u = this.unreadable.get(id);
    if (u) {
      for (const f of SECRET_FIELDS) if (f in patch) delete u[f];
      if (!Object.keys(u).length) this.unreadable.delete(id);
    }
    this.profiles = this.profiles.map((p) => (p.id === id ? next : p));
    this.clients.delete(id);
    this.save();
    return next;
  }

  remove(id: string): boolean {
    const before = this.profiles.length;
    this.profiles = this.profiles.filter((p) => p.id !== id);
    this.clients.delete(id);
    this.unreadable.delete(id);
    if (this.profiles.length !== before) this.save();
    return this.profiles.length !== before;
  }

  /** One WitsmlClient per profile — keeps the negotiated version, capabilities and connection pool warm. */
  client(id: string): WitsmlClient | undefined {
    const cached = this.clients.get(id);
    if (cached) return cached;
    const p = this.get(id);
    if (!p) return undefined;
    const client = new WitsmlClient({
      url: p.url,
      username: p.username,
      password: p.password,
      version: p.version,
      insecureTls: p.insecureTls,
      defaultOptionsIn: p.defaultOptionsIn,
      quirks: { logLimitsWithoutCurveList: p.limitsWithoutCurveList },
      transport: nodeTransport,
      onCall: this.onCall ? (log) => this.onCall?.(id, log) : undefined,
    });
    this.clients.set(id, client);
    return client;
  }

  private load(): void {
    this.profiles = this.state.records<ConnectionProfile>('connection');
    let plaintext = false;
    this.profiles = this.profiles.map((p) => {
      const out = { ...p };
      for (const f of SECRET_FIELDS) {
        const v = out[f];
        if (!v) continue;
        if (!isSealed(v)) {
          plaintext = true;
          continue;
        }
        try {
          out[f] = this.box.open(v);
        } catch {
          const u = this.unreadable.get(p.id) ?? {};
          u[f] = v;
          this.unreadable.set(p.id, u);
          delete out[f];
        }
      }
      return out;
    });
    if (plaintext) this.save();
  }

  private save(): void {
    const stored = this.profiles.map((p) => {
      const value = { ...p };
      const u = this.unreadable.get(p.id);
      for (const f of SECRET_FIELDS) {
        const kept = u?.[f];
        if (kept) value[f] = kept;
        else if (value[f]) value[f] = this.box.seal(value[f]!);
      }
      return { id: p.id, value };
    });
    this.state.replaceRecords('connection', stored);
  }
}
