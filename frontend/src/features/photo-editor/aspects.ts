/**
 * The crop's aspect ratios (issue 2619): the chips, and which one is lit.
 */
import { type EditParams, type Size, frameSize } from './editMath';

/** `ratio`: width / height, null for a free crop, 'original' for the photo's own shape. */
export const ASPECTS: Array<{ id: string; ratio: number | null | 'original' }> = [
  { id: 'free', ratio: null }, { id: 'original', ratio: 'original' }, { id: '1:1', ratio: 1 },
  { id: '4:5', ratio: 4 / 5 }, { id: '5:4', ratio: 5 / 4 }, { id: '4:3', ratio: 4 / 3 }, { id: '3:4', ratio: 3 / 4 },
  { id: '3:2', ratio: 3 / 2 }, { id: '2:3', ratio: 2 / 3 }, { id: '16:9', ratio: 16 / 9 }, { id: '9:16', ratio: 9 / 16 },
];

// A crop counts as having a shape when its ratio is within this share of it
// (crops are stored to four decimals of the frame).
const SHAPE_TOLERANCE = 0.01;

/** The chip's ratio in pixels (width / height) for a photo with base size `base`, null for free. */
export function aspectRatio(id: string, params: EditParams, base: Size): number | null {
  const entry = ASPECTS.find((a) => a.id === id);
  if (!entry || entry.ratio === null) return null;
  if (entry.ratio !== 'original') return entry.ratio;
  const frame = frameSize(params, base.width, base.height);
  return frame.width / frame.height;
}

/**
 * The chip to show as chosen: `lock` (the one last picked) while the crop
 * still has its shape, else 'free'. So a cleared, reset or turned crop, or
 * another photo, never leaves a stale chip lit.
 */
export function activeAspect(lock: string, params: EditParams, base: Size): string {
  const wanted = aspectRatio(lock, params, base);
  if (wanted === null) return 'free';
  const frame = frameSize(params, base.width, base.height);
  const crop = params.crop || { w: 1, h: 1 };
  const ratio = (crop.w * frame.width) / (crop.h * frame.height);
  return Math.abs(ratio - wanted) <= SHAPE_TOLERANCE * wanted ? lock : 'free';
}

/** The chip for the same shape turned a quarter (4:5 and 5:4); itself where turning changes nothing. */
export function swappedAspect(id: string): string {
  const [w, h] = id.split(':');
  const turned = `${h}:${w}`;
  return h !== undefined && ASPECTS.some((a) => a.id === turned) ? turned : id;
}
