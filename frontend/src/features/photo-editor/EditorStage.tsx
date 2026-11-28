/**
 * The photo editor's stage (issue 2619): the canvas, laid out as one or two
 * panes at the current zoom (viewLayout.ts), with what lies over it: the
 * pane labels, the split's divider, the crop frame, the zoom control, and
 * what it says while a photo loads or cannot be shown.
 */
import React, { forwardRef, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Loader2, Minus, PanelRightOpen, Plus } from 'lucide-react';
import { Button, Notice } from '../../components/common';
import { CropOverlay } from './CropOverlay';
import { type CropRect, type EditParams, effectiveCrop, frameSize } from './editMath';
import type { Frame } from './renderer';
import { MarkingsOverlay } from './MarkingsView';
import type { Marking } from './markings';
import type { PhotoEditSession } from './usePhotoEditSession';
import { type CompareMode, type Rect, type StageLayout, type Zoom, FIT, layoutStage, panBy, stepZoom, zoomAbout, zoomSteps } from './viewLayout';

export interface StageHandle {
  /** Fit, or one preview pixel per device pixel. */
  zoomToggle: () => void;
  zoomStep: (direction: 1 | -1) => void;
}

interface EditorStageProps {
  session: PhotoEditSession;
  /** What is drawn: the working edit, or a preset being tried. */
  params: EditParams;
  cropMode: boolean;
  compare: CompareMode;
  split: number;
  onSplit: (split: number) => void;
  zoom: Zoom;
  onZoom: (zoom: Zoom) => void;
  /** In crop mode: the chosen shape (a ratio of frame fractions), the finer grid, and committing a drag. */
  cropAspect: number | null;
  fineGrid: boolean;
  /** Clipped highlights and shadows painted on the result. */
  clipping: Frame['clipping'];
  /** Guests' drawings to lay over every picture (none while they are switched off), and the one to stand out. */
  markings: Marking[];
  highlighted: number | null;
  /** The toolbar and the panel are hidden: the stage offers the way back. */
  chromeHidden: boolean;
  onShowChrome: () => void;
  /** Floats over the stage (the shortcuts help). */
  children?: React.ReactNode;
}

// A crop fits the straightened photo when it is drawn within this many base pixels of what was asked.
const FIT_SLACK = 0.5;
// The wheel: this much of deltaY doubles or halves the zoom.
const WHEEL_DOUBLING = 240;
// The divider of a split moves this much a key press, and with Shift.
const SPLIT_STEP = 0.02;
const SPLIT_STEP_COARSE = 0.1;

const px = (rect: Rect): React.CSSProperties => ({ left: rect.x, top: rect.y, width: rect.width, height: rect.height });

