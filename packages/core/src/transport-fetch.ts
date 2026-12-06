import { TransportError } from './errors.js';
import type { SoapTransport, TransportRequest } from './soap.js';

/** Maps fetch/undici failures to TransportError with a message a rig engineer can act on. */
export function toTransportError(e: unknown, req: TransportRequest): TransportError {
  const name = (e as Error | undefined)?.name;
  if (name === 'TimeoutError' || name === 'AbortError') {
    return new TransportError(`Request to ${req.url} timed out after ${req.timeoutMs} ms`, e);
  }
  const cause = (e as { cause?: unknown } | undefined)?.cause ?? e;
  const msg = cause instanceof Error ? cause.message : String(cause);
  return new TransportError(`Could not reach ${req.url}: ${msg}`, e);
}

/**
 * Default, isomorphic transport on the global `fetch` (browsers, Node ≥ 18, Bun, Deno).
 * Node's fetch is undici underneath, so keep-alive pooling and gzip decoding come for free.
 * Accepting self-signed certificates needs a dispatcher the global fetch cannot take —
 * use `nodeTransport` from `@openwitsml/core/node` for that.
 */
export const fetchTransport: SoapTransport = async (req) => {
  if (req.insecureTls) {
    throw new TransportError(
      'insecureTls requires the Node transport: import { nodeTransport } from "@openwitsml/core/node" and pass it as `transport`.',
    );
  }
  try {
    const res = await fetch(req.url, {
      method: 'POST',
      headers: req.headers,
      body: req.body,
      signal: AbortSignal.timeout(req.timeoutMs),
    });
    const headers: Record<string, string> = {};
    res.headers.forEach((v, k) => {
      headers[k] = v;
    });
    return { status: res.status, body: await res.text(), headers };
  } catch (e) {
    throw toTransportError(e, req);
  }
};
