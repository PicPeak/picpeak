'use strict';

/**
 * The photo editor's local work (issue 2619, round 5): masks that carry
 * adjustments of their own, and the retouching done on the source before
 * anything else (spot healing and cloning, red-eye). Used by the server's
 * render through photoEditMath.js; the browser has a TypeScript copy
 * (frontend/src/features/photo-editor/editLocal.ts), pinned to this one by
 * the shared fixtures. Change both.
 *
 * Where it all lives: in the source frame, the upright source before the
 * turn, the flips, the straighten and the crop. Positions are fractions of
 * the source's width and height; lengths (radii) are fractions of its long
 * side. A crop or a turn therefore never moves a mask or a spot, and the
 * server (full size) and the editor (its 2048 or 4096 px base) evaluate the
 * same shapes in their own pixels. Brush strokes are stored as point lists
 * with their radius, feather and flow, never as bitmaps.
 *
 * Pipeline:
 *   1. retouch, on the source pixels as decoded (8-bit sRGB, or the RAW
 *      develop's 16-bit linear): the spots in the order they were made, then
 *      the red eyes. As in Lightroom, before tone and colour, so a healed
 *      spot takes the edit like the skin around it.
 *   2. per output pixel, the masks' weights at its source point give each
 *      local slider's amount there (the sum of weight x amount x slider over
 *      the masks), added to the global slider of the same name inside the
 *      scene-referred light and colour step (photoEditMath.scenePixel):
 *      after the global basic adjustments' matrix, before the output
 *      transform and the filter's LUT, which therefore takes the locally
 *      adjusted picture, as Lightroom's local adjustments sit before its
 *      profile and look.
 *
 * Heal: gradient-domain blending (Pérez, Gangnet, Blake 2003, "Poisson Image
 * Editing"): the result is the source patch plus a membrane, the harmonic
 * interpolation of the difference between target and source on the spot's
 * border, solved iteratively (a pull-push pyramid as in Gortler et al. 1996
 * for the coarse start, then successive over-relaxation sweeps level by
 * level down to full resolution). Plain arithmetic in a fixed order, so the
 * server and the browser compute the same numbers. Its limits: the membrane
 * matches tone and colour at the border only, so a source with another
 * texture keeps it; a spot that touches the photo's edge reads its border
 * from the pixels inside only.
 *
 * Dependency-free: pure functions over plain arrays.
 */

// The local sliders: [min, max, decimals]. Exposure in EV, as Lightroom's
// local exposure; the rest act as the global ones do.
const LOCAL_SLIDERS = Object.freeze({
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
});
const LOCAL_KEYS = Object.freeze(Object.keys(LOCAL_SLIDERS));
const MASK_KINDS = Object.freeze(['brush', 'linear', 'radial']);
const SPOT_KINDS = Object.freeze(['heal', 'clone']);

// What an edit may hold. The editor stops at these; the server refuses more.
// The stored JSON stays under about 100 kB at the most (CAPS.points points
// of 4 decimals each, plus the fixed fields).
const CAPS = Object.freeze({
  masks: 8,
  strokes: 100,
  strokePoints: 500,
  points: 4000,
  spots: 100,
  spotPoints: 64,
  redEye: 20,
  name: 40,
});
// Where a point may lie (a gradient's line may start off the photo), and the sizes.
const RANGES = Object.freeze({
  position: Object.freeze([-1, 2]),
  radialRadius: Object.freeze([0.005, 2]),
  brushRadius: Object.freeze([0.002, 0.5]),
  spotRadius: Object.freeze([0.002, 0.08]),
  eyeRadius: Object.freeze([0.002, 0.1]),
  // A spot's source: at most this far from the target, in fractions of each side.
  offset: 1,
});

