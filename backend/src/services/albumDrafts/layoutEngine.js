'use strict';

/**
 * Aspect-aware spread layout engine and cross-format reflow (#2251).
 *
 * Direct port of `/home/conor/PicPeak/album-designer/layout_reflow.py`.
 * Uses a 3-stage hybrid strategy with a hard 15% max-crop ceiling:
 *   1. Score curated editorial templates (1-4 photos), disqualifying any
 *      candidate where any single photo exceeds `maxCrop`.
 *   2. If no curated template satisfies `maxCrop`, fall back to an
 *      aspect-exact 2-page dynamic packer keeping photos clear of the crease.
 *   3. Apply a final hard max-crop clamp on every fallback rectangle.
 *
 * Pure metadata-only JS — zero image/pixel/filesystem/DB dependencies.
 */

const DEFAULT_MAX_CROP = 0.15;

const FORMAT_PRESETS = {
  landscape: { shape: 'landscape', spreadRatio: 2.67, label: 'Landscape spread (2.67:1)' },
  square: { shape: 'square', spreadRatio: 2.0, label: 'Square spread (2:1)' },
  portrait: { shape: 'portrait', spreadRatio: 1.5, label: 'Portrait spread (3:2)' },
};

// Normalized [x, y, w, h] rectangles in full-spread coordinates (0..1 x 0..1).
// Every multi-photo template keeps photos clear of the center fold
// (left page x + w <= 0.496 or right page x >= 0.504; classic templates <= 0.485 / >= 0.51).
const ADAPTIVE_TEMPLATES = {
  1: {
    adapt_1_full: [[0.0, 0.0, 1.0, 1.0]],
    adapt_1_matted_wide: [[0.02, 0.12, 0.96, 0.76]],
    adapt_1_matted_panoramic: [[0.02, 0.21, 0.96, 0.58]],
    adapt_1_centered_square: [[0.16, 0.04, 0.68, 0.92]],
    adapt_1_right_page_bleed: [[0.504, 0.0, 0.496, 1.0]],
    adapt_1_right_page: [[0.515, 0.03, 0.47, 0.94]],
    adapt_1_left_page: [[0.015, 0.03, 0.47, 0.94]],
  },
  2: {
    adapt_2_bleed_pair: [
      [0.0, 0.0, 0.496, 1.0],
      [0.504, 0.0, 0.496, 1.0],
    ],
    adapt_2_pair_full: [
      [0.015, 0.025, 0.47, 0.95],
      [0.515, 0.025, 0.47, 0.95],
    ],
    adapt_2_bleed_left_wide_right: [
      [0.0, 0.0, 0.496, 1.0],
      [0.515, 0.16, 0.47, 0.68],
    ],
    adapt_2_wide_left_bleed_right: [
      [0.015, 0.16, 0.47, 0.68],
      [0.504, 0.0, 0.496, 1.0],
    ],
    adapt_2_pair_matted_wide: [
      [0.015, 0.17, 0.47, 0.66],
      [0.515, 0.17, 0.47, 0.66],
    ],
    adapt_2_pair_matted_fuller: [
      [0.015, 0.22, 0.47, 0.56],
      [0.515, 0.22, 0.47, 0.56],
    ],
    adapt_2_pair_matted_panoramic: [
      [0.015, 0.25, 0.47, 0.5],
      [0.515, 0.25, 0.47, 0.5],
    ],
    adapt_2_pair_tall: [
      [0.09, 0.03, 0.32, 0.94],
      [0.59, 0.03, 0.32, 0.94],
    ],
    adapt_2_tall_left_wide_right: [
      [0.07, 0.03, 0.34, 0.94],
      [0.515, 0.17, 0.47, 0.66],
    ],
    adapt_2_wide_left_tall_right: [
      [0.015, 0.17, 0.47, 0.66],
      [0.59, 0.03, 0.34, 0.94],
    ],
  },
  3: {
    adapt_3_bleed_hero_left: [
      [0.0, 0.0, 0.496, 1.0],
      [0.504, 0.0, 0.496, 0.494],
      [0.504, 0.506, 0.496, 0.494],
    ],
    adapt_3_bleed_hero_right: [
      [0.0, 0.0, 0.496, 0.494],
      [0.0, 0.506, 0.496, 0.494],
      [0.504, 0.0, 0.496, 1.0],
    ],
    adapt_3_bleed_wide_left_pair_right: [
      [0.0, 0.0, 0.496, 1.0],
      [0.504, 0.0, 0.244, 1.0],
      [0.756, 0.0, 0.244, 1.0],
    ],
    adapt_3_bleed_pair_left_wide_right: [
      [0.0, 0.0, 0.244, 1.0],
      [0.252, 0.0, 0.244, 1.0],
      [0.504, 0.0, 0.496, 1.0],
    ],
    adapt_3_hero_left_stack_right: [
      [0.015, 0.025, 0.47, 0.95],
      [0.515, 0.025, 0.47, 0.466],
      [0.515, 0.509, 0.47, 0.466],
    ],
    adapt_3_stack_left_hero_right: [
      [0.015, 0.025, 0.47, 0.466],
      [0.015, 0.509, 0.47, 0.466],
      [0.515, 0.025, 0.47, 0.95],
    ],
    adapt_3_wide_left_stack_right: [
      [0.015, 0.17, 0.47, 0.66],
      [0.515, 0.025, 0.47, 0.466],
      [0.515, 0.509, 0.47, 0.466],
    ],
    adapt_3_tall_left_pair_right: [
      [0.07, 0.03, 0.34, 0.94],
      [0.515, 0.04, 0.227, 0.92],
      [0.758, 0.04, 0.227, 0.92],
    ],
    adapt_3_pair_left_wide_right: [
      [0.015, 0.04, 0.227, 0.92],
      [0.258, 0.04, 0.227, 0.92],
      [0.515, 0.17, 0.47, 0.66],
    ],
    adapt_3_wide_left_pair_right: [
      [0.015, 0.17, 0.47, 0.66],
      [0.515, 0.04, 0.227, 0.92],
      [0.758, 0.04, 0.227, 0.92],
    ],
  },
  4: {
    adapt_4_bleed_grid: [
      [0.0, 0.0, 0.496, 0.494],
      [0.0, 0.506, 0.496, 0.494],
      [0.504, 0.0, 0.496, 0.494],
      [0.504, 0.506, 0.496, 0.494],
    ],
    adapt_4_bleed_four_tall: [
      [0.0, 0.0, 0.244, 1.0],
      [0.252, 0.0, 0.244, 1.0],
      [0.504, 0.0, 0.244, 1.0],
      [0.756, 0.0, 0.244, 1.0],
    ],
    adapt_4_grid: [
      [0.015, 0.025, 0.47, 0.466],
      [0.015, 0.509, 0.47, 0.466],
      [0.515, 0.025, 0.47, 0.466],
      [0.515, 0.509, 0.47, 0.466],
    ],
    adapt_4_four_tall: [
      [0.015, 0.04, 0.227, 0.92],
      [0.258, 0.04, 0.227, 0.92],
      [0.515, 0.04, 0.227, 0.92],
      [0.758, 0.04, 0.227, 0.92],
    ],
    adapt_4_tall_left_stack_right: [
      [0.015, 0.04, 0.227, 0.92],
      [0.258, 0.04, 0.227, 0.92],
      [0.515, 0.025, 0.47, 0.466],
      [0.515, 0.509, 0.47, 0.466],
    ],
    adapt_4_stack_left_tall_right: [
      [0.015, 0.025, 0.47, 0.466],
      [0.015, 0.509, 0.47, 0.466],
      [0.515, 0.04, 0.227, 0.92],
      [0.758, 0.04, 0.227, 0.92],
    ],
    adapt_4_hero_left_collage_right: [
      [0.015, 0.025, 0.47, 0.95],
      [0.515, 0.025, 0.47, 0.466],
      [0.515, 0.509, 0.227, 0.466],
      [0.758, 0.509, 0.227, 0.466],
    ],
  },
};

