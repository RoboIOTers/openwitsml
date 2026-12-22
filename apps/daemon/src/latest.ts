import { WitsmlError, type IndexType, type LogDataResult, type WitsmlClient } from '@openwitsml/core';
import { endIndexOf, indexBefore, indexKind } from '@openwitsml/sync-engine';

type Ids = { uidWell: string; uidWellbore: string; uid: string };

/**
 * The newest `n` rows of a log, for the viewer's first look.
 *
 * `requestLatestValues` is the direct way, but it is a 1.4.1.1 option, stores cap it
 * (`maxRequestLatestValues` in GetCap) and some answer it with a server error. So: never send it to a
 * 1.3.1.1 store, never ask for more than the store allows, and when the store refuses it anyway read a
 * window behind the log's end index instead and keep its last rows.
 */
export async function latestRows(client: WitsmlClient, ids: Ids, indexType: IndexType, mnemonics: string[] | undefined, n: number, onFallback?: (why: string) => void): Promise<LogDataResult> {
  if (!client.version) await client.connect();
  if (client.version !== '1.3.1.1') {
    const cap = client.capabilities?.maxRequestLatestValues;
    try {
      return await client.getLogData({ ...ids, indexType, mnemonics, requestLatestValues: cap && cap > 0 ? Math.min(n, cap) : n });
    } catch (e) {
      if (!(e instanceof WitsmlError)) throw e;
      onFallback?.(`store refused requestLatestValues (${e.message}); reading a window behind the end index instead`);
    }
  }
  const ik = indexKind(indexType);
  const [limits] = await client.getLogLimits({ ...ids, includeCurveInfo: false });
  const end = limits ? endIndexOf(limits, ik) : undefined;
  // No end index reported: the first rows are better than nothing.
  if (!end) return client.getLogData({ ...ids, indexType, mnemonics, maxReturnNodes: n });
  // A short window first (cheap on a 1 s log), then a long one for sparse logs.
  const windows = ik === 'time' ? [n * 2 * 1000, 24 * 3600 * 1000] : [n / 2, n * 20];
  let res: LogDataResult | undefined;
  for (const back of windows) {
    const start = indexBefore(ik, end, back);
    res = await client.getLogData({ ...ids, indexType, mnemonics, ...(ik === 'time' ? { startDateTimeIndex: start } : { startIndex: start }) });
    const rows = res.log?.data.reduce((s, b) => s + b.rows.length, 0) ?? 0;
    if (rows >= Math.min(n, 2)) break;
  }
  if (res?.log) for (const b of res.log.data) if (b.rows.length > n) b.rows = b.rows.slice(-n);
  return res ?? { log: undefined, partial: false, elapsedMs: 0 };
}
