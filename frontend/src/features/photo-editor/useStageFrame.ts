import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { EditParams } from './editMath';
import type { Frame, ViewMode } from './renderer';
import { useDevicePixelRatio } from './useDevicePixelRatio';
import type { PhotoEditSession } from './usePhotoEditSession';
import { type CompareMode, type StageLayout, type Zoom, layoutStage } from './viewLayout';

interface StageView {
  /** What is drawn: the working edit, or a preset being tried. */
  params: EditParams;
  mode: ViewMode;
  compare: CompareMode;
  split: number;
  zoom: Zoom;
  /** Clipped highlights and shadows painted on the result. */
  clipping: Frame['clipping'];
  /** The mask laid over the result in red (its index), or none. */
  overlay?: number | null;
}

/**
 * A stage's picture: measures the stage's box, lays the
 * session's preview out in it (viewLayout.ts) and has the renderer draw it,
 * at most one frame per animation frame and always the newest state. The
 * editor's stage and the second display's are both drawn by it.
 */
export function useStageFrame(session: PhotoEditSession, { params, mode, compare, split, zoom, clipping, overlay = null }: StageView) {
  const { ready, sourceScale, epoch, rendererRef, wantLargerBase, needLut } = session;
  const boxRef = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  useLayoutEffect(() => {
    const box = boxRef.current;
    if (!box) return undefined;
    const measure = () => setSize({ width: box.clientWidth, height: box.clientHeight });
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(box);
    return () => observer.disconnect();
  }, []);

  // ---- layout: the picture's size in base pixels, then where it lies.
  const renderer = ready ? rendererRef.current : null;
  // The screen's, followed: a window moved to a denser screen keeps its CSS
  // size, and the frame, the zoom's 100% and the larger base go by this.
  const density = useDevicePixelRatio();
  // Without the original's size nothing is known to be larger than the preview.
  const perBase = Number.isFinite(sourceScale) ? sourceScale : 1;
  const out = renderer ? renderer.outputSize(params, mode) : null;
  const layout: StageLayout | null = out && size.width > 0 && size.height > 0
    ? layoutStage(size, out, compare, zoom, { sourceScale: perBase, split })
    : null;

  // ---- drawing: at most one frame per animation frame, from the newest state.
  const latest = useRef<Frame | null>(null);
  latest.current = layout ? {
    width: size.width, height: size.height, density, params, mode, panes: layout.panes.map(({ before, image, clip }) => ({ before, image, clip })), clipping, overlay,
  } : null;
  const pending = useRef(false);
  const mounted = useRef(true);
  const draw = useCallback(() => {
    if (pending.current) return;
    pending.current = true;
    requestAnimationFrame(() => {
      pending.current = false;
      if (mounted.current && latest.current) rendererRef.current?.draw(latest.current);
    });
  }, [rendererRef]);
  // Whatever changes the picture, and a renderer that replaced another (epoch).
  useEffect(() => { if (latest.current) draw(); }, [draw, params, mode, compare, split, zoom, size, density, epoch, ready, clipping, overlay]);
  // What the renderer finishes later (the detail of a healed picture) is drawn when it is there.
  useEffect(() => {
    if (!renderer) return undefined;
    renderer.onUpdated = draw;
    return () => { if (renderer.onUpdated === draw) renderer.onUpdated = null; };
  }, [renderer, draw]);
  // Set again on every set-up: StrictMode (the dev server) runs set-up,
  // clean-up and set-up, and a flag only ever cleared would stop all drawing.
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  // The filter's LUT, for this renderer (a new one after a context loss or a larger base too).
  const lutHash = params.filter?.lut;
  useEffect(() => { if (ready && lutHash) needLut(lutHash); }, [ready, lutHash, needLut, epoch]);

  // Shown larger than the base resolves: a larger one is asked for (once a photo).
  const beyondBase = Boolean(layout) && layout!.scale * density > 1 - 1e-3;
  useEffect(() => { if (beyondBase) wantLargerBase(); }, [beyondBase, wantLargerBase, epoch]);

  return { boxRef, renderer, density, perBase, layout };
}
