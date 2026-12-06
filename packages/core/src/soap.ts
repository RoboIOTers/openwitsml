import { SoapFaultError } from './errors.js';
import { createParser, escapeXml, obj, text, unescapeXmlText } from './xml.js';

export const SOAP_ENVELOPE_NS = 'http://schemas.xmlsoap.org/soap/envelope/';
export const SOAP_ENCODING_NS = 'http://schemas.xmlsoap.org/soap/encoding/';
export const WMLS_MESSAGE_NS = 'http://www.witsml.org/message/120';
export const WMLS_ACTION_BASE = 'http://www.witsml.org/action/120/Store.';

/** The seven operations of the WITSML Store (WMLS) SOAP interface. */
export type WmlsOperation =
  | 'WMLS_GetVersion'
  | 'WMLS_GetCap'
  | 'WMLS_GetBaseMsg'
  | 'WMLS_GetFromStore'
  | 'WMLS_AddToStore'
  | 'WMLS_UpdateInStore'
  | 'WMLS_DeleteFromStore';

/** Ordered parameter list — the WSDL is order-sensitive. */
export type WmlsParams = Array<[name: string, value: string | number]>;

export function soapAction(op: WmlsOperation): string {
  return `${WMLS_ACTION_BASE}${op}`;
}

/** XSD types of the WSDL parts; everything else is xsd:string. */
const PART_TYPES: Record<string, string> = { ReturnValueIn: 'xsd:short' };

/**
 * Builds an RPC/encoded request — the style the WITSML Store WSDL (wsdl/120) actually declares.
 * The operation wrapper is qualified with the message namespace, but the part accessors MUST be
 * unqualified: a default `xmlns` on the wrapper puts them in a namespace the server does not look
 * in, and every parameter silently arrives as null (PDS answers -408 "non-empty input template").
 */
export function buildEnvelope(op: WmlsOperation, params: WmlsParams): string {
  const body = params
    .map(([n, v]) => `<${n} xsi:type="${PART_TYPES[n] ?? 'xsd:string'}">${escapeXml(String(v))}</${n}>`)
    .join('');
  return (
    '<?xml version="1.0" encoding="utf-8"?>' +
    `<soap:Envelope xmlns:soap="${SOAP_ENVELOPE_NS}" xmlns:soapenc="${SOAP_ENCODING_NS}" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xmlns:xsd="http://www.w3.org/2001/XMLSchema">` +
    `<soap:Body soap:encodingStyle="${SOAP_ENCODING_NS}">` +
    `<q1:${op} xmlns:q1="${WMLS_MESSAGE_NS}">${body}</q1:${op}>` +
    '</soap:Body></soap:Envelope>'
  );
}

export interface WmlsRawResponse {
  operation: WmlsOperation;
  /** Result short. Always 1 for GetVersion / GetBaseMsg, which have no Result field. */
  result: number;
  xmlOut?: string;
  capabilitiesOut?: string;
  suppMsgOut?: string;
  /** Return value of GetVersion / GetBaseMsg. */
  value?: string;
  httpStatus: number;
  elapsedMs: number;
  rawBody: string;
}

const envelopeParser = createParser();

const XMLOUT_OPEN = /<(?:[\w.-]+:)?XMLout(?:\s[^>]*)?>/;
const XMLOUT_CLOSE = /<\/(?:[\w.-]+:)?XMLout\s*>/g;

/**
 * Lifts the `XMLout` text out of a reply before the envelope goes through the tree parser.
 *
 * `XMLout` is one escaped string that can run to tens of megabytes (a day of 1-second data is
 * about 13 MB), and a generic parser handles it as text with entity processing: on the development
 * PC that took 1.4–2.2 s and about 470 MB of heap per reply, more than the WITSML parse of the
 * document itself. Slicing it out and decoding its entities in one pass takes a few tens of
 * milliseconds and about the size of the string. The rest of the envelope — the Result, the
 * supplemental message, a possible Fault — is small and still parsed properly.
 *
 * Falls back to the plain parse whenever the shape is unusual (no XMLout, a self-closing one, a
 * second XMLout element, no closing tag), so correctness never depends on this shortcut.
 */
