/**
 * The photo editor's local work (issue 2619, round 5): masks with their own
 * sliders, healed and cloned spots, red eyes (photoEditLocal.js, through
 * photoEditMath.js). Pins:
 *  - the module still produces the shared fixtures' local case, which the
 *    browser's copy (editLocal.ts) is pinned to as well
 *  - strict validation with caps, and a bounded stored size
 *  - the brush's grid gives what a walk over every segment gives
 *  - masks live in the source frame: a crop, a turn or a flip never moves
 *    them; the render adds each mask's sliders where its weight says, within
 *    a level of the formulas
 *  - heal blends the source's texture into the target's tone, clone copies,
 *    red-eye darkens only red; the retouch runs before tone and colour
 */
const math = require('../../src/utils/photoEditMath');
const local = require('../../src/utils/photoEditLocal');
const fixtures = require('../fixtures/photoEditMath.fixtures.json');

const fx = fixtures.local;
const v = (input) => {
  const r = math.validateEditParams(input);
  if (r.error) throw new Error(r.error);
  return r.params;
};
const close = (a, b) => expect(a).toBeCloseTo(b, 9);
const deepClose = (actual, expected) => {
  if (typeof expected === 'number') return close(actual, expected);
  if (Array.isArray(expected)) return expected.forEach((x, i) => deepClose(actual[i], x));
  if (expected && typeof expected === 'object') return Object.keys(expected).forEach((k) => deepClose(actual[k], expected[k]));
  return expect(actual).toEqual(expected);
};

describe('shared fixtures (local)', () => {
  it('weights, local sliders, pixels and the retouch are still what the fixtures hold', () => {
    const [W, H] = fx.size;
    fx.masks.forEach((mask, i) => {
      const weight = local.maskWeight(mask, W, H);
      fx.probes.forEach(([x, y], j) => close(weight(x, y), fx.weights[i][j]));
    });
    const compiled = local.compileMasks(fx.masks, W, H);
    fx.probes.forEach(([x, y], j) => {
      const d = new Float64Array(10);
      local.localAt(compiled, x, y, d);
      deepClose(Array.from(d), fx.deltas[j]);
    });
    for (const c of fx.pixels) {
      const loc = Float64Array.from(c.loc);
      deepClose(fixtures.pixelsIn.map((px) => math.referencePixel(px, c.params, { loc, dc: 0.2, ds: 0.05 })), c.out);
      deepClose(fixtures.pixelsIn.map((px) => math.referencePixel(px, c.params, { loc, linear: true, exposureBias: 1 })), c.raw);
    }
    for (const w of fx.workspace) expect(local.spotWorkspace(w.spot, w.width, w.height)).toEqual({ pixels: w.pixels, bytes: w.bytes });
    for (const r of fx.retouch) {
      const img = (r.bits === 16 ? Uint16Array : Uint8Array).from(r.in);
      local.retouchSource(img, r.width, r.height, 3, fx.retouchParams, r.bits === 16 ? 65535 : 255);
      expect(Array.from(img)).toEqual(r.out);
    }
    deepClose({ sliders: local.LOCAL_SLIDERS, keys: local.LOCAL_KEYS, caps: local.CAPS, ranges: local.RANGES, retouch: local.RETOUCH, wb: math.LOCAL_WB }, fx.constants);
    for (const c of fx.validation) expect(v(c.in)).toEqual(c.out);
    for (const input of fx.refused) expect(math.validateEditParams(input).error).toEqual(expect.any(String));
    for (const c of fx.mergeParts) expect(math.mergeParts(c.source, c.from, c.parts)).toEqual(c.out);
  });
});