// The numbers of the retouch, by name (the browser's copy is pinned to these).
const RETOUCH = Object.freeze({
  // Heal: sweeps of successive over-relaxation at each level of the pyramid, and the factor.
  sweeps: 12,
  omega: 1.5,
  // Red-eye: redness (r - max(g, b)) / r from where it starts to where it is all replaced,
  // the pupil's feathered edge (a share of its radius), and how dark the neutral gets.
  redness: Object.freeze([0.4, 0.6]),
  pupilFeather: 0.3,
  darkenGain: 0.8,
});

const ID = /^[a-z0-9]{1,16}$/;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;

const roundTo = (value, decimals) => {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor + 0;
};
const isFiniteNumber = (value) => typeof value === 'number' && Number.isFinite(value);
const isPlainObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const onlyKeys = (value, allowed) => Object.keys(value).every((key) => allowed.includes(key));

// ------------------------------------------------------------- validation

function number(value, [min, max], decimals, what) {
  if (!isFiniteNumber(value) || value < min || value > max) return { error: `${what} must be a number between ${min} and ${max}` };
  return { value: roundTo(value, decimals) };
}

/** A flat [x0, y0, x1, y1, ...] list in the source frame, rounded to 4 decimals. */
function pointList(value, maxPairs, what) {
  if (!Array.isArray(value) || value.length < 2 || value.length % 2 !== 0 || value.length > maxPairs * 2) {
    return { error: `${what} must be a list of 1 to ${maxPairs} x, y pairs` };
  }
  const out = new Array(value.length);
  for (let i = 0; i < value.length; i++) {
    const n = number(value[i], RANGES.position, 4, what);
    if (n.error) return n;
    out[i] = n.value;
  }
  return { value: out };
}

function validateAdjust(input) {
  if (input === undefined) return { value: Object.fromEntries(LOCAL_KEYS.map((key) => [key, 0])) };
  if (!isPlainObject(input) || !onlyKeys(input, LOCAL_KEYS)) return { error: `a mask's adjust takes only ${LOCAL_KEYS.join(', ')}` };
  const out = {};
  for (const key of LOCAL_KEYS) {
    if (input[key] === undefined) { out[key] = 0; continue; }
    const [min, max, decimals] = LOCAL_SLIDERS[key];
    const n = number(input[key], [min, max], decimals, `a mask's ${key}`);
    if (n.error) return n;
    out[key] = n.value;
  }
  return { value: out };
}

const MASK_KEYS = ['id', 'name', 'kind', 'hidden', 'invert', 'amount', 'adjust', 'linear', 'radial', 'strokes'];
const STROKE_KEYS = ['erase', 'radius', 'feather', 'flow', 'points'];