export function liftXmlOut(body: string): { envelope: string; xmlOut?: string } {
  const open = XMLOUT_OPEN.exec(body);
  if (!open || open[0].endsWith('/>')) return { envelope: body };
  const start = open.index + open[0].length;
  XMLOUT_CLOSE.lastIndex = start;
  const close = XMLOUT_CLOSE.exec(body);
  if (!close) return { envelope: body };
  if (XMLOUT_OPEN.test(body.slice(close.index + close[0].length))) return { envelope: body };
  let inner = body.slice(start, close.index).trim();
  inner = inner.startsWith('<![CDATA[') && inner.endsWith(']]>') ? inner.slice(9, -3) : unescapeXmlText(inner).trim();
  return { envelope: body.slice(0, start) + body.slice(close.index), xmlOut: inner };
}

/** Parses a SOAP response body for the given operation. Throws SoapFaultError on faults or malformed envelopes. */
export function parseEnvelope(op: WmlsOperation, body: string, httpStatus = 200, elapsedMs = 0): WmlsRawResponse {
  let doc: Record<string, unknown>;
  const { envelope: rest, xmlOut: lifted } = liftXmlOut(body);
  try {
    doc = obj(envelopeParser.parse(rest));
  } catch (e) {
    throw new SoapFaultError(`Response is not well-formed XML: ${(e as Error).message}`, undefined, undefined, body);
  }

  const envelope = obj(doc.Envelope);
  const soapBody = obj(envelope.Body);
  if (!doc.Envelope || !envelope.Body) {
    throw new SoapFaultError('Response is not a SOAP envelope (is the URL the WITSML Store endpoint?)', undefined, undefined, body);
  }

  if (soapBody.Fault) {
    const fault = obj(soapBody.Fault);
    const faultString = text(fault.faultstring) ?? text(obj(fault.Reason).Text) ?? 'SOAP Fault';
    const faultCode = text(fault.faultcode) ?? text(obj(obj(fault.Code).Value));
    const detail = fault.detail !== undefined ? JSON.stringify(fault.detail) : undefined;
    throw new SoapFaultError(faultString, faultCode, detail, body);
  }

  const response = soapBody[`${op}Response`];
  if (response === undefined) {
    throw new SoapFaultError(`SOAP body does not contain ${op}Response`, undefined, undefined, body);
  }
  const r = obj(response);
  const base = { operation: op, httpStatus, elapsedMs, rawBody: body };

  // RPC/encoded servers (the WSDL, PDS, most WCF stores) name the return part `Result`;
  // .NET asmx document/literal stores name it `<Operation>Result`. Accept both.
  switch (op) {
    case 'WMLS_GetVersion':
      return { ...base, result: 1, value: text(r.Result) ?? text(r.WMLS_GetVersionResult) ?? '' };
    case 'WMLS_GetBaseMsg':
      return { ...base, result: 1, value: text(r.Result) ?? text(r.WMLS_GetBaseMsgResult) ?? '' };
    default: {
      const resultText = text(r.Result);
      const result = resultText === undefined || resultText === '' ? Number.NaN : Number(resultText);
      if (!Number.isFinite(result)) {
        throw new SoapFaultError(`${op}Response has no numeric Result`, undefined, undefined, body);
      }
      return {
        ...base,
        result,
        xmlOut: lifted ?? text(r.XMLout),
        capabilitiesOut: text(r.CapabilitiesOut),
        suppMsgOut: text(r.SuppMsgOut),
      };
    }
  }
}

// ---------------------------------------------------------------------------
// Transport abstraction (Node implementation lives in transport-node.ts)
// ---------------------------------------------------------------------------

export interface TransportRequest {
  url: string;
  body: string;
  headers: Record<string, string>;
  timeoutMs: number;
  /** Accept self-signed / mismatched TLS certificates — common on rig-site stores. */
  insecureTls: boolean;
  /** Refuse replies bigger than this (transports that can tell). Default 256 MiB. */
  maxResponseBytes?: number;
}

export interface TransportResponse {
  status: number;
  body: string;
  headers: Record<string, string>;
}

export type SoapTransport = (req: TransportRequest) => Promise<TransportResponse>;

export function looksLikeSoap(body: string): boolean {
  return /<([\w-]+:)?Envelope[\s>]/.test(body);
}