function round4(n) {
  return Math.round(n * 10000) / 10000;
}

function cropFraction(photoRatio, slotRatio) {
  const p = Math.max(Number(photoRatio) || 1.5, 0.05);
  const s = Math.max(Number(slotRatio) || 1.5, 0.05);
  return 1.0 - Math.min(p / s, s / p);
}

function photoRatioOf(photo) {
  if (!photo) return 1.5;
  const w = Number(photo.width || 0);
  const h = Number(photo.height || 0);
  if (w > 0 && h > 0) return w / h;
  return 1.5;
}

function hasPhotoDimensions(photo) {
  return Boolean(photo && Number(photo.width) > 0 && Number(photo.height) > 0);
}

function slotRatioOf(rect, spreadRatio) {
  const w = Number(rect[2]);
  const h = Number(rect[3]);
  return (w / Math.max(h, 0.001)) * spreadRatio;
}

function orientationSign(ratio) {
  if (ratio > 1.12) return 1;
  if (ratio < 0.89) return -1;
  return 0;
}

function clampRectToMaxCrop(rect, photoRatio, spreadRatio, maxCrop = DEFAULT_MAX_CROP) {
  const [x, y, w, h] = rect.map(Number);
  const sRatio = slotRatioOf(rect, spreadRatio);
  if (cropFraction(photoRatio, sRatio) <= maxCrop) {
    return [round4(x), round4(y), round4(w), round4(h)];
  }
  const keep = Math.max(0.05, 1.0 - maxCrop + 0.001);
  if (sRatio > photoRatio) {
    const maxSlotRatio = photoRatio / keep;
    const newW = Math.min(w, (h * maxSlotRatio) / spreadRatio);
    const newX = x + (w - newW) / 2.0;
    return [round4(newX), round4(y), round4(newW), round4(h)];
  }
  const minSlotRatio = photoRatio * keep;
  const newH = Math.min(h, (w * spreadRatio) / minSlotRatio);
  const newY = y + (h - newH) / 2.0;
  return [round4(x), round4(newY), round4(w), round4(newH)];
}

