/**
 * The photo editor's math (issue 2619). Pins:
 *  - the module still produces the shared fixtures, which the browser's copy
 *    (frontend editMath.ts) is pinned to as well
 *  - a JPEG with no edit is unchanged; the RAW look puts grey and white where
 *    the spec says; every tone slider keeps the tones in order; sliders go
 *    the way they are labelled; no channel goes negative or past white
 *  - the server's pixel pass (tables, two passes) matches the formulas within
 *    a level, for 8-bit and 16-bit linear input
 *  - geometry: the crop never leaves the straightened image, points map
 *    there and back, output sizes stay bounded
 *  - the filter: trilinear LUT sampling and its strength as the fixtures
 *    hold them, an identity LUT changes nothing, the render applies it
 *    within a level of the formulas and refuses to run without its LUT
 */
const keys = require('../../src/utils/photoEditorKeys');
const math = require('../../src/utils/photoEditMath');
const fixtures = require('../fixtures/photoEditMath.fixtures.json');

const close = (a, b) => expect(a).toBeCloseTo(b, 9);
const deepClose = (actual, expected) => {
  if (typeof expected === 'number') return close(actual, expected);
  if (Array.isArray(expected)) return expected.forEach((v, i) => deepClose(actual[i], v));
  if (expected && typeof expected === 'object') return Object.keys(expected).forEach((k) => deepClose(actual[k], expected[k]));
  return expect(actual).toEqual(expected);
};

describe('shared fixtures', () => {
  const prepFields = (p) => ({
    matrix: p.matrix, gamma: p.gamma, whiteLevel: p.whiteLevel, blackLevel: p.blackLevel, whiteZone: p.whiteZone, whiteLight: p.whiteLight,
    lift: p.lift, shoulder: p.shoulder, shoulderColour: p.shoulderColour, baseline: p.baseline,
  });
  it.each(fixtures.cases.map((c) => [c.name, c]))('%s', (_name, c) => {
    expect(math.validateEditParams(c.params)).toEqual({ params: c.params });
    deepClose(prepFields(math.prepare(c.params)), c.prep);
    deepClose(prepFields(math.prepare(c.params, { linear: true, exposureBias: 1 })), c.prepRaw);
    deepClose([0, 0.02, 0.1, 0.25, 0.4, 0.5, 0.6, 0.75, 0.9, 0.98, 1].map((x) => math.referencePixel([x, x, x], c.params)), c.grey);
    for (const p of c.pixels) {
      deepClose(math.referencePixel(p.in, c.params), p.out);
      deepClose(math.referencePixel(p.in, c.params, { dc: 0.3, ds: -0.1 }), p.detail);
      deepClose(math.referencePixel(p.in, c.params, { linear: true, exposureBias: 1 }), p.raw);
    }
    deepClose(math.effectiveCrop(c.params, 600, 400), c.crop);
    deepClose(math.outputSize(c.params, 600, 400, { maxPixels: 100000 }), c.output);
    for (const p of c.points) {
      deepClose(math.mapPointToEdited(c.params, 600, 400, p.in), p.out);
      deepClose(math.mapPointToFrame(c.params, 600, 400, p.in), p.frame);
    }
    const map = math.inverseMapper(c.params, 600, 400, math.outputSize(c.params, 600, 400));
    for (const p of c.inverse) deepClose(map(p.in[0], p.in[1]), p.out);
  });

  it('the schema, the limits and the numbers of the pixel math', () => {
    expect(fixtures.schema).toEqual({
      defaults: math.DEFAULT_PARAMS, sliders: math.SLIDERS, straightenMax: math.STRAIGHTEN_MAX, minCrop: math.MIN_CROP,
      toneKeys: math.TONE_KEYS, geometryKeys: math.GEOMETRY_KEYS, parts: math.PARTS, limits: math.LIMITS,
    });
    expect(fixtures.keymap).toEqual({ commands: keys.COMMANDS, fixed: keys.FIXED, maxCombos: keys.MAX_COMBOS, defaults: keys.DEFAULT_KEYMAP, reserved: keys.RESERVED });
    // The defaults themselves pass the server's check: no key gives two commands.
    const { escape, ...movable } = keys.DEFAULT_KEYMAP;
    expect(escape).toEqual([{ key: 'escape' }]);
    expect(keys.validateShortcuts(movable)).toEqual({ shortcuts: {} });
    expect(fixtures.constants).toEqual({
      g0: math.G0, rawBaselineEv: math.RAW_BASELINE_EV, luma: math.LUMA, minLevel: math.MIN_LEVEL, levelScale: math.LEVEL_SCALE,
      tuning: JSON.parse(JSON.stringify(math.TUNING)), auto: { ...math.AUTO },
    });
  });

  it('validation, copying parts and the detail planes', () => {
    for (const { in: input, out } of fixtures.validation) expect(math.validateEditParams(input)).toEqual({ params: out });
    for (const { source, from, parts, out } of fixtures.mergeParts) expect(math.mergeParts(source, from, parts)).toEqual(out);
    const { width, height, rgb, level } = fixtures.detail;
    expect(level).toEqual(Array.from({ length: width * height }, (_, i) => (
      math.quantLevel(math.LUMA[0] * rgb[i * 3] + math.LUMA[1] * rgb[i * 3 + 1] + math.LUMA[2] * rgb[i * 3 + 2])
    )));
  });

  it('white balance, sigmoid, auto tone, statistics, blur boxes and radii', () => {
    deepClose(math.fitSigmoid(), fixtures.sigmoid);
    for (const { in: [t, n], out } of fixtures.whiteBalance) deepClose(math.whiteBalanceMatrix(t, n), out);
    for (const { stats, rawStats, out, raw } of fixtures.autoTone) {
      expect(math.autoTone(stats)).toEqual(out);
      expect(math.autoTone(rawStats, { linear: true })).toEqual(raw);
    }
    for (const { in: light, white, out } of fixtures.toneStats) deepClose(math.toneStats(light, white), out);
    for (const { sigma, out } of fixtures.boxes) expect(math.boxesForGauss(sigma)).toEqual(out);
    deepClose(math.detailSigmas(...fixtures.sigmas.in), fixtures.sigmas.out);
  });
});

