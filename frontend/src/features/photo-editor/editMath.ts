/**
 * The photo editor's parameter model and math (issue 2619): the TypeScript
 * copy of backend/src/utils/photoEditMath.js, which the server renders with.
 * Both are pinned to the same fixtures
 * (backend/__tests__/fixtures/photoEditMath.fixtures.json); a change to the
 * math goes into both files, the GLSL in shader.ts and the fixtures.
 */

import { type Mask, type RedEye, type Spot, masksUseDetail } from './editLocal';

export interface CropRect { x: number; y: number; w: number; h: number }
/** A film look in an edit: the filter, its LUT's content hash, the strength (1..100 %). */
export interface FilterRef { id: string; lut: string; amount: number }
/** A filter's 3D LUT: `size` points per axis, RGB 0..1, red fastest, then green, then blue. */
export interface Lut { size: number; data: Float32Array }

export interface EditParams {
  v: 1;
  rotate: 0 | 90 | 180 | 270;
  flipH: boolean;
  flipV: boolean;
  straighten: number;
  crop: CropRect | null;
  exposure: number;
  contrast: number;
  highlights: number;
  shadows: number;
  whites: number;
  blacks: number;
  temperature: number;
  tint: number;
  vibrance: number;
  saturation: number;
  clarity: number;
  sharpen: number;
  bw: boolean;
  /** Camera RAW only: noise reduction in the develop. */
  nr: number;
  /** Camera RAW only: developed with the default look even without other changes. */
  develop: boolean;
  filter: FilterRef | null;
  /** Local work (editLocal.ts): masks with their own sliders, healed or cloned spots, red eyes. */
  masks: Mask[];
  spots: Spot[];
  redEye: RedEye[];
}

export type SliderKey = 'exposure' | 'contrast' | 'highlights' | 'shadows' | 'whites' | 'blacks'
  | 'temperature' | 'tint' | 'vibrance' | 'saturation' | 'clarity' | 'sharpen' | 'nr';

/** [min, max, decimals], as the server validates them. */
export const SLIDERS: Record<SliderKey, [number, number, number]> = {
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
  nr: [0, 100, 0],
};
export const STRAIGHTEN_MAX = 45;
export const MIN_CROP = 0.02;
export const TONE_KEYS = [...Object.keys(SLIDERS), 'bw', 'develop', 'filter'] as Array<SliderKey | 'bw' | 'develop' | 'filter'>;
export const GEOMETRY_KEYS = ['rotate', 'flipH', 'flipV', 'straighten', 'crop'] as const;
/**
 * What a copy can carry: light, colour and detail (the filter with them), the
 * crop and turns, the filter alone, the masks, and the retouch (spots and red eyes).
 */
export type EditPart = 'tone' | 'geometry' | 'filter' | 'masks' | 'retouch';
export const PARTS: EditPart[] = ['tone', 'geometry', 'filter', 'masks', 'retouch'];
const LOCAL_LISTS = ['masks', 'spots', 'redEye'] as const;

export const DEFAULT_PARAMS: EditParams = Object.freeze({
  v: 1,
  rotate: 0,
  flipH: false,
  flipV: false,
  straighten: 0,
  crop: null,
  exposure: 0,
  contrast: 0,
  highlights: 0,
  shadows: 0,
  whites: 0,
  blacks: 0,
  temperature: 0,
  tint: 0,
  vibrance: 0,
  saturation: 0,
  clarity: 0,
  sharpen: 0,
  bw: false,
  nr: 0,
  develop: false,
  filter: null,
  masks: Object.freeze([]) as unknown as Mask[],
  spots: Object.freeze([]) as unknown as Spot[],
  redEye: Object.freeze([]) as unknown as RedEye[],
}) as EditParams;

/** Stored parameters (or none, or some of them) as a full set. */
export const toParams = (stored: Partial<EditParams> | null | undefined): EditParams => (
  stored ? { ...DEFAULT_PARAMS, ...stored } : { ...DEFAULT_PARAMS }
);

const roundTo = (value: number, decimals: number) => {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor + 0;
};
export const clampTo = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

/** A slider value as the server stores it: in range and rounded. */
export function normalizeSlider(key: SliderKey, value: number): number {
  const [min, max, decimals] = SLIDERS[key];
  return roundTo(clampTo(Number.isFinite(value) ? value : 0, min, max), decimals);
}

