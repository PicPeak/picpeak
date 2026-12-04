/**
 * The histogram of the edited picture (issue 2619): how many of its pixels
 * have each 8-bit level, a channel and for the luminance.
 */
import { LUMA } from './editMath';

export interface Histogram {
  red: Uint32Array;
  green: Uint32Array;
  blue: Uint32Array;
  luma: Uint32Array;
  /** The tallest bar that is not at an end: what the graph is scaled to, so a clipped end does not flatten the rest. */
  peak: number;
  /** The share of channel values at white and at black. */
  clippedHigh: number;
  clippedLow: number;
}

/** Counts the levels of RGBA pixels. */
export function computeHistogram(rgba: Uint8Array | Uint8ClampedArray): Histogram {
  const red = new Uint32Array(256);
  const green = new Uint32Array(256);
  const blue = new Uint32Array(256);
  const luma = new Uint32Array(256);
  const pixels = Math.floor(rgba.length / 4);
  for (let i = 0; i < pixels; i++) {
    const r = rgba[i * 4];
    const g = rgba[i * 4 + 1];
    const b = rgba[i * 4 + 2];
    red[r]++;
    green[g]++;
    blue[b]++;
    luma[Math.round(LUMA[0] * r + LUMA[1] * g + LUMA[2] * b)]++;
  }
  let peak = 1;
  for (let level = 1; level < 255; level++) peak = Math.max(peak, red[level], green[level], blue[level], luma[level]);
  const share = (level: number) => (pixels ? (red[level] + green[level] + blue[level]) / (3 * pixels) : 0);
  return { red, green, blue, luma, peak, clippedHigh: share(255), clippedLow: share(0) };
}

/** A channel as the outline of a filled area in a `width` x `height` box (an SVG path), bars cut off at `peak`. */
export function histogramPath(bins: Uint32Array, peak: number, width: number, height: number): string {
  let path = `M0 ${height}`;
  for (let level = 0; level < 256; level++) {
    const x = (level / 255) * width;
    const y = height - Math.min(1, bins[level] / peak) * height;
    path += `L${x.toFixed(1)} ${y.toFixed(1)}`;
  }
  return `${path}L${width} ${height}Z`;
}
