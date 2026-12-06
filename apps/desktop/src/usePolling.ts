import { useEffect, useRef } from 'react';

export interface PollingOptions {
  /** False pauses the polling altogether (nothing selected, panel closed). Default true. */
  enabled?: boolean;
  /** Changing the key restarts the schedule (a different job or log is being watched). */
  key?: string | number | null;
  /** Run once immediately as well as on the interval. Default true. */
  immediate?: boolean;
}

/**
 * Runs `fn` now and every `ms` milliseconds while the page is visible.
 *
 * The desktop app hides to the tray when its window is closed and a browser tab can sit in the
 * background for days: without this, every open panel kept asking the daemon for the same answer
 * every few seconds for nobody. While the page is hidden no poll runs; the first one after it is
 * shown again runs at once, so what is on screen is current the moment it is looked at.
 *
 * `fn` may be a fresh arrow every render; the latest one is used without restarting the schedule.
 */
export function usePolling(fn: () => unknown, ms: number, opts: PollingOptions = {}): void {
  const { enabled = true, key = null, immediate = true } = opts;
  const latest = useRef(fn);
  latest.current = fn;
  useEffect(() => {
    if (!enabled) return;
    const run = () => {
      if (document.hidden) return;
      void latest.current();
    };
    if (immediate) run();
    const timer = window.setInterval(run, ms);
    const onVisible = () => {
      if (!document.hidden) run();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [ms, enabled, key, immediate]);
}
