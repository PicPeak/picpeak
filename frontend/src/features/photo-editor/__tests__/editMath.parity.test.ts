/**
 * The browser's copy of the edit math (issue 2619) is pinned to the same
 * fixtures as the server's (backend/__tests__/utils/photoEditMath.test.js),
 * so the preview and the saved photo cannot drift apart unnoticed.
 */
import { readFileSync } from 'fs';
import { resolve } from 'path';
import { describe, expect, it } from 'vitest';
import * as math from '../editMath';
import * as local from '../editLocal';
import { applyEdit, normalizeCrop } from '../editorState';
import { DEFAULT_KEYMAP, EDITOR_COMMANDS, FIXED_COMMANDS, MAX_COMBOS, RESERVED } from '../keymap';
import { BASE_SIZES, BATCH_SIZE, LUT_LIMITS, PRESET_NAME_MAX } from '../limits';

const fixtures = JSON.parse(readFileSync(resolve(process.cwd(), '../backend/__tests__/fixtures/photoEditMath.fixtures.json'), 'utf8'));

const deepClose = (actual: unknown, expected: unknown): void => {
  if (typeof expected === 'number') { expect(actual as number).toBeCloseTo(expected, 9); return; }
  if (Array.isArray(expected)) { expected.forEach((v, i) => deepClose((actual as unknown[])[i], v)); return; }
  if (expected && typeof expected === 'object') {
    Object.keys(expected).forEach((k) => deepClose((actual as Record<string, unknown>)[k], (expected as Record<string, unknown>)[k]));
    return;
  }
  expect(actual).toEqual(expected);
};

describe('the parameter schema', () => {
  it('has the server\'s keys, defaults and slider ranges, no more and no fewer', () => {
    expect(Object.keys(math.DEFAULT_PARAMS).sort()).toEqual(Object.keys(fixtures.schema.defaults).sort());
    expect({ ...math.DEFAULT_PARAMS }).toEqual(fixtures.schema.defaults);
    expect(math.SLIDERS).toEqual(fixtures.schema.sliders);
  });

  it('has the server\'s other limits: straighten, the smallest crop, what a copy carries, request sizes', () => {
    expect(math.STRAIGHTEN_MAX).toBe(fixtures.schema.straightenMax);
    expect(math.MIN_CROP).toBe(fixtures.schema.minCrop);
    expect(math.TONE_KEYS).toEqual(fixtures.schema.toneKeys);
    expect([...math.GEOMETRY_KEYS]).toEqual(fixtures.schema.geometryKeys);
    expect(math.PARTS).toEqual(fixtures.schema.parts);
    expect({ batch: BATCH_SIZE, presetName: PRESET_NAME_MAX, baseSizes: [...BASE_SIZES], lut: { ...LUT_LIMITS } }).toEqual(fixtures.schema.limits);
  });

  it('has the server\'s keyboard commands and default keys, which it checks a changed map against', () => {
    expect(EDITOR_COMMANDS).toEqual(fixtures.keymap.commands);
    expect(FIXED_COMMANDS).toEqual(fixtures.keymap.fixed);
    expect(MAX_COMBOS).toBe(fixtures.keymap.maxCombos);
    expect(DEFAULT_KEYMAP).toEqual(fixtures.keymap.defaults);
    expect(RESERVED).toEqual(fixtures.keymap.reserved);
  });

  it('has the server\'s numbers of the pixel math', () => {
    expect({
      g0: math.G0, rawBaselineEv: math.RAW_BASELINE_EV, luma: [...math.LUMA], minLevel: math.MIN_LEVEL, levelScale: math.LEVEL_SCALE,
      tuning: JSON.parse(JSON.stringify(math.TUNING)), auto: { ...math.AUTO },
    }).toEqual(fixtures.constants);
  });

  it('normalises what it sends as the server stores it', () => {
    for (const { in: input, out } of fixtures.validation) {
      for (const key of Object.keys(math.SLIDERS) as math.SliderKey[]) {
        if (input[key] !== undefined) expect(math.normalizeSlider(key, input[key])).toBe(out[key]);
      }
      if (input.straighten !== undefined) expect(applyEdit(math.DEFAULT_PARAMS, { type: 'straighten', value: input.straighten }).straighten).toBe(out.straighten);
      if (input.crop !== undefined) expect(normalizeCrop(input.crop)).toEqual(out.crop);
      if (input.filter !== undefined) expect(math.normalizeFilter(input.filter)).toEqual(out.filter);
    }
  });

  it('copies parts of an edit as the server does', () => {
    for (const { source, from, parts, out } of fixtures.mergeParts) expect(math.mergeParts(source, from, parts)).toEqual(out);
  });

  it('an edit that only sets noise reduction is an edit', () => {
    expect(math.isIdentity({ ...math.DEFAULT_PARAMS, nr: 20 })).toBe(false);
  });
});

