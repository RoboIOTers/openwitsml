import { useEffect, useRef } from 'react';
import { TrajectoryPlotRenderer, type SurveyPoint } from '@openwitsml/log-viewer';
import { canvasTheme, onThemeChange } from '../theme';

interface Props {
  points: SurveyPoint[];
  sectionAzimuth: number;
  trueScale: boolean;
  height?: number;
  hover: number | null;
  onHover: (i: number | null) => void;
}

/** React shell around TrajectoryPlotRenderer: sizing, theme, hover. */
export function TrajectoryPlot({ points, sectionAzimuth, trueScale, height = 460, hover, onHover }: Props) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const rendererRef = useRef<TrajectoryPlotRenderer | null>(null);
  const hoverCb = useRef(onHover);
  hoverCb.current = onHover;

  useEffect(() => {
    const canvas = canvasRef.current;
    const wrap = wrapRef.current;
    if (!canvas || !wrap) return;
    const r = new TrajectoryPlotRenderer(canvas, { theme: canvasTheme() });
    rendererRef.current = r;
    if (import.meta.env.DEV) (window as unknown as { __trajPlot?: TrajectoryPlotRenderer }).__trajPlot = r;
    const resize = () => {
      r.resize(wrap.clientWidth || 700, height);
      r.render();
    };
    const ro = new ResizeObserver(resize);
    ro.observe(wrap);
    resize();
    const offTheme = onThemeChange(() => {
      r.setTheme(canvasTheme());
      r.render();
    });
    const local = (e: MouseEvent) => {
      const b = canvas.getBoundingClientRect();
      return [e.clientX - b.left, e.clientY - b.top] as const;
    };
    const onMove = (e: MouseEvent) => hoverCb.current(r.stationAt(...local(e)));
    const onLeave = () => hoverCb.current(null);
    canvas.addEventListener('mousemove', onMove);
    canvas.addEventListener('mouseleave', onLeave);
    return () => {
      ro.disconnect();
      offTheme();
      canvas.removeEventListener('mousemove', onMove);
      canvas.removeEventListener('mouseleave', onLeave);
      rendererRef.current = null;
    };
  }, [height]);

  useEffect(() => {
    const r = rendererRef.current;
    if (!r) return;
    r.setTrueScale(trueScale);
    r.setPoints(points, sectionAzimuth);
    r.setHover(hover);
    r.render();
  }, [points, sectionAzimuth, trueScale, hover]);

  return (
    <div ref={wrapRef} className="log-tracks">
      <canvas ref={canvasRef} />
    </div>
  );
}