function validateMask(input, budget) {
  if (!isPlainObject(input) || !onlyKeys(input, MASK_KEYS)) return { error: `a mask takes only ${MASK_KEYS.join(', ')}` };
  if (typeof input.id !== 'string' || !ID.test(input.id)) return { error: 'a mask needs an id of 1 to 16 lower-case letters and digits' };
  if (typeof input.name !== 'string' || !input.name.trim() || input.name.length > CAPS.name || CONTROL.test(input.name)) {
    return { error: `a mask needs a name of 1 to ${CAPS.name} characters` };
  }
  if (!MASK_KINDS.includes(input.kind)) return { error: `a mask's kind must be ${MASK_KINDS.join(', ')}` };
  for (const key of ['hidden', 'invert']) {
    if (input[key] !== undefined && typeof input[key] !== 'boolean') return { error: `a mask's ${key} must be true or false` };
  }
  const amount = input.amount === undefined ? { value: 100 } : number(input.amount, [0, 100], 0, 'a mask\'s amount');
  if (amount.error) return amount;
  const adjust = validateAdjust(input.adjust);
  if (adjust.error) return adjust;
  const mask = {
    id: input.id, name: input.name.trim(), kind: input.kind, hidden: Boolean(input.hidden), invert: Boolean(input.invert),
    amount: amount.value, adjust: adjust.value,
  };
  for (const other of ['linear', 'radial', 'strokes']) {
    const own = { linear: 'linear', radial: 'radial', brush: 'strokes' }[input.kind];
    if (other !== own && input[other] !== undefined) return { error: `a ${input.kind} mask has no ${other}` };
  }
  if (input.kind === 'linear') {
    const line = input.linear;
    if (!isPlainObject(line) || !onlyKeys(line, ['x1', 'y1', 'x2', 'y2'])) return { error: 'a linear mask needs linear: { x1, y1, x2, y2 }' };
    const out = {};
    for (const key of ['x1', 'y1', 'x2', 'y2']) {
      const n = number(line[key], RANGES.position, 4, `a linear mask's ${key}`);
      if (n.error) return n;
      out[key] = n.value;
    }
    if (Math.hypot(out.x2 - out.x1, out.y2 - out.y1) < 0.001) return { error: 'a linear mask\'s two ends must lie apart' };
    mask.linear = out;
  } else if (input.kind === 'radial') {
    const ring = input.radial;
    if (!isPlainObject(ring) || !onlyKeys(ring, ['cx', 'cy', 'rx', 'ry', 'angle', 'feather'])) {
      return { error: 'a radial mask needs radial: { cx, cy, rx, ry, angle, feather }' };
    }
    const fields = [['cx', RANGES.position, 4], ['cy', RANGES.position, 4], ['rx', RANGES.radialRadius, 4], ['ry', RANGES.radialRadius, 4],
      ['angle', [-180, 180], 2], ['feather', [0, 100], 0]];
    const out = {};
    for (const [key, range, decimals] of fields) {
      const n = number(ring[key], range, decimals, `a radial mask's ${key}`);
      if (n.error) return n;
      out[key] = n.value;
    }
    mask.radial = out;
  } else {
    if (!Array.isArray(input.strokes) || input.strokes.length > CAPS.strokes) return { error: `a brush mask needs strokes: a list of at most ${CAPS.strokes}` };
    mask.strokes = [];
    for (const stroke of input.strokes) {
      if (!isPlainObject(stroke) || !onlyKeys(stroke, STROKE_KEYS)) return { error: `a stroke takes only ${STROKE_KEYS.join(', ')}` };
      if (stroke.erase !== undefined && typeof stroke.erase !== 'boolean') return { error: 'a stroke\'s erase must be true or false' };
      const radius = number(stroke.radius, RANGES.brushRadius, 4, 'a stroke\'s radius');
      if (radius.error) return radius;
      const feather = number(stroke.feather, [0, 100], 0, 'a stroke\'s feather');
      if (feather.error) return feather;
      const flow = number(stroke.flow, [1, 100], 0, 'a stroke\'s flow');
      if (flow.error) return flow;
      const points = pointList(stroke.points, CAPS.strokePoints, 'a stroke\'s points');
      if (points.error) return points;
      budget.points += points.value.length / 2;
      mask.strokes.push({ erase: Boolean(stroke.erase), radius: radius.value, feather: feather.value, flow: flow.value, points: points.value });
    }
  }
  return { value: mask };
}

const SPOT_KEYS = ['kind', 'points', 'radius', 'feather', 'opacity', 'dx', 'dy'];
const EYE_KEYS = ['x', 'y', 'radius', 'pupil', 'darken'];

function validateSpot(input, budget) {
  if (!isPlainObject(input) || !onlyKeys(input, SPOT_KEYS)) return { error: `a spot takes only ${SPOT_KEYS.join(', ')}` };
  if (!SPOT_KINDS.includes(input.kind)) return { error: `a spot's kind must be ${SPOT_KINDS.join(' or ')}` };
  const points = pointList(input.points, CAPS.spotPoints, 'a spot\'s points');
  if (points.error) return points;
  budget.points += points.value.length / 2;
  const out = { kind: input.kind, points: points.value };
  const fields = [['radius', RANGES.spotRadius, 4], ['feather', [0, 100], 0], ['opacity', [1, 100], 0],
    ['dx', [-RANGES.offset, RANGES.offset], 4], ['dy', [-RANGES.offset, RANGES.offset], 4]];
  for (const [key, range, decimals] of fields) {
    const n = number(input[key], range, decimals, `a spot's ${key}`);
    if (n.error) return n;
    out[key] = n.value;
  }
  // The source is picked once and stored: a spot without one is refused, never picked again.
  if (out.dx === 0 && out.dy === 0) return { error: 'a spot needs a source apart from it (dx, dy)' };
  return { value: out };
}