/** A filter as the server stores it: a whole percentage; at 0 % no filter. */
export function normalizeFilter(filter: FilterRef | null): FilterRef | null {
  if (!filter) return null;
  const amount = roundTo(clampTo(Number.isFinite(filter.amount) ? filter.amount : 0, 0, 100), 0);
  return amount ? { id: filter.id, lut: filter.lut, amount } : null;
}

/** True when the params change nothing (saved as no edit). */
export function isIdentity(params: EditParams | null | undefined): boolean {
  if (!params) return true;
  return (Object.keys(DEFAULT_PARAMS) as Array<keyof EditParams>).every((key) => {
    if (key === 'crop' || key === 'filter') return !params[key];
    if ((LOCAL_LISTS as readonly string[]).includes(key)) return !(params[key] as unknown[] | undefined)?.length;
    return params[key] === DEFAULT_PARAMS[key];
  });
}

/** `source` with the parts of `from` that a copy carries: 'tone', 'geometry', 'filter', 'masks' and/or 'retouch'. */
export function mergeParts(source: EditParams | null, from: EditParams, parts: EditPart[]): EditParams {
  const out: EditParams = { ...DEFAULT_PARAMS, ...(source || {}) };
  const target = out as unknown as Record<string, unknown>;
  const fromAll = from as unknown as Record<string, unknown>;
  const defaults = DEFAULT_PARAMS as unknown as Record<string, unknown>;
  const copy = (key: string) => {
    const value = fromAll[key];
    if ((key === 'crop' || key === 'filter') && value) return { ...(value as object) };
    return value ?? defaults[key];
  };
  if (parts.includes('tone')) for (const key of TONE_KEYS) target[key] = copy(key);
  if (parts.includes('geometry')) for (const key of GEOMETRY_KEYS) target[key] = copy(key);
  if (parts.includes('filter')) target.filter = copy('filter');
  // Deep copies: an edit never shares a mask or a spot with another.
  const copyList = (key: string) => JSON.parse(JSON.stringify(fromAll[key] || []));
  if (parts.includes('masks')) target.masks = copyList('masks');
  if (parts.includes('retouch')) { target.spots = copyList('spots'); target.redEye = copyList('redEye'); }
  return out;
}

// ---------------------------------------------------------------- geometry

export interface Size { width: number; height: number }
export interface PixelRect { left: number; top: number; width: number; height: number }

export function frameSize(params: EditParams, width: number, height: number): Size {
  return params.rotate % 180 === 0 ? { width, height } : { width: height, height: width };
}

