import type { Log } from '@openwitsml/core';

export type IndexKind = 'time' | 'depth';

export function indexKind(indexType: string | undefined): IndexKind {
  return indexType === 'date time' ? 'time' : 'depth';
}

/** Numeric key for ordering index values: epoch ms for time, the number itself for depth/elapsed time. */
export function indexKey(kind: IndexKind, value: string): number {
  const n = kind === 'time' ? Date.parse(value) : Number(value);
  if (!Number.isFinite(n)) throw new Error(`Unparseable ${kind} index "${value}"`);
  return n;
}

export function compareIndex(kind: IndexKind, a: string, b: string): number {
  const ka = indexKey(kind, a);
  const kb = indexKey(kind, b);
  return ka < kb ? -1 : ka > kb ? 1 : 0;
}

export function startIndexOf(log: Log, kind: IndexKind): string | undefined {
  return kind === 'time' ? log.startDateTimeIndex : log.startIndex?.value;
}

export function endIndexOf(log: Log, kind: IndexKind): string | undefined {
  return kind === 'time' ? log.endDateTimeIndex : log.endIndex?.value;
}

/** Parses an ISO-8601 duration like PT6H, PT90M, P1DT12H into milliseconds. */
export function parseDuration(iso: string): number {
  const m = /^P(?:(\d+(?:\.\d+)?)D)?(?:T(?:(\d+(?:\.\d+)?)H)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)S)?)?$/.exec(iso.trim());
  if (!m || iso.trim() === 'P' || iso.trim() === 'PT') throw new Error(`Invalid ISO-8601 duration "${iso}"`);
  const [, d, h, min, s] = m;
  return ((Number(d ?? 0) * 24 + Number(h ?? 0)) * 60 + Number(min ?? 0)) * 60_000 + Number(s ?? 0) * 1000;
}

/** The index `amount` behind `end`: a duration (ms) for time logs, index units for depth logs. */
export function indexBefore(kind: IndexKind, end: string, amount: number): string {
  return kind === 'time' ? new Date(indexKey('time', end) - amount).toISOString() : String(indexKey('depth', end) - amount);
}

/** Source head minus target head: seconds for time logs, index units for depth logs. */
export function lagBetween(kind: IndexKind, sourceEnd: string | undefined, targetEnd: string | undefined): number | undefined {
  if (sourceEnd === undefined || targetEnd === undefined) return undefined;
  const d = indexKey(kind, sourceEnd) - indexKey(kind, targetEnd);
  return kind === 'time' ? Math.round(d / 1000) : d;
}
