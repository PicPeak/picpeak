/**
 * The photo editor's local work (issue 2619, round 5): the TypeScript copy of
 * backend/src/utils/photoEditLocal.js, which says what everything here
 * means (the source frame, the pipeline, the heal). Both are pinned to the
 * shared fixtures; change both.
 *
 * In the browser the retouch runs on the base image on the CPU before it is
 * uploaded, so the shader draws the healed picture; the masks' weights are
 * worked out here too (localTools.ts rasters them for the GPU).
 */

export type LocalKey = 'exposure' | 'contrast' | 'highlights' | 'shadows' | 'whites' | 'blacks'
  | 'temperature' | 'tint' | 'saturation' | 'clarity';
export type LocalAdjust = Record<LocalKey, number>;

export interface LinearShape { x1: number; y1: number; x2: number; y2: number }
export interface RadialShape { cx: number; cy: number; rx: number; ry: number; angle: number; feather: number }
export interface BrushStroke { erase: boolean; radius: number; feather: number; flow: number; points: number[] }
export type MaskKind = 'brush' | 'linear' | 'radial';
export interface Mask {
  id: string;
  name: string;
  kind: MaskKind;
  hidden: boolean;
  invert: boolean;
  amount: number;
  adjust: LocalAdjust;
  linear?: LinearShape;
  radial?: RadialShape;
  strokes?: BrushStroke[];
}
export interface Spot { kind: 'heal' | 'clone'; points: number[]; radius: number; feather: number; opacity: number; dx: number; dy: number }
export interface RedEye { x: number; y: number; radius: number; pupil: number; darken: number }
export interface LocalWork { masks: Mask[]; spots: Spot[]; redEye: RedEye[] }

export const LOCAL_SLIDERS: Record<LocalKey, [number, number, number]> = {
  exposure: [-4, 4, 2],
  contrast: [-100, 100, 0],
  highlights: [-100, 100, 0],
  shadows: [-100, 100, 0],
  whites: [-100, 100, 0],
  blacks: [-100, 100, 0],
  temperature: [-100, 100, 0],
  tint: [-100, 100, 0],
  saturation: [-100, 100, 0],
  clarity: [-100, 100, 0],
};
export const LOCAL_KEYS = Object.keys(LOCAL_SLIDERS) as LocalKey[];
export const MASK_KINDS: MaskKind[] = ['brush', 'linear', 'radial'];
export const SPOT_KINDS: Array<Spot['kind']> = ['heal', 'clone'];
export const CAPS = {
  masks: 8,
  strokes: 100,
  strokePoints: 500,
  points: 4000,
  spots: 100,
  spotPoints: 64,
  redEye: 20,
  name: 40,
} as const;
export const RANGES = {
  position: [-1, 2],
  radialRadius: [0.005, 2],
  brushRadius: [0.002, 0.5],
  spotRadius: [0.002, 0.08],
  eyeRadius: [0.002, 0.1],
  offset: 1,
} as const;
export const RETOUCH = {
  sweeps: 12,
  omega: 1.5,
  redness: [0.4, 0.6],
  pupilFeather: 0.3,
  darkenGain: 0.8,
} as const;

const ID = /^[a-z0-9]{1,16}$/;
const CONTROL = /[\u0000-\u001f\u007f]/;

const roundTo = (value: number, decimals: number) => {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor + 0;
};
const isFiniteNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
type Loose = Record<string, unknown>;
const isPlainObject = (value: unknown): value is Loose => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const onlyKeys = (value: Loose, allowed: string[]) => Object.keys(value).every((key) => allowed.includes(key));

// ------------------------------------------------------------- validation

type Checked<T> = { value: T; error?: undefined } | { error: string; value?: undefined };

function number(value: unknown, [min, max]: readonly [number, number] | readonly number[], decimals: number, what: string): Checked<number> {
  if (!isFiniteNumber(value) || value < min || value > max) return { error: `${what} must be a number between ${min} and ${max}` };
  return { value: roundTo(value, decimals) };
}

function pointList(value: unknown, maxPairs: number, what: string): Checked<number[]> {
  if (!Array.isArray(value) || value.length < 2 || value.length % 2 !== 0 || value.length > maxPairs * 2) {
    return { error: `${what} must be a list of 1 to ${maxPairs} x, y pairs` };
  }
  const out = new Array<number>(value.length);
  for (let i = 0; i < value.length; i++) {
    const n = number(value[i], RANGES.position, 4, what);
    if (n.error !== undefined) return n;
    out[i] = n.value;
  }
  return { value: out };
}

function validateAdjust(input: unknown): Checked<LocalAdjust> {
  if (input === undefined) return { value: Object.fromEntries(LOCAL_KEYS.map((key) => [key, 0])) as LocalAdjust };
  if (!isPlainObject(input) || !onlyKeys(input, LOCAL_KEYS)) return { error: `a mask's adjust takes only ${LOCAL_KEYS.join(', ')}` };
  const out = {} as LocalAdjust;
  for (const key of LOCAL_KEYS) {
    if (input[key] === undefined) { out[key] = 0; continue; }
    const [min, max, decimals] = LOCAL_SLIDERS[key];
    const n = number(input[key], [min, max], decimals, `a mask's ${key}`);
    if (n.error !== undefined) return n;
    out[key] = n.value;
  }
  return { value: out };
}