function validateEye(input) {
  if (!isPlainObject(input) || !onlyKeys(input, EYE_KEYS)) return { error: `a red eye takes only ${EYE_KEYS.join(', ')}` };
  const out = {};
  const fields = [['x', RANGES.position, 4], ['y', RANGES.position, 4], ['radius', RANGES.eyeRadius, 4], ['pupil', [10, 100], 0], ['darken', [0, 100], 0]];
  for (const [key, range, decimals] of fields) {
    const n = number(input[key], range, decimals, `a red eye's ${key}`);
    if (n.error) return n;
    out[key] = n.value;
  }
  return { value: out };
}

/**
 * The local parts of an edit as a client sends them: `{ masks, spots, redEye }`
 * (each optional, a list), strictly checked and rounded. Returns
 * `{ masks, spots, redEye }` or `{ error }`.
 */
function validateLocal({ masks, spots, redEye }) {
  const budget = { points: 0 };
  const list = (value, cap, what) => (value === undefined ? { value: [] }
    : !Array.isArray(value) || value.length > cap ? { error: `${what} must be a list of at most ${cap}` } : { value });
  const m = list(masks, CAPS.masks, 'masks');
  if (m.error) return m;
  const s = list(spots, CAPS.spots, 'spots');
  if (s.error) return s;
  const r = list(redEye, CAPS.redEye, 'redEye');
  if (r.error) return r;
  const out = { masks: [], spots: [], redEye: [] };
  for (const mask of m.value) {
    const v = validateMask(mask, budget);
    if (v.error) return v;
    if (out.masks.some((other) => other.id === v.value.id)) return { error: 'two masks share an id' };
    out.masks.push(v.value);
  }
  for (const spot of s.value) {
    const v = validateSpot(spot, budget);
    if (v.error) return v;
    out.spots.push(v.value);
  }
  for (const eye of r.value) {
    const v = validateEye(eye);
    if (v.error) return v;
    out.redEye.push(v.value);
  }
  if (budget.points > CAPS.points) return { error: `masks and spots may hold at most ${CAPS.points} points together` };
  return out;
}

/** The local parts in one key order, for canonical JSON (validated input). */
function canonicalLocal(params) {
  const mask = (m) => {
    const out = { id: m.id, name: m.name, kind: m.kind, hidden: m.hidden, invert: m.invert, amount: m.amount, adjust: {} };
    for (const key of LOCAL_KEYS) out.adjust[key] = m.adjust[key];
    if (m.kind === 'linear') out.linear = { x1: m.linear.x1, y1: m.linear.y1, x2: m.linear.x2, y2: m.linear.y2 };
    else if (m.kind === 'radial') {
      const r = m.radial;
      out.radial = { cx: r.cx, cy: r.cy, rx: r.rx, ry: r.ry, angle: r.angle, feather: r.feather };
    } else out.strokes = m.strokes.map((s) => ({ erase: s.erase, radius: s.radius, feather: s.feather, flow: s.flow, points: [...s.points] }));
    return out;
  };
  return {
    masks: params.masks.map(mask),
    spots: params.spots.map((s) => ({ kind: s.kind, points: [...s.points], radius: s.radius, feather: s.feather, opacity: s.opacity, dx: s.dx, dy: s.dy })),
    redEye: params.redEye.map((e) => ({ x: e.x, y: e.y, radius: e.radius, pupil: e.pupil, darken: e.darken })),
  };
}

