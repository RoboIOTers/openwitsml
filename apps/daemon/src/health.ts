import { monitorEventLoopDelay } from 'node:perf_hooks';

export interface LoopSnapshot {
  /** 99th percentile of event-loop delay over the current window, in milliseconds. */
  p99Ms: number;
  /** Longest single stall seen in the current window, in milliseconds. */
  maxMs: number;
}

export interface LoopWatch {
  snapshot(): LoopSnapshot;
  stop(): void;
}

const finite = (n: number) => (Number.isFinite(n) ? n : 0);

/**
 * Watches the event loop of a process that runs for months. A stall (a huge reply parsed in one
 * go, a saturated disk, a swap-out) delays every sync tick, WITS0 flush and screen request at
 * once; here it becomes one warning line with the process size beside it, and a figure on
 * `/metrics`, instead of a silence nobody can explain afterwards. The histogram is reset every
 * window so the figures describe the last minute, not the whole uptime.
 */
export function watchEventLoop(log: (level: 'warn' | 'debug', message: string, data: Record<string, unknown>) => void, opts: { everyMs?: number; warnAboveMs?: number } = {}): LoopWatch {
  const everyMs = opts.everyMs ?? 60_000;
  const warnAboveMs = opts.warnAboveMs ?? 1_000;
  const h = monitorEventLoopDelay({ resolution: 20 });
  h.enable();
  const read = (): LoopSnapshot => ({ p99Ms: finite(h.percentile(99) / 1e6), maxMs: finite(h.max / 1e6) });
  let last: LoopSnapshot = { p99Ms: 0, maxMs: 0 };
  const timer = setInterval(() => {
    last = read();
    const mem = process.memoryUsage();
    const data = { loopP99Ms: Math.round(last.p99Ms), loopMaxMs: Math.round(last.maxMs), rssMb: Math.round(mem.rss / 1048576), heapMb: Math.round(mem.heapUsed / 1048576) };
    if (last.maxMs >= warnAboveMs) log('warn', `event loop stalled for ${data.loopMaxMs} ms within the last ${Math.round(everyMs / 1000)} s`, data);
    else log('debug', 'event loop healthy', data);
    h.reset();
  }, everyMs);
  timer.unref();
  return {
    snapshot: () => {
      const now = read();
      return { p99Ms: Math.max(now.p99Ms, last.p99Ms), maxMs: Math.max(now.maxMs, last.maxMs) };
    },
    stop: () => {
      clearInterval(timer);
      h.disable();
    },
  };
}

/** What `/health` and `/metrics` say about the process itself. */
export function processInfo(): { uptimeSeconds: number; rssBytes: number; heapUsedBytes: number; heapLimitBytes: number } {
  const mem = process.memoryUsage();
  return { uptimeSeconds: Math.round(process.uptime()), rssBytes: mem.rss, heapUsedBytes: mem.heapUsed, heapLimitBytes: heapLimit() };
}

let cachedHeapLimit: number | undefined;
function heapLimit(): number {
  if (cachedHeapLimit === undefined) {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    cachedHeapLimit = (process.getBuiltinModule?.('node:v8') as typeof import('node:v8') | undefined)?.getHeapStatistics().heap_size_limit ?? 0;
  }
  return cachedHeapLimit;
}
