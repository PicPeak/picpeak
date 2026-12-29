import { describe, expect, it } from 'vitest';
import { cropGeometry, reflowSlots, reorderSpreads, replaceSlotPhoto, swapSlots } from '../editing';
import { moveLayoutFrame, rectToPercentStyle, resizeLayoutFrame } from '../layoutGeometry';

describe('album-drafts editing helpers (#2251)', () => {
  it('reflow keeps each existing photo crop when layout recommendation changes order', () => {
    const before = [
      { photo_id: 'a', focus_x: 0.2, focus_y: 0.7 },
      { photo_id: 'b', focus_x: 0.8, focus_y: 0.1 },
    ];
    const result = reflowSlots(before, ['b', 'c', 'a']);
    expect(result).toEqual([before[1], { photo_id: 'c', focus_x: 0.5, focus_y: 0.5 }, before[0]]);
    result[0].focus_x = 0.1;
    expect(before[1].focus_x).toBe(0.8);
  });

  it('reflow preserves separate crops when a photo appears twice', () => {
    const slots = [{ photo_id: 'a', focus_x: 0.1 }, { photo_id: 'a', focus_x: 0.9 }];
    expect(reflowSlots(slots, ['a', 'a'])).toEqual(slots);
  });

  it('swap moves whole photo slots with their focal points immutably', () => {
    const slots = [{ photo_id: 'a', focus_x: 0.1 }, { photo_id: 'b', focus_x: 0.9 }];
    expect(swapSlots(slots, 0, 1)).toEqual([slots[1], slots[0]]);
    expect(slots[0].photo_id).toBe('a');
    expect(() => swapSlots(slots, 0, 0)).toThrow(RangeError);
  });

  it('reorderSpreads and replaceSlotPhoto remain immutable', () => {
    const spreads = ['s1', 's2', 's3'];
    expect(reorderSpreads(spreads, 2, 0)).toEqual(['s3', 's1', 's2']);
    expect(spreads).toEqual(['s1', 's2', 's3']);

    const slots = [{ photoId: 1, focusX: 0.2, focusY: 0.3 }];
    const replaced = replaceSlotPhoto(slots, 0, 99);
    expect(replaced[0]).toMatchObject({ photoId: 99, focusX: 0.5, focusY: 0.5 });
    expect(slots[0].photoId).toBe(1);
  });

  it('crop inspection uses original pixels and selected focal point', () => {
    expect(cropGeometry(6000, 4000, 1, 0.25, 0.5)).toEqual({
      cropWidth: 4000,
      cropHeight: 4000,
      left: 500,
      top: 0,
    });
    expect(cropGeometry(4000, 6000, 2, 0.5, 1)).toEqual({
      cropWidth: 4000,
      cropHeight: 2000,
      left: 0,
      top: 4000,
    });
  });

  it('layoutGeometry converts rects and clamps move/resize to gutters', () => {
    expect(rectToPercentStyle([0.02, 0.1, 0.45, 0.8])).toEqual({
      left: '2.000%',
      top: '10.000%',
      width: '45.000%',
      height: '80.000%',
    });
    const moved = moveLayoutFrame([0.02, 0.05, 0.4, 0.4], [[0.5, 0.05, 0.4, 0.4]], 500, 0, 1000, 500);
    expect(moved.rect[0] + moved.rect[2]).toBeLessThanOrEqual(0.4801);
    const resized = resizeLayoutFrame([0.02, 0.05, 0.4, 0.4], [[0.5, 0.05, 0.4, 0.4]], 500, 0, 1000, 500);
    expect(resized.rect[0] + resized.rect[2]).toBeLessThanOrEqual(0.4801);
  });
});
