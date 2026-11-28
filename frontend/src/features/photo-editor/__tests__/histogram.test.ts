import { describe, expect, it } from 'vitest';
import { computeHistogram, histogramPath } from '../histogram';

describe('computeHistogram', () => {
  it('counts each channel and the luminance, and what is at the ends', () => {
    // Black, white, mid grey, pure red.
    const h = computeHistogram(Uint8Array.from([0, 0, 0, 255, 255, 255, 255, 255, 128, 128, 128, 255, 255, 0, 0, 255]));
    expect([h.red[0], h.red[128], h.red[255]]).toEqual([1, 1, 2]);
    expect([h.green[0], h.green[128], h.green[255]]).toEqual([2, 1, 1]);
    expect(h.luma[128]).toBe(1);
    expect(h.luma[Math.round(0.2126 * 255)]).toBe(1);
    // 4 of 12 channel values at white, 5 at black.
    expect(h.clippedHigh).toBeCloseTo(4 / 12);
    expect(h.clippedLow).toBeCloseTo(5 / 12);
  });

  it('scales to the tallest bar between the ends, so a clipped end does not flatten the graph', () => {
    const pixels: number[] = [];
    for (let i = 0; i < 100; i++) pixels.push(255, 255, 255, 255);
    for (let i = 0; i < 10; i++) pixels.push(90, 90, 90, 255);
    const h = computeHistogram(Uint8Array.from(pixels));
    expect(h.peak).toBe(10);
    const path = histogramPath(h.luma, h.peak, 256, 100);
    expect(path.startsWith('M0 100')).toBe(true);
    expect(path.endsWith('L256 100Z')).toBe(true);
    // The bar at 90 reaches the top; the clipped one is cut off there, not above it.
    expect(path).toContain(`L${((90 / 255) * 256).toFixed(1)} 0.0`);
    expect(path).not.toMatch(/ -\d/);
  });

  it('is empty for nothing', () => {
    expect(computeHistogram(new Uint8Array(0))).toMatchObject({ peak: 1, clippedHigh: 0, clippedLow: 0 });
  });
});