const MASK_KEYS = ['id', 'name', 'kind', 'hidden', 'invert', 'amount', 'adjust', 'linear', 'radial', 'strokes'];
const STROKE_KEYS = ['erase', 'radius', 'feather', 'flow', 'points'];

function validateMask(input: unknown, budget: { points: number }): Checked<Mask> {
  if (!isPlainObject(input) || !onlyKeys(input, MASK_KEYS)) return { error: `a mask takes only ${MASK_KEYS.join(', ')}` };
  if (typeof input.id !== 'string' || !ID.test(input.id)) return { error: 'a mask needs an id of 1 to 16 lower-case letters and digits' };
  if (typeof input.name !== 'string' || !input.name.trim() || input.name.length > CAPS.name || CONTROL.test(input.name)) {
    return { error: `a mask needs a name of 1 to ${CAPS.name} characters` };
  }
  if (!MASK_KINDS.includes(input.kind as MaskKind)) return { error: `a mask's kind must be ${MASK_KINDS.join(', ')}` };
  for (const key of ['hidden', 'invert']) {
    if (input[key] !== undefined && typeof input[key] !== 'boolean') return { error: `a mask's ${key} must be true or false` };
  }
  const amount = input.amount === undefined ? { value: 100 } : number(input.amount, [0, 100], 0, 'a mask\'s amount');
  if (amount.error !== undefined) return amount;
  const adjust = validateAdjust(input.adjust);
  if (adjust.error !== undefined) return adjust;
  const kind = input.kind as MaskKind;
  const mask: Mask = {
    id: input.id, name: input.name.trim(), kind, hidden: Boolean(input.hidden), invert: Boolean(input.invert),
    amount: amount.value as number, adjust: adjust.value,
  };
  for (const other of ['linear', 'radial', 'strokes']) {
    const own = { linear: 'linear', radial: 'radial', brush: 'strokes' }[kind];
    if (other !== own && input[other] !== undefined) return { error: `a ${kind} mask has no ${other}` };
  }
  if (kind === 'linear') {
    const line = input.linear;
    if (!isPlainObject(line) || !onlyKeys(line, ['x1', 'y1', 'x2', 'y2'])) return { error: 'a linear mask needs linear: { x1, y1, x2, y2 }' };
    const out = {} as LinearShape;
    for (const key of ['x1', 'y1', 'x2', 'y2'] as const) {
      const n = number(line[key], RANGES.position, 4, `a linear mask's ${key}`);
      if (n.error !== undefined) return n;
      out[key] = n.value;
    }
    if (Math.hypot(out.x2 - out.x1, out.y2 - out.y1) < 0.001) return { error: 'a linear mask\'s two ends must lie apart' };
    mask.linear = out;
  } else if (kind === 'radial') {
    const ring = input.radial;
    if (!isPlainObject(ring) || !onlyKeys(ring, ['cx', 'cy', 'rx', 'ry', 'angle', 'feather'])) {
      return { error: 'a radial mask needs radial: { cx, cy, rx, ry, angle, feather }' };
    }
    const fields: Array<[keyof RadialShape, readonly number[], number]> = [['cx', RANGES.position, 4], ['cy', RANGES.position, 4],
      ['rx', RANGES.radialRadius, 4], ['ry', RANGES.radialRadius, 4], ['angle', [-180, 180], 2], ['feather', [0, 100], 0]];
    const out = {} as RadialShape;
    for (const [key, range, decimals] of fields) {
      const n = number(ring[key], range, decimals, `a radial mask's ${key}`);
      if (n.error !== undefined) return n;
      out[key] = n.value;
    }
    mask.radial = out;
  } else {
    if (!Array.isArray(input.strokes) || input.strokes.length > CAPS.strokes) return { error: `a brush mask needs strokes: a list of at most ${CAPS.strokes}` };
    mask.strokes = [];
    for (const stroke of input.strokes as unknown[]) {
      if (!isPlainObject(stroke) || !onlyKeys(stroke, STROKE_KEYS)) return { error: `a stroke takes only ${STROKE_KEYS.join(', ')}` };
      if (stroke.erase !== undefined && typeof stroke.erase !== 'boolean') return { error: 'a stroke\'s erase must be true or false' };
      const radius = number(stroke.radius, RANGES.brushRadius, 4, 'a stroke\'s radius');
      if (radius.error !== undefined) return radius;
      const feather = number(stroke.feather, [0, 100], 0, 'a stroke\'s feather');
      if (feather.error !== undefined) return feather;
      const flow = number(stroke.flow, [1, 100], 0, 'a stroke\'s flow');
      if (flow.error !== undefined) return flow;
      const points = pointList(stroke.points, CAPS.strokePoints, 'a stroke\'s points');
      if (points.error !== undefined) return points;
      budget.points += points.value.length / 2;
      mask.strokes.push({ erase: Boolean(stroke.erase), radius: radius.value, feather: feather.value, flow: flow.value, points: points.value });
    }
  }
  return { value: mask };
}