/** Whether the masks change any pixel: a visible mask with an amount and a slider off zero. */
function hasLocalAdjustments(masks) {
  return Boolean(masks && masks.some((m) => !m.hidden && m.amount > 0 && LOCAL_KEYS.some((key) => m.adjust[key])));
}

/** Whether the masks need the detail planes (clarity, or a slider that reads the local level). */
function masksUseDetail(masks) {
  return Boolean(masks && masks.some((m) => !m.hidden && m.amount > 0
    && ['clarity', 'highlights', 'shadows', 'whites', 'blacks'].some((key) => m.adjust[key])));
}

// --------------------------------------------------------------- weights

/**
 * The soft edge of a round shape: 1 inside (1 - feather) of its radius, 0
 * outside it, a smoothstep between. `q` is the distance over the radius.
 */
function falloff(q, feather) {
  const inner = 1 - feather;
  if (q <= inner) return 1;
  if (q >= 1) return 0;
  const t = (q - inner) / feather;
  return 1 - t * t * (3 - 2 * t);
}

/** Squared distance of (px, py) to the segment a-b. */
function segmentDistance2(px, py, ax, ay, bx, by) {
  const dx = bx - ax;
  const dy = by - ay;
  const length2 = dx * dx + dy * dy;
  let t = length2 > 0 ? ((px - ax) * dx + (py - ay) * dy) / length2 : 0;
  if (t < 0) t = 0; else if (t > 1) t = 1;
  const ex = ax + t * dx - px;
  const ey = ay + t * dy - py;
  return ex * ex + ey * ey;
}

/** A point list in pixels of a `width` x `height` source. */
function toPixels(points, width, height) {
  const out = new Float64Array(points.length);
  for (let i = 0; i < points.length; i += 2) {
    out[i] = points[i] * width;
    out[i + 1] = points[i + 1] * height;
  }
  return out;
}

/** The distance of (x, y) to a polyline in pixels (one point: to that point). */
function polylineDistance(pts, x, y) {
  if (pts.length === 2) return Math.hypot(x - pts[0], y - pts[1]);
  let best = Infinity;
  for (let i = 0; i + 3 < pts.length; i += 2) {
    const d = segmentDistance2(x, y, pts[i], pts[i + 1], pts[i + 2], pts[i + 3]);
    if (d < best) best = d;
  }
  return Math.sqrt(best);
}

/**
 * A brush mask's strokes, ready to evaluate: in pixels, with a grid of cells
 * that lists, for each cell, the stroke segments that can reach it (in
 * stroke order). A pixel then looks at its own cell only; the result is the
 * one a walk over every segment gives (the grid is a shortcut, tested
 * against that walk).
 */
