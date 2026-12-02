/**
 * The browser's side of the local work (issue 2619, round 5), around the
 * shared math in editLocal.ts: the masks' weights rastered for the GPU, the
 * part of a raster a painted stroke changed, and the pick of a spot's source.
 */
import { type Mask, type Spot, maskWeight, polylineDistance } from './editLocal';

/** The tool working on the stage: spot removal, red eye, or a mask's brush or gradient (none: null). */
export type LocalTool = 'spot' | 'redeye' | 'brush' | 'linear' | 'radial' | null;

/** A mask raster's longest side: masks are soft, and a stroke is drawn again many times a second. */
export const MASK_RASTER_MAX = 1024;

export interface RasterRect { left: number; top: number; right: number; bottom: number }

/** The raster's size for a `width` x `height` base. */
export function rasterSize(width: number, height: number) {
  const scale = Math.min(1, MASK_RASTER_MAX / Math.max(width, height));
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}

/**
 * A mask's weight into one channel (0..3) of an RGBA raster of `rw` x `rh`
 * texels over a `width` x `height` base, within `rect` (texels) or all of
 * it: the server's weight at each texel's centre, as 0..255.
 */
export function rasterMask(mask: Mask | null, width: number, height: number, rw: number, rh: number, out: Uint8Array, channel: number, rect?: RasterRect) {
  const r = rect || { left: 0, top: 0, right: rw, bottom: rh };
  const weight = mask ? maskWeight(mask, width, height) : null;
  const sx = width / rw;
  const sy = height / rh;
  for (let y = r.top; y < r.bottom; y++) {
    for (let x = r.left; x < r.right; x++) {
      out[(y * rw + x) * 4 + channel] = weight ? Math.round(weight((x + 0.5) * sx, (y + 0.5) * sy) * 255) : 0;
    }
  }
}

/** What a mask's raster depends on: its shape, not its sliders. */
export const shapeKey = (mask: Mask | null) => (mask
  ? JSON.stringify([mask.kind, mask.invert, mask.linear, mask.radial, mask.strokes])
  : '');

/**
 * The texels a brush mask's change reaches, when only its strokes changed:
 * the strokes that differ (added, removed or changed), widened by their
 * radius. Null when the whole raster must be drawn again.
 */
export function strokeChange(before: Mask | null, after: Mask | null, width: number, height: number, rw: number, rh: number): RasterRect | null {
  if (!before || !after || before.kind !== 'brush' || after.kind !== 'brush' || before.invert !== after.invert) return null;
  const a = before.strokes || [];
  const b = after.strokes || [];
  const long = Math.max(width, height);
  let left = Infinity; let top = Infinity; let right = -Infinity; let bottom = -Infinity;
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    if (a[i] && b[i] && JSON.stringify(a[i]) === JSON.stringify(b[i])) continue;
    for (const stroke of [a[i], b[i]]) {
      if (!stroke) continue;
      const reach = stroke.radius * long;
      for (let p = 0; p < stroke.points.length; p += 2) {
        left = Math.min(left, stroke.points[p] * width - reach);
        right = Math.max(right, stroke.points[p] * width + reach);
        top = Math.min(top, stroke.points[p + 1] * height - reach);
        bottom = Math.max(bottom, stroke.points[p + 1] * height + reach);
      }
    }
  }
  if (left === Infinity) return { left: 0, top: 0, right: 0, bottom: 0 };
  const sx = rw / width;
  const sy = rh / height;
  return {
    left: Math.max(0, Math.floor(left * sx) - 1),
    top: Math.max(0, Math.floor(top * sy) - 1),
    right: Math.min(rw, Math.ceil(right * sx) + 1),
    bottom: Math.min(rh, Math.ceil(bottom * sy) + 1),
  };
}

// ---------------------------------------------------------- spot source

// The picture the source is searched on: the base made this small first, so
// a 2048 and a 4096 base pick the same place.
const SEARCH_LONG_EDGE = 512;
// Where a source may lie: so many target radii away, in 16 directions
// (from the right, clockwise), nearest first.
const SEARCH_DISTANCES = [2.2, 3, 4, 5.5];
const SEARCH_DIRECTIONS = 16;
// The surroundings compared: samples on a ring of 1.3 radii round each point of the spot.
const RING = 1.3;
const RING_SAMPLES = 16;