describe('validation and storage', () => {
  it('stores an edit without local work as it was stored before (no empty lists in the JSON)', () => {
    const params = v({ exposure: 0.5 });
    expect(params.masks).toEqual([]);
    expect(JSON.parse(math.canonicalJson(params))).not.toHaveProperty('masks');
    expect(math.parseStoredParams(math.canonicalJson(params))).toEqual(params);
  });

  it('keeps the local work through the stored JSON, and counts it as an edit', () => {
    const params = v({ masks: fx.masks, ...fx.retouchParams });
    const stored = math.canonicalJson(params);
    expect(math.parseStoredParams(stored)).toEqual(params);
    expect(math.isIdentity(v({ spots: fx.retouchParams.spots }))).toBe(false);
    expect(math.isIdentity(v({ masks: [{ id: 'a', name: 'A', kind: 'brush', strokes: [] }] }))).toBe(false);
    expect(math.hasGeometry(params)).toBe(false);
  });

  it('bounds the stored size at the caps', () => {
    const strokes = Array.from({ length: 7 }, () => ({ radius: 0.0123, feather: 50, flow: 50, points: Array.from({ length: 1000 }, (_, i) => 0.1234 + (i % 7) / 10) }));
    const masks = Array.from({ length: 8 }, (_, i) => ({
      id: `mask${i}`, name: 'A mask with quite a long name here', kind: i ? 'radial' : 'brush', amount: 55,
      adjust: Object.fromEntries(local.LOCAL_KEYS.map((key) => [key, key === 'exposure' ? -3.33 : -33])),
      ...(i ? { radial: { cx: 0.1234, cy: 0.5678, rx: 0.1234, ry: 0.0987, angle: -123.45, feather: 50 } } : { strokes }),
    }));
    const spots = Array.from({ length: 100 }, () => ({ kind: 'heal', points: [0.1234, 0.5678], radius: 0.0123, feather: 50, opacity: 50, dx: -0.1234, dy: 0.1234 }));
    const redEye = Array.from({ length: 20 }, () => ({ x: 0.1234, y: 0.5678, radius: 0.0123, pupil: 50, darken: 50 }));
    const json = math.canonicalJson(v({ masks, spots, redEye }));
    expect(json.length).toBeLessThan(120 * 1024);
    expect(math.validateEditParams({ masks, spots: [...spots, spots[0]] }).error).toMatch(/at most 100/);
    expect(math.validateEditParams({ redEye: [...redEye, redEye[0]] }).error).toMatch(/at most 20/);
    expect(math.validateEditParams({ masks: [{ ...masks[0], strokes: [...strokes, { ...strokes[0] }] }], spots }).error).toMatch(/at most 4000 points/);
  });

  it.each([
    [{ masks: {} }, /masks must be a list/],
    [{ masks: [{ id: 'a', name: '', kind: 'brush', strokes: [] }] }, /name/],
    [{ masks: [{ id: 'a', name: 'a\u0007', kind: 'brush', strokes: [] }] }, /name/],
    [{ masks: [{ id: 'a', name: 'a', kind: 'brush', strokes: [], sneaky: 1 }] }, /a mask takes only/],
    [{ masks: [{ id: 'a', name: 'a', kind: 'linear', linear: { x1: 0, y1: 0, x2: 5, y2: 0 } }] }, /x2 must be/],
    [{ masks: [{ id: 'a', name: 'a', kind: 'brush', adjust: { exposure: 4.5 }, strokes: [] }] }, /exposure must be/],
    [{ masks: [{ id: 'a', name: 'a', kind: 'brush', strokes: [{ radius: 0.1, feather: 0, flow: 50, points: [0.5] }] }] }, /x, y pairs/],
    [{ spots: [{ kind: 'heal', points: [0.5, 0.5], radius: 0.01, feather: 0, opacity: 100, dx: 1.5, dy: 0 }] }, /dx must be/],
    [{ redEye: [{ x: 0.5, y: 0.5, radius: 0.01, pupil: 50 }] }, /darken must be/],
  ])('refuses %j', (input, message) => {
    expect(math.validateEditParams(input).error).toMatch(message);
  });
});

