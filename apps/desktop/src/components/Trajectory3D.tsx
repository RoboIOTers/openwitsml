import { useEffect, useRef } from 'react';
import { Trajectory3DRenderer, type Link3D, type Well3D } from '@openwitsml/log-viewer';
import { canvasTheme, onThemeChange } from '../theme';

interface Props {
  wells: Well3D[];
  links: Link3D[];
  height?: number;
}

/** React shell around Trajectory3DRenderer: drag to turn, wheel to zoom, buttons for plan and section. */
export function Trajectory3D({ wells, links, height = 480 }: Props) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const rRef = useRef<Trajectory3DRenderer | null>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    const wrap = wrapRef.current;
    if (!canvas || !wrap) return;
    const r = new Trajectory3DRenderer(canvas, { theme: canvasTheme() });
    rRef.current = r;
    const resize = () => {
      r.resize(wrap.clientWidth || 700, height);
      r.render();
    };
    const ro = new ResizeObserver(resize);
    ro.observe(wrap);
    resize();
    const offTheme = onThemeChange(() => (r.setTheme(canvasTheme()), r.render()));
    let drag: { x: number; y: number } | null = null;
    const down = (e: PointerEvent) => {
      drag = { x: e.clientX, y: e.clientY };
      canvas.setPointerCapture(e.pointerId);
    };
    const move = (e: PointerEvent) => {
      if (!drag) return;
      r.rotate(e.clientX - drag.x, e.clientY - drag.y);
      drag = { x: e.clientX, y: e.clientY };
      r.render();
    };
    const up = () => (drag = null);
    const wheel = (e: WheelEvent) => {
      e.preventDefault();
      r.zoomBy(e.deltaY < 0 ? 1.15 : 1 / 1.15);
      r.render();
    };
    const dbl = () => (r.view('default'), r.render());
    canvas.addEventListener('pointerdown', down);
    canvas.addEventListener('pointermove', move);
    canvas.addEventListener('pointerup', up);
    canvas.addEventListener('wheel', wheel, { passive: false });
    canvas.addEventListener('dblclick', dbl);
    return () => {
      ro.disconnect();
      offTheme();
      canvas.removeEventListener('pointerdown', down);
      canvas.removeEventListener('pointermove', move);
      canvas.removeEventListener('pointerup', up);
      canvas.removeEventListener('wheel', wheel);
      canvas.removeEventListener('dblclick', dbl);
      rRef.current = null;
    };
  }, [height]);

  useEffect(() => {
    const r = rRef.current;
    if (!r) return;
    r.setData(wells, links);
    r.render();
  }, [wells, links]);

  const view = (k: 'default' | 'plan' | 'section') => {
    rRef.current?.view(k);
    rRef.current?.render();
  };

  return (
    <>
      <div className="toolbar">
        <span className="muted small">Drag to turn, wheel to zoom, double-click to reset.</span>
        <button className="small ghost" onClick={() => view('plan')}>
          Plan
        </button>
        <button className="small ghost" onClick={() => view('section')}>
          Section (looking north)
        </button>
        <button className="small ghost" onClick={() => view('default')}>
          3D
        </button>
      </div>
      <div ref={wrapRef} className="log-tracks traj3d">
        <canvas ref={canvasRef} style={{ cursor: 'grab', touchAction: 'none' }} />
      </div>
    </>
  );
}
