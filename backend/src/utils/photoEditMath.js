'use strict';

/**
 * The photo editor's parameter model and pixel math (issue 2619).
 *
 * One definition of what an edit does, used three times: here by the server
 * render (photoEdits.js), by the browser's live preview (a TypeScript copy in
 * frontend/src/features/photo-editor/editMath.ts and the GLSL shader next to
 * it), and as the CPU reference the golden tests compare both against. The
 * fixtures in __tests__/fixtures/photoEditMath.fixtures.json pin this module
 * and the TypeScript copy to the same numbers; change the math in both.
 *
 * Order:
 *   0. retouch, once on the whole source (photoEditLocal.js): healed and
 *      cloned spots, then red eyes, on the pixels as decoded.
 * Then for every output pixel:
 *   1. geometry: EXIF-upright source -> rotate in 90 degree steps (clockwise)
 *      -> flip -> straighten (a small rotation about the centre) -> crop.
 *      Applied as an inverse map with bilinear sampling.
 *   2. light and colour, in linear light (see the section below): decode,
 *      white balance and exposure as one matrix, detail, shadows and
 *      highlights, contrast, whites and blacks, vibrance and saturation,
 *      black & white, each with the masks' local sliders at that pixel added
 *      to its global one (photoEditLocal.js), then the output transform (a highlight shoulder for a
 *      JPEG, a sigmoid tone curve for a camera RAW) and the sRGB encoding.
 *   3. the filter, a 3D LUT on the display-referred, sRGB-encoded result
 *      (see applyLut), mixed in by its strength.
 *
 * Dependency-free on purpose: no sharp, no database. Pure functions over
 * plain arrays.
 */

const EDIT_VERSION = 1;
const localWork = require('./photoEditLocal');

// The sliders: [min, max, decimals]. Everything else in the JSON is geometry
// or a switch.
const SLIDERS = {
  exposure: [-5, 5, 2],
  contrast: [-100, 100, 0],
  highlights: [-100, 100, 0],
  shadows: [-100, 100, 0],
  whites: [-100, 100, 0],
  blacks: [-100, 100, 0],
  temperature: [-100, 100, 0],
  tint: [-100, 100, 0],
  vibrance: [-100, 100, 0],
  saturation: [-100, 100, 0],
  clarity: [-100, 100, 0],
  sharpen: [0, 100, 0],
  // Camera RAW only: noise reduction in the develop (rawDevelop.noiseOptions).
  nr: [0, 100, 0],
};
const STRAIGHTEN_MAX = 45;
const ROTATIONS = [0, 90, 180, 270];
// A crop narrower than this share of a side is a slip, not an edit.
const MIN_CROP = 0.02;
// The parts batch copy can carry separately (BatchCopyDialog). The filter
// goes with light and colour, and on its own as the part 'filter'.
const TONE_KEYS = Object.keys(SLIDERS).concat(['bw', 'develop', 'filter']);
const GEOMETRY_KEYS = ['rotate', 'flipH', 'flipV', 'straighten', 'crop'];
// Masks travel as a part of their own, and the retouch (spots and red eyes,
// which belong to one photo) as another; both are off unless asked for.
const PARTS = ['tone', 'geometry', 'filter', 'masks', 'retouch'];
const LOCAL_LISTS = ['masks', 'spots', 'redEye'];
// A filter in an edit: which one (its id, for the editor) and its LUT's
// content hash, which names the data the photo is rendered with whatever
// happens to the filter later (photoEditFilters.js).
const FILTER_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;
const LUT_HASH = /^[0-9a-f]{64}$/;

const DEFAULT_PARAMS = Object.freeze({
  v: EDIT_VERSION,
  rotate: 0,
  flipH: false,
  flipV: false,
  straighten: 0,
  crop: null,
  ...Object.fromEntries(Object.keys(SLIDERS).map((key) => [key, 0])),
  bw: false,
  // Camera RAW only: developed from the sensor data even with no other change
  // (the default look), instead of showing the camera's embedded preview.
  develop: false,
  // A film look: { id, lut, amount } (amount 1..100 %), or none.
  filter: null,
  // Local work (photoEditLocal.js): masks with their own sliders, healed or
  // cloned spots, red eyes. Empty lists are left out of the stored JSON.
  masks: Object.freeze([]),
  spots: Object.freeze([]),
  redEye: Object.freeze([]),
});

const KNOWN_KEYS = new Set(Object.keys(DEFAULT_PARAMS));

// What a request may carry: photos one batch, retry or develop call takes,
// and the length of a preset's name. The editor sends in parts of the first
// and limits its name field to the second. And the long edges the editor's
// base image comes in: the first by default, the next when the preview is
// shown larger than that resolves (frontend limits.ts, pinned by the fixtures).
const LIMITS = Object.freeze({
  batch: 1000,
  presetName: 80,
  baseSizes: Object.freeze([2048, 4096]),
  // A filter's LUT: points per axis, and the largest .cube file taken.
  lut: Object.freeze({ minSize: 2, maxSize: 65, cubeBytes: 8 * 1024 * 1024 }),
});

const roundTo = (value, decimals) => {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
};
const isFiniteNumber = (value) => typeof value === 'number' && Number.isFinite(value);

/**
 * Strict validation of an edit as a client sends it. Missing keys take their
 * default; an unknown key, a wrong type, a value out of range or another
 * version is refused. Returns `{ params }` (normalised: rounded, the crop
 * clamped to the frame) or `{ error }`.
 */
function validateEditParams(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return { error: 'The edit must be an object' };
  for (const key of Object.keys(input)) {
    if (!KNOWN_KEYS.has(key)) return { error: `Unknown edit setting: ${key.slice(0, 40)}` };
  }
  if (input.v !== undefined && input.v !== EDIT_VERSION) return { error: `Unsupported edit version (expected ${EDIT_VERSION})` };
  const params = { ...DEFAULT_PARAMS };
  for (const [key, [min, max, decimals]] of Object.entries(SLIDERS)) {
    if (input[key] === undefined) continue;
    if (!isFiniteNumber(input[key]) || input[key] < min || input[key] > max) {
      return { error: `${key} must be a number between ${min} and ${max}` };
    }
    params[key] = roundTo(input[key], decimals) + 0; // + 0 turns -0 into 0
  }
  for (const key of ['flipH', 'flipV', 'bw', 'develop']) {
    if (input[key] === undefined) continue;
    if (typeof input[key] !== 'boolean') return { error: `${key} must be true or false` };
    params[key] = input[key];
  }
  if (input.rotate !== undefined) {
    if (!ROTATIONS.includes(input.rotate)) return { error: 'rotate must be 0, 90, 180 or 270' };
    params.rotate = input.rotate;
  }
  if (input.straighten !== undefined) {
    if (!isFiniteNumber(input.straighten) || Math.abs(input.straighten) > STRAIGHTEN_MAX) {
      return { error: `straighten must be a number between -${STRAIGHTEN_MAX} and ${STRAIGHTEN_MAX}` };
    }
    params.straighten = roundTo(input.straighten, 2) + 0;
  }
  if (input.crop !== undefined && input.crop !== null) {
    const crop = input.crop;
    if (!crop || typeof crop !== 'object' || Array.isArray(crop)
      || Object.keys(crop).some((key) => !['x', 'y', 'w', 'h'].includes(key))
      || !['x', 'y', 'w', 'h'].every((key) => isFiniteNumber(crop[key]))) {
      return { error: 'crop must be { x, y, w, h } fractions of the photo, or null' };
    }
    const w = roundTo(crop.w, 4);
    const h = roundTo(crop.h, 4);
    if (w < MIN_CROP || h < MIN_CROP || w > 1 || h > 1 || crop.x < 0 || crop.y < 0
      || crop.x + crop.w > 1 + 1e-6 || crop.y + crop.h > 1 + 1e-6) {
      return { error: 'crop must lie inside the photo and keep at least 2% of each side' };
    }
    const x = Math.min(roundTo(crop.x, 4), 1 - w);
    const y = Math.min(roundTo(crop.y, 4), 1 - h);
    // The whole frame is no crop.
    params.crop = (x === 0 && y === 0 && w === 1 && h === 1) ? null : { x: x + 0, y: y + 0, w, h };
  }
  if (input.filter !== undefined && input.filter !== null) {
    const filter = input.filter;
    if (!filter || typeof filter !== 'object' || Array.isArray(filter)
      || Object.keys(filter).some((key) => !['id', 'lut', 'amount'].includes(key))
      || typeof filter.id !== 'string' || !FILTER_ID.test(filter.id)
      || typeof filter.lut !== 'string' || !LUT_HASH.test(filter.lut)
      || !isFiniteNumber(filter.amount) || filter.amount < 0 || filter.amount > 100) {
      return { error: 'filter must be { id, lut, amount } with amount 0 to 100, or null' };
    }
    const amount = roundTo(filter.amount, 0);
    // At 0 % a filter changes nothing: no filter.
    params.filter = amount ? { id: filter.id, lut: filter.lut, amount } : null;
  }
  const lists = localWork.validateLocal({ masks: input.masks, spots: input.spots, redEye: input.redEye });
  if (lists.error) return { error: lists.error };
  params.masks = lists.masks;
  params.spots = lists.spots;
  params.redEye = lists.redEye;
  return { params };
}