/** The crop actually rendered, in frame pixels: shrunk about its centre until it lies on the straightened image. */
export function effectiveCrop(params: EditParams, width: number, height: number): PixelRect {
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
  const back = (x: number, y: number) => ({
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

export interface OutputSize extends Size { crop: PixelRect }

export function outputSize(params: EditParams, width: number, height: number, { maxPixels = Infinity } = {}): OutputSize {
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

/** Output pixel position -> upright source pixel position. */
export function inverseMapper(params: EditParams, width: number, height: number, out: OutputSize) {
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
  return (ox: number, oy: number) => {
    let x = crop.left + ox * sx;
    let y = crop.top + oy * sy;
    const rx = fcx + (x - fcx) * cos - (y - fcy) * sin;
    const ry = fcy + (x - fcx) * sin + (y - fcy) * cos;
    x = rx;
    y = ry;
    if (params.flipH) x = frame.width - x;
    if (params.flipV) y = frame.height - y;
    if (rotate === 90) return { x: y, y: height - x };
    if (rotate === 180) return { x: width - x, y: height - y };
    if (rotate === 270) return { x: width - y, y: x };
    return { x, y };
  };
}

/**
 * The inverse map as an affine matrix [a, b, c, d, e, f]: source = (a*ox + b*oy + c, d*ox + e*oy + f).
 * It is affine by construction (crop, rotations, flips), which is what lets
 * the shader take it as two vectors.
 */
export function inverseAffine(params: EditParams, width: number, height: number, out: OutputSize): number[] {
  const map = inverseMapper(params, width, height, out);
  const o = map(0, 0);
  const x = map(1, 0);
  const y = map(0, 1);
  return [x.x - o.x, y.x - o.x, o.x, x.y - o.y, y.y - o.y, o.y];
}

/** A point of the upright source (fractions) in the frame after the turn, the flips and the straighten: frame pixels, before the crop. */
export function mapPointToFrame(params: EditParams, width: number, height: number, point: { x: number; y: number }) {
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

/** A point of the upright source (fractions) on the edited image (fractions, may fall outside 0..1): the server's mapPointToEdited. */
export function mapPointToEdited(params: EditParams, width: number, height: number, point: { x: number; y: number }) {
  const at = mapPointToFrame(params, width, height, point);
  const crop = effectiveCrop(params, width, height);
  return { x: (at.x - crop.left) / crop.width, y: (at.y - crop.top) / crop.height };
}

/** The inverse: fractions of the edited image -> fractions of the upright source (the server's mapPointFromEdited). */
export function mapPointFromEdited(params: EditParams, width: number, height: number, point: { x: number; y: number }) {
  const out: OutputSize = { width: 1, height: 1, crop: effectiveCrop(params, width, height) };
  const p = inverseMapper(params, width, height, out)(point.x, point.y);
  return { x: p.x / width, y: p.y / height };
}

// ------------------------------------------------------------ light, colour
//
// The same scene-referred pipeline as the server (photoEditMath.js, which
// says where each idea comes from). Keep the two in step; the fixtures
// catch a drift.

export const G0 = 0.1845;
const LOG_G0 = Math.log2(G0);
export const RAW_BASELINE_EV = 0.7;
export const MIN_LEVEL = 2 ** -16;
export const LUMA = [0.2126, 0.7152, 0.0722] as const;

/**
 * The numbers of the light and colour steps, by name: the server's
 * (photoEditMath.js TUNING, pinned by the fixtures). The shader is written
 * from these, so it cannot drift from them.
 */
export const TUNING = {
  // The sRGB transfer curve.
  srgb: { cut: 0.04045, slope: 12.92, offset: 0.055, gamma: 2.4, linearCut: 0.0031308 },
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
  detailShadowGate: [-11, -8],
  detailWhiteGate: [0.9, 1],
  // Shadows and highlights: EV at the slider's end, and their zones in EV from middle grey.
  zoneGain: 1.5,
  highlightZone: [0, 3],
  // Highlights to the left on a JPEG fade out over this many EV below white.
  highlightTaper: 1,
  shadowZone: [-5, 0],
  shadowFloor: [-12, -8.5],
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
  vibranceFade: [0.05, 0.75],
  skinHue: 25,
  skinWidth: 15,
  // Where the JPEG shoulder starts.
  shoulderKnee: 0.8,
  // White balance: mired and Duv per slider unit, and the range the light stays in.
  temperatureMired: 1.1,
  tintDuv: 0.0003,
  miredRange: [40, 600],
} as const;
const T = TUNING;

export const clamp01 = (v: number) => (v < 0 ? 0 : v > 1 ? 1 : v);
export const srgbToLinear = (c: number) => (c <= T.srgb.cut ? c / T.srgb.slope : ((c + T.srgb.offset) / (1 + T.srgb.offset)) ** T.srgb.gamma);
export const linearToSrgb = (l: number) => (l <= T.srgb.linearCut ? T.srgb.slope * l : (1 + T.srgb.offset) * l ** (1 / T.srgb.gamma) - T.srgb.offset);
const smoothstep = (a: number, b: number, x: number) => {
  const t = clamp01((x - a) / (b - a));
  return t * t * (3 - 2 * t);
};
const luminance = (r: number, g: number, b: number) => LUMA[0] * r + LUMA[1] * g + LUMA[2] * b;

type Mat3 = number[];
const SRGB_TO_XYZ: Mat3 = [0.4124564, 0.3575761, 0.1804375, 0.2126729, 0.7151522, 0.0721750, 0.0193339, 0.1191920, 0.9503041];
const BRADFORD: Mat3 = [0.8951, 0.2664, -0.1614, -0.7502, 1.7135, 0.0367, 0.0389, -0.0685, 1.0296];

function multiply3(a: Mat3, b: Mat3): Mat3 {
  const out = new Array<number>(9);
  for (let r = 0; r < 3; r++) {
    for (let c = 0; c < 3; c++) out[r * 3 + c] = a[r * 3] * b[c] + a[r * 3 + 1] * b[3 + c] + a[r * 3 + 2] * b[6 + c];
  }
  return out;
}
function invert3(m: Mat3): Mat3 {
  const [a, b, c, d, e, f, g, h, i] = m;
  const A = e * i - f * h; const B = -(d * i - f * g); const C = d * h - e * g;
  const det = a * A + b * B + c * C;
  return [A, -(b * i - c * h), b * f - c * e, B, a * i - c * g, -(a * f - c * d), C, -(a * h - b * g), a * e - b * d].map((v) => v / det);
}
const apply3 = (m: Mat3, v: number[]) => [m[0] * v[0] + m[1] * v[1] + m[2] * v[2], m[3] * v[0] + m[4] * v[1] + m[5] * v[2], m[6] * v[0] + m[7] * v[1] + m[8] * v[2]];
const XYZ_TO_SRGB = invert3(SRGB_TO_XYZ);
const BRADFORD_INV = invert3(BRADFORD);

function planckianXy(kelvin: number): [number, number] {
  const t = Math.min(25000, Math.max(1667, kelvin));
  const x = t <= 4000
    ? -0.2661239e9 / t ** 3 - 0.2343589e6 / t ** 2 + 0.8776956e3 / t + 0.179910
    : -3.0258469e9 / t ** 3 + 2.1070379e6 / t ** 2 + 0.2226347e3 / t + 0.240390;
  const y = t <= 2222 ? -1.1063814 * x ** 3 - 1.34811020 * x ** 2 + 2.18555832 * x - 0.20219683
    : t <= 4000 ? -0.9549476 * x ** 3 - 1.37418593 * x ** 2 + 2.09137015 * x - 0.16748867
      : 3.0817580 * x ** 3 - 5.87338670 * x ** 2 + 3.75112997 * x - 0.37001483;
  return [x, y];
}
const toUv = ([x, y]: number[]) => [4 * x / (-2 * x + 12 * y + 3), 6 * y / (-2 * x + 12 * y + 3)];
const toXy = ([u, v]: number[]) => [3 * u / (2 * u - 8 * v + 4), 2 * v / (2 * u - 8 * v + 4)];

function lightXy(mired: number, duv: number) {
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

export function whiteBalanceMatrix(temperature: number, tint: number): Mat3 {
  if (!temperature && !tint) return [1, 0, 0, 0, 1, 0, 0, 0, 1];
  const reference = 1e6 / 6504;
  const mired = Math.min(T.miredRange[1], Math.max(T.miredRange[0], reference - T.temperatureMired * temperature));
  const cone = (xy: number[]) => apply3(BRADFORD, [xy[0] / xy[1], 1, (1 - xy[0] - xy[1]) / xy[1]]);
  const from = cone(lightXy(mired, T.tintDuv * tint));
  const to = cone(lightXy(reference, 0));
  const scale = [to[0] / from[0], 0, 0, 0, to[1] / from[1], 0, 0, 0, to[2] / from[2]];
  const m = multiply3(XYZ_TO_SRGB, multiply3(BRADFORD_INV, multiply3(scale, multiply3(BRADFORD, SRGB_TO_XYZ))));
  const white = apply3(m, [1, 1, 1]);
  const norm = luminance(white[0], white[1], white[2]);
  return m.map((v) => v / norm);
}

interface Sigmoid { n: number; phi: number; e: number }
/** A mask's temperature and tint as gains per channel, in EV at the slider's end: the server's LOCAL_WB. */
export const LOCAL_WB = Object.freeze(Object.fromEntries((
  [['temperature', [100, 0]], ['tint', [0, 100]]] as Array<[string, [number, number]]>
).map(([key, [t, n]]) => [key, apply3(whiteBalanceMatrix(t, n), [1, 1, 1]).map((v) => Math.log2(v))]))) as Readonly<Record<'temperature' | 'tint', number[]>>;
const clampUnit = (v: number) => (v < -1 ? -1 : v > 1 ? 1 : v);

export function fitSigmoid(contrast = 1.5, black = 0.000152): Sigmoid {
  const ratio = (G0 * (1 - black)) / (black * (1 - G0));
  const fit = (n: number) => {
    const phi = G0 / (ratio ** (1 / n) - 1);
    return { n, phi, e: (G0 + phi) ** n * (1 - G0) / G0 };
  };
  const first = fit(contrast);
  return fit(contrast * (G0 + first.phi) / G0);
}
export const RAW_SIGMOID = fitSigmoid();
const sigmoid = (x: number, s: Sigmoid) => {
  const p = (Math.max(0, x) + s.phi) ** s.n;
  return p / (p + s.e);
};

export function detailSigmas(sourceShortSide: number, outPerSource = 1) {
  return { clarity: Math.max(1, 0.015 * sourceShortSide * outPerSource), sharpen: 1 };
}
const limiter = (d: number, s: number) => d / (1 + (d / s) * (d / s));
const coring = (d: number, t: number) => (d * d) / (d * d + t * t);
const levelOf = (y: number) => Math.log2(Math.max(y, MIN_LEVEL));

export interface Prepared {
  linear: boolean;
  baseline: number;
  matrix: Mat3;
  clarity: number;
  sharpen: number;
  shadows: number;
  highlights: number;
  /** Contrast slider / 100: a mask's contrast is added to it. */
  contrast: number;
  gamma: number;
  whites: number;
  blacks: number;
  saturation: number;
  vibrance: number;
  bw: boolean;
  whiteLevel: number;
  blackLevel: number;
  /** White among the tonal zones (EV from middle grey), before contrast. */
  whiteZone: number;
  /** White's luminance after exposure and contrast, and the lift of black that fades out there. */
  whiteLight: number;
  lift: number;
  /** Where the shoulder ends: for neutrals, and for the strongest colour. */
  shoulder: number;
  shoulderColour: number;
  /** The masks need the detail planes. */
  localDetail: boolean;
}

const contrastLuminance = (prep: Prepared, y: number) => (prep.gamma === 1 || y <= 0 ? y : G0 * (y / G0) ** prep.gamma);

export function prepare(params: EditParams, { linear = false, exposureBias = 0 } = {}): Prepared {
  const exposure = 2 ** params.exposure;
  const matrix = whiteBalanceMatrix(params.temperature, params.tint).map((v) => v * exposure);
  const prep: Prepared = {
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
    localDetail: masksUseDetail(params.masks),
  };
  const white = apply3(matrix, [prep.baseline, prep.baseline, prep.baseline]);
  const whiteLuminance = luminance(white[0], white[1], white[2]);
  prep.whiteZone = levelOf(whiteLuminance) - LOG_G0;
  prep.whiteLevel = levelOf(contrastLuminance(prep, whiteLuminance));
  prep.blackLevel = prep.whiteLevel - T.blackRange;
  prep.whiteLight = 2 ** prep.whiteLevel;
  prep.lift = prep.blacks > 0 ? Math.min(T.blacksLift * prep.blacks, 0.5 * prep.whiteLight) : 0;
  if (!linear) {
    const peak = (probe: number[]) => Math.max(...scenePixel(prep, probe[0], probe[1], probe[2], 0, 0));
    prep.shoulder = Math.max(1, peak([1, 1, 1]));
    prep.shoulderColour = Math.max(prep.shoulder, ...[[1, 0, 0], [0, 1, 0], [0, 0, 1], [1, 1, 0], [1, 0, 1], [0, 1, 1]].map(peak));
  }
  return prep;
}

function skinWeight(r: number, g: number, b: number) {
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

/** The server's scenePixel; `loc` the masks' local sliders at the pixel (editLocal LOCAL_KEYS order) or null. */
export function scenePixel(
  prep: Prepared, r0: number, g0: number, b0: number, dc: number, ds: number, result: number[] = [0, 0, 0], loc: ArrayLike<number> | null = null,
) {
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
  if (gamma !== 1) {
    y = luminance(r, g, b);
    if (y > 0) {
      const gain = (G0 * (y / G0) ** gamma) / y;
      r *= gain; g *= gain; b *= gain;
    }
  }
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

/** The server's outputPixel; `boost` how far a mask's local exposure lifted white (2^EV, 1 without). */
export function outputPixel(prep: Prepared, rgb: number[], boost = 1) {
  let r = rgb[0];
  let g = rgb[1];
  let b = rgb[2];
  if (prep.linear) {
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

const decode = (prep: Prepared, v: number) => (prep.linear ? v * prep.baseline : srgbToLinear(v));

/**
 * The filter's LUT at `rgb` (sRGB encoded, 0..1), trilinear, mixed by
 * `amount` (0..1), in place: the last step, on the display-referred picture
 * (the server's applyLut, which says why there).
 */
export function applyLut(lut: Lut, amount: number, rgb: number[]): number[] {
  const n = lut.size;
  const last = n - 1;
  const data = lut.data;
  const at = (v: number): [number, number] => {
    const p = (v < 0 ? 0 : v > 1 ? 1 : v) * last;
    const i = p >= last ? last - 1 : Math.floor(p);
    return [i, p - i];
  };
  const [r0, fr] = at(rgb[0]);
  const [g0, fg] = at(rgb[1]);
  const [b0, fb] = at(rgb[2]);
  for (let c = 0; c < 3; c++) {
    const v = (r: number, g: number, b: number) => data[((b * n + g) * n + r) * 3 + c];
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

/** The shoulder's boost for a pixel's local sliders (outputPixel). */
export const localBoost = (loc: ArrayLike<number> | null) => (loc && loc[0] > 0 ? 2 ** loc[0] : 1);

export function referencePixel(
  rgb: number[], params: EditParams,
  { dc = 0, ds = 0, linear = false, exposureBias = 0, prep, lut, loc = null }: {
    dc?: number; ds?: number; linear?: boolean; exposureBias?: number; prep?: Prepared; lut?: Lut | null; loc?: ArrayLike<number> | null;
  } = {},
): [number, number, number] {
  const p = prep || prepare(params, { linear, exposureBias });
  const out = outputPixel(p, scenePixel(p, decode(p, rgb[0]), decode(p, rgb[1]), decode(p, rgb[2]), dc, ds, [0, 0, 0], loc), localBoost(loc));
  const encoded: [number, number, number] = [linearToSrgb(clamp01(out[0])), linearToSrgb(clamp01(out[1])), linearToSrgb(clamp01(out[2]))];
  if (params.filter && lut) applyLut(lut, params.filter.amount / 100, encoded);
  return encoded;
}

// ------------------------------------------------------------- blur, detail

export function boxesForGauss(sigma: number): number[] {
  const n = 3;
  const ideal = Math.sqrt((12 * sigma * sigma / n) + 1);
  let wl = Math.floor(ideal);
  if (wl % 2 === 0) wl--;
  const wu = wl + 2;
  const m = Math.round((12 * sigma * sigma - n * wl * wl - 4 * n * wl - 3 * n) / (-4 * wl - 4));
  return Array.from({ length: n }, (_, i) => (i < m ? wl : wu));
}

type Plane = Int16Array | Uint16Array;
function boxPass(src: Plane, dst: Plane, width: number, height: number, radius: number, horizontal: boolean) {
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

export function blurPlane(plane: Plane, scratch: Plane, width: number, height: number, sigma: number) {
  for (const size of boxesForGauss(sigma)) {
    const radius = (size - 1) / 2;
    boxPass(plane, scratch, width, height, radius, true);
    boxPass(scratch, plane, width, height, radius, false);
  }
}

export const LEVEL_SCALE = 1024;
const quantLevel = (y: number) => Math.max(-32768, Math.min(32767, Math.round(levelOf(y) * LEVEL_SCALE)));

/**
 * The base image as linear light (RGB float), from 8-bit sRGB RGBA or, for a
 * RAW develop, 16-bit linear RGB. What the textures and the statistics are
 * made from.
 */
export function linearPixels(source: { rgba?: Uint8ClampedArray | Uint8Array; rgb16?: Uint16Array }, count: number): Float32Array {
  const out = new Float32Array(count * 3);
  if (source.rgb16) {
    for (let i = 0; i < count * 3; i++) out[i] = source.rgb16[i] / 65535;
    return out;
  }
  const table = Float32Array.from({ length: 256 }, (_, i) => srgbToLinear(i / 255));
  const rgba = source.rgba as Uint8ClampedArray;
  for (let i = 0, o = 0; i < count; i++, o += 4) {
    out[i * 3] = table[rgba[o]];
    out[i * 3 + 1] = table[rgba[o + 1]];
    out[i * 3 + 2] = table[rgba[o + 2]];
  }
  return out;
}

/**
 * The detail texture of the base image: its log luminance (EV) and the
 * clarity and sharpening blurs of it, as R, G, B floats. Built once a photo,
 * with the server's integer blur.
 */
export function detailTexture(linear: Float32Array, width: number, height: number): Float32Array {
  const n = width * height;
  const level = new Int16Array(n);
  for (let i = 0; i < n; i++) level[i] = quantLevel(luminance(linear[i * 3], linear[i * 3 + 1], linear[i * 3 + 2]));
  const sigmas = detailSigmas(Math.min(width, height));
  const scratch = new Int16Array(n);
  const clarity = Int16Array.from(level);
  blurPlane(clarity, scratch, width, height, sigmas.clarity);
  const sharpen = Int16Array.from(level);
  blurPlane(sharpen, scratch, width, height, sigmas.sharpen);
  const out = new Float32Array(n * 4);
  for (let i = 0; i < n; i++) {
    out[i * 4] = level[i] / LEVEL_SCALE;
    out[i * 4 + 1] = clarity[i] / LEVEL_SCALE;
    out[i * 4 + 2] = sharpen[i] / LEVEL_SCALE;
    out[i * 4 + 3] = 0;
  }
  return out;
}

// --------------------------------------------------------------- auto tone

export interface ToneStats { p005: number; p10: number; p50: number; p99: number; p995: number; clipped: number }

/** Auto tone's numbers, by name: the server's (photoEditMath.js AUTO, pinned by the fixtures). */
export const AUTO = {
  clipLevel: 0.999,
  headroom: 0.3,
  medianFloor: 1.25,
  exposureMax: 1.5,
  clipShare: 0.02,
  darkenGain: 10,
  darkenMax: 1,
  clipFloor: 0.002,
  highlightsGain: 10,
  highlightsMax: 0.4,
  shadowDepth: 4.5,
  shadowsSpan: 3,
  shadowsMax: 0.4,
  flatRange: 4,
  contrastGain: 0.2,
  contrastMax: 0.1,
  middleRange: 1.5,
  whitesSpan: 3,
  whitesMax: 0.3,
} as const;

/** Levels of a picture for Auto tone; `white` is the luminance of white (the baseline for a RAW). */
export function toneStats(luminances: ArrayLike<number>, white = 1): ToneStats {
  const levels = Float64Array.from(luminances, (y) => levelOf(y)).sort();
  const at = (q: number) => levels[Math.min(levels.length - 1, Math.max(0, Math.floor(q * (levels.length - 1))))];
  let clipped = 0;
  for (let i = 0; i < luminances.length; i++) if (luminances[i] >= AUTO.clipLevel * white) clipped++;
  return {
    p005: at(0.005), p10: at(0.1), p50: at(0.5), p99: at(0.99), p995: at(0.995),
    clipped: luminances.length ? clipped / luminances.length : 0,
  };
}

type ToneSettings = Pick<EditParams, 'exposure' | 'contrast' | 'highlights' | 'shadows' | 'whites' | 'blacks'>;

/** One-click tone that does no harm; see the server's autoTone for the rules. */
export function autoTone(stats: ToneStats, { linear = false } = {}): ToneSettings {
  const white = linear ? RAW_BASELINE_EV : 0;
  const room = white - AUTO.headroom - stats.p995;
  let exposure = clampTo(Math.min(room, LOG_G0 - AUTO.medianFloor - stats.p50), 0, AUTO.exposureMax);
  if (linear && stats.clipped > AUTO.clipShare) exposure = -clampTo(AUTO.darkenGain * (stats.clipped - AUTO.clipShare), 0, AUTO.darkenMax);
  const highlights = -clampTo(AUTO.highlightsGain * (stats.clipped - AUTO.clipFloor), 0, AUTO.highlightsMax);
  const shadows = clampTo(((LOG_G0 - AUTO.shadowDepth) - (stats.p10 + exposure)) / AUTO.shadowsSpan, 0, AUTO.shadowsMax);
  const middle = Math.abs(stats.p50 + exposure - LOG_G0) <= AUTO.middleRange;
  const contrast = middle ? clampTo(AUTO.contrastGain * (1 - (stats.p99 - stats.p10) / AUTO.flatRange), 0, AUTO.contrastMax) : 0;
  const whites = clampTo((room - exposure) / AUTO.whitesSpan, 0, AUTO.whitesMax);
  const round = (v: number) => Math.round(v * 100) + 0;
  return {
    exposure: Math.round(exposure * 100) / 100 + 0,
    contrast: round(contrast),
    highlights: round(highlights),
    shadows: round(shadows),
    whites: round(whites),
    blacks: 0,
  };
}