const SPOT_KEYS = ['kind', 'points', 'radius', 'feather', 'opacity', 'dx', 'dy'];
const EYE_KEYS = ['x', 'y', 'radius', 'pupil', 'darken'];

function validateSpot(input: unknown, budget: { points: number }): Checked<Spot> {
  if (!isPlainObject(input) || !onlyKeys(input, SPOT_KEYS)) return { error: `a spot takes only ${SPOT_KEYS.join(', ')}` };
  if (!SPOT_KINDS.includes(input.kind as Spot['kind'])) return { error: `a spot's kind must be ${SPOT_KINDS.join(' or ')}` };
  const points = pointList(input.points, CAPS.spotPoints, 'a spot\'s points');
  if (points.error !== undefined) return points;
  budget.points += points.value.length / 2;
  const out = { kind: input.kind, points: points.value } as Spot;
  const fields: Array<['radius' | 'feather' | 'opacity' | 'dx' | 'dy', readonly number[], number]> = [['radius', RANGES.spotRadius, 4],
    ['feather', [0, 100], 0], ['opacity', [1, 100], 0], ['dx', [-RANGES.offset, RANGES.offset], 4], ['dy', [-RANGES.offset, RANGES.offset], 4]];
  for (const [key, range, decimals] of fields) {
    const n = number(input[key], range, decimals, `a spot's ${key}`);
    if (n.error !== undefined) return n;
    out[key] = n.value;
  }
  if (out.dx === 0 && out.dy === 0) return { error: 'a spot needs a source apart from it (dx, dy)' };
  return { value: out };
}

function validateEye(input: unknown): Checked<RedEye> {
  if (!isPlainObject(input) || !onlyKeys(input, EYE_KEYS)) return { error: `a red eye takes only ${EYE_KEYS.join(', ')}` };
  const out = {} as RedEye;
  const fields: Array<[keyof RedEye, readonly number[], number]> = [['x', RANGES.position, 4], ['y', RANGES.position, 4],
    ['radius', RANGES.eyeRadius, 4], ['pupil', [10, 100], 0], ['darken', [0, 100], 0]];
  for (const [key, range, decimals] of fields) {
    const n = number(input[key], range, decimals, `a red eye's ${key}`);
    if (n.error !== undefined) return n;
    out[key] = n.value;
  }
  return { value: out };
}

/** The server's check of the local parts: `{ masks, spots, redEye }` or `{ error }`. */
export function validateLocal({ masks, spots, redEye }: { masks?: unknown; spots?: unknown; redEye?: unknown }): LocalWork | { error: string } {
  const budget = { points: 0 };
  const list = (value: unknown, cap: number, what: string): Checked<unknown[]> => (value === undefined ? { value: [] }
    : !Array.isArray(value) || value.length > cap ? { error: `${what} must be a list of at most ${cap}` } : { value });
  const m = list(masks, CAPS.masks, 'masks');
  if (m.error !== undefined) return { error: m.error };
  const s = list(spots, CAPS.spots, 'spots');
  if (s.error !== undefined) return { error: s.error };
  const r = list(redEye, CAPS.redEye, 'redEye');
  if (r.error !== undefined) return { error: r.error };
  const out: LocalWork = { masks: [], spots: [], redEye: [] };
  for (const mask of m.value) {
    const v = validateMask(mask, budget);
    if (v.error !== undefined) return { error: v.error };
    if (out.masks.some((other) => other.id === v.value.id)) return { error: 'two masks share an id' };
    out.masks.push(v.value);
  }
  for (const spot of s.value) {
    const v = validateSpot(spot, budget);
    if (v.error !== undefined) return { error: v.error };
    out.spots.push(v.value);
  }
  for (const eye of r.value) {
    const v = validateEye(eye);
    if (v.error !== undefined) return { error: v.error };
    out.redEye.push(v.value);
  }
  if (budget.points > CAPS.points) return { error: `masks and spots may hold at most ${CAPS.points} points together` };
  return out;
}

/** The points masks and spots hold together (the cap is CAPS.points). */
export function pointCount(work: Pick<LocalWork, 'masks' | 'spots'>): number {
  let n = 0;
  for (const mask of work.masks) for (const stroke of mask.strokes || []) n += stroke.points.length / 2;
  for (const spot of work.spots) n += spot.points.length / 2;
  return n;
}

const changesPixels = (m: Mask) => !m.hidden && m.amount > 0 && LOCAL_KEYS.some((key) => m.adjust[key]);

export function hasLocalAdjustments(masks: Mask[] | undefined): boolean {
  return Boolean(masks && masks.some(changesPixels));
}

export function masksUseDetail(masks: Mask[] | undefined): boolean {
  return Boolean(masks && masks.some((m) => !m.hidden && m.amount > 0
    && (['clarity', 'highlights', 'shadows', 'whites', 'blacks'] as const).some((key) => m.adjust[key])));
}

// --------------------------------------------------------------- weights

export function falloff(q: number, feather: number): number {
  const inner = 1 - feather;
  if (q <= inner) return 1;
  if (q >= 1) return 0;
  const t = (q - inner) / feather;
  return 1 - t * t * (3 - 2 * t);
}