describe('mask weights', () => {
  it('the brush grid gives what a walk over every segment gives', () => {
    const strokes = v({ masks: [{ id: 'b', name: 'b', kind: 'brush', strokes: [
      { radius: 0.05, feather: 70, flow: 60, points: [0.1, 0.1, 0.4, 0.15, 0.45, 0.6, 0.2, 0.9] },
      { erase: true, radius: 0.02, feather: 10, flow: 100, points: [0.4, 0.1, 0.42, 0.5] },
      { radius: 0.002, feather: 0, flow: 100, points: [0.7, 0.7] },
      { radius: 0.3, feather: 100, flow: 30, points: [0.8, 0.2, 0.9, 0.25] },
    ] }] }).masks[0];
    const weight = local.maskWeight(strokes, 900, 600);
    let worst = 0;
    for (let y = 0.5; y < 600; y += 7.3) {
      for (let x = 0.5; x < 900; x += 6.1) worst = Math.max(worst, Math.abs(weight(x, y) - local.brushWeightReference(strokes.strokes, 900, 600, x, y)));
    }
    expect(worst).toBeLessThan(1e-12);
  });

  it('linear: full before the start, nothing after the end; radial: inside, feathered, inverted', () => {
    const [linear, radial] = v({ masks: [
      { id: 'l', name: 'l', kind: 'linear', linear: { x1: 0.5, y1: 0, x2: 0.5, y2: 0.5 } },
      { id: 'r', name: 'r', kind: 'radial', radial: { cx: 0.5, cy: 0.5, rx: 0.2, ry: 0.1, angle: 90, feather: 50 }, invert: true },
    ] }).masks;
    const l = local.maskWeight(linear, 400, 200);
    expect(l(10, -5)).toBe(1);
    expect(l(10, 50)).toBeCloseTo(0.5, 9);
    expect(l(10, 150)).toBe(0);
    const r = local.maskWeight(radial, 400, 200);
    // Turned a quarter: the long axis (0.2 of the long side, 80 px) runs down.
    expect(r(200, 100)).toBe(0);
    expect(r(200, 100 + 79)).toBeGreaterThan(0.9);
    expect(r(200 + 30, 100)).toBeGreaterThan(0.1);
    expect(r(200 + 45, 100)).toBe(1);
  });
});

// A source of soft gradients, 8-bit.
const scene = (width, height) => {
  const data = Buffer.alloc(width * height * 3);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 3;
      data[i] = 60 + Math.round(120 * x / width);
      data[i + 1] = 80 + Math.round(90 * y / height);
      data[i + 2] = 140 - Math.round(60 * (x + y) / (width + height));
    }
  }
  return data;
};