export const EditorStage = forwardRef<StageHandle, EditorStageProps>(({
  session, params, cropMode, compare, split, onSplit, zoom, onZoom, cropAspect, fineGrid, clipping, markings, highlighted, chromeHidden, onShowChrome, children,
}, ref) => {
  const { t } = useTranslation();
  const { ready, loadState, developing, backend, sourceScale, epoch, canvasHostRef, rendererRef, edit } = session;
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
  const mode = cropMode ? 'frame' : 'edit';
  const shownCompare: CompareMode = cropMode ? 'after' : compare;
  const density = window.devicePixelRatio || 1;
  // Without the original's size nothing is known to be larger than the preview.
  const perBase = Number.isFinite(sourceScale) ? sourceScale : 1;
  const out = renderer ? renderer.outputSize(params, mode) : null;
  const layout: StageLayout | null = out && size.width > 0 && size.height > 0
    ? layoutStage(size, out, shownCompare, zoom, { sourceScale: perBase, split })
    : null;
  // One preview pixel per device pixel, in stage pixels per preview pixel.
  const full = 1 / density;
  const steps = layout ? zoomSteps(layout.fitScale, full) : [];

  // ---- drawing: at most one frame per animation frame, from the newest state.
  const latest = useRef<Frame | null>(null);
  latest.current = layout ? {
    width: size.width, height: size.height, density, params, mode, panes: layout.panes.map(({ before, image, clip }) => ({ before, image, clip })), clipping,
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
  useEffect(() => { if (latest.current) draw(); }, [draw, params, mode, shownCompare, split, zoom, size, density, epoch, ready, clipping]);
  useEffect(() => () => { mounted.current = false; }, []);

  // Shown larger than the base resolves: a larger one is asked for (once a photo).
  const beyondBase = Boolean(layout) && layout!.scale * density > 1 - 1e-3;
  const { wantLargerBase } = session;
  useEffect(() => { if (beyondBase) wantLargerBase(); }, [beyondBase, wantLargerBase, epoch]);

  // ---- zoom and pan.
  const view = useRef({ layout, zoom, steps });
  view.current = { layout, zoom, steps };
  const zoomTo = useCallback((scale: number, point?: { x: number; y: number }) => {
    const { layout: now } = view.current;
    if (!now) return;
    if (scale <= now.fitScale * 1.001) { onZoom(FIT); return; }
    const box = now.panes[0].box;
    onZoom(zoomAbout(now, point ?? { x: box.x + box.width / 2, y: box.y + box.height / 2 }, scale, perBase));
  }, [onZoom, perBase]);
  const zoomToggle = useCallback((point?: { x: number; y: number }) => {
    const { layout: now, zoom: at } = view.current;
    if (!now) return;
    if (at.scale !== null || full <= now.fitScale * 1.05) onZoom(FIT);
    else zoomTo(full, point);
  }, [full, onZoom, zoomTo]);
  useImperativeHandle(ref, () => ({
    zoomToggle: () => zoomToggle(),
    zoomStep: (direction) => {
      const { layout: now, steps: all } = view.current;
      if (now && all.length) zoomTo(stepZoom(all, now.scale, direction));
    },
  }), [zoomToggle, zoomTo]);
  const pointIn = (event: { clientX: number; clientY: number }) => {
    const box = boxRef.current?.getBoundingClientRect();
    return { x: event.clientX - (box?.left ?? 0), y: event.clientY - (box?.top ?? 0) };
  };
  // The wheel is taken (not scrolled away), so the listener cannot be passive.
  useEffect(() => {
    const box = boxRef.current;
    if (!box) return undefined;
    const onWheel = (event: WheelEvent) => {
      const { layout: now, steps: all } = view.current;
      if (!now || all.length < 2) return;
      event.preventDefault();
      const next = now.scale * 2 ** (-event.deltaY / WHEEL_DOUBLING);
      zoomTo(Math.min(all[all.length - 1], Math.max(now.fitScale, next)), pointIn(event));
    };
    box.addEventListener('wheel', onWheel, { passive: false });
    return () => box.removeEventListener('wheel', onWheel);
  }, [zoomTo]);
  // A drag pans; with the space bar held also over the crop frame, whose
  // own drags move the crop.
  const spaceHeld = useRef(false);
  useEffect(() => {
    const set = (held: boolean) => (event: KeyboardEvent) => { if (event.code === 'Space') spaceHeld.current = held; };
    const down = set(true);
    const up = set(false);
    window.addEventListener('keydown', down);
    window.addEventListener('keyup', up);
    return () => { window.removeEventListener('keydown', down); window.removeEventListener('keyup', up); };
  }, []);
  const drag = useRef<{ x: number; y: number } | null>(null);
  const startPan = (event: React.PointerEvent) => {
    if (event.button !== 0 || view.current.zoom.scale === null) return;
    drag.current = { x: event.clientX, y: event.clientY };
  };
  const pan = (event: React.PointerEvent) => {
    const { layout: now, zoom: at } = view.current;
    if (!drag.current || !now) return;
    onZoom(panBy(now, at, event.clientX - drag.current.x, event.clientY - drag.current.y));
    drag.current = { x: event.clientX, y: event.clientY };
  };

  // ---- the crop frame, in crop mode.
  const base = renderer;
  const frame = base ? frameSize(params, base.width, base.height) : null;
  const drawnCrop = base && frame && cropMode ? effectiveCrop(params, base.width, base.height) : null;
  const effective: CropRect | null = drawnCrop && frame
    ? { x: drawnCrop.left / frame.width, y: drawnCrop.top / frame.height, w: drawnCrop.width / frame.width, h: drawnCrop.height / frame.height }
    : null;
  // Whether a crop lies on the straightened photo without being shrunk.
  const cropFits = (crop: CropRect) => {
    if (!base || !frame || !params.straighten) return true;
    const drawn = effectiveCrop({ ...params, crop }, base.width, base.height);
    return drawn.width >= crop.w * frame.width - FIT_SLACK && drawn.height >= crop.h * frame.height - FIT_SLACK
      && Math.abs(drawn.left - crop.x * frame.width) <= FIT_SLACK && Math.abs(drawn.top - crop.y * frame.height) <= FIT_SLACK;
  };

  // ---- the split's divider.
  const divider = layout?.divider ?? null;
  const dragDivider = (event: React.PointerEvent) => {
    if (!divider) return;
    event.preventDefault();
    event.stopPropagation();
    const target = event.currentTarget as HTMLElement;
    target.setPointerCapture(event.pointerId);
    const move = (e: PointerEvent) => {
      const at = divider.vertical ? pointIn(e).x : pointIn(e).y;
      onSplit(Math.min(1, Math.max(0, (at - divider.from) / Math.max(1, divider.to - divider.from))));
    };
    const end = () => {
      target.removeEventListener('pointermove', move);
      target.removeEventListener('pointerup', end);
      target.removeEventListener('pointercancel', end);
    };
    target.addEventListener('pointermove', move);
    target.addEventListener('pointerup', end);
    target.addEventListener('pointercancel', end);
  };
  const dividerKey = (event: React.KeyboardEvent) => {
    const direction = ['ArrowRight', 'ArrowDown'].includes(event.key) ? 1 : ['ArrowLeft', 'ArrowUp'].includes(event.key) ? -1 : 0;
    if (!direction) return;
    event.preventDefault();
    event.stopPropagation();
    onSplit(Math.min(1, Math.max(0, Math.round((split + direction * (event.shiftKey ? SPLIT_STEP_COARSE : SPLIT_STEP)) * 100) / 100)));
  };

  const percent = layout ? Math.round(layout.scale * density * 100) : 0;
  const fitted = zoom.scale === null;
  // 100% and beyond is as sharp as the preview gets, which is not the photo's own resolution.
  const previewOnly = Boolean(layout) && perBase > 1.001 && layout!.scale * density >= 0.999;
  const comparing = shownCompare !== 'after';
  const zoomLabel = fitted ? t('photoEditor.zoom.fit', { percent, defaultValue: 'Fit ({{percent}}%)' }) : `${percent}%`;

  return (
    <div className="relative flex flex-1 min-h-[40vh] min-w-0 overflow-hidden p-4">
      {/* Measured without the padding: the canvas covers it, the picture is laid out in it. */}
      <div
        ref={boxRef}
        data-stage-box
        data-testid="editor-stage"
        className={`relative h-full w-full min-h-0 min-w-0 select-none touch-none ${fitted ? '' : 'cursor-grab active:cursor-grabbing'}`}
        onPointerDown={startPan}
        onPointerDownCapture={(event) => {
          // Space + drag pans from anywhere, the crop frame included.
          if (!spaceHeld.current) return;
          event.stopPropagation();
          startPan(event);
        }}
        onPointerMove={pan}
        onPointerUp={() => { drag.current = null; }}
        onPointerCancel={() => { drag.current = null; }}
        onDoubleClick={(event) => zoomToggle(pointIn(event))}
      >
        <div
          ref={canvasHostRef}
          role="img"
          className={`absolute inset-0 transition-opacity ${loadState === 'loading' ? 'opacity-30' : loadState === 'error' ? 'opacity-0' : ''}`}
          aria-label={shownCompare === 'before' ? t('photoEditor.canvas.before', 'Original') : t('photoEditor.canvas.after', 'Edited preview')}
          data-backend={backend}
        />
        {layout && layout.panes.map((pane) => (
          <React.Fragment key={pane.before ? 'before' : 'after'}>
            {comparing && pane.clip.width > 0 && pane.clip.height > 0 && (
              <span className="pointer-events-none absolute m-2 rounded-md bg-shell/80 px-2 py-1 text-xs text-heading" style={{ left: pane.clip.x, top: pane.clip.y }}>
                {pane.before ? t('photoEditor.compare.before', 'Before') : t('photoEditor.compare.after', 'After')}
              </span>
            )}
            {markings.length > 0 && base && (
              // Cut off with the picture: at the pane's edge and at a split's divider.
              <div className="pointer-events-none absolute overflow-hidden" style={px(pane.clip)}>
                <div className="absolute" style={{ left: pane.image.x - pane.clip.x, top: pane.image.y - pane.clip.y, width: pane.image.width, height: pane.image.height }}>
                  <MarkingsOverlay markings={markings} highlighted={highlighted} params={params} base={base} mode={mode} aspect={pane.image.width / Math.max(1, pane.image.height)} />
                </div>
              </div>
            )}
            {cropMode && effective && !pane.before && (
              <div className="absolute" style={px(pane.image)} onDoubleClick={(event) => event.stopPropagation()}>
                <CropOverlay
                  effective={effective}
                  aspect={cropAspect}
                  fineGrid={fineGrid}
                  fits={cropFits}
                  onChange={(crop) => edit({ type: 'crop', crop })}
                  onCommit={() => edit({ type: 'commit' })}
                />
              </div>
            )}
          </React.Fragment>
        ))}
        {divider && (
          <div
            role="separator"
            tabIndex={0}
            aria-orientation={divider.vertical ? 'vertical' : 'horizontal'}
            aria-label={t('photoEditor.compare.divider', 'Before / after divider')}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={Math.round(split * 100)}
            className={`group absolute flex items-center justify-center focus-visible:outline-none ${divider.vertical ? 'top-0 h-full w-5 -translate-x-1/2 cursor-ew-resize' : 'left-0 h-5 w-full -translate-y-1/2 cursor-ns-resize'}`}
            style={divider.vertical ? { left: divider.at } : { top: divider.at }}
            onPointerDown={dragDivider}
            onKeyDown={dividerKey}
            onDoubleClick={(event) => { event.stopPropagation(); onSplit(0.5); }}
          >
            <span className={`bg-white/90 shadow group-focus-visible:bg-[var(--ui-accent-strong)] ${divider.vertical ? 'h-full w-0.5' : 'h-0.5 w-full'}`} />
          </div>
        )}
        {loadState === 'loading' && (
          <div role="status" aria-label={t('photoEditor.loading', 'Loading photo…')} className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-2 text-sm text-body">
            <Loader2 className="h-6 w-6 animate-spin" />
            <span>{developing ? t('photoEditor.loadingRaw', 'Developing the RAW preview. This takes a few seconds…') : t('photoEditor.loading', 'Loading photo…')}</span>
          </div>
        )}
        {loadState === 'error' && (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 text-sm">
            <p className="text-danger-text">{t('photoEditor.loadError', 'The photo could not be loaded for editing.')}</p>
            <Button size="sm" variant="secondary" onClick={session.retry}>{t('photoEditor.retryLoad', 'Try again')}</Button>
          </div>
        )}
        {layout && (
          <div className="absolute bottom-0 left-0 flex items-center gap-1 rounded-lg bg-shell/85 px-1 py-0.5 text-xs text-body" onPointerDown={(event) => event.stopPropagation()} onDoubleClick={(event) => event.stopPropagation()}>
            <Button size="icon-sm" variant="ghost" aria-label={t('photoEditor.zoom.out', 'Zoom out')} title={t('photoEditor.zoom.out', 'Zoom out')} disabled={fitted} onClick={() => zoomTo(stepZoom(steps, layout.scale, -1))}><Minus className="h-3.5 w-3.5" /></Button>
            <button type="button" data-testid="zoom-level" className="min-w-[4.5rem] rounded px-1 py-1 text-center tabular-nums hover:bg-hover" title={t('photoEditor.zoom.toggle', 'Fit / 100%')} onClick={() => zoomToggle()}>{zoomLabel}</button>
            <Button size="icon-sm" variant="ghost" aria-label={t('photoEditor.zoom.in', 'Zoom in')} title={t('photoEditor.zoom.in', 'Zoom in')} disabled={steps.length < 2 || layout.scale >= steps[steps.length - 1] * 0.999} onClick={() => zoomTo(stepZoom(steps, layout.scale, 1))}><Plus className="h-3.5 w-3.5" /></Button>
            {previewOnly && (
              <span className="px-1 text-muted">
                {renderer?.linear ? t('photoEditor.zoom.rawPreviewOnly', 'RAW preview at 2048 px, not full resolution') : t('photoEditor.zoom.previewOnly', 'Preview, not full resolution')}
              </span>
            )}
          </div>
        )}
      </div>
      {(session.undeveloped || session.rawFallback) && (
        <div className="absolute inset-x-4 top-4 z-10 mx-auto max-w-xl space-y-2">
          {session.rawFallback && (
            <Notice tone="warning" size="sm">{t('photoEditor.raw.noWebgl2', 'This browser cannot preview the RAW develop: the preview shows the camera’s own JPEG. The saved photo is developed from the RAW.')}</Notice>
          )}
          {session.undeveloped && (
            <Notice tone="info" size="sm">
              <span className="flex flex-wrap items-center gap-2">
                {t('photoEditor.raw.undeveloped', 'Guests see the camera’s own preview of this RAW until it is developed; the editor shows the develop.')}
                <Button size="sm" variant="secondary" isLoading={session.saving} onClick={() => void session.develop()}>{t('photoEditor.raw.developThis', 'Develop this photo')}</Button>
              </span>
            </Notice>
          )}
        </div>
      )}
      {chromeHidden && (
        <div className="absolute right-4 top-4 z-10">
          <Button size="sm" variant="secondary" leftIcon={<PanelRightOpen className="h-4 w-4" />} onClick={onShowChrome}>{t('photoEditor.actions.showPanels', 'Show panels')}</Button>
        </div>
      )}
      {children}
    </div>
  );
});