function fitSingleBox(ratio, xMin, xMax, yMin, yMax, spreadRatio) {
  const boxW = xMax - xMin;
  const boxH = yMax - yMin;
  const boxRatio = (boxW / boxH) * spreadRatio;
  if (ratio >= boxRatio) {
    const h = Math.min(boxH, (boxW * spreadRatio) / ratio);
    const y = yMin + (boxH - h) / 2.0;
    return [round4(xMin), round4(y), round4(boxW), round4(h)];
  }
  const w = Math.min(boxW, (boxH * ratio) / spreadRatio);
  const x = xMin + (boxW - w) / 2.0;
  return [round4(x), round4(yMin), round4(w), round4(boxH)];
}

function packPageExact(
  pageRatios,
  xMin,
  xMax,
  yMin,
  yMax,
  spreadRatio,
  maxCrop = DEFAULT_MAX_CROP,
  gapX = 0.012,
  gapY = 0.018,
) {
  const n = pageRatios.length;
  if (n === 0) return [];
  if (n === 1) {
    return [fitSingleBox(pageRatios[0], xMin, xMax, yMin, yMax, spreadRatio)];
  }

  const pageW = xMax - xMin;
  const pageH = yMax - yMin;

  if (n === 2) {
    const [r0, r1] = pageRatios;
    const availH = pageH - gapY;
    const h0Ideal = (pageW * spreadRatio) / r0;
    const h1Ideal = (pageW * spreadRatio) / r1;
    const scaleV = Math.min(1.0, availH / Math.max(h0Ideal + h1Ideal, 0.001));
    const h0 = h0Ideal * scaleV;
    const h1 = h1Ideal * scaleV;
    const wV = pageW * scaleV;
    const xV = xMin + (pageW - wV) / 2.0;
    const yV = yMin + (pageH - (h0 + h1 + gapY)) / 2.0;
    const stackRects = [
      clampRectToMaxCrop([xV, yV, wV, h0], r0, spreadRatio, maxCrop),
      clampRectToMaxCrop([xV, yV + h0 + gapY, wV, h1], r1, spreadRatio, maxCrop),
    ];

    const availW = pageW - gapX;
    const w0Ideal = (pageH * r0) / spreadRatio;
    const w1Ideal = (pageH * r1) / spreadRatio;
    const scaleH = Math.min(1.0, availW / Math.max(w0Ideal + w1Ideal, 0.001));
    const w0 = w0Ideal * scaleH;
    const w1 = w1Ideal * scaleH;
    const hH = pageH * scaleH;
    const xH = xMin + (pageW - (w0 + w1 + gapX)) / 2.0;
    const yH = yMin + (pageH - hH) / 2.0;
    const rowRects = [
      clampRectToMaxCrop([xH, yH, w0, hH], r0, spreadRatio, maxCrop),
      clampRectToMaxCrop([xH + w0 + gapX, yH, w1, hH], r1, spreadRatio, maxCrop),
    ];

    const areaV = stackRects.reduce((sum, r) => sum + r[2] * r[3], 0);
    const areaH = rowRects.reduce((sum, r) => sum + r[2] * r[3], 0);
    return areaV >= areaH ? stackRects : rowRects;
  }

  const numRows = n <= 4 ? 2 : 3;
  const rows = Array.from({ length: numRows }, () => []);
  for (let i = 0; i < n; i += 1) {
    rows[Math.floor((i * numRows) / n)].push(pageRatios[i]);
  }
  const nonEmptyRows = rows.filter((row) => row.length > 0);
  const invWeights = nonEmptyRows.map((row) => 1.0 / Math.max(row.reduce((a, b) => a + b, 0), 0.5));
  const totalInv = invWeights.reduce((a, b) => a + b, 0);
  const availH = pageH - gapY * (nonEmptyRows.length - 1);

  const rects = [];
  let curY = yMin;
  for (let ri = 0; ri < nonEmptyRows.length; ri += 1) {
    const row = nonEmptyRows[ri];
    const rowH = availH * (invWeights[ri] / totalInv);
    const availW = pageW - gapX * (row.length - 1);
    const rowSum = row.reduce((a, b) => a + b, 0);
    let curX = xMin;
    for (const ratio of row) {
      const slotW = availW * (ratio / rowSum);
      rects.push(clampRectToMaxCrop([curX, curY, slotW, rowH], ratio, spreadRatio, maxCrop));
      curX += slotW + gapX;
    }
    curY += rowH + gapY;
  }
  return rects;
}

