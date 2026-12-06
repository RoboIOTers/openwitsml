/** WITSML 1.x data-schema versions supported by the SOAP Store interface. */
export type WitsmlVersion = '1.3.1.1' | '1.4.1.1';

export const WITSML_VERSIONS: readonly WitsmlVersion[] = ['1.3.1.1', '1.4.1.1'];

/** Default namespace of data-object documents for each schema version. */
export const DATA_NAMESPACE: Record<WitsmlVersion, string> = {
  '1.3.1.1': 'http://www.witsml.org/schemas/131',
  '1.4.1.1': 'http://www.witsml.org/schemas/1series',
};

/** Namespace of the capServers / capClients documents (GetCap). */
export const API_NAMESPACE: Record<WitsmlVersion, string> = {
  '1.3.1.1': 'http://www.witsml.org/api/131',
  '1.4.1.1': 'http://www.witsml.org/api/141',
};

export function isWitsmlVersion(v: unknown): v is WitsmlVersion {
  return v === '1.3.1.1' || v === '1.4.1.1';
}

/** Parses the comma-separated list returned by WMLS_GetVersion, e.g. "1.3.1.1,1.4.1.1". */
export function parseVersionList(list: string): WitsmlVersion[] {
  return list
    .split(',')
    .map((s) => s.trim())
    .filter(isWitsmlVersion);
}

/**
 * Chooses the schema version to talk to a server with.
 * A caller preference wins when the server supports it (or did not tell us what it supports);
 * otherwise the newest supported version is used.
 */
export function preferredVersion(available: WitsmlVersion[], preferred?: WitsmlVersion): WitsmlVersion {
  if (preferred && (available.length === 0 || available.includes(preferred))) return preferred;
  if (available.includes('1.4.1.1')) return '1.4.1.1';
  if (available.includes('1.3.1.1')) return '1.3.1.1';
  return preferred ?? '1.4.1.1';
}