/** True when the params change nothing: stored as no edit at all. */
function isIdentity(params) {
  if (!params) return true;
  return Object.keys(DEFAULT_PARAMS).every((key) => {
    if (key === 'crop' || key === 'filter') return !params[key];
    if (LOCAL_LISTS.includes(key)) return !params[key] || params[key].length === 0;
    return params[key] === DEFAULT_PARAMS[key];
  });
}

/** Whether the params move pixels (and so focal points and print crops). */
function hasGeometry(params) {
  return Boolean(params && (params.rotate || params.flipH || params.flipV || params.straighten || params.crop));
}

/**
 * The params as stored: keys in one order, so equal edits are equal strings.
 * Empty local lists are left out, so an edit stored before they existed
 * reads back as the same string.
 */
function canonicalJson(params) {
  const ordered = {};
  const lists = localWork.canonicalLocal({ masks: params.masks || [], spots: params.spots || [], redEye: params.redEye || [] });
  for (const key of Object.keys(DEFAULT_PARAMS)) {
    if (LOCAL_LISTS.includes(key)) {
      if (lists[key].length) ordered[key] = lists[key];
    } else if (key === 'crop' && params.crop) ordered[key] = { x: params.crop.x, y: params.crop.y, w: params.crop.w, h: params.crop.h };
    else if (key === 'filter' && params.filter) ordered[key] = { id: params.filter.id, lut: params.filter.lut, amount: params.filter.amount };
    else ordered[key] = params[key] ?? DEFAULT_PARAMS[key];
  }
  return JSON.stringify(ordered);
}

/** Parse a stored edit; null for none or for a value that no longer validates. */
function parseStoredParams(raw) {
  if (raw == null || raw === '') return null;
  let value = raw;
  if (typeof raw === 'string') {
    try { value = JSON.parse(raw); } catch { return null; }
  }
  const { params } = validateEditParams(value);
  return params && !isIdentity(params) ? params : null;
}

/**
 * `source` merged with the parts of `from` that batch copy carries:
 * 'tone' (light, colour, detail, black & white, the filter), 'geometry',
 * 'filter' alone, 'masks' and 'retouch' (spots and red eyes).
 */
function mergeParts(source, from, parts) {
  const out = { ...DEFAULT_PARAMS, ...(source || {}) };
  const copy = (key) => ((key === 'crop' || key === 'filter') && from[key] ? { ...from[key] } : from[key] ?? DEFAULT_PARAMS[key]);
  // Deep copies: an edit never shares a mask or a spot with another.
  const copyList = (key) => JSON.parse(JSON.stringify(from[key] || []));
  if (parts.includes('tone')) for (const key of TONE_KEYS) out[key] = copy(key);
  if (parts.includes('geometry')) for (const key of GEOMETRY_KEYS) out[key] = copy(key);
  if (parts.includes('filter')) out.filter = copy('filter');
  if (parts.includes('masks')) out.masks = copyList('masks');
  if (parts.includes('retouch')) { out.spots = copyList('spots'); out.redEye = copyList('redEye'); }
  return out;
}

/**
 * What a preset keeps of an edit: everything but what belongs to one photo,
 * its brush strokes, healed spots and red eyes. Gradients stay (a darkened
 * sky is a look); a brush mask follows one photo's subject.
 */
function presetParams(params) {
  return { ...params, masks: (params.masks || []).filter((mask) => mask.kind !== 'brush'), spots: [], redEye: [] };
}

// ---------------------------------------------------------------- geometry

/** The frame after the 90 degree rotation: the source's sides, swapped for 90/270. */
function frameSize(params, width, height) {
  return params.rotate % 180 === 0 ? { width, height } : { width: height, height: width };
}

/**
 * The crop actually rendered, in frame pixels: the stored crop (or the
 * whole frame), shrunk about its centre until all four corners lie on the
 * straightened image, so no corner ever shows the background. A centre that
 * fell off the image moves to the frame's centre first.
 */
function effectiveCrop(params, width, height) {
  const frame = frameSize(params, width, height);
  const c = params.crop || { x: 0, y: 0, w: 1, h: 1 };
  let left = c.x * frame.width;
  let top = c.y * frame.height;
  const w = c.w * frame.width;
  const h = c.h * frame.height;
  const angle = (params.straighten || 0) * Math.PI / 180;
  if (!angle) return { left, top, width: w, height: h };
  const cos = Math.cos(-angle);
  const sin = Math.sin(-angle);
  const fcx = frame.width / 2;
  const fcy = frame.height / 2;
  // A point of the frame, rotated back onto the unrotated image.
  const back = (x, y) => ({
    x: fcx + (x - fcx) * cos - (y - fcy) * sin,
    y: fcy + (x - fcx) * sin + (y - fcy) * cos,
  });
  let cx = left + w / 2;
  let cy = top + h / 2;
  let centre = back(cx, cy);
  if (centre.x < 0 || centre.x > frame.width || centre.y < 0 || centre.y > frame.height) {
    cx = fcx;
    cy = fcy;
    centre = { x: fcx, y: fcy };
  }
  let scale = 1;
  for (const [dx, dy] of [[-w / 2, -h / 2], [w / 2, -h / 2], [-w / 2, h / 2], [w / 2, h / 2]]) {
    const ax = dx * cos - dy * sin;
    const ay = dx * sin + dy * cos;
    for (const [pos, along, limit] of [[centre.x, ax, frame.width], [centre.y, ay, frame.height]]) {
      if (along > 1e-9) scale = Math.min(scale, (limit - pos) / along);
      else if (along < -1e-9) scale = Math.min(scale, -pos / along);
    }
  }
  scale = Math.max(0, Math.min(1, scale));
  left = cx - (w * scale) / 2;
  top = cy - (h * scale) / 2;
  return { left, top, width: w * scale, height: h * scale };
}

/**
 * Output size of an edit of a `width` x `height` (upright) source, at most
 * `maxPixels` large. `scale` maps crop pixels to output pixels.
 */
