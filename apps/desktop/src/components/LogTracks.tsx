import { useEffect, useRef } from 'react';
import { attachInteractions, LogTrackRenderer, type LogSeries, type TrackSpec } from '@openwitsml/log-viewer';
import { canvasTheme, onThemeChange } from '../theme';

interface Props {
  series: LogSeries | null;
  tracks: TrackSpec[];
  /** Keep the latest row at the bottom as data arrives. */
  follow: boolean;
  height?: number;
  /** Index range "fit" must cover beyond the series (e.g. a mud log longer than the curve data). */
  fitExtent?: [number, number] | null;
  onHover?: (index: number | null) => void;
}

/** React shell around the framework-agnostic canvas renderer: sizing, theme, interactions, follow mode. */
export function LogTracks({ series, tracks, follow, height = 540, fitExtent = null, onHover }: Props) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const rendererRef = useRef<LogTrackRenderer | null>(null);
  const userMoved = useRef(false);
  const hoverRef = useRef(onHover);
  hoverRef.current = onHover;

  useEffect(() => {
    const canvas = canvasRef.current;
    const wrap = wrapRef.current;
    if (!canvas || !wrap) return;
    const r = new LogTrackRenderer(canvas, { theme: canvasTheme() });
    rendererRef.current = r;
    if (import.meta.env.DEV) (window as unknown as { __logTracks?: LogTrackRenderer }).__logTracks = r;
    const detach = attachInteractions(r, {
      onViewportChange: () => {
        userMoved.current = true;
      },
      onHover: (i) => hoverRef.current?.(i),
    });
    const resize = () => {
      r.resize(wrap.clientWidth || 600, height);
      r.render();
    };
    const ro = new ResizeObserver(resize);
    ro.observe(wrap);
    resize();
    const offTheme = onThemeChange(() => {
      r.setTheme(canvasTheme());
      r.render();
    });
    return () => {
      detach();
      ro.disconnect();
      offTheme();
      rendererRef.current = null;
    };
  }, [height]);

  useEffect(() => {
    const r = rendererRef.current;
    if (!r) return;
    r.setTracks(tracks);
    r.setFitExtent(fitExtent);
    r.setSeries(series, userMoved.current || follow);
    if (follow) r.tail();
    r.render();
  }, [series, tracks, follow, fitExtent]);

  return (
    <div ref={wrapRef} className="log-tracks">
      <canvas ref={canvasRef} />
    </div>
  );
}