function dynamicPackSpread(spreadId, photoRatios, spreadRatio, maxCrop = DEFAULT_MAX_CROP) {
  const n = photoRatios.length;
  const tag = String(spreadId || 's').replace(/[^a-zA-Z0-9]/g, '').slice(0, 10);
  const ratioTag = Math.round(spreadRatio * 100);
  if (n === 1) {
    return {
      layout: `adapt_fit_1_${ratioTag}_${tag}`,
      rects: [fitSingleBox(photoRatios[0], 0.02, 0.98, 0.03, 0.97, spreadRatio)],
    };
  }
  const splitSet = new Set([Math.floor((n + 1) / 2), Math.floor(n / 2)]);
  splitSet.delete(0);
  splitSet.delete(n);
  let bestRects = [];
  let bestArea = -1;
  for (const split of [...splitSet].sort((a, b) => a - b)) {
    const left = packPageExact(photoRatios.slice(0, split), 0.015, 0.485, 0.025, 0.975, spreadRatio, maxCrop);
    const right = packPageExact(photoRatios.slice(split), 0.515, 0.985, 0.025, 0.975, spreadRatio, maxCrop);
    const rects = left.concat(right);
    const area = rects.reduce((sum, r) => sum + r[2] * r[3], 0);
    if (area > bestArea) {
      bestArea = area;
      bestRects = rects;
    }
  }
  return {
    layout: `adapt_pack_${n}_${ratioTag}_${tag}`,
    rects: bestRects,
  };
}

function permutations(n) {
  const items = Array.from({ length: n }, (_, i) => i);
  const out = [];
  function heap(k) {
    if (k === 1) {
      out.push(items.slice());
      return;
    }
    heap(k - 1);
    for (let i = 0; i < k - 1; i += 1) {
      if (k % 2 === 0) {
        [items[i], items[k - 1]] = [items[k - 1], items[i]];
      } else {
        [items[0], items[k - 1]] = [items[k - 1], items[0]];
      }
      heap(k - 1);
    }
  }
  if (n > 0) heap(n);
  return out;
}

