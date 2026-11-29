/**
 * Writes photoEditMath.fixtures.json (issue 2619): numbers from the server's
 * photo edit math that the browser's copy (frontend editMath.ts) must
 * reproduce. Run after a deliberate change to the math, in both copies:
 *
 *   node __tests__/fixtures/makePhotoEditMathFixtures.js
 */
const fs = require('fs');
const path = require('path');
const m = require('../../src/utils/photoEditMath');
const keys = require('../../src/utils/photoEditorKeys');

const v = (input) => {
  const r = m.validateEditParams(input);
  if (r.error) throw new Error(r.error);
  return r.params;
};
const sets = {
  identity: v({}),
  tone: v({ exposure: 0.7, contrast: 35, highlights: -60, shadows: 45, whites: 20, blacks: -25 }),
  colour: v({ temperature: -40, tint: 25, vibrance: 60, saturation: -20 }),
  geometry: v({ rotate: 270, flipV: true, straighten: -7.5, crop: { x: 0.1, y: 0.2, w: 0.6, h: 0.5 } }),
  mixed: v({ rotate: 90, flipH: true, straighten: 3, crop: { x: 0, y: 0, w: 0.8, h: 0.9 }, exposure: -1.2, contrast: -30, temperature: 70, saturation: 100, bw: true, clarity: 40, sharpen: 50, blacks: 30 }),
  raw: v({ develop: true, exposure: 0.4, highlights: -40, whites: -20, vibrance: 30, nr: 20 }),
  lifted: v({ exposure: 0.8, highlights: 40, blacks: 80, saturation: 70, temperature: 95 }),
  recovered: v({ exposure: -0.5, highlights: -100, blacks: 30, vibrance: 100 }),
};
// The mixed edit with a filter, for what a copy carries.
const filtered = { ...sets.mixed, filter: { id: 'warm-film', lut: 'e'.repeat(64), amount: 70 } };
const xs = [0, 0.02, 0.1, 0.25, 0.4, 0.5, 0.6, 0.75, 0.9, 0.98, 1];
const pixels = [[0, 0, 0], [1, 1, 1], [0.5, 0.5, 0.5], [0.8, 0.2, 0.1], [0.1, 0.6, 0.9], [0.33, 0.66, 0.2], [0.9, 0.55, 0.4]];
const points = [{ x: 0.5, y: 0.5 }, { x: 0.1, y: 0.9 }, { x: 0.75, y: 0.2 }];
const prepFields = (p) => ({
  matrix: p.matrix, gamma: p.gamma, whiteLevel: p.whiteLevel, blackLevel: p.blackLevel, whiteZone: p.whiteZone, whiteLight: p.whiteLight,
  lift: p.lift, shoulder: p.shoulder, shoulderColour: p.shoulderColour, baseline: p.baseline,
});
const cases = Object.entries(sets).map(([name, params]) => ({
  name,
  params,
  prep: prepFields(m.prepare(params)),
  prepRaw: prepFields(m.prepare(params, { linear: true, exposureBias: 1 })),
  grey: xs.map((x) => m.referencePixel([x, x, x], params)),
  pixels: pixels.map((p) => ({
    in: p,
    out: m.referencePixel(p, params),
    detail: m.referencePixel(p, params, { dc: 0.3, ds: -0.1 }),
    raw: m.referencePixel(p, params, { linear: true, exposureBias: 1 }),
  })),
  crop: m.effectiveCrop(params, 600, 400),
  output: m.outputSize(params, 600, 400, { maxPixels: 100000 }),
  points: points.map((p) => ({ in: p, out: m.mapPointToEdited(params, 600, 400, p), frame: m.mapPointToFrame(params, 600, 400, p) })),
  // Output pixel -> source pixel: the map the render and the shader sample with.
  inverse: (() => {
    const size = m.outputSize(params, 600, 400);
    const map = m.inverseMapper(params, 600, 400, size);
    return [[0.5, 0.5], [size.width / 2, size.height / 3], [size.width - 0.5, size.height - 0.5]].map((p) => ({ in: p, out: map(p[0], p[1]) }));
  })(),
}));
// A tiny linear image for the detail planes: the log luminance and its two blurs.
const detail = (() => {
  const width = 12;
  const height = 8;
  const rgb = Array.from({ length: width * height * 3 }, (_, i) => ((i * 2654435761) % 1000) / 1000 * (i % 3 === 0 ? 1 : 0.6));
  const level = new Int16Array(width * height);
  for (let i = 0; i < level.length; i++) level[i] = m.quantLevel(m.LUMA[0] * rgb[i * 3] + m.LUMA[1] * rgb[i * 3 + 1] + m.LUMA[2] * rgb[i * 3 + 2]);
  const sigmas = m.detailSigmas(Math.min(width, height));
  const blurred = (sigma) => {
    const plane = Int16Array.from(level);
    m.blurPlane(plane, new Int16Array(plane.length), width, height, sigma);
    return Array.from(plane);
  };
  return { width, height, rgb, level: Array.from(level), clarity: blurred(sigmas.clarity), sharpen: blurred(sigmas.sharpen) };
})();
// Auto tone on whole scenes: 8-bit levels of a synthetic picture, measured as
// the browser measures its base (toneStats), then set (autoTone).
const scenes = (() => {
  const spread = (from, to, count) => Array.from({ length: count }, (_, i) => from + ((to - from) * i) / (count - 1));
  const pictures = {
    'a full-range ramp': spread(0, 255, 2000),
    'high key': spread(170, 250, 1900).concat(spread(60, 170, 100)),
    'low key with lights': spread(4, 60, 1960).concat(spread(235, 255, 40)),
    underexposed: spread(0, 120, 2000),
    flat: spread(95, 165, 2000),
    clipped: spread(40, 250, 1900).concat(spread(255, 255, 100)),
  };
  return Object.entries(pictures).map(([name, levels]) => {
    const light = levels.map((level) => m.srgbToLinear(level / 255));
    // The same picture as a RAW develop: linear, white at the baseline.
    const baseline = 2 ** m.RAW_BASELINE_EV;
    const rawLight = light.map((y) => y * baseline);
    const stats = m.toneStats(light);
    const rawStats = m.toneStats(rawLight, baseline);
    return { name, stats, rawStats, out: m.autoTone(stats), raw: m.autoTone(rawStats, { linear: true }) };
  });
})();
// A small LUT that is not the identity (a look of its own), and the
// pixels and edits it is pinned with: trilinear sampling, the strength, and
// the filter's place after the output transform.
const lutCase = (() => {
  const size = 5;
  const data = [];
  for (let b = 0; b < size; b++) {
    for (let g = 0; g < size; g++) {
      for (let r = 0; r < size; r++) {
        const [x, y, z] = [r, g, b].map((v) => v / (size - 1));
        data.push(Math.min(1, x * 0.9 + 0.05 + y * 0.05), y ** 1.3, Math.min(1, 0.1 + z * 0.8 + x * 0.1));
      }
    }
  }
  const lut = { size, data };
  const filter = (amount) => ({ id: 'u1', lut: 'f'.repeat(64), amount });
  const samples = [[0, 0, 0], [1, 1, 1], [0.5, 0.5, 0.5], [0.13, 0.62, 0.97], [0.875, 0.25, 0.4], [1.2, -0.1, 0.5]];
  return {
    size,
    data,
    apply: samples.flatMap((rgb) => [1, 0.35].map((amount) => ({ in: rgb, amount, out: m.applyLut(lut, amount, [...rgb]) }))),
    pixels: [v({ filter: filter(100) }), v({ exposure: 0.6, saturation: 30, filter: filter(60) })].map((params) => ({
      params,
      out: pixels.map((p) => m.referencePixel(p, params, { lut })),
      raw: pixels.map((p) => m.referencePixel(p, params, { lut, linear: true, exposureBias: 1 })),
    })),
  };
})();
const out = {
  note: 'Generated by makePhotoEditMathFixtures.js from backend/src/utils/photoEditMath.js (issue 2619).',
  // The parameter schema, which the browser's defaults and sliders must match key for key.
  schema: {
    defaults: m.DEFAULT_PARAMS,
    sliders: m.SLIDERS,
    straightenMax: m.STRAIGHTEN_MAX,
    minCrop: m.MIN_CROP,
    toneKeys: m.TONE_KEYS,
    geometryKeys: m.GEOMETRY_KEYS,
    parts: m.PARTS,
    limits: m.LIMITS,
  },
  // The keyboard: the commands, the fixed one and the default keys (frontend keymap.ts).
  keymap: { commands: keys.COMMANDS, fixed: keys.FIXED, maxCombos: keys.MAX_COMBOS, defaults: keys.DEFAULT_KEYMAP, reserved: keys.RESERVED },
  lut: lutCase,
  pixelsIn: pixels,
  // The numbers of the pixel math, which the browser's copy and its shader take over.
  constants: { g0: m.G0, rawBaselineEv: m.RAW_BASELINE_EV, luma: m.LUMA, minLevel: m.MIN_LEVEL, levelScale: m.LEVEL_SCALE, tuning: m.TUNING, auto: m.AUTO },
  // What the server stores for what a client sends: the editor normalises the same way.
  validation: [
    { exposure: 1.23456, contrast: 12.4, sharpen: 99.5, straighten: 3.14159, crop: { x: 0.123456, y: 0.2, w: 0.45678, h: 0.5 } },
    { exposure: -0.004, tint: -0.4, straighten: -0.004, crop: { x: 0, y: 0, w: 1, h: 1 } },
    { nr: 49.5, straighten: 44.999, crop: { x: 0.98, y: 0.5, w: 0.02, h: 0.5 } },
    { filter: { id: 'soft-portrait', lut: 'a'.repeat(64), amount: 54.6 } },
    { filter: { id: 'u12', lut: 'b'.repeat(64), amount: 0.4 } },
  ].map((input) => ({ in: input, out: v(input) })),
  mergeParts: [['tone'], ['geometry'], ['tone', 'geometry'], ['filter'], []].map((parts) => ({
    source: sets.geometry, from: filtered, parts, out: m.mergeParts(sets.geometry, filtered, parts),
  })).concat([{ source: null, from: sets.tone, parts: ['tone'], out: m.mergeParts(null, sets.tone, ['tone']) }]),
  detail,
  sigmoid: m.fitSigmoid(),
  whiteBalance: [[50, 0], [-80, 30], [0, -100], [100, 100]].map(([t, n]) => ({ in: [t, n], out: m.whiteBalanceMatrix(t, n) })),
  cases,
  autoTone: scenes,
  toneStats: [1, 1.6].map((white) => ({ in: [0.001, 0.01, 0.05, 0.18, 0.18, 0.4, 0.9, 1, 1.59, 1.6], white, out: m.toneStats([0.001, 0.01, 0.05, 0.18, 0.18, 0.4, 0.9, 1, 1.59, 1.6], white) })),
  boxes: [1, 2.5, 23].map((s) => ({ sigma: s, out: m.boxesForGauss(s) })),
  blur: (() => {
    const width = 17;
    const height = 9;
    const values = Array.from({ length: width * height }, (_, i) => ((i * 7919) % 4001) - 2000);
    const plane = Int16Array.from(values);
    m.blurPlane(plane, new Int16Array(plane.length), width, height, 2.5);
    return { width, height, sigma: 2.5, in: values, out: Array.from(plane) };
  })(),
  sigmas: { in: [1365, 0.5], out: m.detailSigmas(1365, 0.5) },
};
fs.writeFileSync(path.join(__dirname, 'photoEditMath.fixtures.json'), `${JSON.stringify(out, null, 1)}\n`);