describe('the render with masks', () => {
  const masks = [
    { id: 'r', name: 'r', kind: 'radial', radial: { cx: 0.3, cy: 0.4, rx: 0.15, ry: 0.1, angle: 20, feather: 60 }, adjust: { exposure: 1.2, temperature: 40, clarity: 30 } },
    { id: 'l', name: 'l', kind: 'linear', linear: { x1: 0.5, y1: 0, x2: 0.5, y2: 0.7 }, amount: 70, adjust: { highlights: -60, saturation: 50, contrast: 20 } },
    { id: 'b', name: 'b', kind: 'brush', adjust: { exposure: -1, whites: 40, blacks: -30, shadows: 30, tint: -50 }, strokes: [{ radius: 0.05, feather: 40, flow: 90, points: [0.6, 0.6, 0.85, 0.8] }] },
  ];

  it.each([
    ['no geometry', {}],
    ['a crop, a turn, a flip and a straighten', { rotate: 90, flipH: true, straighten: 6, crop: { x: 0.1, y: 0.15, w: 0.7, h: 0.6 } }],
  ])('adds each mask where its weight says, in the source frame: %s', (_name, geometry) => {
    const W = 120; const H = 80;
    const params = v({ ...geometry, exposure: 0.2, masks });
    const src = scene(W, H);
    const out = math.renderEdit(Buffer.from(src), W, H, 3, { ...params, clarity: 0 }, {});
    const size = math.outputSize(params, W, H);
    const map = math.inverseMapper(params, W, H, size);
    const compiled = local.compileMasks(params.masks, W, H);
    const d = new Float64Array(10);
    let worst = 0;
    let changed = 0;
    for (let y = 0; y < size.height; y += 3) {
      for (let x = 0; x < size.width; x += 3) {
        const p = map(x + 0.5, y + 0.5);
        if (p.x < 1 || p.y < 1 || p.x > W - 1 || p.y > H - 1) continue;
        const sx = Math.min(W - 1, Math.max(0, Math.round(p.x - 0.5)));
        const sy = Math.min(H - 1, Math.max(0, Math.round(p.y - 0.5)));
        const any = local.localAt(compiled, p.x, p.y, d);
        if (any) changed++;
        // The pixel's own colour, near enough for a soft gradient: a bilinear sample.
        const s = (sy * W + sx) * 3;
        const ref = math.referencePixel([src[s] / 255, src[s + 1] / 255, src[s + 2] / 255], { ...params, clarity: 0 }, { loc: any ? d : null });
        const o = (y * size.width + x) * 3;
        for (let c = 0; c < 3; c++) worst = Math.max(worst, Math.abs(out.data[o + c] - ref[c] * 255));
      }
    }
    expect(changed).toBeGreaterThan(50);
    // A soft gradient changes by about 1.5 levels a pixel: half a pixel of sampling.
    expect(worst).toBeLessThanOrEqual(3);
  });

  it('a hidden mask, a mask at 0 % or one with no slider set changes nothing', () => {
    const src = scene(60, 40);
    const plain = math.renderEdit(Buffer.from(src), 60, 40, 3, v({ exposure: 0.3 })).data;
    for (const mask of [{ ...masks[0], hidden: true }, { ...masks[0], amount: 0 }, { ...masks[0], adjust: {} }]) {
      expect(math.renderEdit(Buffer.from(src), 60, 40, 3, v({ exposure: 0.3, masks: [mask] })).data.equals(plain)).toBe(true);
    }
  });

  it('a local exposure on a JPEG rolls white off instead of clipping it', () => {
    const params = v({ masks: [{ id: 'a', name: 'a', kind: 'radial', radial: { cx: 0.5, cy: 0.5, rx: 2, ry: 2, angle: 0, feather: 0 }, adjust: { exposure: 1 } }] });
    const d = Float64Array.from([1, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
    const at = (x) => math.referencePixel([x, x, x], params, { loc: d })[0];
    expect(at(1)).toBeCloseTo(1, 3);
    expect(at(0.85)).toBeLessThan(at(0.95));
    expect(at(0.95)).toBeLessThan(at(1));
  });
});

describe('retouch', () => {
  const W = 160; const H = 100;
  const withBlemish = () => {
    const img = scene(W, H);
    for (let y = 45; y < 55; y++) for (let x = 45; x < 55; x++) { const i = (y * W + x) * 3; img[i] = 20; img[i + 1] = 20; img[i + 2] = 20; }
    return img;
  };
  const meanError = (a, b, x0, y0, x1, y1) => {
    let sum = 0; let n = 0;
    for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) for (let c = 0; c < 3; c++) { sum += Math.abs(a[(y * W + x) * 3 + c] - b[(y * W + x) * 3 + c]); n++; }
    return sum / n;
  };

  it('heal takes the source\'s texture in the target\'s tone: the blemish goes, the gradient goes on', () => {
    const clean = scene(W, H);
    const img = withBlemish();
    // The source lies elsewhere on the gradient: another tone, which healing must not bring along.
    local.retouchSource(img, W, H, 3, v({ spots: [{ kind: 'heal', points: [50 / W, 50 / H], radius: 0.06, feather: 30, opacity: 100, dx: 0.4, dy: 0.3 }] }), 255);
    expect(meanError(img, clean, 44, 44, 56, 56)).toBeLessThan(2);
    const cloned = withBlemish();
    local.retouchSource(cloned, W, H, 3, v({ spots: [{ kind: 'clone', points: [50 / W, 50 / H], radius: 0.06, feather: 30, opacity: 100, dx: 0.4, dy: 0.3 }] }), 255);
    // A clone copies, tone and all: the source's colour shows.
    expect(meanError(cloned, clean, 46, 46, 54, 54)).toBeGreaterThan(15);
    const s = (50 * W + 50) * 3;
    const from = ((50 + 30) * W + 50 + 64) * 3;
    expect(Math.abs(cloned[s] - clean[from])).toBeLessThanOrEqual(2);
  });

  it('leaves what lies outside a spot as it was', () => {
    const img = withBlemish();
    const before = Buffer.from(img);
    local.retouchSource(img, W, H, 3, v({ spots: [{ kind: 'heal', points: [50 / W, 50 / H], radius: 0.06, feather: 30, opacity: 100, dx: 0.4, dy: 0.3 }] }), 255);
    const R = 0.06 * W;
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        if (Math.hypot(x + 0.5 - 50, y + 0.5 - 50) < R) continue;
        for (let c = 0; c < 3; c++) expect(img[(y * W + x) * 3 + c]).toBe(before[(y * W + x) * 3 + c]);
      }
    }
  });

  it('red-eye makes a red pupil a dark neutral and leaves a white catchlight and a brown iris', () => {
    const N = 120;
    const img = Buffer.alloc(N * N * 3);
    for (let i = 0; i < N * N; i++) { img[i * 3] = 120; img[i * 3 + 1] = 80; img[i * 3 + 2] = 50; }
    for (let y = 54; y < 66; y++) for (let x = 54; x < 66; x++) { const i = (y * N + x) * 3; img[i] = 200; img[i + 1] = 40; img[i + 2] = 35; }
    const catchlight = (58 * N + 58) * 3;
    img[catchlight] = 250; img[catchlight + 1] = 250; img[catchlight + 2] = 250;
    local.retouchSource(img, N, N, 3, v({ redEye: [{ x: 0.5, y: 0.5, radius: 0.1, pupil: 90, darken: 50 }] }), 255);
    const pupil = (60 * N + 62) * 3;
    expect(img[pupil]).toBeLessThan(45);
    expect(Math.abs(img[pupil] - img[pupil + 1])).toBeLessThanOrEqual(1);
    expect([img[catchlight], img[catchlight + 1], img[catchlight + 2]]).toEqual([250, 250, 250]);
    // The brown iris inside the circle is not red enough (redness 0.33, in the fade): it keeps most of its colour.
    const iris = (60 * N + 52) * 3;
    expect(img[iris]).toBeGreaterThan(100);
  });

  it('the render retouches first, then applies the tone', () => {
    const edit = v({ exposure: 0.7, contrast: 20, spots: [{ kind: 'heal', points: [50 / W, 50 / H], radius: 0.06, feather: 30, opacity: 100, dx: 0.4, dy: 0.3 }], redEye: [{ x: 0.2, y: 0.2, radius: 0.05, pupil: 80, darken: 50 }] });
    const healed = withBlemish();
    local.retouchSource(healed, W, H, 3, edit, 255);
    const rendered = math.renderEdit(withBlemish(), W, H, 3, edit).data;
    const toneOnly = math.renderEdit(healed, W, H, 3, { ...edit, spots: [], redEye: [] }).data;
    expect(rendered.equals(toneOnly)).toBe(true);
  });

  it('retouches the RAW develop\'s 16-bit linear data the same way', () => {
    const r16 = Uint16Array.from(withBlemish(), (x) => x * 257);
    local.retouchSource(r16, W, H, 3, v({ spots: [{ kind: 'heal', points: [50 / W, 50 / H], radius: 0.06, feather: 30, opacity: 100, dx: 0.4, dy: 0.3 }] }), 65535);
    const clean = scene(W, H);
    let worst = 0;
    for (let y = 46; y < 54; y++) for (let x = 46; x < 54; x++) worst = Math.max(worst, Math.abs(r16[(y * W + x) * 3] / 257 - clean[(y * W + x) * 3]));
    expect(worst).toBeLessThan(4);
  });
});