function scoreAssignment(rects, photoRatios, perm, spreadRatio, heroIdx, maxCrop) {
  let totalLoss = 0;
  let passesGate = true;
  const slotAreas = rects.map((r) => r[2] * r[3]);
  let largestSlot = 0;
  for (let i = 1; i < slotAreas.length; i += 1) {
    if (slotAreas[i] > slotAreas[largestSlot]) largestSlot = i;
  }

  for (let slotPos = 0; slotPos < perm.length; slotPos += 1) {
    const photoPos = perm[slotPos];
    const pRatio = photoRatios[photoPos];
    const sRatio = slotRatioOf(rects[slotPos], spreadRatio);
    if (cropFraction(pRatio, sRatio) > maxCrop) {
      passesGate = false;
    }
    totalLoss += Math.abs(Math.log(Math.max(pRatio, 0.1) / Math.max(sRatio, 0.1)));
    const pOri = orientationSign(pRatio);
    const sOri = orientationSign(sRatio);
    if (pOri !== 0 && sOri !== 0 && pOri !== sOri) totalLoss += 0.35;
    if (heroIdx !== null && photoPos === heroIdx && slotPos === largestSlot) totalLoss -= 0.15;
    if (photoPos === slotPos) totalLoss -= 0.02;
  }
  const coverage = Math.min(slotAreas.reduce((a, b) => a + b, 0), 1.0);
  totalLoss -= 0.18 * coverage;
  return { passesGate, score: totalLoss };
}

function safeFocus(slot, photoRatio, slotRatio) {
  let fx = Number.isFinite(Number(slot?.focusX)) ? Number(slot.focusX) : 0.5;
  let fy = Number.isFinite(Number(slot?.focusY)) ? Number(slot.focusY) : 0.5;
  if (photoRatio < 0.95 && slotRatio > photoRatio * 1.12 && Math.abs(fy - 0.5) < 0.02) {
    fy = 0.35;
  }
  return {
    focusX: round4(Math.max(0, Math.min(1, fx))),
    focusY: round4(Math.max(0, Math.min(1, fy))),
  };
}

function computeSlotWarnings({ photo, rect, spreadRatio, maxCrop, formatSpec }) {
  const warnings = [];
  if (!hasPhotoDimensions(photo)) {
    warnings.push('MISSING_DIMENSIONS');
  }
  const [x, , w, h] = rect;
  if (x < 0.5 && x + w > 0.5) {
    warnings.push('CROSSES_CENTER_FOLD');
  }
  const pRatio = photoRatioOf(photo);
  const sRatio = slotRatioOf(rect, spreadRatio);
  const cf = cropFraction(pRatio, sRatio);
  if (cf > maxCrop + 0.002) {
    warnings.push('EXCESS_CROP');
  }
  if (formatSpec?.widthCm && formatSpec?.heightCm && hasPhotoDimensions(photo)) {
    const physicalWIn = (Number(formatSpec.widthCm) * w) / 2.54;
    const physicalHIn = (Number(formatSpec.heightCm) * h) / 2.54;
    const dpiX = physicalWIn > 0 ? Number(photo.width) / physicalWIn : Infinity;
    const dpiY = physicalHIn > 0 ? Number(photo.height) / physicalHIn : Infinity;
    if (Math.min(dpiX, dpiY) < 225) {
      warnings.push('LOW_RESOLUTION');
    }
  }
  return warnings;
}

function chooseSpreadLayout({ spreadId, slots, photosById, spreadRatio, maxCrop, previousLayout, heroIdx = 0 }) {
  const n = slots.length;
  const ratios = slots.map((s) => photoRatioOf(photosById.get(String(s.photoId))));
  let chosenName = '';
  let chosenRects = [];
  let chosenPerm = Array.from({ length: n }, (_, i) => i);
  let dynamicPacked = false;

  if (ADAPTIVE_TEMPLATES[n]) {
    const perms = permutations(n);
    let bestScore = Infinity;
    for (const [name, rects] of Object.entries(ADAPTIVE_TEMPLATES[n])) {
      for (const perm of perms) {
        const { passesGate, score } = scoreAssignment(rects, ratios, perm, spreadRatio, heroIdx, maxCrop);
        const repeatPenalty = previousLayout && name === previousLayout ? 0.08 : 0;
        const adjusted = score + repeatPenalty;
        if (passesGate && adjusted < bestScore) {
          bestScore = adjusted;
          chosenName = name;
          chosenRects = rects;
          chosenPerm = perm;
        }
      }
    }
  }

  if (!chosenName) {
    const packed = dynamicPackSpread(spreadId, ratios, spreadRatio, maxCrop);
    chosenName = packed.layout;
    chosenRects = packed.rects;
    chosenPerm = Array.from({ length: n }, (_, i) => i);
    dynamicPacked = true;
  }

  return { layout: chosenName, rects: chosenRects, perm: chosenPerm, ratios, dynamicPacked };
}

