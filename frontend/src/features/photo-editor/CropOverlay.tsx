import React, { useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { MIN_CROP, type CropRect } from './editMath';

interface CropOverlayProps {
  /** The crop as rendered (the one asked for, shrunk onto a straightened photo), fractions of the frame; drags start from it. */
  effective: CropRect;
  /** width / height of the crop in frame fractions that keeps the chosen aspect, or null for free. */
  aspect: number | null;
  /** A finer grid, while the photo is being straightened. */
  fineGrid: boolean;
  /** Whether a crop lies on the straightened photo as it is (one that does not is shrunk about its centre). */
  fits: (crop: CropRect) => boolean;
  onChange: (crop: CropRect) => void;
  /** A drag ended: one step of the undo history. */
  onCommit: () => void;
}

type Handle = 'move' | 'n' | 's' | 'e' | 'w' | 'ne' | 'nw' | 'se' | 'sw';
const clamp = (v: number, min: number, max: number) => Math.min(max, Math.max(min, v));

/** Drag the crop's edges, corners or middle; with an aspect the corners keep it. */
export function dragCrop(start: CropRect, handle: Handle, dx: number, dy: number, aspect: number | null): CropRect {
  if (handle === 'move') {
    return { ...start, x: clamp(start.x + dx, 0, 1 - start.w), y: clamp(start.y + dy, 0, 1 - start.h) };
  }
  let { x, y, w, h } = start;
  const right = x + w;
  const bottom = y + h;
  if (handle.includes('w')) { x = clamp(x + dx, 0, right - MIN_CROP); w = right - x; }
  if (handle.includes('e')) { w = clamp(w + dx, MIN_CROP, 1 - x); }
  if (handle.includes('n')) { y = clamp(y + dy, 0, bottom - MIN_CROP); h = bottom - y; }
  if (handle.includes('s')) { h = clamp(h + dy, MIN_CROP, 1 - y); }
  if (aspect) {
    // Width leads on a side handle that moves it, height otherwise; the
    // other follows. The box is cut back to the room the frame leaves on
    // the side it grows to, measured from the edges that stay, and only then
    // placed against them: placed first, it could start outside the frame.
    if (handle === 'n' || handle === 's') w = h * aspect; else h = w / aspect;
    const roomW = handle.includes('w') ? right : 1 - x;
    const roomH = handle.includes('n') ? bottom : 1 - y;
    if (w > roomW) { w = roomW; h = w / aspect; }
    if (h > roomH) { h = roomH; w = h * aspect; }
    if (handle.includes('w')) x = right - w;
    if (handle.includes('n')) y = bottom - h;
  }
  return { x, y, w, h };
}

// How finely a drag is cut back to the edge of a straightened photo.
const LIMIT_STEPS = 16;

/**
 * dragCrop held to crops that fit the straightened photo: the drag goes as
 * far towards the pointer as a fitting crop allows. Asked for more, the crop
 * would be shrunk about its centre and its handles leave the pointer.
 */
export function limitedDrag(start: CropRect, handle: Handle, dx: number, dy: number, aspect: number | null, fits: (crop: CropRect) => boolean): CropRect {
  const whole = dragCrop(start, handle, dx, dy, aspect);
  if (fits(whole)) return whole;
  let low = 0;
  let high = 1;
  for (let i = 0; i < LIMIT_STEPS; i++) {
    const middle = (low + high) / 2;
    if (fits(dragCrop(start, handle, dx * middle, dy * middle, aspect))) low = middle; else high = middle;
  }
  return dragCrop(start, handle, dx * low, dy * low, aspect);
}

// What an arrow key moves the frame or a handle by, as a share of the frame; with Shift.
const KEY_STEP = 0.01;
const KEY_STEP_COARSE = 0.05;
const ARROWS: Record<string, [number, number]> = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };

const CORNERS: Handle[] = ['nw', 'ne', 'se', 'sw'];
const EDGES: Handle[] = ['n', 'e', 's', 'w'];
const pct = (v: number) => `${v * 100}%`;
// A grip is larger than what is drawn of it: 28 px to hit, 12 px to see.
const CORNER_AT: Record<string, string> = { nw: 'left-0 top-0', ne: 'left-full top-0', se: 'left-full top-full', sw: 'left-0 top-full' };
const EDGE_AT: Record<string, string> = {
  n: 'inset-x-3 top-0 h-4 -translate-y-1/2', s: 'inset-x-3 top-full h-4 -translate-y-1/2',
  w: 'inset-y-3 left-0 w-4 -translate-x-1/2', e: 'inset-y-3 left-full w-4 -translate-x-1/2',
};
const thirds = (step: number) => {
  const line = `transparent calc(${step}% - 0.5px), rgba(255,255,255,0.4) calc(${step}% - 0.5px), rgba(255,255,255,0.4) calc(${step}% + 0.5px), transparent calc(${step}% + 0.5px)`;
  return `repeating-linear-gradient(to right, transparent 0, ${line}, transparent ${step}%), repeating-linear-gradient(to bottom, transparent 0, ${line}, transparent ${step}%)`;
};

