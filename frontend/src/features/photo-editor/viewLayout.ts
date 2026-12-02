/**
 * Where the preview lies in the editor's stage (issue 2619): one or two
 * panes (before and after), each showing the picture at the same zoom and
 * place. Pure, in CSS pixels of the stage; the renderer draws from it and
 * the overlays (labels, crop frame, markings) are placed by it.
 */
import type { Size } from './editMath';

/** after / before: one picture. side: two pictures. split: one picture, before on one side of a divider. */
export type CompareMode = 'after' | 'before' | 'side-lr' | 'split-lr' | 'side-tb' | 'split-tb';
export const COMPARE_MODES: CompareMode[] = ['after', 'before', 'side-lr', 'split-lr', 'side-tb', 'split-tb'];

export interface Rect { x: number; y: number; width: number; height: number }

/**
 * The zoom: `scale` is stage pixels per pixel of the ORIGINAL photo (so it
 * survives a change of the preview's resolution), null for "fit". `x`, `y`:
 * the point of the picture at the middle of a pane, as fractions of it.
 */
export interface Zoom { scale: number | null; x: number; y: number }
export const FIT: Zoom = { scale: null, x: 0.5, y: 0.5 };

export interface Pane {
  before: boolean;
  /** The pane's own area of the stage. */
  box: Rect;
  /** The whole picture at the zoom (it may reach beyond the box). */
  image: Rect;
  /** What is drawn of it: inside the box, and for a split its own side of the divider. */
  clip: Rect;
}

export interface StageLayout {
  panes: Pane[];
  /** Stage pixels per pixel of the picture as drawn (the output), and that of "fit". */
  scale: number;
  fitScale: number;
  /** The split's divider: its place in the stage and the area it moves in. */
  divider: { vertical: boolean; at: number; from: number; to: number } | null;
}

// The space between two panes side by side.
export const PANE_GAP = 8;

const intersect = (a: Rect, b: Rect): Rect => {
  const x = Math.max(a.x, b.x);
  const y = Math.max(a.y, b.y);
  return { x, y, width: Math.max(0, Math.min(a.x + a.width, b.x + b.width) - x), height: Math.max(0, Math.min(a.y + a.height, b.y + b.height) - y) };
};

/** One side: centred while the picture is smaller than the box, else placed by the zoom's point and kept covering the box. */
function place(boxStart: number, boxSize: number, size: number, centre: number): number {
  if (size <= boxSize) return boxStart + (boxSize - size) / 2;
  return Math.min(boxStart, Math.max(boxStart + boxSize - size, boxStart + boxSize / 2 - centre * size));
}

interface LayoutOptions {
  /** Pixels of the original per pixel of the output picture. */
  sourceScale: number;
  /** Where the divider of a split is, 0..1 across what is seen of the picture. */
  split: number;
}

/**
 * The stage's layout for an output picture of `out` pixels. "Fit" is the
 * largest scale at which the whole picture is seen, never beyond the
 * original's own pixels.
 */
export function layoutStage(stage: Size, out: Size, compare: CompareMode, zoom: Zoom, { sourceScale, split }: LayoutOptions): StageLayout {
  const side = compare === 'side-lr' || compare === 'side-tb';
  const vertical = compare === 'side-lr' || compare === 'split-lr';
  const boxes: Rect[] = !side
    ? [{ x: 0, y: 0, width: stage.width, height: stage.height }]
    : vertical
      ? [0, 1].map((i) => ({ x: i * (stage.width + PANE_GAP) / 2, y: 0, width: Math.max(0, (stage.width - PANE_GAP) / 2), height: stage.height }))
      : [0, 1].map((i) => ({ x: 0, y: i * (stage.height + PANE_GAP) / 2, width: stage.width, height: Math.max(0, (stage.height - PANE_GAP) / 2) }));
  const box = boxes[0];
  const usable = out.width > 0 && out.height > 0;
  const fitScale = usable ? Math.max(0, Math.min(box.width / out.width, box.height / out.height, Math.max(1, sourceScale))) : 0;
  // Never smaller than fit: a zoom kept from a smaller stage (a resized window, the editor's on a larger display) is fit here.
  const scale = zoom.scale === null ? fitScale : Math.max(fitScale, zoom.scale * sourceScale);
  const width = out.width * scale;
  const height = out.height * scale;
  const imageIn = (b: Rect): Rect => ({ x: place(b.x, b.width, width, zoom.x), y: place(b.y, b.height, height, zoom.y), width, height });

  if (side) {
    return {
      panes: boxes.map((b, i) => ({ before: i === 0, box: b, image: imageIn(b), clip: intersect(imageIn(b), b) })),
      scale, fitScale, divider: null,
    };
  }
  const image = imageIn(box);
  const seen = intersect(image, box);
  if (compare === 'split-lr' || compare === 'split-tb') {
    const from = vertical ? seen.x : seen.y;
    const to = from + (vertical ? seen.width : seen.height);
    const at = from + Math.min(1, Math.max(0, split)) * (to - from);
    const first: Rect = vertical ? { ...seen, width: at - seen.x } : { ...seen, height: at - seen.y };
    const second: Rect = vertical ? { ...seen, x: at, width: seen.x + seen.width - at } : { ...seen, y: at, height: seen.y + seen.height - at };
    return {
      panes: [{ before: true, box, image, clip: first }, { before: false, box, image, clip: second }],
      scale, fitScale, divider: { vertical, at, from, to },
    };
  }
  return { panes: [{ before: compare === 'before', box, image, clip: seen }], scale, fitScale, divider: null };
}