function chooseCoverPhoto(currentCoverId, spreads, photosById, targetCoverRatio, { maxCoverCrop = 0.28 } = {}) {
  if (currentCoverId !== null && currentCoverId !== undefined) {
    const existing = photosById.get(String(currentCoverId));
    if (existing && cropFraction(photoRatioOf(existing), targetCoverRatio) <= maxCoverCrop) {
      return Number(currentCoverId);
    }
  }
  const seen = new Set();
  let bestId = currentCoverId !== undefined && currentCoverId !== null ? Number(currentCoverId) : null;
  let bestCrop = Infinity;
  for (const sp of spreads) {
    for (const slot of sp.slots || []) {
      const key = String(slot.photoId);
      if (seen.has(key) || !photosById.has(key)) continue;
      seen.add(key);
      const cf = cropFraction(photoRatioOf(photosById.get(key)), targetCoverRatio);
      if (cf < bestCrop - 0.01) {
        bestCrop = cf;
        bestId = Number(slot.photoId);
      }
    }
  }
  return bestId;
}

function pairHalfPageSingles(spreads, photosById, targetSpreadRatio, minSpreads, maxCrop) {
  const result = spreads.map((sp) => ({
    ...sp,
    slots: (sp.slots || []).map((s) => ({ ...s })),
  }));
  const keep = Math.max(0.05, 1.0 - maxCrop);
  while (result.length > minSpreads) {
    const singles = [];
    for (let i = 0; i < result.length; i += 1) {
      if (result[i].slots.length !== 1) continue;
      const pRatio = photoRatioOf(photosById.get(String(result[i].slots[0].photoId)));
      if ((pRatio / keep) < targetSpreadRatio * 0.62) {
        singles.push({ idx: i, ratio: pRatio });
      }
    }
    if (singles.length < 2) break;
    let best = null;
    for (let i = 0; i < singles.length; i += 1) {
      for (let j = i + 1; j < singles.length; j += 1) {
        const a = singles[i];
        const b = singles[j];
        const sameOri = orientationSign(a.ratio) === orientationSign(b.ratio) ? 0 : 1;
        const sameChap = (result[a.idx].chapter || '') === (result[b.idx].chapter || '') ? 0 : 1;
        const dist = b.idx - a.idx;
        const score = sameOri * 10000 + sameChap * 1000 + dist;
        if (!best || score < best.score) best = { a: a.idx, b: b.idx, score };
      }
    }
    if (!best) break;
    result[best.a].slots.push(...result[best.b].slots);
    result.splice(best.b, 1);
  }
  return result;
}

/**
 * Reflow existing spreads to a new spread aspect ratio while keeping 100% of
 * placed photos and enforcing `maxCrop` on every slot.
 */