describe('look and guarantees', () => {
  const grey = (params, x, options) => math.referencePixel([x, x, x], params, options)[1];
  const level8 = (params, v) => math.referencePixel([v / 255, v / 255, v / 255], params).map((c) => Math.round(c * 255));
  const inOrder = (params) => {
    const prep = math.prepare(params);
    let previous = -1;
    for (let i = 0; i <= 1000; i++) {
      const y = grey(params, i / 1000, { prep });
      expect(y).toBeGreaterThanOrEqual(previous - 1e-9);
      previous = y;
    }
  };

  it('highlights to the left leave a JPEG\'s clipped white white, and still darken the bright tones under it', () => {
    for (const highlights of [-45, -100]) {
      const params = { ...math.DEFAULT_PARAMS, highlights };
      expect(level8(params, 255)).toEqual([255, 255, 255]);
      expect(level8(params, 200)[0]).toBeLessThan(200 - 10);
      inOrder(params);
    }
    // With the exposure up, white is still where the exposure put it.
    const lifted = { ...math.DEFAULT_PARAMS, exposure: -1 };
    expect(level8({ ...lifted, highlights: -100 }, 255)).toEqual(level8(lifted, 255));
  });

  it('temperature acts over its whole range, both ways', () => {
    const red = (temperature) => math.whiteBalanceMatrix(temperature, 0)[0];
    for (const [a, b] of [[60, 76], [76, 88], [88, 100], [-60, -76], [-76, -88], [-88, -100]]) {
      expect(Math.abs(red(a) - red(b))).toBeGreaterThan(0.005);
    }
  });

  it('blacks to the right lift black into view and leave white where it is', () => {
    const params = { ...math.DEFAULT_PARAMS, blacks: 100 };
    expect(level8(params, 0)[0]).toBeGreaterThanOrEqual(30);
    expect(level8(params, 0)[0]).toBeLessThanOrEqual(60);
    expect(level8({ ...math.DEFAULT_PARAMS, blacks: 50 }, 0)[0]).toBeGreaterThanOrEqual(15);
    expect(level8(params, 255)).toEqual([255, 255, 255]);
    inOrder(params);
    inOrder({ ...params, exposure: -5, contrast: 100 });
  });

  it('saturation and vibrance leave neutrals neutral: white stays white, greys their level', () => {
    for (const colour of [{ saturation: 50 }, { saturation: 100 }, { vibrance: 100 }, { saturation: 100, vibrance: 100 }]) {
      const params = { ...math.DEFAULT_PARAMS, ...colour };
      for (const v of [0, 64, 128, 200, 244, 255]) expect(level8(params, v)).toEqual([v, v, v]);
    }
    // A strong colour pushed past white is still brought back under it.
    const pushed = math.referencePixel([1, 0.2, 0.1], { ...math.DEFAULT_PARAMS, saturation: 100 });
    for (const c of pushed) expect(c).toBeLessThanOrEqual(1);
    expect(pushed[1]).toBeLessThan(pushed[0]);
  });

  it('auto tone does no harm: bounded, and near nothing on a picture that needs nothing', () => {
    const scene = (name) => fixtures.autoTone.find((entry) => entry.name === name);
    for (const { out, raw } of fixtures.autoTone) {
      for (const tone of [out, raw]) {
        expect(tone.exposure).toBeLessThanOrEqual(1.5);
        expect(tone.exposure).toBeGreaterThanOrEqual(-1);
        expect(tone.contrast).toBeGreaterThanOrEqual(0);
        expect(tone.contrast).toBeLessThanOrEqual(10);
        expect(tone.highlights).toBeLessThanOrEqual(0);
        expect(tone.shadows).toBeGreaterThanOrEqual(0);
      }
      // A JPEG's clipped white has nothing to bring back: never darker.
      expect(out.exposure).toBeGreaterThanOrEqual(0);
    }
    for (const value of Object.values(scene('a full-range ramp').out)) expect(Math.abs(value)).toBeLessThanOrEqual(5);
    // Snow, a white dress: stays bright, no contrast piled on.
    expect(scene('high key').out).toMatchObject({ contrast: 0, highlights: 0 });
    expect(scene('high key').out.exposure).toBeLessThanOrEqual(0.3);
    // A dark scene with lights in it is meant to be dark; its shadows open a little.
    expect(scene('low key with lights').out.exposure).toBeLessThanOrEqual(0.3);
    expect(scene('low key with lights').out.shadows).toBeGreaterThan(0);
    // Underexposed: brighter, by no more than a stop and a half.
    expect(scene('underexposed').out.exposure).toBeGreaterThanOrEqual(0.5);
    expect(scene('flat').out.contrast).toBeGreaterThan(0);
    // Only a RAW with a real share clipped is taken down.
    expect(scene('clipped').raw.exposure).toBeLessThan(0);
    expect(scene('clipped').out.highlights).toBeLessThan(0);
  });

  it('a JPEG with no edit is unchanged, to the 8-bit level', () => {
    for (let v = 0; v <= 255; v++) {
      const out = math.referencePixel([v / 255, (255 - v) / 255, ((v * 7) % 256) / 255], math.DEFAULT_PARAMS);
      expect(out.map((c) => Math.round(c * 255))).toEqual([v, 255 - v, (v * 7) % 256]);
    }
  });

  it('the RAW look: middle grey near 119 after the baseline, clipping white below 255, black near 0', () => {
    const raw = { ...math.DEFAULT_PARAMS, develop: true };
    const middle = math.G0 / 2 ** math.RAW_BASELINE_EV;
    expect(Math.round(grey(raw, middle, { linear: true }) * 255)).toBe(119);
    expect(Math.round(grey(raw, 1, { linear: true }) * 255)).toBeLessThan(250);
    expect(Math.round(grey(raw, 0, { linear: true }) * 255)).toBeLessThanOrEqual(2);
  });

  it.each(['contrast', 'highlights', 'shadows', 'whites', 'blacks', 'exposure', 'clarity'].flatMap((key) => [
    [key, -100, false], [key, 100, false], [key, -100, true], [key, 100, true],
  ]))('keeps the tones in order with %s at %d (RAW: %s)', (key, value, linear) => {
    const params = { ...math.DEFAULT_PARAMS, [key]: key === 'exposure' ? value / 20 : value };
    const prep = math.prepare(params, { linear });
    let previous = -1;
    for (let i = 0; i <= 1000; i++) {
      const x = i / 1000;
      const o = math.referencePixel([x, x, x], params, { linear, prep });
      const y = 0.2126 * o[0] + 0.7152 * o[1] + 0.0722 * o[2];
      expect(y).toBeGreaterThanOrEqual(previous - 1e-9);
      previous = y;
    }
  });

  it('the sliders go the way they say', () => {
    const p = math.DEFAULT_PARAMS;
    expect(grey({ ...p, highlights: -60 }, 0.8)).toBeLessThan(0.8);
    expect(grey({ ...p, shadows: 60 }, 0.1)).toBeGreaterThan(0.1);
    expect(grey({ ...p, whites: 60 }, 0.8)).toBeGreaterThan(0.8);
    expect(grey({ ...p, blacks: -60 }, 0.05)).toBeLessThan(0.05);
    const warm = math.referencePixel([0.5, 0.5, 0.5], { ...p, temperature: 50 });
    expect(warm[0]).toBeGreaterThan(warm[2]);
    const magenta = math.referencePixel([0.5, 0.5, 0.5], { ...p, tint: 50 });
    expect(magenta[1]).toBeLessThan(magenta[0]);
  });

  it('never makes a negative channel, and pushes past-white values under a shoulder', () => {
    const p = { ...math.DEFAULT_PARAMS, saturation: 100, vibrance: 100, temperature: -100, exposure: 2 };
    for (const rgb of [[0.9, 0.05, 0.02], [0.02, 0.9, 0.05], [1, 1, 1], [0.3, 0.3, 0.9]]) {
      const out = math.referencePixel(rgb, p);
      for (const c of out) {
        expect(c).toBeGreaterThanOrEqual(0);
        expect(c).toBeLessThanOrEqual(1);
      }
    }
    expect(math.prepare(p).shoulder).toBeGreaterThan(1);
  });
});

