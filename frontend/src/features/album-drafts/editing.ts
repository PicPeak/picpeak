/**
 * Pure immutable spread-slot editing & crop-geometry helpers (#2251).
 *
 * Direct TypeScript port of `/home/conor/PicPeak/album-designer/static/editing.js`.
 */

export interface EditableSlot {
  photo_id?: string | number;
  photoId?: number;
  focus_x?: number;
  focus_y?: number;
  focusX?: number;
  focusY?: number;
  sourceVersion?: string | null;
  warnings?: string[];
}

export interface CropGeometryResult {
  cropWidth: number;
  cropHeight: number;
  left: number;
  top: number;
}

function slotKey(slot: EditableSlot): string {
  return String(slot.photo_id ?? slot.photoId ?? '');
}

/**
 * Reflow previous slots into a new ordered list of photo IDs while preserving
 * each existing photo's focal point (without mutating input slots).
 */
export function reflowSlots(previous: EditableSlot[], orderedIds: Array<string | number>): EditableSlot[] {
  const available = new Map<string, EditableSlot[]>();
  for (const slot of previous) {
    const key = slotKey(slot);
    if (!available.has(key)) available.set(key, []);
    available.get(key)!.push(slot);
  }
  return orderedIds.map((photoId) => {
    const key = String(photoId);
    const existing = available.get(key)?.shift();
    if (existing) return { ...existing };
    return typeof photoId === 'number'
      ? { photoId, focusX: 0.5, focusY: 0.5 }
      : { photo_id: photoId, focus_x: 0.5, focus_y: 0.5 };
  });
}

/**
 * Swap two photo frames in place (immutably), keeping each photo's focal point.
 */
export function swapSlots<T extends EditableSlot>(slots: T[], first: number, second: number): T[] {
  if (first === second || first < 0 || second < 0 || first >= slots.length || second >= slots.length) {
    throw new RangeError('Choose two different photo frames');
  }
  const result = slots.map((slot) => ({ ...slot }));
  [result[first], result[second]] = [result[second], result[first]];
  return result;
}

/**
 * Reorder spreads immutably by moving `fromIndex` to `toIndex`.
 */
export function reorderSpreads<T>(spreads: T[], fromIndex: number, toIndex: number): T[] {
  if (
    fromIndex < 0 || fromIndex >= spreads.length
    || toIndex < 0 || toIndex >= spreads.length
    || fromIndex === toIndex
  ) {
    return spreads.slice();
  }
  const next = spreads.slice();
  const [moved] = next.splice(fromIndex, 1);
  next.splice(toIndex, 0, moved);
  return next;
}

/**
 * Replace the photo in one slot while resetting its focal point cleanly.
 */
export function replaceSlotPhoto<T extends EditableSlot>(slots: T[], index: number, photoId: number): T[] {
  if (index < 0 || index >= slots.length) {
    throw new RangeError('Invalid slot index');
  }
  return slots.map((slot, i) => (
    i === index
      ? { ...slot, photoId, focusX: 0.5, focusY: 0.5, sourceVersion: null, warnings: [] }
      : { ...slot }
  ));
}

/**
 * Compute exact cover-crop geometry for an image of `width x height` inside
 * a frame of aspect `ratio` at focal point `(focusX, focusY)` in `[0, 1]`.
 */
export function cropGeometry(
  width: number,
  height: number,
  ratio: number,
  focusX = 0.5,
  focusY = 0.5,
): CropGeometryResult {
  if (![width, height, ratio].every((value) => Number.isFinite(value) && value > 0)) {
    throw new RangeError('Photo and frame dimensions must be positive');
  }
  const cropWidth = Math.min(width, height * ratio);
  const cropHeight = cropWidth / ratio;
  const left = (width - cropWidth) * Math.max(0, Math.min(1, focusX));
  const top = (height - cropHeight) * Math.max(0, Math.min(1, focusY));
  return { cropWidth, cropHeight, left, top };
}