function segmentDistance2(px: number, py: number, ax: number, ay: number, bx: number, by: number) {
  const dx = bx - ax;
  const dy = by - ay;
  const length2 = dx * dx + dy * dy;
  let t = length2 > 0 ? ((px - ax) * dx + (py - ay) * dy) / length2 : 0;
  if (t < 0) t = 0; else if (t > 1) t = 1;
  const ex = ax + t * dx - px;
  const ey = ay + t * dy - py;
  return ex * ex + ey * ey;
}

function toPixels(points: number[], width: number, height: number): Float64Array {
  const out = new Float64Array(points.length);
  for (let i = 0; i < points.length; i += 2) {
    out[i] = points[i] * width;
    out[i + 1] = points[i + 1] * height;
  }
  return out;
}

/** The distance of (x, y) to a polyline in pixels (one point: to that point). */
export function polylineDistance(pts: ArrayLike<number>, x: number, y: number): number {
  if (pts.length === 2) return Math.hypot(x - pts[0], y - pts[1]);
  let best = Infinity;
  for (let i = 0; i + 3 < pts.length; i += 2) {
    const d = segmentDistance2(x, y, pts[i], pts[i + 1], pts[i + 2], pts[i + 3]);
    if (d < best) best = d;
  }
  return Math.sqrt(best);
}

type Weight = (x: number, y: number) => number;

function compileBrush(strokes: BrushStroke[], width: number, height: number, long: number): Weight {
  const compiled = strokes.map((s) => {
    const radius = s.radius * long;
    const feather = s.feather / 100;
    const full = radius * (1 - feather);
    return { erase: s.erase, radius, feather, flow: s.flow / 100, full2: full * full, pts: toPixels(s.points, width, height) };
  });
  const cell = Math.max(16, Math.ceil(Math.min(...compiled.map((s) => s.radius), long / 16)));
  const columns = Math.max(1, Math.ceil(width / cell));
  const rows = Math.max(1, Math.ceil(height / cell));
  const lists: Array<number[] | null> = Array.from({ length: columns * rows }, () => null);
  compiled.forEach((stroke, index) => {
    const pts = stroke.pts;
    const segments = pts.length === 2 ? 1 : pts.length / 2 - 1;
    for (let s = 0; s < segments; s++) {
      const ax = pts[s * 2]; const ay = pts[s * 2 + 1];
      const bx = pts.length === 2 ? ax : pts[s * 2 + 2];
      const by = pts.length === 2 ? ay : pts[s * 2 + 3];
      const c0 = Math.max(0, Math.floor((Math.min(ax, bx) - stroke.radius) / cell));
      const c1 = Math.min(columns - 1, Math.floor((Math.max(ax, bx) + stroke.radius) / cell));
      const r0 = Math.max(0, Math.floor((Math.min(ay, by) - stroke.radius) / cell));
      const r1 = Math.min(rows - 1, Math.floor((Math.max(ay, by) + stroke.radius) / cell));
      for (let r = r0; r <= r1; r++) {
        for (let c = c0; c <= c1; c++) {
          const key = r * columns + c;
          (lists[key] || (lists[key] = [])).push(index, s);
        }
      }
    }
  });
  const starts = new Int32Array(lists.length + 1);
  for (let i = 0; i < lists.length; i++) starts[i + 1] = starts[i] + (lists[i]?.length ?? 0);
  const entries = new Int32Array(starts[lists.length]);
  lists.forEach((list, i) => { if (list) entries.set(list, starts[i]); });
  return (x, y) => {
    const c = Math.floor(x / cell);
    const r = Math.floor(y / cell);
    if (c < 0 || r < 0 || c >= columns || r >= rows) return 0;
    const key = r * columns + c;
    const end = starts[key + 1];
    let w = 0;
    for (let i = starts[key]; i < end;) {
      const index = entries[i];
      const stroke = compiled[index];
      const pts = stroke.pts;
      let best = Infinity;
      for (; i < end && entries[i] === index; i += 2) {
        if (best <= stroke.full2) continue;
        const s = entries[i + 1];
        const d = pts.length === 2
          ? (x - pts[0]) * (x - pts[0]) + (y - pts[1]) * (y - pts[1])
          : segmentDistance2(x, y, pts[s * 2], pts[s * 2 + 1], pts[s * 2 + 2], pts[s * 2 + 3]);
        if (d < best) best = d;
      }
      if (best >= stroke.radius * stroke.radius) continue;
      const cover = stroke.flow * (best <= stroke.full2 ? 1 : falloff(Math.sqrt(best) / stroke.radius, stroke.feather));
      if (cover > 0) w = stroke.erase ? w * (1 - cover) : w + cover * (1 - w);
    }
    return w;
  };
}

