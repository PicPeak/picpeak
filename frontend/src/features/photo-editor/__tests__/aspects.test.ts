/**
 * The crop's aspect chips (issue 2619): which one is lit follows the crop.
 */
import { describe, expect, it } from 'vitest';
import { DEFAULT_PARAMS } from '../editMath';
import { applyEdit } from '../editorState';
import { ASPECTS, activeAspect, aspectRatio, swappedAspect } from '../aspects';

const base = { width: 600, height: 400 };
const withAspect = (id: string) => applyEdit(DEFAULT_PARAMS, { type: 'aspect', ratio: aspectRatio(id, DEFAULT_PARAMS, base), ...base });

describe('aspect chips', () => {
  it('offers the common shapes both ways round', () => {
    expect(ASPECTS.map((a) => a.id)).toEqual(['free', 'original', '1:1', '4:5', '5:4', '4:3', '3:4', '3:2', '2:3', '16:9', '9:16']);
    expect(aspectRatio('9:16', DEFAULT_PARAMS, base)).toBeCloseTo(9 / 16);
    expect(aspectRatio('original', { ...DEFAULT_PARAMS, rotate: 90 }, base)).toBeCloseTo(400 / 600);
    expect(aspectRatio('free', DEFAULT_PARAMS, base)).toBeNull();
  });

  it('keeps a chip lit only while the crop has its shape', () => {
    const cropped = withAspect('4:5');
    expect(activeAspect('4:5', cropped, base)).toBe('4:5');
    // Cleared, reset, turned, or another photo's crop: no longer 4:5.
    expect(activeAspect('4:5', applyEdit(cropped, { type: 'crop', crop: null }), base)).toBe('free');
    expect(activeAspect('4:5', applyEdit(cropped, { type: 'resetAll' }), base)).toBe('free');
    expect(activeAspect('4:5', applyEdit(cropped, { type: 'rotate', direction: 1 }), base)).toBe('free');
    expect(activeAspect('4:5', { ...DEFAULT_PARAMS, crop: { x: 0, y: 0, w: 0.5, h: 1 } }, base)).toBe('free');
    expect(activeAspect('free', cropped, base)).toBe('free');
  });

  it('keeps "Original" through a turn, and without a crop', () => {
    expect(activeAspect('original', DEFAULT_PARAMS, base)).toBe('original');
    expect(activeAspect('original', applyEdit(DEFAULT_PARAMS, { type: 'rotate', direction: 1 }), base)).toBe('original');
  });

  it('swaps a chip with its shape turned', () => {
    expect(swappedAspect('4:5')).toBe('5:4');
    expect(swappedAspect('16:9')).toBe('9:16');
    expect(swappedAspect('3:4')).toBe('4:3');
    for (const id of ['free', 'original', '1:1']) expect(swappedAspect(id)).toBe(id);
    const swapped = applyEdit(withAspect('4:5'), { type: 'swapAspect', ...base });
    expect(activeAspect(swappedAspect('4:5'), swapped, base)).toBe('5:4');
  });
});
