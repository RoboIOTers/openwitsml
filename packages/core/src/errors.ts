import type { WmlsOperation } from './soap.js';

/**
 * Well-known WITSML return codes. This is a deliberately small subset we are confident about;
 * the server's WMLS_GetBaseMsg is the authoritative text for any code (see WitsmlClient.explain).
 */
export const RETURN_CODES: Readonly<Record<number, string>> = {
  1: 'Function completed successfully.',
  2: 'Partial success: the data-object was returned but growing-object data-nodes were truncated (maxReturnNodes or server limit).',
  [-401]: 'The input template must conform to the appropriate derived schema.',
  [-403]: 'The input template must specify a default namespace.',
  [-405]: 'A data-object with the same uid already exists in the store.',
  [-433]: 'The specified data-object does not exist in the store.',
};

export function describeReturnCode(code: number): string | undefined {
  return RETURN_CODES[code];
}

/** A WMLS_* call completed at the SOAP level but the store returned a non-success Result. */
export class WitsmlError extends Error {
  override readonly name = 'WitsmlError';

  constructor(
    readonly operation: WmlsOperation,
    readonly code: number,
    readonly suppMsg?: string,
    readonly request?: { type?: string; query?: string; optionsIn?: string },
  ) {
    super(
      `${operation} returned ${code}` +
        (suppMsg ? `: ${suppMsg}` : describeReturnCode(code) ? `: ${describeReturnCode(code)}` : ''),
    );
  }
}

/** The server answered with a SOAP Fault or something that is not a WMLS response envelope. */
export class SoapFaultError extends Error {
  override readonly name = 'SoapFaultError';

  constructor(
    message: string,
    readonly faultCode?: string,
    readonly detail?: string,
    readonly rawBody?: string,
  ) {
    super(message);
  }
}

/** Non-2xx HTTP status that is not a SOAP fault (401/403 auth failures, 404 wrong URL, proxies...). */
export class HttpError extends Error {
  override readonly name = 'HttpError';

  constructor(
    readonly status: number,
    message: string,
    readonly body?: string,
  ) {
    super(message);
  }
}

/** DNS, TCP, TLS or timeout failure before any HTTP response arrived. */
export class TransportError extends Error {
  override readonly name = 'TransportError';

  constructor(message: string, cause?: unknown) {
    super(message, { cause });
  }
}
