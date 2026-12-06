/**
 * How an ETP client signs in, for the WebSocket handshake and the `.well-known` document alike.
 *
 * - `basic`: HTTP Basic with the store's username and password (what WITSML 1.4 stores use today).
 * - `bearer`: an OAuth 2.0 access token (or a function that returns the current one), sent as
 *   `Authorization: Bearer …`. Pass `oauth2ClientCredentials(...)` for a token the client fetches and
 *   renews itself.
 */
export type EtpAuth =
  | { type: 'basic'; username: string; password?: string }
  | {
      type: 'bearer';
      token: string | (() => Promise<string>);
      /** Called when a server refused the token (HTTP 401/403 on the handshake), so a cached token can be dropped. */
      rejected?: () => void;
    };

/** The Authorization header for `auth`, or none. `username` and `password` are the Basic shorthand. */
export async function authorizationHeader(auth: EtpAuth | undefined, username?: string, password?: string): Promise<string | undefined> {
  const a = auth ?? (username ? ({ type: 'basic', username, password } as EtpAuth) : undefined);
  if (!a) return undefined;
  if (a.type === 'basic') return `Basic ${Buffer.from(`${a.username}:${a.password ?? ''}`).toString('base64')}`;
  const token = typeof a.token === 'function' ? await a.token() : a.token;
  return `Bearer ${token}`;
}

export interface OAuth2ClientCredentialsOptions {
  /** The authorization server's token endpoint, e.g. https://login.example.com/oauth2/v2.0/token */
  tokenUrl: string;
  clientId: string;
  clientSecret?: string;
  /** Space-separated scopes, when the server wants them (Azure AD: `api://<app id>/.default`). */
  scope?: string;
  /** `audience` parameter some servers (Auth0) require. */
  audience?: string;
  /** Where the client credentials go: an HTTP Basic header (RFC 6749 default) or the form body. Default: header. */
  credentialsIn?: 'header' | 'body';
  /** Seconds before the stated expiry at which the token is renewed (default 60). */
  skewSeconds?: number;
  /** Lifetime assumed when the server states none (default 300 s). */
  defaultLifetimeSeconds?: number;
  timeoutMs?: number;
  /** Node only: an undici dispatcher (proxy, CA bundle, insecure TLS). */
  dispatcher?: unknown;
  /** For tests: the clock. */
  now?: () => number;
  fetch?: typeof fetch;
}

export interface OAuth2TokenSource {
  /** The current access token, fetched or renewed as needed; one request in flight at a time. */
  token(): Promise<string>;
  /** Forget the cached token; the next `token()` fetches again. */
  invalidate(): void;
  /** Epoch milliseconds the cached token is good until, or undefined when none is cached. */
  readonly expiresAt: number | undefined;
  /** As an `EtpAuth`, for `Etp12Client`, `EtpClient` and `fetchServerCapabilities`. */
  readonly auth: EtpAuth;
}

/** Thrown when the token endpoint refuses or misbehaves; `status` is the HTTP status when there was one. */
export class OAuth2Error extends Error {
  constructor(
    message: string,
    readonly status?: number,
    readonly error?: string,
  ) {
    super(message);
    this.name = 'OAuth2Error';
  }
}

/**
 * OAuth 2.0 client-credentials grant (RFC 6749 section 4.4): the daemon is the client, with an id and
 * a secret the store's owner issued, and fetches its own access token from the token endpoint. The
 * token is cached until shortly before it expires and renewed on the next use; concurrent callers
 * share one request. A handshake refused with 401/403 drops the cached token, so the next attempt
 * fetches a fresh one.
 */
export function oauth2ClientCredentials(opts: OAuth2ClientCredentialsOptions): OAuth2TokenSource {
  const now = opts.now ?? Date.now;
  const skewMs = (opts.skewSeconds ?? 60) * 1000;
  let cached: { token: string; expiresAt: number } | undefined;
  let inflight: Promise<string> | undefined;

  async function fetchToken(): Promise<string> {
    const body = new URLSearchParams({ grant_type: 'client_credentials' });
    if (opts.scope) body.set('scope', opts.scope);
    if (opts.audience) body.set('audience', opts.audience);
    const headers: Record<string, string> = { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' };
    if (opts.credentialsIn === 'body') {
      body.set('client_id', opts.clientId);
      if (opts.clientSecret !== undefined) body.set('client_secret', opts.clientSecret);
    } else {
      // RFC 6749 appendix B: the id and secret are form-encoded before Basic.
      headers.authorization = `Basic ${Buffer.from(`${encodeURIComponent(opts.clientId)}:${encodeURIComponent(opts.clientSecret ?? '')}`).toString('base64')}`;
    }
    const init = { method: 'POST', headers, body: body.toString(), signal: AbortSignal.timeout(opts.timeoutMs ?? 15_000), ...(opts.dispatcher ? { dispatcher: opts.dispatcher } : {}) } as RequestInit;
    let res: Response;
    try {
      res = await (opts.fetch ?? fetch)(opts.tokenUrl, init);
    } catch (e) {
      throw new OAuth2Error(`OAuth 2.0: cannot reach the token endpoint ${opts.tokenUrl} (${(e as Error).message})`);
    }
    const text = await res.text();
    let json: Record<string, unknown> = {};
    try {
      json = text ? (JSON.parse(text) as Record<string, unknown>) : {};
    } catch {
      /* not JSON; reported below */
    }
    if (!res.ok) {
      const code = typeof json.error === 'string' ? json.error : undefined;
      const detail = typeof json.error_description === 'string' ? json.error_description : text.slice(0, 200);
      throw new OAuth2Error(`OAuth 2.0: the token endpoint answered HTTP ${res.status}${code ? ` ${code}` : ''}${detail ? `: ${detail}` : ''}`, res.status, code);
    }
    const token = json.access_token;
    if (typeof token !== 'string' || !token) throw new OAuth2Error(`OAuth 2.0: the token endpoint answered without an access_token`, res.status);
    const tokenType = typeof json.token_type === 'string' ? json.token_type : 'Bearer';
    if (tokenType.toLowerCase() !== 'bearer') throw new OAuth2Error(`OAuth 2.0: token_type ${tokenType} is not Bearer`, res.status);
    const lifetime = typeof json.expires_in === 'number' ? json.expires_in : typeof json.expires_in === 'string' && Number.isFinite(Number(json.expires_in)) ? Number(json.expires_in) : (opts.defaultLifetimeSeconds ?? 300);
    cached = { token, expiresAt: now() + lifetime * 1000 };
    return token;
  }

  const source: OAuth2TokenSource = {
    async token() {
      if (cached && cached.expiresAt - skewMs > now()) return cached.token;
      if (!inflight) {
        inflight = fetchToken().finally(() => {
          inflight = undefined;
        });
      }
      return inflight;
    },
    invalidate() {
      cached = undefined;
    },
    get expiresAt() {
      return cached?.expiresAt;
    },
    auth: { type: 'bearer', token: () => source.token(), rejected: () => source.invalidate() },
  };
  return source;
}