/** The crop frame drawn over the turned photo in crop mode (issue 2619). */
export const CropOverlay: React.FC<CropOverlayProps> = ({ effective, aspect, fineGrid, fits, onChange, onCommit }) => {
  const { t } = useTranslation();
  const ref = useRef<HTMLDivElement>(null);
  const start = (handle: Handle) => (event: React.PointerEvent) => {
    const box = ref.current?.getBoundingClientRect();
    if (!box) return;
    event.preventDefault();
    event.stopPropagation();
    const origin = { x: event.clientX, y: event.clientY };
    // From the frame as drawn: on a straightened photo the crop asked for
    // (or the whole frame, with none) is shrunk to what renders, and a drag
    // from the larger rectangle would have no room to move.
    const from = effective;
    const target = event.currentTarget as HTMLElement;
    target.setPointerCapture(event.pointerId);
    const move = (e: PointerEvent) => {
      onChange(limitedDrag(from, handle, (e.clientX - origin.x) / box.width, (e.clientY - origin.y) / box.height, aspect, fits));
    };
    const end = () => {
      onCommit();
      target.removeEventListener('pointermove', move);
      target.removeEventListener('pointerup', end);
      target.removeEventListener('pointercancel', end);
    };
    target.addEventListener('pointermove', move);
    target.addEventListener('pointerup', end);
    target.addEventListener('pointercancel', end);
  };
  const key = (handle: Handle) => (event: React.KeyboardEvent) => {
    const arrow = ARROWS[event.key];
    if (!arrow) return;
    event.preventDefault();
    event.stopPropagation();
    const by = event.shiftKey ? KEY_STEP_COARSE : KEY_STEP;
    onChange(limitedDrag(effective, handle, arrow[0] * by, arrow[1] * by, aspect, fits));
  };
  const grip = (handle: Handle) => ({
    'data-handle': handle,
    role: 'button',
    tabIndex: 0,
    'aria-label': t(`photoEditor.crop.handle.${handle}`),
    onPointerDown: start(handle),
    onKeyDown: key(handle),
    onKeyUp: onCommit,
    style: { cursor: `${handle}-resize` },
  });
  return (
    <div ref={ref} className="absolute inset-0 z-10 select-none touch-none" data-testid="crop-overlay">
      {/* Outside the rendered crop: dimmed, four bands around it. */}
      {[
        { left: 0, top: 0, width: '100%', height: pct(effective.y) },
        { left: 0, top: pct(effective.y + effective.h), width: '100%', height: pct(1 - effective.y - effective.h) },
        { left: 0, top: pct(effective.y), width: pct(effective.x), height: pct(effective.h) },
        { left: pct(effective.x + effective.w), top: pct(effective.y), width: pct(1 - effective.x - effective.w), height: pct(effective.h) },
      ].map((band, i) => (
        <div key={i} className="absolute pointer-events-none" style={{ ...band, background: 'rgba(0, 0, 0, 0.55)' }} />
      ))}
      <div
        role="group"
        tabIndex={0}
        aria-label={t('photoEditor.crop.frame', 'Crop frame')}
        className="absolute cursor-move border border-white/90 focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--ui-accent-strong)]"
        style={{ left: pct(effective.x), top: pct(effective.y), width: pct(effective.w), height: pct(effective.h) }}
        onPointerDown={start('move')}
        onKeyDown={key('move')}
        onKeyUp={onCommit}
      >
        {/* Thirds; a finer grid to judge the horizon by while straightening. */}
        <div data-testid="crop-grid" data-fine={fineGrid} className="absolute inset-0 pointer-events-none" style={{ backgroundImage: thirds(fineGrid ? 100 / 9 : 100 / 3) }} />
        {EDGES.map((handle) => <div key={handle} {...grip(handle)} className={`absolute ${EDGE_AT[handle]} focus-visible:bg-white/30 focus-visible:outline-none`} />)}
        {CORNERS.map((handle) => (
          <div key={handle} {...grip(handle)} className={`absolute ${CORNER_AT[handle]} flex h-7 w-7 -translate-x-1/2 -translate-y-1/2 items-center justify-center focus-visible:outline-none group`}>
            <span className="h-3 w-3 rounded-sm bg-white shadow group-focus-visible:ring-2 group-focus-visible:ring-[var(--ui-accent-strong)]" />
          </div>
        ))}
      </div>
    </div>
  );
};
