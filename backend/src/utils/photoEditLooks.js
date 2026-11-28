'use strict';

/**
 * The built-in filters of the photo editor (issue 2619): our own film
 * looks, each written down here as a few plain transforms on the
 * display-referred picture (sRGB-encoded RGB, 0..1), and sampled into a 3D
 * LUT by scripts/make-photo-edit-filters.js, which writes
 * src/constants/photoEditFilters.json. That file is generated data; a test
 * regenerates it and compares, so the two cannot drift apart. Change a look
 * here, then run:
 *
 *   node scripts/make-photo-edit-filters.js
 *
 * Designed from scratch: no LUT, curve or name of a camera maker, of an
 * editing program or of a film stock was used or copied.
 *
 * The transforms, in the order a look applies them:
 *   mono      a weighted sum of red, green and blue (a black-and-white
 *             conversion; the weights act like a colour filter on the lens)
 *   hues      saturation raised or lowered by hue, with smooth windows
 *             (HSV hue in degrees, a raised cosine 90 degrees wide)
 *   saturation  chroma scaled around the luma (Rec. 709 weights on the
 *             encoded values)
 *   gamma     a power curve per channel: under 1 brightens the middle
 *   contrast  an S-curve per channel around the middle: the line blended
 *             with the smoothstep curve (negative flattens)
 *   black / white  the end points: black lifted (a matte fade), white
 *             pulled down
 *   shadows / highlights  split toning: a colour of the given hue and
 *             strength added where the picture is dark (weight (1 - L)^2)
 *             or bright (L^2), with no luma of its own, so it tints without
 *             brightening
 */

const crypto = require('crypto');

// Points per axis of the built-in LUTs: the looks are smooth, and 17 keeps
// the checked-in data small (about 29 KiB a look) with trilinear sampling
// within a fraction of a level of the formulas.
const BUILTIN_SIZE = 17;
const LUMA = [0.2126, 0.7152, 0.0722];

const LOOKS = [
  { id: 'neutral', name: 'Neutral', contrast: 0.08, saturation: 1.04 },
  {
    id: 'soft-portrait', name: 'Soft portrait', contrast: 0.06, black: 0.025, white: 0.985, saturation: 0.92,
    hues: [{ hue: 20, amount: -0.12 }], highlights: { hue: 35, strength: 0.025 },
  },
  {
    id: 'vivid-landscape', name: 'Vivid landscape', contrast: 0.24, saturation: 1.12,
    hues: [{ hue: 110, amount: 0.2 }, { hue: 210, amount: 0.22 }], shadows: { hue: 220, strength: 0.02 },
  },
  {
    id: 'warm-film', name: 'Warm film', contrast: 0.14, black: 0.05, white: 0.97, saturation: 0.9,
    shadows: { hue: 15, strength: 0.03 }, highlights: { hue: 42, strength: 0.05 },
  },
  {
    id: 'cool-fade', name: 'Cool fade', contrast: 0.04, black: 0.08, white: 0.98, saturation: 0.8,
    shadows: { hue: 212, strength: 0.06 }, highlights: { hue: 195, strength: 0.015 },
  },
  { id: 'mono-contrast', name: 'Monochrome contrast', mono: [0.45, 0.45, 0.1], contrast: 0.45 },
  {
    id: 'mono-soft', name: 'Monochrome soft', mono: LUMA, contrast: -0.1, black: 0.06, white: 0.96,
    highlights: { hue: 40, strength: 0.03 }, shadows: { hue: 40, strength: 0.015 },
  },
  {
    // Cinematic without the usual teal and orange: a muted palette, the
    // warm hues held back, a faint indigo in the shadows.
    id: 'quiet-cinema', name: 'Quiet cinema', contrast: 0.2, black: 0.03, white: 0.96, saturation: 0.85,
    hues: [{ hue: 30, amount: -0.15 }], shadows: { hue: 250, strength: 0.03 }, highlights: { hue: 55, strength: 0.015 },
  },
  { id: 'documentary', name: 'Muted documentary', contrast: 0.1, black: 0.03, saturation: 0.7 },
  {
    id: 'bright-airy', name: 'Bright and airy', gamma: 0.88, contrast: -0.05, black: 0.04, saturation: 0.9,
    highlights: { hue: 45, strength: 0.02 },
  },
];