function outputSize(params, width, height, { maxPixels = Infinity } = {}) {
  const crop = effectiveCrop(params, width, height);
  let scale = 1;
  const pixels = crop.width * crop.height;
  if (pixels > maxPixels) scale = Math.sqrt(maxPixels / pixels);
  return {
    width: Math.max(1, Math.round(crop.width * scale)),
    height: Math.max(1, Math.round(crop.height * scale)),
    crop,
  };
}

/**
 * The inverse map: for an output pixel position (in output pixels, centres
 * at +0.5), the position in the upright source, in source pixels.
 * Returned as a function, set up once per render.
 */
function inverseMapper(params, width, height, out) {
  const frame = frameSize(params, width, height);
  const { crop } = out;
  const sx = crop.width / out.width;
  const sy = crop.height / out.height;
  const angle = (params.straighten || 0) * Math.PI / 180;
  const cos = Math.cos(-angle);
  const sin = Math.sin(-angle);
  const fcx = frame.width / 2;
  const fcy = frame.height / 2;
  const rotate = params.rotate || 0;
  return (ox, oy) => {
    // Output -> frame (straightened).
    let x = crop.left + ox * sx;
    let y = crop.top + oy * sy;
    // Undo the straighten.
    const rx = fcx + (x - fcx) * cos - (y - fcy) * sin;
    const ry = fcy + (x - fcx) * sin + (y - fcy) * cos;
    x = rx;
    y = ry;
    // Undo the flips (applied in the rotated frame).
    if (params.flipH) x = frame.width - x;
    if (params.flipV) y = frame.height - y;
    // Undo the 90 degree rotation (clockwise).
    if (rotate === 90) return { x: y, y: height - x };
    if (rotate === 180) return { x: width - x, y: height - y };
    if (rotate === 270) return { x: width - y, y: x };
    return { x, y };
  };
}

/**
 * A point of the upright source (fractions) in the frame after the turn,
 * the flips and the straighten: frame pixels, before the crop. The editor
 * places guests' drawings by it (its copy is pinned by the fixtures).
 */
function mapPointToFrame(params, width, height, point) {
  const frame = frameSize(params, width, height);
  let x = point.x * width;
  let y = point.y * height;
  const rotate = params.rotate || 0;
  if (rotate === 90) [x, y] = [height - y, x];
  else if (rotate === 180) [x, y] = [width - x, height - y];
  else if (rotate === 270) [x, y] = [y, width - x];
  if (params.flipH) x = frame.width - x;
  if (params.flipV) y = frame.height - y;
  const angle = (params.straighten || 0) * Math.PI / 180;
  const fcx = frame.width / 2;
  const fcy = frame.height / 2;
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  return { x: fcx + (x - fcx) * cos - (y - fcy) * sin, y: fcy + (x - fcx) * sin + (y - fcy) * cos };
}

/** The forward map of a point, fractions of the upright source -> fractions of the edited image (may fall outside 0..1). */
function mapPointToEdited(params, width, height, point) {
  const at = mapPointToFrame(params, width, height, point);
  const crop = effectiveCrop(params, width, height);
  return { x: (at.x - crop.left) / crop.width, y: (at.y - crop.top) / crop.height };
}

/** The inverse of mapPointToEdited: fractions of the edited image -> fractions of the upright source. */
function mapPointFromEdited(params, width, height, point) {
  const out = { width: 1, height: 1, crop: effectiveCrop(params, width, height) };
  const p = inverseMapper(params, width, height, out)(point.x, point.y);
  return { x: p.x / width, y: p.y / height };
}

// ------------------------------------------------------------ light, colour
//
// Scene-referred, in linear light, after the concepts of darktable (a +0.7 EV
// baseline for RAW, white balance as a chromatic adaptation, shadows and
// highlights as exposure shifts by tonal zone, contrast around middle grey,
// a sigmoid tone curve that never clips) and RapidRAW (the single-pass
// order, local contrast in the log domain, temperature on a mired scale).
// Formulas are standard or our own; no code of either project is used.
//
// Per pixel (scenePixel, then outputPixel):
//   decode      JPEG: the sRGB curve to linear. RAW: 16-bit linear from
//               LibRaw, times 2^(0.7 + bias) (the baseline).
//   matrix      white balance (Bradford adaptation from a Planckian light
//               moved in mireds and Duv) and exposure, one 3x3 matrix.
//   detail      clarity and sharpening as a gain 2^G from the pixel's log
//               luminance against a blurred copy (large and 1 px radius).
//   zones       shadows and highlights: exposure shifts weighted by how far
//               the local level is from middle grey.
//   contrast    a power curve on luminance around middle grey.
//   end points  whites and blacks: shifts near the white and the black end.
//   colour      vibrance (dull colours and not skin first) and saturation
//               around luminance, kept from going negative.
//   output      JPEG: identity unless an edit pushed values past white, then
//               a shoulder brings them back. RAW: a log-logistic sigmoid per
//               channel with the hue kept. Then the sRGB curve.

const G0 = 0.1845;
const LOG_G0 = Math.log2(G0);
const RAW_BASELINE_EV = 0.7;
const MIN_LEVEL = 2 ** -16;
const LUMA = [0.2126, 0.7152, 0.0722];

/**
 * The numbers of the light and colour steps, by name. The browser's copy
 * (editMath.ts TUNING) is pinned to these by the fixtures, and its shader
 * is written from that copy.
 */
const TUNING = Object.freeze({
  // The sRGB transfer curve.
  srgb: Object.freeze({ cut: 0.04045, slope: 12.92, offset: 0.055, gamma: 2.4, linearCut: 0.0031308 }),
  // Local contrast: the limiter that keeps halos off big edges, and how much
  // of it moves a pixel's tonal zone.
  localLimit: 0.7,
  zoneLocal: 0.7,
  // Clarity (right: a gain, left: softening) and sharpening, with the coring
  // that leaves the faintest differences alone.
  clarityGain: 1.6,
  claritySoften: 0.6,
  clarityCore: 0.05,
  sharpenGain: 1.2,
  sharpenLimit: 0.25,
  sharpenCore: 0.02,
  // Detail fades out in the deepest shadows (EV) and, on a JPEG, near white (luminance).
  detailShadowGate: Object.freeze([-11, -8]),
  detailWhiteGate: Object.freeze([0.9, 1]),
  // Shadows and highlights: EV at the slider's end, and their zones in EV from middle grey.
  zoneGain: 1.5,
  highlightZone: Object.freeze([0, 3]),
  // Highlights to the left on a JPEG fade out over this many EV below white.
  highlightTaper: 1,
  shadowZone: Object.freeze([-5, 0]),
  shadowFloor: Object.freeze([-12, -8.5]),
  // Contrast: the power curve's exponent in EV at the slider's end.
  contrastGain: 0.5,
  // Whites and blacks: EV windows below white and above black, the gain of
  // blacks to the left and the lift to the right, and how far black lies under white.
  whitesWindow: 3,
  blacksGain: 1.5,
  blacksWindow: 4,
  blacksLift: 0.02,
  blackRange: 10,
  // Vibrance: how much skin is spared, the chroma range it fades over to the
  // left, and the hue (degrees) and width that count as skin.
  vibranceSkin: 0.5,
  vibranceFade: Object.freeze([0.05, 0.75]),
  skinHue: 25,
  skinWidth: 15,
  // Where the JPEG shoulder starts.
  shoulderKnee: 0.8,
  // White balance: mired and Duv per slider unit, and the range the light stays in.
  temperatureMired: 1.1,
  tintDuv: 0.0003,
  miredRange: Object.freeze([40, 600]),
});
const T = TUNING;