function adaptSpreads(spreads, photosById, targetFormatSpec, { maxCrop = DEFAULT_MAX_CROP, minSpreads = 1 } = {}) {
  const spreadRatio = Number(targetFormatSpec?.spreadRatio || 2.0);
  const working = pairHalfPageSingles(spreads, photosById, spreadRatio, Math.max(1, minSpreads), maxCrop);
  let previousLayout = null;
  let dynamicPackedCount = 0;
  let maxCropObserved = 0;
  const warnings = [];
  const adapted = [];

  for (const spread of working) {
    const slots = (spread.slots || []).map((s) => ({ ...s }));
    if (slots.length === 0) continue;

    const chosen = chooseSpreadLayout({
      spreadId: spread.id,
      slots,
      photosById,
      spreadRatio,
      maxCrop,
      previousLayout,
      heroIdx: 0,
    });
    if (chosen.dynamicPacked) dynamicPackedCount += 1;
    previousLayout = chosen.layout;

    const newSlots = chosen.perm.map((photoPos, slotPos) => {
      const orig = slots[photoPos];
      const photo = photosById.get(String(orig.photoId));
      const rect = chosen.rects[slotPos];
      const sRatio = slotRatioOf(rect, spreadRatio);
      const cf = cropFraction(chosen.ratios[photoPos], sRatio);
      if (cf > maxCropObserved) maxCropObserved = cf;
      const focus = safeFocus(orig, chosen.ratios[photoPos], sRatio);
      const slotWarnings = computeSlotWarnings({
        photo,
        rect,
        spreadRatio,
        maxCrop,
        formatSpec: targetFormatSpec,
      });
      for (const code of slotWarnings) {
        warnings.push({ spreadId: spread.id, photoId: Number(orig.photoId), code });
      }
      return {
        ...orig,
        photoId: Number(orig.photoId),
        focusX: focus.focusX,
        focusY: focus.focusY,
        warnings: slotWarnings,
      };
    });

    adapted.push({
      id: spread.id,
      chapter: spread.chapter || null,
      layout: chosen.layout,
      rects: chosen.rects,
      slots: newSlots,
    });
  }

  return {
    spreads: adapted,
    layoutReport: {
      spreadCount: adapted.length,
      placedPhotoCount: adapted.reduce((acc, s) => acc + s.slots.length, 0),
      dynamicPackedCount,
      maxCropObserved: round4(maxCropObserved),
      warningCount: warnings.length,
      warnings,
    },
  };
}

/**
 * Partition selected photo IDs into balanced spreads (1-4 photos per spread)
 * and lay each out using the 3-stage max-crop engine. 100% of selected photos
 * are placed (zero dropped).
 */