/** A mask's weight (0..1) at a source point, in pixels of a `width` x `height` source, the invert applied. */
export function maskWeight(mask: Mask, width: number, height: number): Weight {
  const long = Math.max(width, height);
  let weight: Weight;
  if (mask.kind === 'linear' && mask.linear) {
    const { x1, y1, x2, y2 } = mask.linear;
    const ax = x1 * width; const ay = y1 * height;
    const dx = x2 * width - ax; const dy = y2 * height - ay;
    const length2 = dx * dx + dy * dy;
    weight = (x, y) => {
      const t = ((x - ax) * dx + (y - ay) * dy) / length2;
      if (t <= 0) return 1;
      if (t >= 1) return 0;
      return 1 - t * t * (3 - 2 * t);
    };
  } else if (mask.kind === 'radial' && mask.radial) {
    const { cx, cy, rx, ry, angle, feather } = mask.radial;
    const px = cx * width; const py = cy * height;
    const cos = Math.cos(-angle * Math.PI / 180);
    const sin = Math.sin(-angle * Math.PI / 180);
    const ax = rx * long; const ay = ry * long;
    const f = feather / 100;
    const reachX = Math.sqrt((ax * cos) ** 2 + (ay * sin) ** 2);
    const reachY = Math.sqrt((ax * sin) ** 2 + (ay * cos) ** 2);
    weight = (x, y) => {
      if (x < px - reachX || x > px + reachX || y < py - reachY || y > py + reachY) return 0;
      const u = ((x - px) * cos - (y - py) * sin) / ax;
      const v = ((x - px) * sin + (y - py) * cos) / ay;
      return falloff(Math.sqrt(u * u + v * v), f);
    };
  } else {
    weight = compileBrush(mask.strokes || [], width, height, long);
  }
  return mask.invert ? (x, y) => 1 - weight(x, y) : weight;
}

export interface CompiledMask { weight: Weight; adjust: Float64Array }

/** The masks that change pixels, ready for a `width` x `height` source; null when none does. */
export function compileMasks(masks: Mask[] | undefined, width: number, height: number): CompiledMask[] | null {
  if (!hasLocalAdjustments(masks)) return null;
  return (masks as Mask[]).filter(changesPixels).map((m) => ({
    weight: maskWeight(m, width, height),
    adjust: Float64Array.from(LOCAL_KEYS, (key) => m.adjust[key] * m.amount / 100),
  }));
}

/** The local sliders at a source point (pixels) into `out` (LOCAL_KEYS order); false when all are 0. */
export function localAt(compiled: CompiledMask[], x: number, y: number, out: Float64Array): boolean {
  out.fill(0);
  let any = false;
  for (const m of compiled) {
    const w = m.weight(x, y);
    if (w <= 0) continue;
    any = true;
    for (let k = 0; k < out.length; k++) out[k] += w * m.adjust[k];
  }
  return any;
}

// --------------------------------------------------------------- retouch

type Pixels = Uint8Array | Uint8ClampedArray | Uint16Array;

function sample(img: Pixels, width: number, height: number, channels: number, x: number, y: number, c: number) {
  let fx = x - 0.5;
  let fy = y - 0.5;
  if (fx < 0) fx = 0; else if (fx > width - 1) fx = width - 1;
  if (fy < 0) fy = 0; else if (fy > height - 1) fy = height - 1;
  const x0 = Math.floor(fx);
  const y0 = Math.floor(fy);
  const x1 = x0 + 1 < width ? x0 + 1 : x0;
  const y1 = y0 + 1 < height ? y0 + 1 : y0;
  const ax = fx - x0;
  const ay = fy - y0;
  const top = img[(y0 * width + x0) * channels + c] + (img[(y0 * width + x1) * channels + c] - img[(y0 * width + x0) * channels + c]) * ax;
  const bottom = img[(y1 * width + x0) * channels + c] + (img[(y1 * width + x1) * channels + c] - img[(y1 * width + x0) * channels + c]) * ax;
  return top + (bottom - top) * ay;
}

interface Region { w: number; h: number; n: number; spans: Int32Array; rowFirst: Int32Array }
interface Level { region: Region; values: Float32Array; known: Uint8Array }

/**
 * A region of pixels as rows of spans: `spans` holds (x0, x1, base) for
 * each run [x0, x1) of a row, rows in order and runs left to right, so
 * `base + x - x0` numbers the pixels row by row; `rowFirst[y]` is the
 * first run of row y. Built from each row's runs (any order, overlapping
 * ones joined).
 */
function regionFrom(rows: number[][], w: number, h: number): Region {
  const spans: number[] = [];
  const rowFirst = new Int32Array(h + 1);
  let n = 0;
  for (let y = 0; y < h; y++) {
    rowFirst[y] = spans.length / 3;
    const list = rows[y];
    if (!list || !list.length) continue;
    const runs: Array<[number, number]> = [];
    for (let i = 0; i < list.length; i += 2) runs.push([list[i], list[i + 1]]);
    runs.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    let [x0, x1] = runs[0];
    for (let k = 1; k < runs.length; k++) {
      if (runs[k][0] <= x1) {
        if (runs[k][1] > x1) x1 = runs[k][1];
      } else {
        spans.push(x0, x1, n); n += x1 - x0;
        [x0, x1] = runs[k];
      }
    }
    spans.push(x0, x1, n); n += x1 - x0;
  }
  rowFirst[h] = spans.length / 3;
  return { w, h, n, spans: Int32Array.from(spans), rowFirst };
}

