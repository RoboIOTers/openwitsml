import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { compatibleUnits, converter, knownUnit } from '@openwitsml/core';

interface Props {
  mnemonics: string[];
  units: string[];
  rows: string[][];
  /** Keep the newest row in view as rows arrive, unless the user has scrolled up to look at something. */
  follow?: boolean;
  /**
   * Show a column in another unit of the same quantity (mnemonic → unit). The store's values are not
   * touched: only the rows in view are converted, as they are rendered, so this costs nothing per row
   * that arrives. Columns absent from the map show the store's unit.
   */
  displayUnits?: Record<string, string>;
  /** Called when the user picks a unit in a column header; absent, the header is plain text. */
  onDisplayUnit?: (mnemonic: string, unit: string) => void;
}

/** Row height in CSS pixels; the stylesheet fixes `table.data` rows to the same value. */
export const ROW_HEIGHT = 24;
const OVERSCAN = 12;

/**
 * A windowed table: only the rows in view (plus a few either side) are in the DOM, two spacer rows
 * hold the scrollbar at the right length. A day of 1-second data (86,400 rows, 20 curves) costs the
 * browser about 60 rows, whatever the range, and a pushed row in Follow mode re-renders those 60
 * instead of thousands. No library: one scroll listener, coalesced to animation frames.
 */
export function DataTable({ mnemonics, units, rows, follow = false, displayUnits, onDisplayUnit }: Props) {
  // One converter per column, rebuilt only when the layout or a chosen unit changes.
  const converters = useMemo(
    () =>
      mnemonics.map((m, i) => {
        const want = displayUnits?.[m];
        if (!want || want === units[i]) return undefined;
        try {
          return converter(units[i] ?? '', want);
        } catch {
          return undefined;
        }
      }),
    [mnemonics, units, displayUnits],
  );
  const shownUnit = (i: number) => (converters[i] ? (displayUnits?.[mnemonics[i]] ?? units[i]) : units[i] ?? '');
  const cell = (v: string, j: number) => {
    const c = converters[j];
    if (!c || v === '') return v;
    const n = Number(v);
    return Number.isFinite(n) ? String(Number(c(n).toPrecision(8))) : v;
  };
  const scroller = useRef<HTMLDivElement>(null);
  const [range, setRange] = useState({ from: 0, to: 0 });
  const frame = useRef(0);
  // True while the view is at (or within two rows of) the bottom: Follow keeps it there, a user who
  // scrolled up is left alone until they come back down.
  const atBottom = useRef(true);

  const measure = useCallback(() => {
    const el = scroller.current;
    if (!el) return;
    const from = Math.max(0, Math.floor(el.scrollTop / ROW_HEIGHT) - OVERSCAN);
    const to = Math.min(rows.length, Math.ceil((el.scrollTop + el.clientHeight) / ROW_HEIGHT) + OVERSCAN);
    atBottom.current = el.scrollTop + el.clientHeight >= el.scrollHeight - 2 * ROW_HEIGHT;
    setRange((r) => (r.from === from && r.to === to ? r : { from, to }));
  }, [rows.length]);

  const onScroll = useCallback(() => {
    if (frame.current) return;
    frame.current = requestAnimationFrame(() => {
      frame.current = 0;
      measure();
    });
  }, [measure]);

  // New rows: keep the tail in view when following, then re-measure the window.
  useLayoutEffect(() => {
    const el = scroller.current;
    if (el && follow && atBottom.current) el.scrollTop = el.scrollHeight;
    measure();
  }, [measure, follow]);

  useEffect(() => () => cancelAnimationFrame(frame.current), []);

  // Shown again after the Inspector was hidden behind another tab, or the pane resized: the window of
  // rows depends on the height, so measure once per size change (nothing fires while the size holds).
  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const ro = new ResizeObserver(() => {
      if (el.clientHeight > 0 && follow && atBottom.current) el.scrollTop = el.scrollHeight;
      measure();
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [measure, follow]);

  const cols = mnemonics.length || 1;
  const above = range.from * ROW_HEIGHT;
  const below = Math.max(0, rows.length - range.to) * ROW_HEIGHT;

  return (
    <div className="data-scroll windowed" ref={scroller} onScroll={onScroll}>
      <table className="grid data">
        <thead>
          <tr>
            {mnemonics.map((m, i) => {
              const options = onDisplayUnit && i > 0 && knownUnit(units[i] ?? '') ? compatibleUnits(units[i] ?? '') : [];
              return (
                <th key={m}>
                  {m}
                  {options.length > 1 ? (
                    <div>
                      <select
                        className={`unit-pick ${converters[i] ? 'changed' : ''}`}
                        value={shownUnit(i)}
                        title={converters[i] ? `Shown in ${shownUnit(i)}; the store has ${units[i]}` : 'Show this column in another unit (the store is not changed)'}
                        onChange={(e) => onDisplayUnit?.(m, e.target.value)}
                      >
                        {!options.includes(units[i] ?? '') && <option value={units[i] ?? ''}>{units[i]}</option>}
                        {options.map((u) => (
                          <option key={u} value={u}>
                            {u}
                          </option>
                        ))}
                      </select>
                    </div>
                  ) : (
                    <div className="muted small">{units[i] ?? ''}</div>
                  )}
                </th>
              );
            })}
          </tr>
        </thead>
        <tbody>
          {above > 0 && (
            <tr className="spacer" aria-hidden>
              <td colSpan={cols} style={{ height: above }} />
            </tr>
          )}
          {rows.slice(range.from, range.to).map((r, i) => (
            <tr key={range.from + i}>
              {r.map((v, j) => (
                <td key={j} className="mono">
                  {cell(v, j)}
                </td>
              ))}
            </tr>
          ))}
          {below > 0 && (
            <tr className="spacer" aria-hidden>
              <td colSpan={cols} style={{ height: below }} />
            </tr>
          )}
        </tbody>
      </table>
    </div>
  );
}