describe('server pixel pass vs the formulas', () => {
  const card = (width, height, max = 255) => {
    const data = max > 255 ? new Uint16Array(width * height * 3) : Buffer.alloc(width * height * 3);
    for (let i = 0; i < width * height; i++) {
      data[i * 3] = Math.round(((i * 7) % 256) / 255 * max);
      data[i * 3 + 1] = Math.round(((i * 13 + 40) % 256) / 255 * max);
      data[i * 3 + 2] = Math.round(((i * 29 + 90) % 256) / 255 * max);
    }
    return data;
  };

  it('identity is an exact copy', () => {
    const src = card(64, 48);
    expect(math.renderEdit(src, 64, 48, 3, math.DEFAULT_PARAMS).data.equals(src)).toBe(true);
  });

  it.each(fixtures.cases.filter((c) => !math.hasGeometry(c.params)).map((c) => [c.name, c.params]))(
    'within a level of the formulas without detail: %s', (_name, input) => {
      const params = { ...input, clarity: 0, sharpen: 0, shadows: 0, highlights: 0, whites: 0, blacks: 0 };
      for (const linear of [false, true]) {
        const src = card(64, 48, linear ? 65535 : 255);
        const out = math.renderEdit(src, 64, 48, 3, params, { linear }).data;
        const scale = linear ? 65535 : 255;
        let worst = 0;
        for (let i = 0; i < 64 * 48; i++) {
          const ref = math.referencePixel([src[i * 3] / scale, src[i * 3 + 1] / scale, src[i * 3 + 2] / scale], params, { linear });
          for (let c = 0; c < 3; c++) worst = Math.max(worst, Math.abs(out[i * 3 + c] - ref[c] * 255));
        }
        expect(worst).toBeLessThanOrEqual(1);
      }
    },
  );
});