const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);
const srgbToLinear = (c) => (c <= T.srgb.cut ? c / T.srgb.slope : ((c + T.srgb.offset) / (1 + T.srgb.offset)) ** T.srgb.gamma);
const linearToSrgb = (l) => (l <= T.srgb.linearCut ? T.srgb.slope * l : (1 + T.srgb.offset) * l ** (1 / T.srgb.gamma) - T.srgb.offset);
const smoothstep = (a, b, x) => {
  const t = clamp01((x - a) / (b - a));
  return t * t * (3 - 2 * t);
};
const luminance = (r, g, b) => LUMA[0] * r + LUMA[1] * g + LUMA[2] * b;

// ---- white balance

const SRGB_TO_XYZ = [0.4124564, 0.3575761, 0.1804375, 0.2126729, 0.7151522, 0.0721750, 0.0193339, 0.1191920, 0.9503041];
const BRADFORD = [0.8951, 0.2664, -0.1614, -0.7502, 1.7135, 0.0367, 0.0389, -0.0685, 1.0296];

function multiply3(a, b) {
  const out = new Array(9);
  for (let r = 0; r < 3; r++) {
    for (let c = 0; c < 3; c++) out[r * 3 + c] = a[r * 3] * b[c] + a[r * 3 + 1] * b[3 + c] + a[r * 3 + 2] * b[6 + c];
  }
  return out;
}
function invert3(m) {
  const [a, b, c, d, e, f, g, h, i] = m;
  const A = e * i - f * h; const B = -(d * i - f * g); const C = d * h - e * g;
  const det = a * A + b * B + c * C;
  return [A, -(b * i - c * h), b * f - c * e, B, a * i - c * g, -(a * f - c * d), C, -(a * h - b * g), a * e - b * d].map((v) => v / det);
}
const apply3 = (m, v) => [m[0] * v[0] + m[1] * v[1] + m[2] * v[2], m[3] * v[0] + m[4] * v[1] + m[5] * v[2], m[6] * v[0] + m[7] * v[1] + m[8] * v[2]];
const XYZ_TO_SRGB = invert3(SRGB_TO_XYZ);
const BRADFORD_INV = invert3(BRADFORD);

/** Chromaticity of a Planckian light, Kim et al. (2002) cubic fit, 1667..25000 K. */
function planckianXy(kelvin) {
  const t = Math.min(25000, Math.max(1667, kelvin));
  const x = t <= 4000
    ? -0.2661239e9 / t ** 3 - 0.2343589e6 / t ** 2 + 0.8776956e3 / t + 0.179910
    : -3.0258469e9 / t ** 3 + 2.1070379e6 / t ** 2 + 0.2226347e3 / t + 0.240390;
  const y = t <= 2222 ? -1.1063814 * x ** 3 - 1.34811020 * x ** 2 + 2.18555832 * x - 0.20219683
    : t <= 4000 ? -0.9549476 * x ** 3 - 1.37418593 * x ** 2 + 2.09137015 * x - 0.16748867
      : 3.0817580 * x ** 3 - 5.87338670 * x ** 2 + 3.75112997 * x - 0.37001483;
  return [x, y];
}
const toUv = ([x, y]) => [4 * x / (-2 * x + 12 * y + 3), 6 * y / (-2 * x + 12 * y + 3)];
const toXy = ([u, v]) => [3 * u / (2 * u - 8 * v + 4), 2 * v / (2 * u - 8 * v + 4)];

/** The light at `mired`, moved `duv` off the Planckian locus towards green (positive) or magenta. */
function lightXy(mired, duv) {
  const uv = toUv(planckianXy(1e6 / mired));
  if (!duv) return toXy(uv);
  const a = toUv(planckianXy(1e6 / (mired - 1)));
  const b = toUv(planckianXy(1e6 / (mired + 1)));
  let nu = -(b[1] - a[1]);
  let nv = b[0] - a[0];
  if (nv < 0) { nu = -nu; nv = -nv; }
  const len = Math.hypot(nu, nv);
  return toXy([uv[0] + duv * nu / len, uv[1] + duv * nv / len]);
}

/**
 * The white balance matrix (linear sRGB) for the sliders, relative to the
 * picture as it is: temperature moves the light the picture was taken under
 * by up to 110 mired (left: a warmer light was assumed, so the result is
 * cooler), tint by up to 0.03 Duv (right: a greener light, so the result is
 * more magenta). Bradford adaptation, white kept at its luminance. Exactly
 * the identity at 0 / 0.
 */
function whiteBalanceMatrix(temperature, tint) {
  if (!temperature && !tint) return [1, 0, 0, 0, 1, 0, 0, 0, 1];
  const reference = 1e6 / 6504;
  const mired = Math.min(T.miredRange[1], Math.max(T.miredRange[0], reference - T.temperatureMired * temperature));
  const cone = (xy) => apply3(BRADFORD, [xy[0] / xy[1], 1, (1 - xy[0] - xy[1]) / xy[1]]);
  const from = cone(lightXy(mired, T.tintDuv * tint));
  const to = cone(lightXy(reference, 0));
  const scale = [to[0] / from[0], 0, 0, 0, to[1] / from[1], 0, 0, 0, to[2] / from[2]];
  const m = multiply3(XYZ_TO_SRGB, multiply3(BRADFORD_INV, multiply3(scale, multiply3(BRADFORD, SRGB_TO_XYZ))));
  const white = apply3(m, [1, 1, 1]);
  const norm = luminance(white[0], white[1], white[2]);
  return m.map((v) => v / norm);
}

/**
 * A mask's temperature and tint (photoEditLocal.js) as gains per channel:
 * what the global white balance does to white at the slider's end, in EV,
 * scaled by the local slider. Worked out once.
 */
const LOCAL_WB = Object.freeze(Object.fromEntries([['temperature', [100, 0]], ['tint', [0, 100]]].map(([key, [t, n]]) => {
  const white = apply3(whiteBalanceMatrix(t, n), [1, 1, 1]);
  return [key, Object.freeze(white.map((v) => Math.log2(v)))];
})));
const clampUnit = (v) => (v < -1 ? -1 : v > 1 ? 1 : v);

// ---- the sigmoid of the RAW look

/**
 * A log-logistic curve f(x) = (x+p)^n / ((x+p)^n + e) fitted so middle grey
 * stays middle grey, scene black lands on a deep display black and the slope
 * at grey is `contrast` (the darktable defaults: 1.5, black 0.0152 %). It
 * approaches white without ever reaching it: nothing clips.
 */
function fitSigmoid(contrast = 1.5, black = 0.000152) {
  const ratio = (G0 * (1 - black)) / (black * (1 - G0));
  const fit = (n) => {
    const phi = G0 / (ratio ** (1 / n) - 1);
    return { n, phi, e: (G0 + phi) ** n * (1 - G0) / G0 };
  };
  const first = fit(contrast);
  return fit(contrast * (G0 + first.phi) / G0);
}
const RAW_SIGMOID = fitSigmoid();
const sigmoid = (x, s) => {
  const p = (Math.max(0, x) + s.phi) ** s.n;
  return p / (p + s.e);
};

// ---- detail

/** Clarity and sharpening radii in output pixels: a share of the source's short side, and one pixel. */
function detailSigmas(sourceShortSide, outPerSource = 1) {
  return { clarity: Math.max(1, 0.015 * sourceShortSide * outPerSource), sharpen: 1 };
}
// A halo limiter: linear for texture, back towards 0 across big edges.
const limiter = (d, s) => d / (1 + (d / s) * (d / s));
// Leaves the faintest differences (noise) alone.
const coring = (d, t) => (d * d) / (d * d + t * t);
const levelOf = (y) => Math.log2(Math.max(y, MIN_LEVEL));