const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);
const luma = (c) => LUMA[0] * c[0] + LUMA[1] * c[1] + LUMA[2] * c[2];

function hsvToRgb(hue, s, v) {
  const h = (((hue % 360) + 360) % 360) / 60;
  const i = Math.floor(h);
  const f = h - i;
  const p = v * (1 - s);
  const q = v * (1 - s * f);
  const t = v * (1 - s * (1 - f));
  return [[v, t, p], [q, v, p], [p, v, t], [p, q, v], [t, p, v], [v, p, q]][i % 6];
}

function rgbToHsv([r, g, b]) {
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const d = max - min;
  let hue = 0;
  if (d > 0) {
    if (max === r) hue = ((g - b) / d) % 6;
    else if (max === g) hue = (b - r) / d + 2;
    else hue = (r - g) / d + 4;
    hue *= 60;
    if (hue < 0) hue += 360;
  }
  return [hue, max > 0 ? d / max : 0, max];
}

/** A colour of `hue` with no luma of its own: added, it tints without brightening. */
function tint(hue) {
  const c = hsvToRgb(hue, 1, 1);
  const y = luma(c);
  return [c[0] - y, c[1] - y, c[2] - y];
}

const window90 = (hue, centre) => {
  const away = Math.min(Math.abs(hue - centre), 360 - Math.abs(hue - centre));
  return away >= 45 ? 0 : 0.5 + 0.5 * Math.cos((away / 45) * Math.PI);
};

const curve = (x, look) => {
  let y = clamp01(x);
  if (look.gamma) y **= look.gamma;
  if (look.contrast) y += look.contrast * (y * y * (3 - 2 * y) - y);
  const black = look.black || 0;
  const white = look.white ?? 1;
  return black + (white - black) * y;
};

/** A look applied to one colour (sRGB encoded, 0..1). */
function applyLook(look, input) {
  let c = [...input];
  if (look.mono) {
    const sum = look.mono[0] + look.mono[1] + look.mono[2];
    const m = (look.mono[0] * c[0] + look.mono[1] * c[1] + look.mono[2] * c[2]) / sum;
    c = [m, m, m];
  }
  if (look.hues) {
    const [h, s, v] = rgbToHsv(c);
    const gain = look.hues.reduce((k, band) => k * (1 + band.amount * window90(h, band.hue)), 1);
    c = hsvToRgb(h, clamp01(s * gain), v);
  }
  if (look.saturation !== undefined) {
    const y = luma(c);
    c = c.map((v) => y + look.saturation * (v - y));
  }
  c = c.map((v) => curve(v, look));
  const y = clamp01(luma(c));
  for (const [part, weight] of [['shadows', (1 - y) ** 2], ['highlights', y ** 2]]) {
    if (!look[part]) continue;
    const t = tint(look[part].hue);
    c = c.map((v, i) => v + look[part].strength * weight * t[i]);
  }
  return c.map(clamp01);
}

/** The look sampled on a `size`^3 grid: RGB floats, red fastest (the .cube order). */
function sampleLook(look, size = BUILTIN_SIZE) {
  const data = new Float64Array(size * size * size * 3);
  for (let b = 0; b < size; b++) {
    for (let g = 0; g < size; g++) {
      for (let r = 0; r < size; r++) {
        const out = applyLook(look, [r / (size - 1), g / (size - 1), b / (size - 1)]);
        data.set(out, ((b * size + g) * size + r) * 3);
      }
    }
  }
  return data;
}

/** LUT values (0..1) as stored: little-endian 16-bit, and the SHA-256 of those bytes. */
function encodeLut(values) {
  const bytes = Buffer.alloc(values.length * 2);
  for (let i = 0; i < values.length; i++) bytes.writeUInt16LE(Math.round(clamp01(values[i]) * 65535), i * 2);
  return { data: bytes.toString('base64'), hash: crypto.createHash('sha256').update(bytes).digest('hex') };
}

/** Every built-in look as the checked-in data holds it. */
function buildBuiltins() {
  return LOOKS.map((look) => ({ id: look.id, name: look.name, default_amount: 100, size: BUILTIN_SIZE, ...encodeLut(sampleLook(look)) }));
}

module.exports = { LOOKS, BUILTIN_SIZE, applyLook, sampleLook, encodeLut, buildBuiltins };