/** The number of pixel (x, y) in `region`, or -1 when it is not in it. */
function regionIndex(region: Region, x: number, y: number) {
  if (y < 0 || y >= region.h) return -1;
  const { spans } = region;
  for (let r = region.rowFirst[y]; r < region.rowFirst[y + 1]; r++) {
    if (x < spans[r * 3]) return -1;
    if (x < spans[r * 3 + 1]) return spans[r * 3 + 2] + x - spans[r * 3];
  }
  return -1;
}

/** The region of the next coarser level: each 2 x 2 block with a pixel of `region` in it. */
function coarserRegion(region: Region) {
  const rows = Array.from({ length: Math.ceil(region.h / 2) }, (): number[] => []);
  for (let y = 0; y < region.h; y++) {
    for (let r = region.rowFirst[y]; r < region.rowFirst[y + 1]; r++) rows[y >> 1].push(region.spans[r * 3] >> 1, ((region.spans[r * 3 + 1] - 1) >> 1) + 1);
  }
  return regionFrom(rows, Math.ceil(region.w / 2), Math.ceil(region.h / 2));
}

/**
 * The membrane: `values` (3 channels for each pixel of `region`) known
 * where `known` is 1, filled in elsewhere with a smooth (harmonic)
 * interpolation of the known values, in place. A pyramid is built by
 * averaging the known values of each 2 x 2 block (pull); from the coarsest
 * level down, the unknown values start from the level above and are relaxed
 * (successive over-relaxation, the known ones held), so a large spot
 * converges in a fixed number of sweeps. Only the region's pixels take
 * part: a thin stroke's band, not the rectangle round it.
 */
function membrane(values: Float32Array, known: Uint8Array, region: Region) {
  const levels: Level[] = [{ region, values, known }];
  for (;;) {
    const fine = levels[levels.length - 1];
    const fr = fine.region;
    if ((fr.w <= 1 && fr.h <= 1) || fine.known.every((k) => k === 1)) break;
    const cr = coarserRegion(fr);
    const cv = new Float32Array(cr.n * 3);
    const ck = new Uint8Array(cr.n);
    for (let y = 0; y < cr.h; y++) {
      for (let r = cr.rowFirst[y]; r < cr.rowFirst[y + 1]; r++) {
        for (let x = cr.spans[r * 3]; x < cr.spans[r * 3 + 1]; x++) {
          let n = 0; let red = 0; let g = 0; let b = 0;
          for (let dy = 0; dy < 2; dy++) {
            for (let dx = 0; dx < 2; dx++) {
              const fx = x * 2 + dx; const fy = y * 2 + dy;
              if (fx >= fr.w || fy >= fr.h) continue;
              const i = regionIndex(fr, fx, fy);
              if (i < 0 || !fine.known[i]) continue;
              n++; red += fine.values[i * 3]; g += fine.values[i * 3 + 1]; b += fine.values[i * 3 + 2];
            }
          }
          if (n) {
            const o = cr.spans[r * 3 + 2] + x - cr.spans[r * 3];
            ck[o] = 1; cv[o * 3] = red / n; cv[o * 3 + 1] = g / n; cv[o * 3 + 2] = b / n;
          }
        }
      }
    }
    levels.push({ region: cr, values: cv, known: ck });
  }
  // Gauss-Seidel order, row by row; the rows above and below are walked
  // along with each run (their runs left to right), so no neighbour table is kept.
  const relax = (level: Level) => {
    const { region: lr, values: v, known: k } = level;
    const { spans, rowFirst } = lr;
    for (let sweep = 0; sweep < RETOUCH.sweeps; sweep++) {
      for (let y = 0; y < lr.h; y++) {
        for (let r = rowFirst[y]; r < rowFirst[y + 1]; r++) {
          const x0 = spans[r * 3]; const x1 = spans[r * 3 + 1]; const base = spans[r * 3 + 2];
          let pu = y > 0 ? rowFirst[y - 1] : 0; const endU = y > 0 ? rowFirst[y] : 0;
          let pd = y + 1 < lr.h ? rowFirst[y + 1] : 0; const endD = y + 1 < lr.h ? rowFirst[y + 2] : 0;
          for (let x = x0; x < x1; x++) {
            while (pu < endU && spans[pu * 3 + 1] <= x) pu++;
            while (pd < endD && spans[pd * 3 + 1] <= x) pd++;
            const i = base + x - x0;
            if (k[i]) continue;
            const up = pu < endU && spans[pu * 3] <= x ? spans[pu * 3 + 2] + x - spans[pu * 3] : -1;
            const down = pd < endD && spans[pd * 3] <= x ? spans[pd * 3 + 2] + x - spans[pd * 3] : -1;
            for (let c = 0; c < 3; c++) {
              let sum = 0; let n = 0;
              if (x > x0) { sum += v[(i - 1) * 3 + c]; n++; }
              if (x + 1 < x1) { sum += v[(i + 1) * 3 + c]; n++; }
              if (up >= 0) { sum += v[up * 3 + c]; n++; }
              if (down >= 0) { sum += v[down * 3 + c]; n++; }
              if (n) v[i * 3 + c] += RETOUCH.omega * (sum / n - v[i * 3 + c]);
            }
          }
        }
      }
    }
  };
  // The coarsest level starts from the mean of what it knows.
  const top = levels[levels.length - 1];
  const mean = [0, 0, 0];
  let count = 0;
  for (let i = 0; i < top.region.n; i++) {
    if (!top.known[i]) continue;
    count++;
    for (let c = 0; c < 3; c++) mean[c] += top.values[i * 3 + c];
  }
  for (let i = 0; i < top.region.n; i++) {
    if (top.known[i]) continue;
    for (let c = 0; c < 3; c++) top.values[i * 3 + c] = count ? mean[c] / count : 0;
  }
  relax(top);
  for (let l = levels.length - 2; l >= 0; l--) {
    const level = levels[l];
    const coarse = levels[l + 1];
    const lr = level.region;
    for (let y = 0; y < lr.h; y++) {
      for (let r = lr.rowFirst[y]; r < lr.rowFirst[y + 1]; r++) {
        for (let x = lr.spans[r * 3]; x < lr.spans[r * 3 + 1]; x++) {
          const i = lr.spans[r * 3 + 2] + x - lr.spans[r * 3];
          if (level.known[i]) continue;
          const o = regionIndex(coarse.region, x >> 1, y >> 1);
          for (let c = 0; c < 3; c++) level.values[i * 3 + c] = coarse.values[o * 3 + c];
        }
      }
    }
    relax(level);
  }
}