/** What the sliders work out to, once per edit; the per-pixel steps read it. */
function prepare(params, { linear = false, exposureBias = 0 } = {}) {
  const exposure = 2 ** params.exposure;
  const matrix = whiteBalanceMatrix(params.temperature, params.tint).map((v) => v * exposure);
  const prep = {
    linear,
    baseline: linear ? 2 ** (RAW_BASELINE_EV + exposureBias) : 1,
    matrix,
    clarity: params.clarity / 100,
    sharpen: params.sharpen / 100,
    shadows: params.shadows / 100,
    highlights: params.highlights / 100,
    contrast: params.contrast / 100,
    gamma: 2 ** (T.contrastGain * params.contrast / 100),
    whites: params.whites / 100,
    blacks: params.blacks / 100,
    saturation: params.saturation / 100,
    vibrance: params.vibrance / 100,
    bw: Boolean(params.bw),
    whiteLevel: 0,
    blackLevel: 0,
    whiteZone: 0,
    whiteLight: 1,
    lift: 0,
    shoulder: 1,
    shoulderColour: 1,
    // The masks need the detail planes (their clarity, or a slider that reads the local level).
    localDetail: localWork.masksUseDetail(params.masks),
  };
  // The white end: where the brightest input (diffuse white, or the sensor's
  // clipping point times the baseline) lands after exposure and contrast.
  const whiteIn = prep.baseline;
  const white = apply3(matrix, [whiteIn, whiteIn, whiteIn]);
  const whiteLuminance = luminance(white[0], white[1], white[2]);
  // Where white sits among the tonal zones, before contrast.
  prep.whiteZone = levelOf(whiteLuminance) - LOG_G0;
  prep.whiteLevel = levelOf(contrastLuminance(prep, whiteLuminance));
  prep.blackLevel = prep.whiteLevel - T.blackRange;
  prep.whiteLight = 2 ** prep.whiteLevel;
  // Blacks to the right lift black by this much, never by more than half of white.
  prep.lift = prep.blacks > 0 ? Math.min(T.blacksLift * prep.blacks, 0.5 * prep.whiteLight) : 0;
  if (!linear) {
    // A JPEG keeps its look until an edit pushes something past white: then
    // a shoulder starts at the knee and ends at the brightest a probe gets,
    // white for the neutrals and the strongest colour for the rest. So a
    // saturation that pushes colours past white leaves the neutrals alone.
    const peak = (probe) => Math.max(...scenePixel(prep, probe[0], probe[1], probe[2], 0, 0));
    prep.shoulder = Math.max(1, peak([1, 1, 1]));
    prep.shoulderColour = Math.max(prep.shoulder, ...[[1, 0, 0], [0, 1, 0], [0, 0, 1], [1, 1, 0], [1, 0, 1], [0, 1, 1]].map(peak));
  }
  return prep;
}

function contrastLuminance(prep, y) {
  return prep.gamma === 1 || y <= 0 ? y : G0 * (y / G0) ** prep.gamma;
}

/** How strongly a hue reads as skin (HSV hue near 25 degrees): 1 there, 0 far away. */
function skinWeight(r, g, b) {
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  if (max <= min) return 0;
  const d = max - min;
  let hue = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  hue *= 60;
  if (hue < 0) hue += 360;
  const away = Math.min(Math.abs(hue - T.skinHue), 360 - Math.abs(hue - T.skinHue));
  return Math.exp(-(away / T.skinWidth) * (away / T.skinWidth));
}

/**
 * One pixel from linear input to linear scene output, before the output
 * transform. `dc`, `ds`: the pixel's log luminance minus its clarity and
 * sharpening blur (0 without detail). `loc`: the masks' local sliders at
 * the pixel (photoEditLocal.LOCAL_KEYS order) or null; each is added to its
 * global slider, exposure and white balance as gains after the global matrix.
 */
function scenePixel(prep, r0, g0, b0, dc, ds, result = [0, 0, 0], loc = null) {
  const m = prep.matrix;
  let r = m[0] * r0 + m[1] * g0 + m[2] * b0;
  let g = m[3] * r0 + m[4] * g0 + m[5] * b0;
  let b = m[6] * r0 + m[7] * g0 + m[8] * b0;
  let { clarity, highlights, shadows, gamma, whites, blacks, saturation, lift } = prep;
  if (loc) {
    const t = loc[6] / 100;
    const n = loc[7] / 100;
    const e = loc[0];
    if (t || n || e) {
      r *= 2 ** (e + t * LOCAL_WB.temperature[0] + n * LOCAL_WB.tint[0]);
      g *= 2 ** (e + t * LOCAL_WB.temperature[1] + n * LOCAL_WB.tint[1]);
      b *= 2 ** (e + t * LOCAL_WB.temperature[2] + n * LOCAL_WB.tint[2]);
    }
    if (loc[1]) gamma = 2 ** (T.contrastGain * clampUnit(prep.contrast + loc[1] / 100));
    highlights = clampUnit(highlights + loc[2] / 100);
    shadows = clampUnit(shadows + loc[3] / 100);
    whites = clampUnit(whites + loc[4] / 100);
    blacks = clampUnit(blacks + loc[5] / 100);
    saturation = clampUnit(saturation + loc[8] / 100);
    clarity = clampUnit(clarity + loc[9] / 100);
    lift = blacks > 0 ? Math.min(T.blacksLift * blacks, 0.5 * prep.whiteLight) : 0;
  }
  let y = luminance(r, g, b);
  const level = levelOf(y);
  const local = limiter(dc, T.localLimit);

  // Detail and tonal zones, one gain.
  let detail = 0;
  if (clarity || prep.sharpen) {
    const gate = smoothstep(T.detailShadowGate[0], T.detailShadowGate[1], level)
      * (prep.linear ? 1 : 1 - smoothstep(T.detailWhiteGate[0], T.detailWhiteGate[1], y));
    if (clarity > 0) detail += T.clarityGain * clarity * local * coring(dc, T.clarityCore) * gate;
    else if (clarity < 0) detail += T.claritySoften * clarity * dc;
    if (prep.sharpen) detail += T.sharpenGain * prep.sharpen * limiter(ds, T.sharpenLimit) * coring(ds, T.sharpenCore) * gate;
    detail /= 1 + Math.abs(detail);
  }
  const zone = level - T.zoneLocal * local - LOG_G0;
  let shift = detail;
  // Left darkens the bright zones (recovery), right brightens them.
  if (highlights) {
    let weight = smoothstep(T.highlightZone[0], T.highlightZone[1], zone);
    // To the left on a JPEG the pull ends at white: what clipped has no
    // detail to bring back and would only turn grey.
    if (highlights < 0 && !prep.linear) weight *= 1 - smoothstep(prep.whiteZone - T.highlightTaper, prep.whiteZone, zone);
    shift += T.zoneGain * highlights * weight;
  }
  if (shadows) {
    shift += T.zoneGain * shadows * (1 - smoothstep(T.shadowZone[0], T.shadowZone[1], zone))
      * (shadows > 0 ? smoothstep(T.shadowFloor[0], T.shadowFloor[1], zone) : 1);
  }
  if (shift) {
    const gain = 2 ** shift;
    r *= gain; g *= gain; b *= gain;
  }

  // Contrast around middle grey.
  if (gamma !== 1) {
    y = luminance(r, g, b);
    if (y > 0) {
      const gain = (G0 * (y / G0) ** gamma) / y;
      r *= gain; g *= gain; b *= gain;
    }
  }

  // Whites and blacks.
  if (whites || blacks) {
    const end = levelOf(luminance(r, g, b)) - T.zoneLocal * local;
    let ends = whites * smoothstep(prep.whiteLevel - T.whitesWindow, prep.whiteLevel, end);
    if (blacks < 0) ends += T.blacksGain * blacks * (1 - smoothstep(prep.blackLevel, prep.blackLevel + T.blacksWindow, end));
    if (ends) {
      const gain = 2 ** ends;
      r *= gain; g *= gain; b *= gain;
    }
    if (lift) {
      // Blacks to the right: black is lifted, white is not.
      const raise = lift * Math.max(0, 1 - luminance(r, g, b) / prep.whiteLight);
      r += raise; g += raise; b += raise;
    }
  }

  // Colour: chroma scaled around luminance, never below zero.
  y = luminance(r, g, b);
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  let k = 1 + saturation;
  if (prep.vibrance > 0) {
    const chroma = (max - min) / Math.max(max, 1e-6);
    k *= 1 + prep.vibrance * (1 - chroma) * (1 - chroma) * (1 - T.vibranceSkin * skinWeight(r, g, b));
  } else if (prep.vibrance < 0) {
    k *= 1 + prep.vibrance * smoothstep(T.vibranceFade[0], T.vibranceFade[1], (max - min) / Math.max(max, 1e-6));
  }
  if (min < 0 && y > 0) k = Math.min(k, y / (y - min));
  if (k !== 1) {
    r = y + k * (r - y); g = y + k * (g - y); b = y + k * (b - y);
  }
  if (prep.bw) {
    const l = luminance(r, g, b);
    r = l; g = l; b = l;
  }
  result[0] = r; result[1] = g; result[2] = b;
  return result;
}

