import type { ServerCapabilities } from './types.js';
import { attr, bool, createParser, num, obj, text, toArray } from './xml.js';

const capParser = createParser({
  arrayTags: (name) => name === 'function' || name === 'dataObject' || name === 'growingTimeoutPeriod',
});

/** Parses a capServers document returned by WMLS_GetCap (1.3.1.1 and 1.4.1.1 layouts). */
export function parseCapabilities(xml: string): ServerCapabilities {
  const empty: ServerCapabilities = { schemaVersions: [], growingTimeoutPeriod: {}, functions: [], raw: undefined };
  if (!xml || !xml.trim()) return empty;

  const doc = obj(capParser.parse(xml));
  const capServers = obj(doc.capServers);
  const cs = obj(capServers.capServer);
  if (!doc.capServers) return { ...empty, raw: doc };

  const contactEl = obj(cs.contact);
  const contact = cs.contact
    ? { name: text(contactEl.name), email: text(contactEl.email), phone: text(contactEl.phone) }
    : undefined;

  const growingTimeoutPeriod: Record<string, number> = {};
  for (const g of toArray(cs.growingTimeoutPeriod)) {
    const key = attr(g, 'dataObject');
    const seconds = num(g);
    if (key && seconds !== undefined) growingTimeoutPeriod[key] = seconds;
  }

  const schemaVersions = toArray(cs.schemaVersion)
    .flatMap((v) => (text(v) ?? '').split(','))
    .map((s) => s.trim())
    .filter(Boolean);

  const functions = toArray(cs.function).map((f) => ({
    name: attr(f, 'name') ?? '',
    dataObjects: toArray(obj(f).dataObject).map((d) => ({
      name: text(d) ?? '',
      maxDataNodes: num(attr(d, 'maxDataNodes')),
      maxDataPoints: num(attr(d, 'maxDataPoints')),
    })),
  }));

  return {
    apiVersion: attr(cs, 'apiVers') ?? attr(capServers, 'apiVers') ?? attr(capServers, 'version'),
    schemaVersions,
    name: text(cs.name),
    vendor: text(cs.vendor),
    version: text(cs.version),
    description: text(cs.description),
    contact,
    changeDetectionPeriod: num(cs.changeDetectionPeriod),
    growingTimeoutPeriod,
    maxRequestLatestValues: num(cs.maxRequestLatestValues),
    cascadedDeleteOs: bool(cs.cascadedDeleteOs),
    supportUomConversion: bool(cs.supportUomConversion),
    compressionMethod: text(cs.compressionMethod),
    functions,
    raw: doc,
  };
}

/** True when the server advertises support for `operation` on `dataObject` (or on anything when dataObject omitted). */
export function supportsFunction(caps: ServerCapabilities, operation: string, dataObject?: string): boolean {
  const fn = caps.functions.find((f) => f.name === operation);
  if (!fn) return false;
  if (!dataObject) return true;
  return fn.dataObjects.some((d) => d.name === dataObject);
}