function compileBrush(strokes, width, height, long) {
  const compiled = strokes.map((s) => {
    const radius = s.radius * long;
    const feather = s.feather / 100;
    // Inside this distance the stroke covers fully: no nearer segment can change it.
    const full = radius * (1 - feather);
    return { erase: s.erase, radius, feather, flow: s.flow / 100, full2: full * full, pts: toPixels(s.points, width, height) };
  });
  // Cells about the size of the thinnest stroke, but never so small that a wide one fills thousands.
  const cell = Math.max(16, Math.ceil(Math.min(...compiled.map((s) => s.radius), long / 16)));
  const columns = Math.max(1, Math.ceil(width / cell));
  const rows = Math.max(1, Math.ceil(height / cell));
  const lists = Array.from({ length: columns * rows }, () => null);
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
  // One flat list (cell start offsets into pairs of stroke, segment), for speed.
  const starts = new Int32Array(lists.length + 1);
  for (let i = 0; i < lists.length; i++) starts[i + 1] = starts[i] + (lists[i] ? lists[i].length : 0);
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

/** The same brush weight by walking every segment: the reference the grid is tested against. */
function brushWeightReference(strokes, width, height, x, y) {
  const long = Math.max(width, height);
  let w = 0;
  for (const s of strokes) {
    const cover = (s.flow / 100) * falloff(polylineDistance(toPixels(s.points, width, height), x, y) / (s.radius * long), s.feather / 100);
    if (cover > 0) w = s.erase ? w * (1 - cover) : w + cover * (1 - w);
  }
  return w;
}

/**
 * A mask's weight (0..1) as a function of a point of the source, in pixels
 * of a `width` x `height` source (pixel centres at +0.5), the invert applied.
 */
function maskWeight(mask, width, height) {
  const long = Math.max(width, height);
  let weight;
  if (mask.kind === 'linear') {
    const { x1, y1, x2, y2 } = mask.linear;
    const ax = x1 * width; const ay = y1 * height;
    const dx = x2 * width - ax; const dy = y2 * height - ay;
    const length2 = dx * dx + dy * dy;
    // Full before the start, nothing after the end, a smoothstep between.
    weight = (x, y) => {
      const t = ((x - ax) * dx + (y - ay) * dy) / length2;
      if (t <= 0) return 1;
      if (t >= 1) return 0;
      return 1 - t * t * (3 - 2 * t);
    };
  } else if (mask.kind === 'radial') {
    const { cx, cy, rx, ry, angle, feather } = mask.radial;
    const px = cx * width; const py = cy * height;
    const cos = Math.cos(-angle * Math.PI / 180);
    const sin = Math.sin(-angle * Math.PI / 180);
    const ax = rx * long; const ay = ry * long;
    const f = feather / 100;
    // Outside the ellipse's bounding box nothing is reached: no need to work it out.
    const reachX = Math.sqrt((ax * cos) ** 2 + (ay * sin) ** 2);
    const reachY = Math.sqrt((ax * sin) ** 2 + (ay * cos) ** 2);
    weight = (x, y) => {
      if (x < px - reachX || x > px + reachX || y < py - reachY || y > py + reachY) return 0;
      const u = ((x - px) * cos - (y - py) * sin) / ax;
      const v = ((x - px) * sin + (y - py) * cos) / ay;
      return falloff(Math.sqrt(u * u + v * v), f);
    };
  } else {
    weight = compileBrush(mask.strokes, width, height, long);
  }
  return mask.invert ? (x, y) => 1 - weight(x, y) : weight;
}

/**
 * The masks of an edit that change pixels, ready to evaluate for a source of
 * `width` x `height`: each with its weight function and its sliders times
 * its amount. Null when none does.
 */
function compileMasks(masks, width, height) {
  if (!hasLocalAdjustments(masks)) return null;
  return masks.filter((m) => !m.hidden && m.amount > 0 && LOCAL_KEYS.some((key) => m.adjust[key])).map((m) => ({
    weight: maskWeight(m, width, height),
    adjust: Float64Array.from(LOCAL_KEYS, (key) => m.adjust[key] * m.amount / 100),
  }));
}

/** The local sliders at a source point (pixels) into `out` (LOCAL_KEYS order); false when all are 0. */
function localAt(compiled, x, y, out) {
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

/** Bilinear sample of channel `c` at (x, y) in pixels (centres at +0.5), edges clamped. */
function sample(img, width, height, channels, x, y, c) {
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

/**
 * The membrane: `values` (3 channels, `w` x `h`) known where `known` is 1,
 * filled in elsewhere with a smooth (harmonic) interpolation of the known
 * values, in place. A pyramid is built by averaging the known values of each
 * 2 x 2 block (pull); from the coarsest level down, the unknown values start
 * from the level above and are relaxed (successive over-relaxation, the
 * known ones held), so a large spot converges in a fixed number of sweeps.
 */
function membrane(values, known, w, h) {
  const levels = [{ w, h, values, known }];
  for (;;) {
    const fine = levels[levels.length - 1];
    if ((fine.w <= 1 && fine.h <= 1) || fine.known.every((k) => k === 1)) break;
    const cw = Math.ceil(fine.w / 2);
    const ch = Math.ceil(fine.h / 2);
    const cv = new Float32Array(cw * ch * 3);
    const ck = new Uint8Array(cw * ch);
    for (let y = 0; y < ch; y++) {
      for (let x = 0; x < cw; x++) {
        let n = 0; let r = 0; let g = 0; let b = 0;
        for (let dy = 0; dy < 2; dy++) {
          for (let dx = 0; dx < 2; dx++) {
            const fx = x * 2 + dx; const fy = y * 2 + dy;
            if (fx >= fine.w || fy >= fine.h) continue;
            const i = fy * fine.w + fx;
            if (!fine.known[i]) continue;
            n++; r += fine.values[i * 3]; g += fine.values[i * 3 + 1]; b += fine.values[i * 3 + 2];
          }
        }
        if (n) {
          const o = y * cw + x;
          ck[o] = 1; cv[o * 3] = r / n; cv[o * 3 + 1] = g / n; cv[o * 3 + 2] = b / n;
        }
      }
    }
    levels.push({ w: cw, h: ch, values: cv, known: ck });
  }
  const relax = (level) => {
    const { w: lw, h: lh, values: v, known: k } = level;
    for (let sweep = 0; sweep < RETOUCH.sweeps; sweep++) {
      for (let y = 0; y < lh; y++) {
        for (let x = 0; x < lw; x++) {
          const i = y * lw + x;
          if (k[i]) continue;
          for (let c = 0; c < 3; c++) {
            let sum = 0; let n = 0;
            if (x > 0) { sum += v[(i - 1) * 3 + c]; n++; }
            if (x + 1 < lw) { sum += v[(i + 1) * 3 + c]; n++; }
            if (y > 0) { sum += v[(i - lw) * 3 + c]; n++; }
            if (y + 1 < lh) { sum += v[(i + lw) * 3 + c]; n++; }
            if (n) v[i * 3 + c] += RETOUCH.omega * (sum / n - v[i * 3 + c]);
          }
        }
      }
    }
  };
  // The coarsest level starts from the mean of what it knows.
  const top = levels[levels.length - 1];
  const mean = [0, 0, 0];
  let count = 0;
  for (let i = 0; i < top.w * top.h; i++) {
    if (!top.known[i]) continue;
    count++;
    for (let c = 0; c < 3; c++) mean[c] += top.values[i * 3 + c];
  }
  for (let i = 0; i < top.w * top.h; i++) {
    if (top.known[i]) continue;
    for (let c = 0; c < 3; c++) top.values[i * 3 + c] = count ? mean[c] / count : 0;
  }
  relax(top);
  for (let l = levels.length - 2; l >= 0; l--) {
    const level = levels[l];
    const coarse = levels[l + 1];
    for (let y = 0; y < level.h; y++) {
      for (let x = 0; x < level.w; x++) {
        const i = y * level.w + x;
        if (level.known[i]) continue;
        const o = (y >> 1) * coarse.w + (x >> 1);
        for (let c = 0; c < 3; c++) level.values[i * 3 + c] = coarse.values[o * 3 + c];
      }
    }
    relax(level);
  }
}

/** One spot, healed or cloned, into `img` (in place). */
function applySpot(img, width, height, channels, maxValue, spot) {
  const long = Math.max(width, height);
  const radius = spot.radius * long;
  const feather = spot.feather / 100;
  const opacity = spot.opacity / 100;
  const pts = toPixels(spot.points, width, height);
  const ox = spot.dx * width;
  const oy = spot.dy * height;
  let minX = Infinity; let minY = Infinity; let maxX = -Infinity; let maxY = -Infinity;
  for (let i = 0; i < pts.length; i += 2) {
    minX = Math.min(minX, pts[i]); maxX = Math.max(maxX, pts[i]);
    minY = Math.min(minY, pts[i + 1]); maxY = Math.max(maxY, pts[i + 1]);
  }
  // The spot and a border of two pixels round it, on the photo.
  const left = Math.max(0, Math.floor(minX - radius) - 2);
  const top = Math.max(0, Math.floor(minY - radius) - 2);
  const right = Math.min(width, Math.ceil(maxX + radius) + 2);
  const bottom = Math.min(height, Math.ceil(maxY + radius) + 2);
  const w = right - left;
  const h = bottom - top;
  if (w <= 0 || h <= 0) return;
  const n = w * h;
  const cover = new Float32Array(n);
  const target = new Float32Array(n * 3);
  const source = new Float32Array(n * 3);
  const known = new Uint8Array(n);
  let inside = 0;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      const px = left + x + 0.5;
      const py = top + y + 0.5;
      const q = polylineDistance(pts, px, py) / radius;
      cover[i] = falloff(q, feather) * opacity;
      if (q < 1) inside++; else known[i] = 1;
      const s = ((top + y) * width + left + x) * channels;
      for (let c = 0; c < 3; c++) {
        target[i * 3 + c] = img[s + c];
        source[i * 3 + c] = sample(img, width, height, channels, px + ox, py + oy, c);
      }
    }
  }
  if (!inside) return;
  let patch = source;
  if (spot.kind === 'heal') {
    // The difference target - source on the border, carried inwards: the
    // source's texture in the target's tone and colour.
    const diff = new Float32Array(n * 3);
    for (let i = 0; i < n; i++) {
      if (!known[i]) continue;
      for (let c = 0; c < 3; c++) diff[i * 3 + c] = target[i * 3 + c] - source[i * 3 + c];
    }
    membrane(diff, known, w, h);
    patch = new Float32Array(n * 3);
    for (let i = 0; i < n * 3; i++) patch[i] = source[i] + diff[i];
  }
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      if (cover[i] <= 0) continue;
      const s = ((top + y) * width + left + x) * channels;
      for (let c = 0; c < 3; c++) {
        const v = target[i * 3 + c] + (patch[i * 3 + c] - target[i * 3 + c]) * cover[i];
        img[s + c] = Math.round(v < 0 ? 0 : v > maxValue ? maxValue : v);
      }
    }
  }
}