/**
 * Scene to display, still linear: the RAW sigmoid or the JPEG shoulder. In
 * place. `boost`: how far a mask's local exposure lifted white at this pixel
 * (2^EV, 1 without), so the shoulder of a JPEG rolls it off instead of
 * clipping it.
 */
function outputPixel(prep, rgb, boost = 1) {
  let r = rgb[0];
  let g = rgb[1];
  let b = rgb[2];
  if (prep.linear) {
    // Per channel, then the middle channel put back where the hue had it.
    const hi = r >= g ? (r >= b ? 0 : 2) : (g >= b ? 1 : 2);
    const lo = r < g ? (r < b ? 0 : 2) : (g < b ? 1 : 2);
    const spread = rgb[hi] - rgb[lo] > 0 && hi !== lo;
    const t = spread ? (rgb[3 - hi - lo] - rgb[lo]) / (rgb[hi] - rgb[lo]) : 0;
    rgb[0] = sigmoid(r, RAW_SIGMOID);
    rgb[1] = sigmoid(g, RAW_SIGMOID);
    rgb[2] = sigmoid(b, RAW_SIGMOID);
    if (spread) rgb[3 - hi - lo] = rgb[lo] + t * (rgb[hi] - rgb[lo]);
    return rgb;
  }
  if (prep.shoulderColour * boost > 1) {
    const peak = Math.max(r, g, b);
    const knee = T.shoulderKnee;
    if (peak > knee) {
      // A neutral ends where white went, a colour where the strongest colour went.
      const chroma = Math.min(1, (peak - Math.max(0, Math.min(r, g, b))) / peak);
      const end = (prep.shoulder + (prep.shoulderColour - prep.shoulder) * chroma) * boost;
      if (end > 1) {
        const u = (peak - knee) / (1 - knee);
        const top = (end - knee) / (1 - knee);
        const mapped = knee + (1 - knee) * (u * (1 + u / (top * top))) / (1 + u);
        const gain = mapped / peak;
        r *= gain; g *= gain; b *= gain;
      }
    }
  }
  rgb[0] = r; rgb[1] = g; rgb[2] = b;
  return rgb;
}

/** The input value (0..1 encoded for a JPEG, 0..1 linear for a RAW) as scene-linear light. */
const decode = (prep, v) => (prep.linear ? v * prep.baseline : srgbToLinear(v));

// ------------------------------------------------------------------ filter
//
// A filter is a 3D LUT (the .cube model: `size` points per axis, red
// fastest, then green, then blue; `data` RGB 0..1) applied last, on the
// display-referred picture in sRGB encoding, and mixed with what came in by
// its strength. That is the domain .cube looks are made for (display-referred
// Rec. 709 / sRGB values in 0..1), it is the one place of this scene-referred
// pipeline where every value already lies in 0..1, and it lets the sliders
// below it work as they do without one: a filter takes the picture they
// make. The server, the browser and the shader interpolate trilinearly.

/** The filter's LUT at `rgb` (sRGB encoded, 0..1), trilinear, mixed by `amount` (0..1). In place. */
function applyLut(lut, amount, rgb) {
  const n = lut.size;
  const last = n - 1;
  const data = lut.data;
  const at = (v) => {
    const p = (v < 0 ? 0 : v > 1 ? 1 : v) * last;
    const i = p >= last ? last - 1 : Math.floor(p);
    return [i, p - i];
  };
  const [r0, fr] = at(rgb[0]);
  const [g0, fg] = at(rgb[1]);
  const [b0, fb] = at(rgb[2]);
  for (let c = 0; c < 3; c++) {
    const v = (r, g, b) => data[((b * n + g) * n + r) * 3 + c];
    const x00 = v(r0, g0, b0) + (v(r0 + 1, g0, b0) - v(r0, g0, b0)) * fr;
    const x10 = v(r0, g0 + 1, b0) + (v(r0 + 1, g0 + 1, b0) - v(r0, g0 + 1, b0)) * fr;
    const x01 = v(r0, g0, b0 + 1) + (v(r0 + 1, g0, b0 + 1) - v(r0, g0, b0 + 1)) * fr;
    const x11 = v(r0, g0 + 1, b0 + 1) + (v(r0 + 1, g0 + 1, b0 + 1) - v(r0, g0 + 1, b0 + 1)) * fr;
    const y0 = x00 + (x10 - x00) * fg;
    const y1 = x01 + (x11 - x01) * fg;
    const looked = y0 + (y1 - y0) * fb;
    rgb[c] += (looked - rgb[c]) * amount;
  }
  return rgb;
}

/**
 * The filter step of an edit: `(rgb) => rgb` on sRGB-encoded values, or
 * null without a filter. `lut` is the edit's LUT ({ size, data }); an edit
 * with a filter and no LUT throws, so a render never quietly leaves its look
 * out.
 */
function filterStep(params, lut) {
  if (!params.filter) return null;
  if (!lut || !lut.data || lut.size < 2) throw new Error('The edit names a filter whose LUT was not given');
  const amount = params.filter.amount / 100;
  return (rgb) => applyLut(lut, amount, rgb);
}

/** The shoulder's boost for a pixel's local sliders (outputPixel). */
const localBoost = (loc) => (loc && loc[0] > 0 ? 2 ** loc[0] : 1);

/**
 * One pixel by the formulas (the CPU reference): `rgb` as stored (0..1),
 * `dc` / `ds` the detail differences, `lut` the filter's, `loc` the masks'
 * local sliders there (photoEditLocal.localAt). Returns display sRGB in [0, 1].
 */