describe('blur planes', () => {
  const blur = (values, width, height, sigma) => {
    const plane = Int16Array.from(values);
    math.blurPlane(plane, new Int16Array(plane.length), width, height, sigma);
    return Array.from(plane);
  };

  it('keeps a constant plane constant, negative values included', () => {
    for (const value of [-2048, 0, 1234]) {
      for (const sigma of [0.8, 1, 2.5, 23]) {
        expect(blur(new Array(40 * 3).fill(value), 40, 3, sigma)).toEqual(new Array(40 * 3).fill(value));
      }
    }
  });

  it('changes nothing with boxes of radius 0', () => {
    expect(math.boxesForGauss(0.5)).toEqual([1, 1, 1]);
    const values = [5, -3, 100, 7, 0, -40];
    expect(blur(values, 6, 1, 0.5)).toEqual(values);
  });

  it('clamps at the edges: the window repeats the edge sample', () => {
    // sigma 0.8 is two boxes of radius 0 and one of radius 1: on one row,
    // each sample averages its neighbours, the first (v0, v0, v1), the last
    // (v4, v5, v5).
    expect(math.boxesForGauss(0.8)).toEqual([1, 1, 3]);
    expect(blur([0, 30, 60, 90, 120, 150], 6, 1, 0.8)).toEqual([10, 30, 60, 90, 120, 140]);
    expect(blur([0, 30, 60, 90, 120, 150], 1, 6, 0.8)).toEqual([10, 30, 60, 90, 120, 140]);
  });

  it('matches the shared fixture', () => {
    expect(blur(fixtures.blur.in, fixtures.blur.width, fixtures.blur.height, fixtures.blur.sigma)).toEqual(fixtures.blur.out);
  });
});