function buildTimestampDraftSpreads(
  selectedPhotoIds,
  photosById,
  {
    formatSpec = FORMAT_PRESETS.landscape,
    photosPerSpread = 3,
    maxSpreads = 40,
    maxCrop = DEFAULT_MAX_CROP,
    groupByCategory = false,
    existingCoverPhotoId = null,
    sourceVersionById = null,
  } = {},
) {
  const ids = (selectedPhotoIds || []).map((id) => String(id));
  if (ids.length === 0) {
    return {
      spreads: [],
      coverPhotoId: null,
      coverCrop: { focusX: 0.5, focusY: 0.5 },
      layoutReport: {
        spreadCount: 0,
        placedPhotoCount: 0,
        dynamicPackedCount: 0,
        maxCropObserved: 0,
        warningCount: 0,
        warnings: [],
      },
    };
  }

  const perSpread = Math.max(1, Math.min(4, Number(photosPerSpread) || 3));
  const spreadRatio = Number(formatSpec?.spreadRatio || 2.67);

  // Partition chronologically, optionally splitting on category boundaries.
  const groups = [];
  if (groupByCategory) {
    let current = null;
    for (const id of ids) {
      const photo = photosById.get(id);
      const chapter = photo?.category_name || null;
      if (!current || current.chapter !== chapter) {
        current = { chapter, ids: [] };
        groups.push(current);
      }
      current.ids.push(id);
    }
  } else {
    groups.push({ chapter: null, ids });
  }

  const chunks = [];
  for (const group of groups) {
    const gIds = group.ids;
    const minChunksNeeded = Math.ceil(gIds.length / 4);
    let chunkSize = perSpread;
    if (Math.ceil(gIds.length / chunkSize) > maxSpreads && minChunksNeeded <= maxSpreads) {
      chunkSize = 4;
    }
    let idx = 0;
    while (idx < gIds.length) {
      const remaining = gIds.length - idx;
      let take = Math.min(chunkSize, remaining);
      // Avoid leaving a lone trailing photo when we can rebalance cleanly (e.g. 4 -> 2+2).
      if (remaining - take === 1 && take >= 3) {
        take -= 1;
      }
      chunks.push({ chapter: group.chapter, ids: gIds.slice(idx, idx + take) });
      idx += take;
    }
  }

  // Enforce total maxSpreads even when groupByCategory creates many small runs.
  while (chunks.length > maxSpreads) {
    let bestIdx = -1;
    let bestSize = Infinity;
    for (let i = 0; i < chunks.length - 1; i += 1) {
      const combined = chunks[i].ids.length + chunks[i + 1].ids.length;
      if (combined <= 4 && combined < bestSize) {
        bestSize = combined;
        bestIdx = i;
      }
    }
    if (bestIdx < 0) break;
    chunks[bestIdx] = {
      chapter: chunks[bestIdx].chapter,
      ids: chunks[bestIdx].ids.concat(chunks[bestIdx + 1].ids),
    };
    chunks.splice(bestIdx + 1, 1);
  }
  if (chunks.length > maxSpreads) {
    chunks.length = 0;
    const fallbackSize = Math.min(4, Math.max(perSpread, Math.ceil(ids.length / maxSpreads)));
    for (let idx = 0; idx < ids.length; idx += fallbackSize) {
      chunks.push({ chapter: null, ids: ids.slice(idx, idx + fallbackSize) });
    }
  }

  let previousLayout = null;
  let dynamicPackedCount = 0;
  let maxCropObserved = 0;
  const warnings = [];
  const spreads = [];

  for (let sIdx = 0; sIdx < chunks.length; sIdx += 1) {
    const spreadId = `sp-${String(sIdx + 1).padStart(3, '0')}`;
    const chunk = chunks[sIdx];
    const slots = chunk.ids.map((id) => ({
      photoId: Number(id),
      focusX: 0.5,
      focusY: 0.5,
      sourceVersion: sourceVersionById?.get(id) || null,
    }));

    const chosen = chooseSpreadLayout({
      spreadId,
      slots,
      photosById,
      spreadRatio,
      maxCrop,
      previousLayout,
      heroIdx: 0,
    });
    if (chosen.dynamicPacked) dynamicPackedCount += 1;
    previousLayout = chosen.layout;

    const placedSlots = chosen.perm.map((photoPos, slotPos) => {
      const orig = slots[photoPos];
      const photo = photosById.get(String(orig.photoId));
      const rect = chosen.rects[slotPos];
      const sRatio = slotRatioOf(rect, spreadRatio);
      const cf = cropFraction(chosen.ratios[photoPos], sRatio);
      if (cf > maxCropObserved) maxCropObserved = cf;
      const focus = safeFocus(orig, chosen.ratios[photoPos], sRatio);
      const slotWarnings = computeSlotWarnings({
        photo,
        rect,
        spreadRatio,
        maxCrop,
        formatSpec,
      });
      for (const code of slotWarnings) {
        warnings.push({ spreadId, photoId: orig.photoId, code });
      }
      return {
        photoId: orig.photoId,
        focusX: focus.focusX,
        focusY: focus.focusY,
        sourceVersion: orig.sourceVersion,
        warnings: slotWarnings,
      };
    });

    spreads.push({
      id: spreadId,
      chapter: chunk.chapter,
      layout: chosen.layout,
      rects: chosen.rects,
      slots: placedSlots,
    });
  }

  const targetCoverRatio = spreadRatio / 2;
  const coverPhotoId = chooseCoverPhoto(existingCoverPhotoId, spreads, photosById, targetCoverRatio);

  return {
    spreads,
    coverPhotoId,
    coverCrop: { focusX: 0.5, focusY: 0.5 },
    layoutReport: {
      spreadCount: spreads.length,
      placedPhotoCount: spreads.reduce((acc, s) => acc + s.slots.length, 0),
      dynamicPackedCount,
      maxCropObserved: round4(maxCropObserved),
      warningCount: warnings.length,
      warnings,
    },
  };
}

function spreadsWithinMaxCrop(spreads, photosById, spreadRatio, maxCrop = DEFAULT_MAX_CROP) {
  for (const spread of spreads || []) {
    const rects = spread.rects || [];
    const slots = spread.slots || [];
    if (rects.length !== slots.length) return false;
    for (let i = 0; i < slots.length; i += 1) {
      const pRatio = photoRatioOf(photosById.get(String(slots[i].photoId)));
      const sRatio = slotRatioOf(rects[i], spreadRatio);
      if (cropFraction(pRatio, sRatio) > maxCrop + 0.002) return false;
    }
  }
  return true;
}

module.exports = {
  DEFAULT_MAX_CROP,
  FORMAT_PRESETS,
  ADAPTIVE_TEMPLATES,
  cropFraction,
  clampRectToMaxCrop,
  packPageExact,
  dynamicPackSpread,
  adaptSpreads,
  chooseCoverPhoto,
  buildTimestampDraftSpreads,
  spreadsWithinMaxCrop,
  computeSlotWarnings,
};