function referencePixel(rgb, params, { dc = 0, ds = 0, linear = false, exposureBias = 0, prep, lut, loc = null } = {}) {
  const p = prep || prepare(params, { linear, exposureBias });
  const out = outputPixel(p, scenePixel(p, decode(p, rgb[0]), decode(p, rgb[1]), decode(p, rgb[2]), dc, ds, [0, 0, 0], loc), localBoost(loc));
  const encoded = [linearToSrgb(clamp01(out[0])), linearToSrgb(clamp01(out[1])), linearToSrgb(clamp01(out[2]))];
  const filter = filterStep(params, lut);
  return filter ? filter(encoded) : encoded;
}

/** Whether the edit needs the detail planes (the log luminance and its blurs). */
const usesDetail = (prep) => Boolean(prep.clarity || prep.sharpen || prep.shadows || prep.highlights || prep.whites || prep.blacks || prep.localDetail);

// ------------------------------------------------------------- blur, detail

/** Box widths whose three passes approximate a gaussian of `sigma` (odd, >= 1). */
function boxesForGauss(sigma) {
  const n = 3;
  const ideal = Math.sqrt((12 * sigma * sigma / n) + 1);
  let wl = Math.floor(ideal);
  if (wl % 2 === 0) wl--;
  const wu = wl + 2;
  const m = Math.round((12 * sigma * sigma - n * wl * wl - 4 * n * wl - 3 * n) / (-4 * wl - 4));
  return Array.from({ length: n }, (_, i) => (i < m ? wl : wu));
}

function boxPass(src, dst, width, height, radius, horizontal) {
  const lines = horizontal ? height : width;
  const length = horizontal ? width : height;
  const step = horizontal ? 1 : width;
  const span = 2 * radius + 1;
  const last = length - 1;
  for (let line = 0; line < lines; line++) {
    const base = horizontal ? line * width : line;
    // The window of the first sample, edges repeated: indices -r..r clamped.
    let sum = 0;
    for (let j = -radius; j <= radius; j++) sum += src[base + Math.min(last, Math.max(0, j)) * step];
    for (let i = 0; i < length; i++) {
      dst[base + i * step] = Math.round(sum / span);
      // Slide: in comes i + r + 1, out goes i - r (both clamped).
      sum += src[base + Math.min(last, i + radius + 1) * step] - src[base + Math.max(0, i - radius) * step];
    }
  }
}

/**
 * Gaussian-like blur of an integer plane in place (three box passes each
 * way), with `scratch` the same size. Integer arithmetic, so every JS
 * implementation gets the same numbers.
 */
function blurPlane(plane, scratch, width, height, sigma) {
  for (const size of boxesForGauss(sigma)) {
    const radius = (size - 1) / 2;
    boxPass(plane, scratch, width, height, radius, true);
    boxPass(scratch, plane, width, height, radius, false);
  }
}

// Log luminance in the detail planes: 1/1024 EV steps in an Int16.
const LEVEL_SCALE = 1024;
const quantLevel = (y) => Math.max(-32768, Math.min(32767, Math.round(levelOf(y) * LEVEL_SCALE)));

// ----------------------------------------------------------------- render

/**
 * Bilinear sample at (x, y) in pixel units (centres at +0.5), edges clamped,
 * of interleaved samples; writes three values in the source's scale to `out`.
 */
function sampleBilinear(src, width, height, channels, x, y, out) {
  let fx = x - 0.5;
  let fy = y - 0.5;
  if (fx < 0) fx = 0; else if (fx > width - 1) fx = width - 1;
  if (fy < 0) fy = 0; else if (fy > height - 1) fy = height - 1;
  const x0 = fx | 0;
  const y0 = fy | 0;
  const x1 = x0 + 1 < width ? x0 + 1 : x0;
  const y1 = y0 + 1 < height ? y0 + 1 : y0;
  const ax = fx - x0;
  const ay = fy - y0;
  const i00 = (y0 * width + x0) * channels;
  const i10 = (y0 * width + x1) * channels;
  const i01 = (y1 * width + x0) * channels;
  const i11 = (y1 * width + x1) * channels;
  for (let c = 0; c < 3; c++) {
    const top = src[i00 + c] + (src[i10 + c] - src[i00 + c]) * ax;
    const bottom = src[i01 + c] + (src[i11 + c] - src[i01 + c]) * ax;
    out[c] = top + (bottom - top) * ay;
  }
}

/**
 * Linear display light -> 8-bit sRGB through a 16384-step table with linear
 * interpolation: within half a level of the formula everywhere.
 */
function encoder() {
  const steps = 16384;
  const table = Float64Array.from({ length: steps + 1 }, (_, i) => linearToSrgb(i / steps) * 255);
  const level = (v) => {
    if (!(v > 0)) return 0;
    if (v >= 1) return 255;
    const p = v * steps;
    const i = p | 0;
    return table[i] + (table[i + 1] - table[i]) * (p - i);
  };
  const encode = (v) => Math.round(level(v));
  // The encoded value before rounding (0..1), which a filter takes.
  encode.unrounded = (v) => level(v) / 255;
  return encode;
}

/**
 * Render an edit. `src` is the upright source, interleaved: 8-bit sRGB
 * (a JPEG and the like) or, with `linear`, 16-bit linear RGB from the RAW
 * develop. `channels` is 3 or 4 (the fourth ignored); `lut` the filter's,
 * when the edit has one. Returns `{ data, width, height }`, 8-bit sRGB RGB.
 *
 * Two passes over the output, sampling the source each time, so there is no
 * full-size intermediate: memory is the source, the 3-byte output and, when
 * the edit needs them, three 2-byte detail planes of the output size.
 */
function renderEdit(src, width, height, channels, params, { maxPixels = Infinity, linear = false, exposureBias = 0, lut = null, retouchBudgetBytes = Infinity } = {}) {
  const filter = filterStep(params, lut);
  // The retouch first, on the source itself (handed to this render, not shared);
  // a spot past `retouchBudgetBytes` throws RETOUCH_TOO_LARGE.
  if (localWork.hasRetouch(params)) {
    localWork.retouchSource(src, width, height, channels, params, linear ? 65535 : 255, { budgetBytes: retouchBudgetBytes });
  }
  // The masks, evaluated at each output pixel's source point.
  const masks = localWork.compileMasks(params.masks, width, height);
  const loc = masks ? new Float64Array(localWork.LOCAL_KEYS.length) : null;
  let atX = 0;
  let atY = 0;
  const out = outputSize(params, width, height, { maxPixels });
  const map = inverseMapper(params, width, height, out);
  const prep = prepare(params, { linear, exposureBias });
  const scale = linear ? 65535 : 255;
  const n = out.width * out.height;
  const px = [0, 0, 0];
  const plain = !hasGeometry(params) && out.width === width && out.height === height;
  // Whole 8-bit values decode through a table; a sample between pixels by the formula.
  const table = linear ? null : Float64Array.from({ length: 256 }, (_, i) => srgbToLinear(i / 255));
  const sample = (x, y) => {
    if (plain) {
      atX = x + 0.5;
      atY = y + 0.5;
      const s = (y * width + x) * channels;
      if (table) {
        px[0] = table[src[s]]; px[1] = table[src[s + 1]]; px[2] = table[src[s + 2]];
        return;
      }
      px[0] = src[s]; px[1] = src[s + 1]; px[2] = src[s + 2];
    } else {
      const p = map(x + 0.5, y + 0.5);
      atX = p.x;
      atY = p.y;
      sampleBilinear(src, width, height, channels, p.x, p.y, px);
    }
    px[0] = decode(prep, px[0] / scale); px[1] = decode(prep, px[1] / scale); px[2] = decode(prep, px[2] / scale);
  };
  const encode = encoder();
  const rgb = [0, 0, 0];

  let level = null;
  let clarityBlur = null;
  let sharpenBlur = null;
  if (usesDetail(prep)) {
    level = new Int16Array(n);
    for (let y = 0, i = 0; y < out.height; y++) {
      for (let x = 0; x < out.width; x++, i++) {
        sample(x, y);
        level[i] = quantLevel(luminance(px[0], px[1], px[2]));
      }
    }
    const sigmas = detailSigmas(Math.min(width, height), out.width / out.crop.width);
    const scratch = new Int16Array(n);
    clarityBlur = Int16Array.from(level);
    blurPlane(clarityBlur, scratch, out.width, out.height, sigmas.clarity);
    if (prep.sharpen) {
      sharpenBlur = Int16Array.from(level);
      blurPlane(sharpenBlur, scratch, out.width, out.height, sigmas.sharpen);
    }
  }

  const data = Buffer.alloc(n * 3);
  for (let y = 0, i = 0; y < out.height; y++) {
    for (let x = 0; x < out.width; x++, i++) {
      sample(x, y);
      const dc = level ? (level[i] - clarityBlur[i]) / LEVEL_SCALE : 0;
      const ds = sharpenBlur ? (level[i] - sharpenBlur[i]) / LEVEL_SCALE : 0;
      const here = masks && localWork.localAt(masks, atX, atY, loc) ? loc : null;
      outputPixel(prep, scenePixel(prep, px[0], px[1], px[2], dc, ds, rgb, here), localBoost(here));
      const o = i * 3;
      if (filter) {
        rgb[0] = encode.unrounded(rgb[0]); rgb[1] = encode.unrounded(rgb[1]); rgb[2] = encode.unrounded(rgb[2]);
        filter(rgb);
        data[o] = Math.round(clamp01(rgb[0]) * 255);
        data[o + 1] = Math.round(clamp01(rgb[1]) * 255);
        data[o + 2] = Math.round(clamp01(rgb[2]) * 255);
        continue;
      }
      data[o] = encode(rgb[0]);
      data[o + 1] = encode(rgb[1]);
      data[o + 2] = encode(rgb[2]);
    }
  }
  return { data, width: out.width, height: out.height };
}