/**
 * The zoom after scaling by `factor` about a point of the stage (the pointer):
 * what is under that point stays under it. `layout` is the one on screen.
 */
export function zoomAbout(layout: StageLayout, point: { x: number; y: number }, nextScale: number, sourceScale: number): Zoom {
  const pane = layout.panes.find((p) => point.x >= p.box.x && point.x <= p.box.x + p.box.width && point.y >= p.box.y && point.y <= p.box.y + p.box.height) ?? layout.panes[0];
  const { image, box } = pane;
  // The picture's point under the pointer, then the point that has to be in
  // the middle of the box for it to stay there at the new scale.
  const fx = image.width ? (point.x - image.x) / image.width : 0.5;
  const fy = image.height ? (point.y - image.y) / image.height : 0.5;
  const grown = nextScale / (layout.scale || nextScale);
  const centre = (f: number, at: number, start: number, size: number, length: number) => (
    length ? f - (at - (start + size / 2)) / (length * grown) : 0.5
  );
  return {
    scale: nextScale / sourceScale,
    x: Math.min(1, Math.max(0, centre(fx, point.x, box.x, box.width, image.width))),
    y: Math.min(1, Math.max(0, centre(fy, point.y, box.y, box.height, image.height))),
  };
}

/** The zoom moved by a drag of `dx`, `dy` stage pixels (the picture follows the pointer). */
export function panBy(layout: StageLayout, zoom: Zoom, dx: number, dy: number): Zoom {
  const { image, box } = layout.panes[0];
  if (zoom.scale === null) return zoom;
  // The point in the middle now, from where the picture actually lies (it is
  // kept covering the box, so the stored point may be outside what shows).
  const cx = image.width > box.width ? (box.x + box.width / 2 - image.x) / image.width : zoom.x;
  const cy = image.height > box.height ? (box.y + box.height / 2 - image.y) / image.height : zoom.y;
  return {
    scale: zoom.scale,
    x: image.width > box.width ? Math.min(1, Math.max(0, cx - dx / image.width)) : cx,
    y: image.height > box.height ? Math.min(1, Math.max(0, cy - dy / image.height)) : cy,
  };
}

/**
 * The scales the zoom steps through, in stage pixels per pixel of the
 * picture: fit, then steps up to `full` (one picture pixel per device
 * pixel), then 2, 4 and 8 times that.
 */
export function zoomSteps(fitScale: number, full: number): number[] {
  const steps = [fitScale];
  for (const share of [0.125, 0.25, 1 / 3, 0.5, 2 / 3, 1]) {
    if (share * full > fitScale * 1.05) steps.push(share * full);
  }
  // Past 100 %: the preview's pixels magnified, for spot healing (round 5b).
  for (const times of MAGNIFICATIONS) {
    if (times * full > steps[steps.length - 1] * 1.01) steps.push(times * full);
  }
  return steps;
}

/** The magnifications past one picture pixel per device pixel. */
export const MAGNIFICATIONS = [2, 4, 8];
// From this many device pixels a picture pixel the base is drawn crisp (nearest), not smoothed.
const CRISP_FROM = 1.5;

/** Whether a picture shown at `scale` stage pixels a pixel, on a screen of `density`, is magnified enough to be drawn crisp. */
export const isMagnified = (scale: number, density: number) => scale * density >= CRISP_FROM;

/** The next step up (`direction` 1) or down (-1) from `scale`. */
export function stepZoom(steps: number[], scale: number, direction: 1 | -1): number {
  if (direction === 1) return steps.find((s) => s > scale * 1.01) ?? steps[steps.length - 1];
  return [...steps].reverse().find((s) => s < scale * 0.99) ?? steps[0];
}