describe('geometry', () => {
  it('keeps every corner of the effective crop on the straightened image', () => {
    for (const straighten of [-45, -12.5, -1, 1, 7, 30, 45]) {
      for (const rotate of [0, 90]) {
        const params = { ...math.DEFAULT_PARAMS, rotate, straighten, crop: { x: 0.05, y: 0.1, w: 0.9, h: 0.6 } };
        const out = math.outputSize(params, 900, 600);
        const map = math.inverseMapper(params, 900, 600, out);
        for (const [x, y] of [[0, 0], [out.width, 0], [0, out.height], [out.width, out.height]]) {
          const p = map(x, y);
          expect(p.x).toBeGreaterThanOrEqual(-0.5);
          expect(p.x).toBeLessThanOrEqual(900.5);
          expect(p.y).toBeGreaterThanOrEqual(-0.5);
          expect(p.y).toBeLessThanOrEqual(600.5);
        }
      }
    }
  });

  it('maps points to the edit and back', () => {
    const params = math.validateEditParams({ rotate: 270, flipH: true, straighten: -4, crop: { x: 0.2, y: 0.1, w: 0.5, h: 0.7 } }).params;
    for (const point of [{ x: 0.3, y: 0.4 }, { x: 0.5, y: 0.5 }, { x: 0.45, y: 0.6 }]) {
      const back = math.mapPointFromEdited(params, 1200, 800, math.mapPointToEdited(params, 1200, 800, point));
      expect(back.x).toBeCloseTo(point.x, 9);
      expect(back.y).toBeCloseTo(point.y, 9);
    }
  });

  it('bounds the output: never larger than the source nor the cap, never empty', () => {
    const tiny = math.validateEditParams({ crop: { x: 0, y: 0, w: 0.02, h: 0.02 } }).params;
    expect(math.outputSize(tiny, 40, 40)).toMatchObject({ width: 1, height: 1 });
    const whole = math.outputSize(math.DEFAULT_PARAMS, 12000, 9000, { maxPixels: 36e6 });
    expect(whole.width * whole.height).toBeLessThanOrEqual(36e6 + 12000);
    expect(math.outputSize({ ...math.DEFAULT_PARAMS, straighten: 45 }, 6000, 4000).width).toBeLessThanOrEqual(6000);
  });
});