/**
 * The pixels a spot works on: those within its radius and a border of two
 * pixels of its stroke, on the photo, as a region of row spans relative to
 * its bounding box. Each segment is cut into pieces no longer than that
 * distance, each taking the rectangle round it in the rows it reaches: a
 * band along the stroke, however it runs, never the rectangle round all of
 * it (a heal stroke corner to corner would otherwise work on the whole photo).
 */
function spotRegion(spot: Pick<Spot, 'points' | 'radius'>, width: number, height: number) {
  const long = Math.max(width, height);
  const radius = spot.radius * long;
  const pts = toPixels(spot.points, width, height);
  const reach = radius + 2;
  let minX = Infinity; let minY = Infinity; let maxX = -Infinity; let maxY = -Infinity;
  for (let i = 0; i < pts.length; i += 2) {
    minX = Math.min(minX, pts[i]); maxX = Math.max(maxX, pts[i]);
    minY = Math.min(minY, pts[i + 1]); maxY = Math.max(maxY, pts[i + 1]);
  }
  const left = Math.max(0, Math.floor(minX - radius) - 2);
  const top = Math.max(0, Math.floor(minY - radius) - 2);
  const right = Math.min(width, Math.ceil(maxX + radius) + 2);
  const bottom = Math.min(height, Math.ceil(maxY + radius) + 2);
  const w = Math.max(0, right - left);
  const h = Math.max(0, bottom - top);
  const rows = Array.from({ length: h }, (): number[] => []);
  const piece = (ax: number, ay: number, bx: number, by: number) => {
    const x0 = Math.max(left, Math.floor(Math.min(ax, bx) - reach)) - left;
    const x1 = Math.min(right, Math.ceil(Math.max(ax, bx) + reach)) - left;
    const y0 = Math.max(top, Math.floor(Math.min(ay, by) - reach)) - top;
    const y1 = Math.min(bottom, Math.ceil(Math.max(ay, by) + reach)) - top;
    if (x1 <= x0) return;
    for (let y = y0; y < y1; y++) rows[y].push(x0, x1);
  };
  const segments = pts.length === 2 ? 1 : pts.length / 2 - 1;
  for (let s = 0; s < segments; s++) {
    const ax = pts[s * 2]; const ay = pts[s * 2 + 1];
    const bx = pts.length === 2 ? ax : pts[s * 2 + 2];
    const by = pts.length === 2 ? ay : pts[s * 2 + 3];
    const pieces = Math.max(1, Math.ceil(Math.hypot(bx - ax, by - ay) / reach));
    for (let p = 0; p < pieces; p++) {
      piece(ax + (bx - ax) * p / pieces, ay + (by - ay) * p / pieces, ax + (bx - ax) * (p + 1) / pieces, ay + (by - ay) * (p + 1) / pieces);
    }
  }
  return { left, top, region: regionFrom(rows, w, h) };
}

// The bytes a pixel takes while a spot is worked out on the server (the
// server's numbers, pinned by the fixtures): cover and source; for a heal the
// difference and whether it is known; a heal's coarser levels 13 a cell.
const SPOT_BYTES = { clone: 16, heal: 29, level: 13 } as const;

/** What a spot's retouch takes on a `width` x `height` source: its pixels and their bytes. */
export function spotWorkspace(spot: Pick<Spot, 'kind' | 'points' | 'radius'>, width: number, height: number) {
  const { region } = spotRegion(spot, width, height);
  let bytes = region.n * SPOT_BYTES[spot.kind];
  if (spot.kind === 'heal') {
    for (let level = region; level.w > 1 || level.h > 1;) {
      level = coarserRegion(level);
      bytes += level.n * SPOT_BYTES.level;
    }
  }
  return { pixels: region.n, bytes };
}

/** The first spot whose workspace is over `budgetBytes`, as the server checks a save; null when all fit. */
export function retouchOverBudget(params: Partial<LocalWork>, width: number, height: number, budgetBytes: number) {
  const spots = params.spots || [];
  for (let index = 0; index < spots.length; index++) {
    const { bytes } = spotWorkspace(spots[index], width, height);
    if (bytes > budgetBytes) return { index, bytes };
  }
  return null;
}

