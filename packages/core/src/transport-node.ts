import { readFileSync } from 'node:fs';
import { Agent, EnvHttpProxyAgent, fetch as undiciFetch, getGlobalDispatcher, type Dispatcher } from 'undici';
import { TransportError } from './errors.js';
import type { SoapTransport } from './soap.js';
import { toTransportError } from './transport-fetch.js';

/** A reply bigger than this is refused while it streams in, instead of being buffered whole. */
const MAX_RESPONSE_BYTES = 256 * 1024 * 1024;

/**
 * Rig-network settings, read once from the environment (the daemon, the CLI and the desktop app all
 * run in it; the Windows service gets them from its service definition):
 *
 * - `OPENWITSML_PROXY` — an HTTP proxy for every store and ETP call, e.g. `http://proxy.rig:3128`
 *   or `http://user:pass@proxy.rig:3128`. Without it, `HTTPS_PROXY` / `HTTP_PROXY` are honoured.
 *   `NO_PROXY` lists hosts reached directly (`localhost,127.0.0.1,.rig.local`).
 * - `OPENWITSML_CA_FILE` — a PEM file with the company's own certificate authority (one or more
 *   certificates), trusted in addition to the system roots. The right answer for a town store with
 *   a corporate certificate, instead of switching certificate checks off.
 */
export interface NetworkSettings {
  proxy?: string;
  noProxy?: string;
  caFile?: string;
}

let settings: NetworkSettings | undefined;
const dispatchers = new Map<'secure' | 'insecure', Dispatcher>();

export function networkSettings(): NetworkSettings {
  if (!settings) {
    const env = process.env;
    settings = {
      proxy: env.OPENWITSML_PROXY || env.HTTPS_PROXY || env.https_proxy || env.HTTP_PROXY || env.http_proxy || undefined,
      noProxy: env.NO_PROXY || env.no_proxy || undefined,
      caFile: env.OPENWITSML_CA_FILE || undefined,
    };
  }
  return settings;
}

/** For tests and for a daemon that re-reads its environment: forgets the cached settings and agents. */
export function resetNetwork(): void {
  settings = undefined;
  for (const d of dispatchers.values()) void d.close?.();
  dispatchers.clear();
}

/** One line for a start-up log: "direct", or the proxy and CA file in use. */
export function describeNetwork(): string {
  const s = networkSettings();
  const parts: string[] = [];
  if (s.proxy) parts.push(`proxy ${s.proxy.replace(/\/\/[^@/]+@/, '//***@')}${s.noProxy ? ` (direct for ${s.noProxy})` : ''}`);
  if (s.caFile) parts.push(`CA file ${s.caFile}`);
  return parts.length ? parts.join(', ') : 'direct';
}

function readCa(file: string): string {
  try {
    return readFileSync(file, 'utf8');
  } catch (e) {
    throw new TransportError(`OPENWITSML_CA_FILE: cannot read ${file}: ${(e as Error).message}`);
  }
}

/**
 * The undici dispatcher for a store call: undefined (Node's global one) when nothing is configured,
 * otherwise an agent with the proxy and CA settings above, and certificate checks off for a
 * connection marked insecureTls. The same dispatcher serves the ETP WebSocket.
 */
export function nodeDispatcher(opts: { insecureTls?: boolean } = {}): Dispatcher | undefined {
  const s = networkSettings();
  const insecure = Boolean(opts.insecureTls);
  if (!s.proxy && !s.caFile && !insecure) return undefined;
  const key = insecure ? 'insecure' : 'secure';
  let d = dispatchers.get(key);
  if (!d) {
    const tls = { ca: s.caFile ? readCa(s.caFile) : undefined, rejectUnauthorized: !insecure };
    d = s.proxy
      ? new EnvHttpProxyAgent({
          // Explicit OPENWITSML_PROXY wins; otherwise the agent reads HTTP(S)_PROXY / NO_PROXY itself.
          ...(process.env.OPENWITSML_PROXY ? { httpProxy: s.proxy, httpsProxy: s.proxy, noProxy: s.noProxy } : {}),
          connect: tls,
          requestTls: tls,
          proxyTls: { ca: tls.ca },
        })
      : new Agent({ connect: tls });
    dispatchers.set(key, d);
  }
  return d;
}

/**
 * Node-only transport (exported from `@openwitsml/core/node`): undici fetch with keep-alive pooling,
 * transparent gzip/deflate decoding, the rig-network settings above (proxy, company CA), an
 * `insecureTls` option for self-signed rig-site stores, and a cap on reply size.
 */
export const nodeTransport: SoapTransport = async (req) => {
  try {
    const res = await undiciFetch(req.url, {
      method: 'POST',
      headers: req.headers,
      body: req.body,
      signal: AbortSignal.timeout(req.timeoutMs),
      dispatcher: nodeDispatcher({ insecureTls: req.insecureTls }),
    });
    const headers: Record<string, string> = {};
    res.headers.forEach((v, k) => {
      headers[k] = v;
    });
    const limit = req.maxResponseBytes ?? MAX_RESPONSE_BYTES;
    const declared = Number(headers['content-length'] ?? 0);
    if (declared > limit) throw new TransportError(`Reply from ${req.url} is ${declared} bytes; the limit is ${limit}. Ask for fewer rows (maxReturnNodes).`);
    const chunks: Uint8Array[] = [];
    let size = 0;
    const reader = res.body?.getReader();
    if (reader) {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > limit) {
          await reader.cancel().catch(() => undefined);
          throw new TransportError(`Reply from ${req.url} exceeds ${limit} bytes. Ask for fewer rows (maxReturnNodes).`);
        }
        chunks.push(value);
      }
    }
    return { status: res.status, body: Buffer.concat(chunks).toString('utf8'), headers };
  } catch (e) {
    if (e instanceof TransportError) throw e;
    throw toTransportError(e, req);
  }
};

/**
 * Closes keep-alive connection pools so a short-lived process (CLI, script) can exit promptly.
 * Prefer this over `process.exit()` — exiting with live sockets trips a libuv assertion on Windows.
 */
export async function closeNodeTransport(): Promise<void> {
  await Promise.allSettled([getGlobalDispatcher().close(), ...[...dispatchers.values()].map((d) => d.close())]);
  dispatchers.clear();
}
