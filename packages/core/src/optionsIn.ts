import type { WitsmlVersion } from './version.js';

export type ReturnElements =
  | 'all'
  | 'id-only'
  | 'header-only'
  | 'data-only'
  | 'station-location-only'
  | 'latest-change-only'
  | 'requested';

/** Keyword=value pairs sent in the OptionsIn parameter. Unknown keys are passed through for vendor extensions. */
export interface OptionsIn {
  returnElements?: ReturnElements;
  /** 1.4.1.1: cap on growing-object data nodes returned; Result 2 signals truncation. */
  maxReturnNodes?: number;
  /** 1.4.1.1: return only the latest N values per curve (log). */
  requestLatestValues?: number;
  requestObjectSelectionCapability?: 'true' | 'none';
  compressionMethod?: 'gzip' | 'none';
  cascadedDelete?: boolean;
  intervalRangeInclusion?: 'minimum-point' | 'whole-interval' | 'any-part';
  /** GetCap only: which schema version's capabilities to describe. */
  dataVersion?: WitsmlVersion;
  [custom: string]: string | number | boolean | undefined;
}

export function formatOptionsIn(o?: OptionsIn | string): string {
  if (o === undefined) return '';
  if (typeof o === 'string') return o;
  return Object.entries(o)
    .filter(([, v]) => v !== undefined && v !== null && v !== '')
    .map(([k, v]) => `${k}=${typeof v === 'boolean' ? (v ? 'true' : 'false') : String(v)}`)
    .join(';');
}

export function parseOptionsIn(s: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of s.split(';')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf('=');
    if (eq < 0) out[trimmed] = '';
    else out[trimmed.slice(0, eq).trim()] = trimmed.slice(eq + 1).trim();
  }
  return out;
}
