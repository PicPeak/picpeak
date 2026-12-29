'use strict';

/**
 * Pure-JS ThumbHash RGBA encoder (Evan Wallace's reference algorithm, optimized
 * with typed arrays and precomputed cosine tables for byte-for-byte identical
 * output with zero external dependencies).
 *
 * Kept dependency-free so both `thumbHash.js` and the isolated `sharpWorker.js`
 * child process can call it directly without pulling in `isolatedSharp`.
 *
 * Based on https://github.com/evanw/thumbhash:
 *
 *   Copyright (c) 2023 Evan Wallace
 *
 *   Permission is hereby granted, free of charge, to any person obtaining a
 *   copy of this software and associated documentation files (the
 *   "Software"), to deal in the Software without restriction, including
 *   without limitation the rights to use, copy, modify, merge, publish,
 *   distribute, sublicense, and/or sell copies of the Software, and to permit
 *   persons to whom the Software is furnished to do so, subject to the
 *   following conditions:
 *
 *   The above copyright notice and this permission notice shall be included
 *   in all copies or substantial portions of the Software.
 *
 *   THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS
 *   OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF
 *   MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN
 *   NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM,
 *   DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR
 *   OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE
 *   USE OR OTHER DEALINGS IN THE SOFTWARE.
 */

const MAX_SIDE = 100;

/**
 * @param {number} w Width, 1..100.
 * @param {number} h Height, 1..100.
 * @param {Uint8Array|Buffer} rgba w*h*4 bytes, row by row, not premultiplied.
 * @returns {Uint8Array} The ThumbHash.
 */
function rgbaToThumbHash(w, h, rgba) {
  if (!Number.isInteger(w) || !Number.isInteger(h) || w <= 0 || h <= 0 || w > MAX_SIDE || h > MAX_SIDE) {
    throw new Error(`${w}x${h} doesn't fit in ${MAX_SIDE}x${MAX_SIDE}`);
  }
  const pixelCount = w * h;
  if (!rgba || rgba.length < pixelCount * 4) {
    throw new Error(`RGBA buffer too small for ${w}x${h}`);
  }
  const { PI, round, max, cos, abs } = Math;

  // Average colour, weighted by alpha.
  let avgR = 0;
  let avgG = 0;
  let avgB = 0;
  let avgA = 0;
  for (let i = 0, j = 0; i < pixelCount; i += 1, j += 4) {
    const alpha = rgba[j + 3] / 255;
    avgR += (alpha / 255) * rgba[j];
    avgG += (alpha / 255) * rgba[j + 1];
    avgB += (alpha / 255) * rgba[j + 2];
    avgA += alpha;
  }
  if (avgA) {
    avgR /= avgA;
    avgG /= avgA;
    avgB /= avgA;
  }

  const hasAlpha = avgA < pixelCount;
  const lLimit = hasAlpha ? 5 : 7;
  const lx = max(1, round((lLimit * w) / max(w, h)));
  const ly = max(1, round((lLimit * h) / max(w, h)));
  const l = new Float64Array(pixelCount);
  const p = new Float64Array(pixelCount);
  const q = new Float64Array(pixelCount);
  const a = hasAlpha ? new Float64Array(pixelCount) : null;

  // RGBA to LPQA, composited over the average colour.
  for (let i = 0, j = 0; i < pixelCount; i += 1, j += 4) {
    const alpha = rgba[j + 3] / 255;
    const invAlpha = 1 - alpha;
    const scale = alpha / 255;
    const r = avgR * invAlpha + scale * rgba[j];
    const g = avgG * invAlpha + scale * rgba[j + 1];
    const b = avgB * invAlpha + scale * rgba[j + 2];
    l[i] = (r + g + b) / 3;
    p[i] = (r + g) / 2 - b;
    q[i] = r - g;
    if (a) a[i] = alpha;
  }

  // Precompute 1D cosine tables once across all channels (exact Float64 values).
  const maxNx = max(5, max(3, lx));
  const maxNy = max(5, max(3, ly));
  const cosX = new Array(maxNx);
  for (let cx = 0; cx < maxNx; cx += 1) {
    const row = new Float64Array(w);
    const k = (PI / w) * cx;
    for (let x = 0; x < w; x += 1) row[x] = cos(k * (x + 0.5));
    cosX[cx] = row;
  }
  const cosY = new Array(maxNy);
  for (let cy = 0; cy < maxNy; cy += 1) {
    const col = new Float64Array(h);
    const k = (PI / h) * cy;
    for (let y = 0; y < h; y += 1) col[y] = cos(k * (y + 0.5));
    cosY[cy] = col;
  }

  // DCT into one constant (DC) term and normalised varying (AC) terms.
  const encodeChannel = (channel, nx, ny) => {
    let dc = 0;
    let scale = 0;
    const ac = [];
    for (let cy = 0; cy < ny; cy += 1) {
      const fyArr = cosY[cy];
      for (let cx = 0; cx * ny < nx * (ny - cy); cx += 1) {
        const fxArr = cosX[cx];
        let f = 0;
        for (let y = 0; y < h; y += 1) {
          const fy = fyArr[y];
          const rowOff = y * w;
          for (let x = 0; x < w; x += 1) {
            f += channel[rowOff + x] * fxArr[x] * fy;
          }
        }
        f /= pixelCount;
        if (cx || cy) {
          ac.push(f);
          scale = max(scale, abs(f));
        } else {
          dc = f;
        }
      }
    }
    if (scale) {
      for (let i = 0; i < ac.length; i += 1) ac[i] = 0.5 + (0.5 / scale) * ac[i];
    }
    return [dc, ac, scale];
  };

  const [lDc, lAc, lScale] = encodeChannel(l, max(3, lx), max(3, ly));
  const [pDc, pAc, pScale] = encodeChannel(p, 3, 3);
  const [qDc, qAc, qScale] = encodeChannel(q, 3, 3);
  const [aDc, aAc, aScale] = hasAlpha ? encodeChannel(a, 5, 5) : [];

  // The constants.
  const isLandscape = w > h;
  const header24 = round(63 * lDc)
    | (round(31.5 + 31.5 * pDc) << 6)
    | (round(31.5 + 31.5 * qDc) << 12)
    | (round(31 * lScale) << 18)
    | (hasAlpha << 23);
  const header16 = (isLandscape ? ly : lx)
    | (round(63 * pScale) << 3)
    | (round(63 * qScale) << 9)
    | (isLandscape << 15);
  const hash = [header24 & 255, (header24 >> 8) & 255, header24 >> 16, header16 & 255, header16 >> 8];
  const acStart = hasAlpha ? 6 : 5;
  let acIndex = 0;
  if (hasAlpha) hash.push(round(15 * aDc) | (round(15 * aScale) << 4));

  // The varying terms, four bits each.
  for (const ac of hasAlpha ? [lAc, pAc, qAc, aAc] : [lAc, pAc, qAc]) {
    for (const f of ac) {
      hash[acStart + (acIndex >> 1)] |= round(15 * f) << ((acIndex & 1) << 2);
      acIndex += 1;
    }
  }
  return new Uint8Array(hash);
}

module.exports = { rgbaToThumbHash, MAX_SIDE };