/** One spot, healed or cloned, into `img` (in place). */
function applySpot(img: Pixels, width: number, height: number, channels: number, maxValue: number, spot: Spot) {
  const long = Math.max(width, height);
  const radius = spot.radius * long;
  const feather = spot.feather / 100;
  const opacity = spot.opacity / 100;
  const pts = toPixels(spot.points, width, height);
  const ox = spot.dx * width;
  const oy = spot.dy * height;
  const { left, top, region } = spotRegion(spot, width, height);
  const n = region.n;
  if (!n) return;
  const { spans } = region;
  const cover = new Float32Array(n);
  const source = new Float32Array(n * 3);
  const known = new Uint8Array(n);
  const diff = spot.kind === 'heal' ? new Float32Array(n * 3) : null;
  let inside = 0;
  for (let y = 0; y < region.h; y++) {
    for (let r = region.rowFirst[y]; r < region.rowFirst[y + 1]; r++) {
      for (let x = spans[r * 3]; x < spans[r * 3 + 1]; x++) {
        const i = spans[r * 3 + 2] + x - spans[r * 3];
        const px = left + x + 0.5;
        const py = top + y + 0.5;
        const q = polylineDistance(pts, px, py) / radius;
        cover[i] = falloff(q, feather) * opacity;
        if (q < 1) inside++; else known[i] = 1;
        const s = ((top + y) * width + left + x) * channels;
        for (let c = 0; c < 3; c++) {
          source[i * 3 + c] = sample(img, width, height, channels, px + ox, py + oy, c);
          // The difference target - source on the border, carried inwards
          // below: the source's texture in the target's tone and colour.
          if (diff && known[i]) diff[i * 3 + c] = img[s + c] - source[i * 3 + c];
        }
      }
    }
  }
  if (!inside) return;
  if (diff) membrane(diff, known, region);
  for (let y = 0; y < region.h; y++) {
    for (let r = region.rowFirst[y]; r < region.rowFirst[y + 1]; r++) {
      for (let x = spans[r * 3]; x < spans[r * 3 + 1]; x++) {
        const i = spans[r * 3 + 2] + x - spans[r * 3];
        if (cover[i] <= 0) continue;
        const s = ((top + y) * width + left + x) * channels;
        for (let c = 0; c < 3; c++) {
          const patch = diff ? source[i * 3 + c] + diff[i * 3 + c] : source[i * 3 + c];
          const target = img[s + c];
          const v = target + (patch - target) * cover[i];
          img[s + c] = Math.round(v < 0 ? 0 : v > maxValue ? maxValue : v);
        }
      }
    }
  }
}

function applyEye(img: Pixels, width: number, height: number, channels: number, maxValue: number, eye: RedEye) {
  const long = Math.max(width, height);
  const pupil = eye.radius * long * (eye.pupil / 100);
  const cx = eye.x * width;
  const cy = eye.y * height;
  const left = Math.max(0, Math.floor(cx - pupil) - 1);
  const top = Math.max(0, Math.floor(cy - pupil) - 1);
  const right = Math.min(width, Math.ceil(cx + pupil) + 1);
  const bottom = Math.min(height, Math.ceil(cy + pupil) + 1);
  const dark = 1 - RETOUCH.darkenGain * (eye.darken / 100);
  for (let y = top; y < bottom; y++) {
    for (let x = left; x < right; x++) {
      const spatial = falloff(Math.hypot(x + 0.5 - cx, y + 0.5 - cy) / pupil, RETOUCH.pupilFeather);
      if (spatial <= 0) continue;
      const s = (y * width + x) * channels;
      const r = img[s] / maxValue;
      const g = img[s + 1] / maxValue;
      const b = img[s + 2] / maxValue;
      const redness = Math.max(0, r - Math.max(g, b)) / Math.max(r, 1e-6);
      const t = Math.min(1, Math.max(0, (redness - RETOUCH.redness[0]) / (RETOUCH.redness[1] - RETOUCH.redness[0])));
      const weight = spatial * t * t * (3 - 2 * t);
      if (weight <= 0) continue;
      const neutral = Math.min(g, b) * dark;
      for (let c = 0; c < 3; c++) {
        const v = img[s + c] / maxValue;
        const out = (v + (neutral - v) * weight) * maxValue;
        img[s + c] = Math.round(out < 0 ? 0 : out > maxValue ? maxValue : out);
      }
    }
  }
}

export const hasRetouch = (params: Partial<LocalWork> | null | undefined) => Boolean(params && ((params.spots && params.spots.length) || (params.redEye && params.redEye.length)));

/** The retouch on `img` in place (3 or 4 channels, whole values up to `maxValue`): spots in order, then red eyes. */
export function retouchSource(img: Pixels, width: number, height: number, channels: number, params: Partial<LocalWork>, maxValue: number) {
  for (const spot of params.spots || []) applySpot(img, width, height, channels, maxValue, spot);
  for (const eye of params.redEye || []) applyEye(img, width, height, channels, maxValue, eye);
  return img;
}