/** The base's luminance at most SEARCH_LONG_EDGE long, by box averages: what the search compares. */
export function searchImage(rgba: ArrayLike<number>, width: number, height: number, channels = 4, maxValue = 255) {
  const scale = Math.min(1, SEARCH_LONG_EDGE / Math.max(width, height));
  const w = Math.max(1, Math.round(width * scale));
  const h = Math.max(1, Math.round(height * scale));
  const lum = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    const y0 = Math.floor((y * height) / h);
    const y1 = Math.max(y0 + 1, Math.floor(((y + 1) * height) / h));
    for (let x = 0; x < w; x++) {
      const x0 = Math.floor((x * width) / w);
      const x1 = Math.max(x0 + 1, Math.floor(((x + 1) * width) / w));
      let sum = 0;
      for (let yy = y0; yy < y1; yy++) {
        for (let xx = x0; xx < x1; xx++) {
          const s = (yy * width + xx) * channels;
          sum += 0.2126 * rgba[s] + 0.7152 * rgba[s + 1] + 0.0722 * rgba[s + 2];
        }
      }
      lum[y * w + x] = sum / ((y1 - y0) * (x1 - x0) * maxValue);
    }
  }
  return { width: w, height: h, lum };
}

/**
 * The source of a new spot (its offset, fractions of each side), picked once
 * and stored with it, as Lightroom does: of the places on rings round the
 * spot that lie wholly on the photo and do not overlap it, the one whose
 * surroundings look most like the spot's (the least sum of squared
 * differences of the luminance on a ring just outside it), the nearest on a
 * tie. Deterministic: the same picture and spot give the same source.
 */
export function pickSource(image: ReturnType<typeof searchImage>, spot: Pick<Spot, 'points' | 'radius'>): { dx: number; dy: number } {
  const { width: w, height: h, lum } = image;
  const long = Math.max(w, h);
  const radius = Math.max(1, spot.radius * long);
  const pts = spot.points.map((v, i) => v * (i % 2 ? h : w));
  const at = (x: number, y: number) => {
    const xi = Math.min(w - 1, Math.max(0, Math.floor(x)));
    const yi = Math.min(h - 1, Math.max(0, Math.floor(y)));
    return lum[yi * w + xi];
  };
  const ring: Array<[number, number]> = [];
  for (let p = 0; p < pts.length; p += 2) {
    for (let k = 0; k < RING_SAMPLES; k++) {
      const a = (2 * Math.PI * k) / RING_SAMPLES;
      const x = pts[p] + Math.cos(a) * radius * RING;
      const y = pts[p + 1] + Math.sin(a) * radius * RING;
      // Only the ring's samples outside the spot itself: a stroke's own body is the blemish.
      if (polylineDistance(pts, x, y) >= radius) ring.push([x, y]);
    }
  }
  let best: { dx: number; dy: number; score: number } | null = null;
  for (const distance of SEARCH_DISTANCES) {
    for (let k = 0; k < SEARCH_DIRECTIONS; k++) {
      const a = (2 * Math.PI * k) / SEARCH_DIRECTIONS;
      const ox = Math.cos(a) * radius * distance;
      const oy = Math.sin(a) * radius * distance;
      const inside = pts.every((v, i) => {
        const shifted = v + (i % 2 ? oy : ox);
        return shifted - radius >= 0 && shifted + radius <= (i % 2 ? h : w);
      });
      if (!inside) continue;
      // Apart from the spot: every point of the source at least two radii from the spot's line.
      let apart = true;
      for (let p = 0; p < pts.length && apart; p += 2) apart = polylineDistance(pts, pts[p] + ox, pts[p + 1] + oy) >= 2 * radius;
      if (!apart) continue;
      let score = 0;
      for (const [x, y] of ring) {
        const d = at(x, y) - at(x + ox, y + oy);
        score += d * d;
      }
      if (!best || score < best.score - 1e-12) best = { dx: ox / w, dy: oy / h, score };
    }
  }
  // Nowhere on the photo (a spot as large as it): straight down or up, as far as it takes.
  const fallback = { dx: 0, dy: pts[1] < h / 2 ? Math.min(0.5, (2.2 * radius) / h) : -Math.min(0.5, (2.2 * radius) / h) };
  const pick = best || fallback;
  const round = (v: number) => Math.round(v * 10000) / 10000 + 0;
  const dx = round(Math.max(-1, Math.min(1, pick.dx)));
  const dy = round(Math.max(-1, Math.min(1, pick.dy)));
  // Never on the spot itself: the server refuses a source with no offset.
  return dx === 0 && dy === 0 ? { dx: 0, dy: 0.0001 } : { dx, dy };
}
