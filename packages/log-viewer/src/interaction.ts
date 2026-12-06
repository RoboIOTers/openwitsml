import type { LogTrackRenderer, Viewport } from './renderer.js';

export interface InteractionCallbacks {
  onViewportChange?: (v: Viewport, userInitiated: boolean) => void;
  onHover?: (index: number | null) => void;
}

/**
 * Wheel = zoom around the cursor, drag = pan, double-click = fit, hover = crosshair.
 * Returns a detach function.
 */
export function attachInteractions(renderer: LogTrackRenderer, cb: InteractionCallbacks = {}): () => void {
  const canvas = renderer.canvas;
  let dragging: { startY: number; viewport: Viewport } | null = null;

  const localY = (e: MouseEvent) => e.clientY - canvas.getBoundingClientRect().top;
  const emit = (v: Viewport) => {
    renderer.setViewport(v);
    renderer.render();
    cb.onViewportChange?.(v, true);
  };

  const onWheel = (e: WheelEvent) => {
    const v = renderer.getViewport();
    if (!v) return;
    e.preventDefault();
    const L = renderer.layout();
    const anchor = renderer.indexAtY(localY(e), L) ?? (v.from + v.to) / 2;
    const factor = e.deltaY > 0 ? 1.2 : 1 / 1.2;
    emit({ from: anchor - (anchor - v.from) * factor, to: anchor + (v.to - anchor) * factor });
  };

  const onDown = (e: MouseEvent) => {
    const v = renderer.getViewport();
    if (!v || e.button !== 0) return;
    dragging = { startY: localY(e), viewport: v };
    canvas.style.cursor = 'grabbing';
  };

  const onMove = (e: MouseEvent) => {
    const y = localY(e);
    if (dragging) {
      const L = renderer.layout();
      const perPx = (dragging.viewport.to - dragging.viewport.from) / (L.plotBottom - L.plotTop);
      const shift = (dragging.startY - y) * perPx;
      emit({ from: dragging.viewport.from + shift, to: dragging.viewport.to + shift });
      return;
    }
    renderer.setHover(y);
    renderer.render();
    cb.onHover?.(renderer.indexAtY(y));
  };

  const onUp = () => {
    dragging = null;
    canvas.style.cursor = '';
  };

  const onLeave = () => {
    dragging = null;
    canvas.style.cursor = '';
    renderer.setHover(null);
    renderer.render();
    cb.onHover?.(null);
  };

  const onDouble = () => {
    renderer.fit();
    const v = renderer.getViewport();
    renderer.render();
    if (v) cb.onViewportChange?.(v, true);
  };

  canvas.addEventListener('wheel', onWheel, { passive: false });
  canvas.addEventListener('mousedown', onDown);
  canvas.addEventListener('mousemove', onMove);
  window.addEventListener('mouseup', onUp);
  canvas.addEventListener('mouseleave', onLeave);
  canvas.addEventListener('dblclick', onDouble);
  return () => {
    canvas.removeEventListener('wheel', onWheel);
    canvas.removeEventListener('mousedown', onDown);
    canvas.removeEventListener('mousemove', onMove);
    window.removeEventListener('mouseup', onUp);
    canvas.removeEventListener('mouseleave', onLeave);
    canvas.removeEventListener('dblclick', onDouble);
  };
}
