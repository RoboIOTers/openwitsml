import { describe, expect, it } from 'vitest';
import { processInfo, watchEventLoop } from './health.js';

describe('health', () => {
  it('reports finite event-loop figures and warns about a stall', async () => {
    const lines: Array<{ level: string; message: string; data: Record<string, unknown> }> = [];
    const w = watchEventLoop((level, message, data) => lines.push({ level, message, data }), { everyMs: 250, warnAboveMs: 50 });
    // The loop must have turned once before a stall registers, so block from a timer callback.
    await new Promise((r) => setTimeout(r, 30));
    const until = Date.now() + 120;
    while (Date.now() < until) {
      /* block the loop for 120 ms */
    }
    // One window boundary (250 ms) passes while we wait; the stall sits in that window.
    await new Promise((r) => setTimeout(r, 150));
    const snap = w.snapshot();
    w.stop();
    expect(Number.isFinite(snap.p99Ms)).toBe(true);
    expect(snap.maxMs).toBeGreaterThanOrEqual(50);
    expect(lines.some((l) => l.level === 'warn' && /stalled for \d+ ms/.test(l.message) && typeof l.data.rssMb === 'number')).toBe(true);
  });

  it('describes the process', () => {
    const p = processInfo();
    expect(p.uptimeSeconds).toBeGreaterThanOrEqual(0);
    expect(p.rssBytes).toBeGreaterThan(1_000_000);
    expect(p.heapLimitBytes).toBeGreaterThan(p.heapUsedBytes);
  });
});