describe('editMath matches the server fixtures', () => {
  const prepFields = (p: math.Prepared) => ({
    matrix: p.matrix, gamma: p.gamma, whiteLevel: p.whiteLevel, blackLevel: p.blackLevel, whiteZone: p.whiteZone, whiteLight: p.whiteLight,
    lift: p.lift, shoulder: p.shoulder, shoulderColour: p.shoulderColour, baseline: p.baseline,
  });
  it.each(fixtures.cases.map((c: { name: string }) => [c.name, c]))('%s', (_name, c) => {
    const params = c.params as math.EditParams;
    deepClose(prepFields(math.prepare(params)), c.prep);
    deepClose(prepFields(math.prepare(params, { linear: true, exposureBias: 1 })), c.prepRaw);
    deepClose([0, 0.02, 0.1, 0.25, 0.4, 0.5, 0.6, 0.75, 0.9, 0.98, 1].map((x) => math.referencePixel([x, x, x], params)), c.grey);
    for (const p of c.pixels) {
      deepClose(math.referencePixel(p.in, params), p.out);
      deepClose(math.referencePixel(p.in, params, { dc: 0.3, ds: -0.1 }), p.detail);
      deepClose(math.referencePixel(p.in, params, { linear: true, exposureBias: 1 }), p.raw);
    }
    deepClose(math.effectiveCrop(params, 600, 400), c.crop);
    deepClose(math.outputSize(params, 600, 400, { maxPixels: 100000 }), c.output);
    // Where guests' drawings are placed on the edit being worked on (the
    // server's map to the cropped picture, p.out, has no copy here).
    for (const p of c.points) deepClose(math.mapPointToFrame(params, 600, 400, p.in), p.frame);
    // The local tools place their handles by these (round 5): there and back.
    for (const p of c.points) {
      deepClose(math.mapPointToEdited(params, 600, 400, p.in), p.out);
      deepClose(math.mapPointFromEdited(params, 600, 400, p.out), p.in);
    }
    const map = math.inverseMapper(params, 600, 400, math.outputSize(params, 600, 400));
    for (const p of c.inverse) deepClose(map(p.in[0], p.in[1]), p.out);
    expect(math.isIdentity(params)).toBe(c.name === 'identity');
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
    deepClose(math.detailSigmas(fixtures.sigmas.in[0], fixtures.sigmas.in[1]), fixtures.sigmas.out);
  });

  it('blurs like the server, and keeps a constant plane constant', () => {
    const { width, height, sigma } = fixtures.blur;
    const plane = Int16Array.from(fixtures.blur.in);
    math.blurPlane(plane, new Int16Array(plane.length), width, height, sigma);
    expect(Array.from(plane)).toEqual(fixtures.blur.out);
    const flat = new Int16Array(40 * 3).fill(-2048);
    math.blurPlane(flat, new Int16Array(flat.length), 40, 3, 1);
    expect(Array.from(flat).every((v) => v === -2048)).toBe(true);
  });

  it('builds the detail texture from the server\'s planes: log luminance and its two blurs', () => {
    const { width, height, rgb, level, clarity, sharpen } = fixtures.detail;
    const texture = math.detailTexture(Float32Array.from(rgb), width, height);
    // The fixture's light is in doubles, the texture's in floats: a level may round the other way.
    for (let i = 0; i < width * height; i++) {
      expect(Math.abs(texture[i * 4] * math.LEVEL_SCALE - level[i])).toBeLessThanOrEqual(1);
      expect(Math.abs(texture[i * 4 + 1] * math.LEVEL_SCALE - clarity[i])).toBeLessThanOrEqual(1);
      expect(Math.abs(texture[i * 4 + 2] * math.LEVEL_SCALE - sharpen[i])).toBeLessThanOrEqual(1);
    }
  });

  it('reads the base as linear light: the sRGB curve for 8 bits, a plain scale for a 16-bit develop', () => {
    const rgba = Uint8ClampedArray.from([0, 128, 255, 255, 10, 200, 64, 0]);
    const light = math.linearPixels({ rgba }, 2);
    [0, 128, 255, 10, 200, 64].forEach((value, i) => expect(light[i]).toBeCloseTo(math.srgbToLinear(value / 255), 6));
    const develop = math.linearPixels({ rgb16: Uint16Array.from([0, 32768, 65535]) }, 1);
    expect(Array.from(develop)).toEqual([0, Math.fround(32768 / 65535), 1]);
  });

  it('samples a filter\'s LUT and mixes it by its strength as the server does, last in the pipeline', () => {
    const lut = { size: fixtures.lut.size, data: Float32Array.from(fixtures.lut.data) };
    // The LUT in floats, the fixture in doubles.
    const near = (actual: number[], expected: number[]) => expected.forEach((v, i) => expect(actual[i]).toBeCloseTo(v, 6));
    for (const { in: rgb, amount, out } of fixtures.lut.apply) near(math.applyLut(lut, amount, [...rgb]), out);
    for (const { params, out, raw } of fixtures.lut.pixels) {
      fixtures.pixelsIn.forEach((p: number[], i: number) => {
        near(math.referencePixel(p, params, { lut }), out[i]);
        near(math.referencePixel(p, params, { lut, linear: true, exposureBias: 1 }), raw[i]);
      });
    }
  });

  it('the shader map is the inverse map as a matrix', () => {
    const params = fixtures.cases.find((c: { name: string }) => c.name === 'mixed').params as math.EditParams;
    const out = math.outputSize(params, 600, 400);
    const map = math.inverseMapper(params, 600, 400, out);
    const m = math.inverseAffine(params, 600, 400, out);
    for (const [x, y] of [[0.5, 0.5], [100, 30], [out.width - 1, out.height - 2]]) {
      const p = map(x, y);
      expect(m[0] * x + m[1] * y + m[2]).toBeCloseTo(p.x, 6);
      expect(m[3] * x + m[4] * y + m[5]).toBeCloseTo(p.y, 6);
    }
  });
});