describe('the filter', () => {
  const lut = { size: fixtures.lut.size, data: fixtures.lut.data };
  const identity = (size) => {
    const data = [];
    for (let b = 0; b < size; b++) for (let g = 0; g < size; g++) for (let r = 0; r < size; r++) data.push(r / (size - 1), g / (size - 1), b / (size - 1));
    return { size, data };
  };

  it('samples the LUT trilinearly and mixes it by the strength, as the fixtures hold it', () => {
    for (const { in: rgb, amount, out } of fixtures.lut.apply) deepClose(math.applyLut(lut, amount, [...rgb]), out);
    for (const { params, out, raw } of fixtures.lut.pixels) {
      deepClose(fixtures.pixelsIn.map((p) => math.referencePixel(p, params, { lut })), out);
      deepClose(fixtures.pixelsIn.map((p) => math.referencePixel(p, params, { lut, linear: true, exposureBias: 1 })), raw);
    }
  });

  it('hits the grid points exactly, and an identity LUT changes nothing at any size', () => {
    expect(math.applyLut(lut, 1, [0.25, 0.5, 0.75])).toEqual([0, 1, 2].map((c) => lut.data[((3 * 5 + 2) * 5 + 1) * 3 + c]));
    for (const size of [2, 3, 17]) {
      const rgb = [0.13, 0.62, 0.97];
      math.applyLut(identity(size), 1, rgb);
      deepClose(rgb, [0.13, 0.62, 0.97]);
    }
  });

  it('is applied last: a filter-only edit at 0 % is no edit, and validation keeps it whole', () => {
    const filter = { id: 'warm-film', lut: 'c'.repeat(64), amount: 0 };
    expect(math.isIdentity(math.validateEditParams({ filter }).params)).toBe(true);
    expect(math.validateEditParams({ filter: { ...filter, amount: 40 } }).params.filter).toEqual({ ...filter, amount: 40 });
    for (const bad of [{ ...filter, amount: 101 }, { ...filter, lut: 'xyz' }, { ...filter, id: 'Warm Film' }, { ...filter, extra: 1 }, 'warm']) {
      expect(math.validateEditParams({ filter: bad }).error).toBeTruthy();
    }
    expect(math.canonicalJson(math.validateEditParams({ filter: { amount: 40, lut: filter.lut, id: filter.id } }).params))
      .toContain(`"filter":{"id":"warm-film","lut":"${filter.lut}","amount":40}`);
  });

  it('the render applies the LUT within a level of the formulas, and never without it', () => {
    const params = math.validateEditParams({ exposure: 0.4, saturation: 20, filter: { id: 'u1', lut: 'f'.repeat(64), amount: 75 } }).params;
    const src = Buffer.alloc(48 * 32 * 3);
    for (let i = 0; i < src.length; i++) src[i] = (i * 37) % 256;
    const out = math.renderEdit(src, 48, 32, 3, params, { lut }).data;
    let worst = 0;
    for (let i = 0; i < 48 * 32; i++) {
      const ref = math.referencePixel([src[i * 3] / 255, src[i * 3 + 1] / 255, src[i * 3 + 2] / 255], params, { lut });
      for (let c = 0; c < 3; c++) worst = Math.max(worst, Math.abs(out[i * 3 + c] - ref[c] * 255));
    }
    expect(worst).toBeLessThanOrEqual(1);
    expect(() => math.renderEdit(src, 48, 32, 3, params)).toThrow(/LUT/);
  });
});

describe('validation', () => {
  it('normalises: rounds, drops a whole-frame crop, stores identity as no edit', () => {
    const { params } = math.validateEditParams({ exposure: 0.123456, contrast: 10.6, crop: { x: 0, y: 0, w: 1, h: 1 } });
    expect(params).toMatchObject({ exposure: 0.12, contrast: 11, crop: null });
    expect(math.isIdentity(math.validateEditParams({ exposure: -0.001 }).params)).toBe(true);
    expect(math.parseStoredParams('{"v":1}')).toBeNull();
    expect(math.parseStoredParams('{"v":1,"exposure":1}')).toMatchObject({ exposure: 1 });
    expect(math.parseStoredParams('not json')).toBeNull();
    expect(math.parseStoredParams('{"exposure":99}')).toBeNull();
  });

  it.each([
    [null], [[]], [{ crop: [0, 0, 1, 1] }], [{ crop: { x: 0, y: 0, w: 1, h: 1, z: 1 } }], [{ exposure: Number.NaN }],
    [{ exposure: Infinity }], [{ flipH: 1 }], [{ rotate: '90' }], [{ __proto__: { exposure: 1 }, foo: 1 }],
  ])('refuses %j', (input) => {
    expect(math.validateEditParams(input).error).toBeTruthy();
  });
});