// --------------------------------------------------------------- auto tone

/**
 * Levels of a picture for Auto tone, from its linear luminances (after the
 * RAW baseline): percentiles in EV, and the share at white (`white`: the
 * luminance of white, 1 for a JPEG, the baseline for a RAW). The browser
 * measures its base image; only the resulting slider values are saved.
 */
function toneStats(luminances, white = 1) {
  const levels = Float64Array.from(luminances, (y) => levelOf(y)).sort();
  const at = (q) => levels[Math.min(levels.length - 1, Math.max(0, Math.floor(q * (levels.length - 1))))];
  let clipped = 0;
  for (let i = 0; i < luminances.length; i++) if (luminances[i] >= AUTO.clipLevel * white) clipped++;
  return {
    p005: at(0.005), p10: at(0.1), p50: at(0.5), p99: at(0.99), p995: at(0.995),
    clipped: luminances.length ? clipped / luminances.length : 0,
  };
}

// Auto tone, by name (the browser's copy is pinned to these by the fixtures).
const AUTO = Object.freeze({
  // A luminance from this share of white counts as clipped.
  clipLevel: 0.999,
  // Exposure only goes up, for a dark picture with headroom: until the median
  // is medianFloor EV under middle grey or the brightest half percent is
  // `headroom` EV under white, by no more than exposureMax.
  headroom: 0.3,
  medianFloor: 1.25,
  exposureMax: 1.5,
  // A RAW is taken down when more than clipShare of it has clipped: EV per share, at most darkenMax.
  clipShare: 0.02,
  darkenGain: 10,
  darkenMax: 1,
  // Highlights come down with the share at white: per share above clipFloor.
  clipFloor: 0.002,
  highlightsGain: 10,
  highlightsMax: 0.4,
  // Shadows open when the darkest tenth lies deeper than shadowDepth EV under middle grey.
  shadowDepth: 4.5,
  shadowsSpan: 3,
  shadowsMax: 0.4,
  // A little contrast for a flat picture (under flatRange EV between the
  // tenth and the 99th percentile) whose middle is near middle grey.
  flatRange: 4,
  contrastGain: 0.2,
  contrastMax: 0.1,
  middleRange: 1.5,
  // Whites take what is left of the headroom.
  whitesSpan: 3,
  whitesMax: 0.3,
});

/**
 * One-click tone that does no harm (the "do not brighten what already
 * clips" rule after RapidRAW's auto adjust; the rest is ours). It works from
 * percentiles: exposure goes up only for a dark picture with headroom, and
 * never down on a JPEG, whose clipped white has nothing to bring back; a
 * high-key or a low-key picture stays what it is; contrast and whites move
 * only for a flat one. Blacks are put back to 0. Plain slider values;
 * nothing else is stored.
 */
function autoTone(stats, { linear = false } = {}) {
  const clampTo = (v, min, max) => Math.min(max, Math.max(min, v));
  const white = linear ? RAW_BASELINE_EV : 0;
  const room = white - AUTO.headroom - stats.p995;
  let exposure = clampTo(Math.min(room, LOG_G0 - AUTO.medianFloor - stats.p50), 0, AUTO.exposureMax);
  if (linear && stats.clipped > AUTO.clipShare) exposure = -clampTo(AUTO.darkenGain * (stats.clipped - AUTO.clipShare), 0, AUTO.darkenMax);
  const highlights = -clampTo(AUTO.highlightsGain * (stats.clipped - AUTO.clipFloor), 0, AUTO.highlightsMax);
  const shadows = clampTo(((LOG_G0 - AUTO.shadowDepth) - (stats.p10 + exposure)) / AUTO.shadowsSpan, 0, AUTO.shadowsMax);
  const middle = Math.abs(stats.p50 + exposure - LOG_G0) <= AUTO.middleRange;
  const contrast = middle ? clampTo(AUTO.contrastGain * (1 - (stats.p99 - stats.p10) / AUTO.flatRange), 0, AUTO.contrastMax) : 0;
  const whites = clampTo((room - exposure) / AUTO.whitesSpan, 0, AUTO.whitesMax);
  const round = (v) => Math.round(v * 100) + 0;
  return {
    exposure: Math.round(exposure * 100) / 100 + 0,
    contrast: round(contrast),
    highlights: round(highlights),
    shadows: round(shadows),
    whites: round(whites),
    blacks: 0,
  };
}

// What other modules read, and what the tests and the fixture generator pin for
// the browser's copy (the reference pixel, the auto tone, the blur, the levels).
module.exports = {
  LIMITS,
  TUNING,
  LOCAL_WB,
  AUTO,
  LUMA,
  MIN_LEVEL,
  SLIDERS,
  STRAIGHTEN_MAX,
  MIN_CROP,
  TONE_KEYS,
  GEOMETRY_KEYS,
  PARTS,
  DEFAULT_PARAMS,
  G0,
  RAW_BASELINE_EV,
  LEVEL_SCALE,
  validateEditParams,
  isIdentity,
  hasGeometry,
  canonicalJson,
  parseStoredParams,
  mergeParts,
  presetParams,
  effectiveCrop,
  outputSize,
  inverseMapper,
  mapPointToFrame,
  mapPointToEdited,
  mapPointFromEdited,
  srgbToLinear,
  whiteBalanceMatrix,
  fitSigmoid,
  prepare,
  referencePixel,
  applyLut,
  detailSigmas,
  quantLevel,
  boxesForGauss,
  blurPlane,
  renderEdit,
  toneStats,
  autoTone,
};