describe('the retouch workspace (Codex round 66)', () => {
  // A heal stroke from corner to corner with the smallest brush.
  const diagonal = (kind, radius = 0.002) => ({
    kind, radius, feather: 30, opacity: 100, dx: 0.05, dy: -0.05,
    points: Array.from({ length: 64 }, (_, k) => Math.round((0.02 + 0.96 * k / 63) * 1e4) / 1e4).flatMap((t) => [t, t]),
  });

  it('works on the stroke\'s band, not on its bounding box', () => {
    const W = 4000; const H = 3000;
    for (const kind of ['heal', 'clone']) {
      const { pixels, bytes } = local.spotWorkspace(diagonal(kind), W, H);
      // The band is about the stroke's length times its width (plus the border).
      expect(pixels).toBeLessThan(W * H * 0.02);
      expect(bytes).toBeLessThan(32 * 2 ** 20);
    }
    // A two-point stroke from corner to corner is a band too.
    const straight = { ...diagonal('heal'), points: [0.01, 0.01, 0.99, 0.99] };
    expect(local.spotWorkspace(straight, W, H).pixels).toBeLessThan(W * H * 0.02);
  });

  it('refuses a spot whose workspace is over the budget, before it takes the memory', () => {
    const W = 400; const H = 300;
    const img = new Uint8Array(W * H * 3).fill(120);
    const big = { kind: 'heal', points: [0.5, 0.5], radius: 0.08, feather: 0, opacity: 100, dx: 0.2, dy: 0 };
    const { bytes } = local.spotWorkspace(big, W, H);
    expect(() => local.retouchSource(img, W, H, 3, { spots: [big], redEye: [] }, 255, { budgetBytes: bytes - 1 }))
      .toThrow(expect.objectContaining({ code: 'RETOUCH_TOO_LARGE' }));
    expect(() => local.retouchSource(img, W, H, 3, { spots: [big], redEye: [] }, 255, { budgetBytes: bytes })).not.toThrow();
  });

  it('heals a long thin stroke as one: the scratch goes, the picture round it stays', () => {
    const W = 240; const H = 160;
    const img = new Uint8Array(W * H * 3);
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) for (let c = 0; c < 3; c++) img[(y * W + x) * 3 + c] = 60 + x / 3 + c * 10;
    // A dark scratch along the diagonal.
    const scratch = [];
    for (let k = 0; k < W; k++) { const y = Math.round(k * (H - 1) / (W - 1)); scratch.push([k, y]); for (let c = 0; c < 3; c++) img[(y * W + k) * 3 + c] = 0; }
    const before = Uint8Array.from(img);
    local.retouchSource(img, W, H, 3, v({ spots: [{ kind: 'heal', points: [0.0021, 0.0031, 0.9979, 0.9969], radius: 0.01, feather: 20, opacity: 100, dx: 0, dy: 0.1 }] }), 255);
    // (Where its source, 16 px below, is still on the photo.)
    for (const [x, y] of scratch.slice(5, -30)) {
      const expected = 60 + x / 3;
      expect(Math.abs(img[(y * W + x) * 3] - expected)).toBeLessThan(6);
    }
    // Far from the stroke nothing changed.
    expect(img[(10 * W + 200) * 3]).toBe(before[(10 * W + 200) * 3]);
  });
});

describe('the retouch budget before saving (challenge of round 68)', () => {
  it('names the first spot whose workspace is over the budget', () => {
    const zigzag = { kind: 'heal', points: [0.05, 0.05, 0.95, 0.2, 0.05, 0.35, 0.95, 0.5, 0.05, 0.65, 0.95, 0.8, 0.05, 0.95, 0.95, 0.95], radius: 0.08, feather: 20, opacity: 100, dx: 0, dy: -0.05 };
    const small = { kind: 'heal', points: [0.3, 0.3], radius: 0.02, feather: 30, opacity: 100, dx: 0.1, dy: 0 };
    const over = local.retouchOverBudget({ spots: [small, zigzag, small] }, 6000, 4000, 512 * 2 ** 20);
    expect(over).toEqual({ index: 1, bytes: local.spotWorkspace(zigzag, 6000, 4000).bytes });
    expect(over.bytes).toBeGreaterThan(512 * 2 ** 20);
    expect(local.retouchOverBudget({ spots: [small] }, 6000, 4000, 512 * 2 ** 20)).toBeNull();
    expect(local.retouchOverBudget({}, 6000, 4000, 1)).toBeNull();
  });
});