describe('local work (round 5): masks, spots, red eyes', () => {
  const fx = fixtures.local;
  it('has the server\'s sliders, caps, ranges and numbers', () => {
    expect({
      sliders: local.LOCAL_SLIDERS, keys: local.LOCAL_KEYS, caps: { ...local.CAPS },
      ranges: JSON.parse(JSON.stringify(local.RANGES)), retouch: JSON.parse(JSON.stringify(local.RETOUCH)), wb: { ...math.LOCAL_WB },
    }).toEqual(JSON.parse(JSON.stringify(fx.constants)));
  });

  it('weighs every mask at every probe as the server does, and sums the local sliders the same way', () => {
    const [W, H] = fx.size;
    fx.masks.forEach((mask: local.Mask, i: number) => {
      const weight = local.maskWeight(mask, W, H);
      fx.probes.forEach(([x, y]: number[], j: number) => expect(weight(x, y)).toBeCloseTo(fx.weights[i][j], 9));
    });
    const compiled = local.compileMasks(fx.masks, W, H)!;
    fx.probes.forEach(([x, y]: number[], j: number) => {
      const d = new Float64Array(10);
      local.localAt(compiled, x, y, d);
      deepClose(Array.from(d), fx.deltas[j]);
    });
  });

  it('gives each pixel the server\'s colour with local sliders, for a JPEG and a RAW', () => {
    for (const c of fx.pixels) {
      const params = math.toParams(c.params);
      deepClose(fixtures.pixelsIn.map((px: number[]) => math.referencePixel(px, params, { loc: c.loc, dc: 0.2, ds: 0.05 })), c.out);
      deepClose(fixtures.pixelsIn.map((px: number[]) => math.referencePixel(px, params, { loc: c.loc, linear: true, exposureBias: 1 })), c.raw);
    }
  });

  it('works out a spot\'s workspace on the server\'s numbers, so a stroke is refused as the save would be (challenge of round 68)', () => {
    expect(fx.workspace.length).toBeGreaterThan(0);
    for (const w of fx.workspace) {
      expect([w.width, w.height, local.spotWorkspace(w.spot, w.width, w.height)]).toEqual([w.width, w.height, { pixels: w.pixels, bytes: w.bytes }]);
    }
  });

  it('heals, clones and takes the red out exactly as the server does, 8-bit and 16-bit', () => {
    for (const r of fx.retouch) {
      const img = r.bits === 16 ? Uint16Array.from(r.in) : Uint8Array.from(r.in);
      local.retouchSource(img, r.width, r.height, 3, fx.retouchParams, r.bits === 16 ? 65535 : 255);
      expect(Array.from(img)).toEqual(r.out);
    }
    // The browser's own canvas pixels (RGBA, clamped) give the same.
    const r8 = fx.retouch[0];
    const rgba = new Uint8ClampedArray(r8.width * r8.height * 4);
    for (let i = 0; i < r8.width * r8.height; i++) { rgba.set(r8.in.slice(i * 3, i * 3 + 3), i * 4); rgba[i * 4 + 3] = 255; }
    local.retouchSource(rgba, r8.width, r8.height, 4, fx.retouchParams, 255);
    const rgb = [];
    for (let i = 0; i < r8.width * r8.height; i++) rgb.push(rgba[i * 4], rgba[i * 4 + 1], rgba[i * 4 + 2]);
    expect(rgb).toEqual(r8.out);
  });

  it('checks local work as the server does: the same values kept, the same refused', () => {
    for (const c of fx.validation) {
      const out = local.validateLocal(c.in);
      expect(out).toEqual({ masks: c.out.masks, spots: c.out.spots, redEye: c.out.redEye });
    }
    for (const input of fx.refused) expect(local.validateLocal(input)).toHaveProperty('error');
  });

  it('copies the masks and the retouch as parts of their own', () => {
    for (const c of fx.mergeParts) {
      expect(math.mergeParts(math.toParams(c.source), math.toParams(c.from), c.parts)).toEqual(c.out);
    }
  });
});