/**
 * One red eye into `img` (in place): inside the pupil (a share of the
 * circle, with a feathered edge), the share of red, (r - max(g, b)) / r,
 * decides how much of a pixel becomes a dark neutral (the lower of green
 * and blue, darkened by `darken`). A pixel that is not red stays as it is,
 * so the iris and the catchlight keep their colour.
 */
function applyEye(img, width, height, channels, maxValue, eye) {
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

/** Whether the edit retouches the source. */
const hasRetouch = (params) => Boolean(params && ((params.spots && params.spots.length) || (params.redEye && params.redEye.length)));

/**
 * The retouch of an edit on its source, in place: `img` interleaved, 3 or 4
 * channels (the fourth left alone), whole values up to `maxValue` (255 for
 * 8-bit sRGB, 65535 for the RAW develop's linear data). Spots in their
 * order (each reads what the ones before left), then the red eyes.
 */
function retouchSource(img, width, height, channels, params, maxValue) {
  for (const spot of params.spots || []) applySpot(img, width, height, channels, maxValue, spot);
  for (const eye of params.redEye || []) applyEye(img, width, height, channels, maxValue, eye);
  return img;
}

module.exports = {
  LOCAL_SLIDERS,
  LOCAL_KEYS,
  MASK_KINDS,
  SPOT_KINDS,
  CAPS,
  RANGES,
  RETOUCH,
  validateLocal,
  canonicalLocal,
  hasLocalAdjustments,
  masksUseDetail,
  falloff,
  maskWeight,
  brushWeightReference,
  compileMasks,
  localAt,
  hasRetouch,
  retouchSource,
};
