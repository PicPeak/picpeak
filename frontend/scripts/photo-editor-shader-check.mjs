#!/usr/bin/env node
/**
 * Compiles the photo editor's preview shader in a real browser and compares
 * what it draws with the CPU reference (editMath.referencePixel), pixel by
 * pixel (issue 2619). The unit tests cannot do this: jsdom has no WebGL.
 *
 * Run from frontend/, after `npm ci` here and in the repository root (which
 * has Playwright, as the E2E suite does):
 *
 *   node scripts/photo-editor-shader-check.mjs            # software GL (SwiftShader)
 *   node scripts/photo-editor-shader-check.mjs --gpu      # the machine's GPU
 *
 * PLAYWRIGHT_CHROMIUM names a Chromium binary to use instead of Playwright's
 * own; NODE_PATH is honoured when Playwright is installed somewhere else.
 * Exits 1 when a case is beyond the tolerances below (8-bit levels).
 */
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const TOLERANCE = { mean: 0.5, p999: 1.5, max: 3 };

const here = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(path.join(here, '..', '..', 'package.json'));
let chromium;
try {
  ({ chromium } = require('playwright'));
} catch {
  console.error('Playwright is not installed: run `npm ci` in the repository root (or set NODE_PATH).');
  process.exit(2);
}

const bundle = await build({
  stdin: {
    contents: `
      import * as editMath from './src/features/photo-editor/editMath';
      import { EditRenderer } from './src/features/photo-editor/renderer';
      import * as editLocal from './src/features/photo-editor/editLocal';
      import * as localTools from './src/features/photo-editor/localTools';
      window.__editor = { editMath, EditRenderer, editLocal, localTools };
    `,
    resolveDir: path.join(here, '..'),
    loader: 'ts',
  },
  bundle: true,
  write: false,
  format: 'iife',
  target: 'es2020',
});

// Two of the built-in filters' LUTs (17 points), and a 33-point LUT of our
// own that is far from the identity, for the filter cases.
const builtins = JSON.parse(readFileSync(path.join(here, '..', '..', 'backend', 'src', 'constants', 'photoEditFilters.json'), 'utf8')).filters;
const decode = (filter) => {
  const bytes = Buffer.from(filter.data, 'base64');
  return { size: filter.size, data: Array.from({ length: bytes.length / 2 }, (_, i) => bytes.readUInt16LE(i * 2) / 65535) };
};
const luts = {
  warm: decode(builtins.find((filter) => filter.id === 'warm-film')),
  mono: decode(builtins.find((filter) => filter.id === 'mono-contrast')),
  twisted: (() => {
    const size = 33;
    const data = [];
    for (let b = 0; b < size; b++) for (let g = 0; g < size; g++) for (let r = 0; r < size; r++) {
      const [x, y, z] = [r, g, b].map((v) => v / (size - 1));
      data.push(Math.min(1, 0.6 * x + 0.4 * y * y), Math.sqrt(y) * 0.9 + 0.05 * z, Math.min(1, z ** 1.6 + 0.1 * x));
    }
    return { size, data };
  })(),
};

const gpu = process.argv.includes('--gpu');
const browser = await chromium.launch({
  executablePath: process.env.PLAYWRIGHT_CHROMIUM || undefined,
  args: gpu ? ['--use-angle=metal', '--enable-gpu', '--ignore-gpu-blocklist'] : [],
});
const page = await browser.newPage();
page.on('console', (message) => { if (message.type() === 'error') console.error('browser:', message.text()); });
await page.setContent('<!doctype html><html><body></body></html>');
await page.addScriptTag({ content: bundle.outputFiles[0].text });

const result = await page.evaluate(async (lutData) => {
  const { editMath: m, EditRenderer, editLocal: L, localTools } = window.__editor;
  const luts = Object.fromEntries(Object.entries(lutData).map(([name, lut]) => [name, { size: lut.size, data: Float32Array.from(lut.data) }]));
  // A stand-in content hash per LUT: one hex digit of its own each.
  const hashOf = (name) => String(Object.keys(luts).indexOf(name) + 1).repeat(64);
  const withFilter = (params, name, amount) => ({ ...params, filter: { id: name, lut: hashOf(name), amount } });
  const out = { cases: {} };
  {
    const probe = document.createElement('canvas').getContext('webgl2');
    const info = probe?.getExtension('WEBGL_debug_renderer_info');
    out.gl = probe ? String(info ? probe.getParameter(info.UNMASKED_RENDERER_WEBGL) : probe.getParameter(probe.RENDERER)) : 'none';
    out.maxTexture = probe ? probe.getParameter(probe.MAX_TEXTURE_SIZE) : 0;
  }

  const bilinear = (src, w, h, channels, x, y, scale) => {
    const fx = Math.min(w - 1, Math.max(0, x - 0.5));
    const fy = Math.min(h - 1, Math.max(0, y - 0.5));
    const x0 = Math.floor(fx); const y0 = Math.floor(fy);
    const x1 = Math.min(x0 + 1, w - 1); const y1 = Math.min(y0 + 1, h - 1);
    const ax = fx - x0; const ay = fy - y0;
    const v = [];
    for (let c = 0; c < channels; c++) {
      const top = src[(y0 * w + x0) * channels + c] + (src[(y0 * w + x1) * channels + c] - src[(y0 * w + x0) * channels + c]) * ax;
      const bottom = src[(y1 * w + x0) * channels + c] + (src[(y1 * w + x1) * channels + c] - src[(y1 * w + x0) * channels + c]) * ax;
      v.push((top + (bottom - top) * ay) / scale);
    }
    return v;
  };
  const measure = (drawn, width, height, reference) => {
    const diffs = [];
    let sum = 0;
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const expected = reference(x, y);
        const o = (y * width + x) * 4;
        for (let c = 0; c < 3; c++) {
          const d = Math.abs(drawn[o + c] - expected[c] * 255);
          sum += d;
          diffs.push(d);
        }
      }
    }
    diffs.sort((a, b) => a - b);
    return { size: `${width}x${height}`, mean: sum / diffs.length, p999: diffs[Math.floor(diffs.length * 0.999)], max: diffs[diffs.length - 1] };
  };
  // The edited picture, drawn off the screen at its full size.
  const compare = (renderer, params, reference) => {
    renderer.readOutput(params, 16);
    renderer.flushDetail();
    const output = renderer.readOutput(params, Infinity);
    return measure(output.data, output.width, output.height, reference);
  };
  // What the canvas shows for a split frame: "before" left of the divider, "after" right of it.
  const compareSplit = (renderer, params, before, after) => {
    renderer.readOutput(params, 16);
    renderer.flushDetail();
    const size = renderer.outputSize(params, 'edit');
    const image = { x: 0, y: 0, width: size.width, height: size.height };
    const half = Math.floor(size.width / 2);
    renderer.draw({
      width: size.width, height: size.height, density: 1, params, mode: 'edit', clipping: { highlights: false, shadows: false },
      panes: [
        { before: true, image, clip: { ...image, width: half } },
        { before: false, image, clip: { ...image, x: half, width: size.width - half } },
      ],
    });
    // Read in the same task as the draw, before the browser presents the buffer.
    const copy = document.createElement('canvas');
    copy.width = size.width; copy.height = size.height;
    const context = copy.getContext('2d');
    context.drawImage(renderer.canvas, 0, 0);
    const drawn = context.getImageData(0, 0, size.width, size.height).data;
    return measure(drawn, size.width, size.height, (x, y) => (x < half ? before(x, y) : after(x, y)));
  };

  // An 8-bit test card: colour gradients, a grey ramp, hard edges.
  const W = 900; const H = 600;
  const card = document.createElement('canvas');
  card.width = W; card.height = H;
  const ctx = card.getContext('2d');
  const pixels = ctx.createImageData(W, H);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const o = (y * W + x) * 4;
      const t = x / (W - 1);
      if (y < 100) { pixels.data[o] = pixels.data[o + 1] = pixels.data[o + 2] = Math.round(t * 255); }
      else if (y < 140) { pixels.data[o] = pixels.data[o + 1] = pixels.data[o + 2] = (x >> 5) % 2 ? 235 : 20; }
      else {
        pixels.data[o] = Math.round(t * 220 + 20);
        pixels.data[o + 1] = Math.round((y / H) * 200 + 30);
        pixels.data[o + 2] = Math.round((1 - t) * 180 + 40);
      }
      pixels.data[o + 3] = 255;
    }
  }
  ctx.putImageData(pixels, 0, 0);
  const rgba = pixels.data;
  const detail = m.detailTexture(m.linearPixels({ rgba }, W * H), W, H);
  const jpeg = new EditRenderer(await createImageBitmap(card));
  out.backend = jpeg.backend;
  const P = m.DEFAULT_PARAMS;
  const jpegCases = {
    tone: { ...P, exposure: 0.5, contrast: 25, highlights: -50, shadows: 40, whites: 15, blacks: -20 },
    lifted: { ...P, exposure: 0.8, highlights: 40, blacks: 60, saturation: 70 },
    colour: { ...P, temperature: 35, tint: -15, vibrance: 50, saturation: -20 },
    detail: { ...P, clarity: 45, sharpen: 40, shadows: 20 },
    geometry: { ...P, rotate: 90, flipH: true, straighten: 4, crop: { x: 0.1, y: 0.05, w: 0.8, h: 0.7 }, exposure: -0.3, bw: true },
  };
  // The masks' local sliders at a source point: from the rasters the GPU samples
  // (localTools.rasterMask, bilinear as the GPU does), or from the exact weights.
  const localSliders = (toned, width, height, exact) => {
    const masks = (toned.masks || []).filter((mask) => !mask.hidden && mask.amount > 0);
    if (!masks.length) return () => null;
    if (exact) {
      const compiled = L.compileMasks(toned.masks, width, height);
      return (sx, sy) => { const d = new Float64Array(10); return L.localAt(compiled, sx, sy, d) ? d : null; };
    }
    const size = localTools.rasterSize(width, height);
    const rasters = [new Uint8Array(size.width * size.height * 4), new Uint8Array(size.width * size.height * 4)];
    toned.masks.forEach((mask, i) => localTools.rasterMask(mask, width, height, size.width, size.height, rasters[i >> 2], i % 4));
    return (sx, sy) => {
      const tx = sx * size.width / width; const ty = sy * size.height / height;
      const d = new Float64Array(10);
      toned.masks.forEach((mask, i) => {
        if (mask.hidden || !mask.amount) return;
        const w = bilinear(rasters[i >> 2], size.width, size.height, 4, tx, ty, 255)[i % 4];
        L.LOCAL_KEYS.forEach((key, k) => { d[k] += w * mask.adjust[key] * mask.amount / 100; });
      });
      return d;
    };
  };
  const jpegReference = (params, toned, { exact = false } = {}) => {
    const prep = m.prepare(toned);
    const map = m.inverseAffine(params, W, H, m.outputSize(params, W, H));
    const lut = toned.filter ? luts[toned.filter.id] : null;
    // The retouch on the base first, as the renderer and the server do.
    let pixels = rgba;
    let detailHere = detail;
    if (L.hasRetouch(toned)) {
      pixels = rgba.slice();
      L.retouchSource(pixels, W, H, 4, toned, 255);
      detailHere = m.detailTexture(m.linearPixels({ rgba: pixels }, W * H), W, H);
    }
    const sliders = localSliders(toned, W, H, exact);
    return (x, y) => {
      const sx = map[0] * (x + 0.5) + map[1] * (y + 0.5) + map[2];
      const sy = map[3] * (x + 0.5) + map[4] * (y + 0.5) + map[5];
      const d = bilinear(detailHere, W, H, 4, sx, sy, 1);
      return m.referencePixel(bilinear(pixels, W, H, 4, sx, sy, 255), toned, { dc: d[0] - d[1], ds: d[0] - d[2], prep, lut, loc: sliders(sx, sy) });
    };
  };
  for (const name of Object.keys(luts)) jpeg.addLut(hashOf(name), luts[name]);
  jpegCases['filter warm'] = withFilter(jpegCases.tone, 'warm', 100);
  jpegCases['filter mono 40'] = withFilter(jpegCases.colour, 'mono', 40);
  jpegCases['filter 33'] = withFilter(jpegCases.geometry, 'twisted', 85);
  // Round 5: masks of each kind (feathered, hard, inverted, a brush with an erase) over a tone edit and a turn and crop.
  const masks = [
    { id: 'sky', name: 'Sky', kind: 'linear', hidden: false, invert: false, amount: 90, linear: { x1: 0.5, y1: 0.1, x2: 0.45, y2: 0.55 },
      adjust: { exposure: -1.2, contrast: 20, highlights: -40, shadows: 0, whites: 0, blacks: 0, temperature: -30, tint: 10, saturation: 25, clarity: 0 } },
    { id: 'face', name: 'Face', kind: 'radial', hidden: false, invert: true, amount: 100, radial: { cx: 0.4, cy: 0.6, rx: 0.2, ry: 0.12, angle: 20, feather: 70 },
      adjust: { exposure: 0, contrast: 0, highlights: 0, shadows: 40, whites: 20, blacks: -30, temperature: 0, tint: 0, saturation: -40, clarity: 30 } },
    { id: 'brush', name: 'Brush', kind: 'brush', hidden: false, invert: false, amount: 80, adjust: { exposure: 0.9, contrast: 0, highlights: 0, shadows: 0, whites: 0, blacks: 40, temperature: 25, tint: -20, saturation: 0, clarity: -40 },
      strokes: [{ erase: false, radius: 0.06, feather: 60, flow: 90, points: [0.15, 0.3, 0.4, 0.35, 0.6, 0.7] }, { erase: true, radius: 0.03, feather: 40, flow: 70, points: [0.38, 0.2, 0.42, 0.5] }] },
    { id: 'hard', name: 'Hard', kind: 'radial', hidden: false, invert: false, amount: 100, radial: { cx: 0.8, cy: 0.3, rx: 0.08, ry: 0.08, angle: 0, feather: 0 },
      adjust: { exposure: 1.5, contrast: 0, highlights: 0, shadows: 0, whites: 0, blacks: 0, temperature: 0, tint: 0, saturation: 0, clarity: 0 } },
  ];
  const retouch = {
    spots: [
      { kind: 'heal', points: [0.3, 0.5], radius: 0.04, feather: 40, opacity: 100, dx: 0.12, dy: 0.08 },
      { kind: 'clone', points: [0.6, 0.2, 0.7, 0.25], radius: 0.02, feather: 30, opacity: 80, dx: 0, dy: 0.15 },
      { kind: 'heal', points: [0.55, 0.85, 0.75, 0.8, 0.85, 0.9], radius: 0.015, feather: 20, opacity: 100, dx: -0.1, dy: -0.05 },
    ],
    redEye: [{ x: 0.2, y: 0.7, radius: 0.05, pupil: 80, darken: 60 }],
  };
  jpegCases.masks = { ...jpegCases.tone, masks };
  jpegCases['masks geometry'] = { ...jpegCases.geometry, bw: false, masks };
  jpegCases['heal clone red-eye'] = { ...jpegCases.colour, ...retouch };
  jpegCases['all local'] = { ...jpegCases.detail, masks, ...retouch };
  for (const [name, params] of Object.entries(jpegCases)) {
    out.cases[`jpeg ${name}`] = compare(jpeg, params, jpegReference(params, params));
  }
  // The rasters against the exact weights (feathered masks only: a hard edge is a texel wide either way).
  const soft = { ...jpegCases.tone, masks: masks.slice(0, 3) };
  out.cases['jpeg masks exact'] = compare(jpeg, soft, jpegReference(soft, soft, { exact: true }));
  // A split: "before" is the working crop and turn with light and colour at their defaults.
  const cropped = { ...jpegCases.tone, straighten: 4, crop: { x: 0.1, y: 0.05, w: 0.8, h: 0.7 } };
  out.cases['jpeg split'] = compareSplit(jpeg, cropped, jpegReference(cropped, m.mergeParts(cropped, P, ['tone'])), jpegReference(cropped, cropped));

  // A 16-bit linear base, as a RAW develop preview.
  const RW = 900; const RH = 600;
  const data = new Uint16Array(RW * RH * 3);
  for (let y = 0; y < RH; y++) {
    for (let x = 0; x < RW; x++) {
      const i = (y * RW + x) * 3;
      const t = x / RW;
      data[i] = Math.round(Math.min(1, (t ** 2.2) * (1 + y / RH)) * 65535);
      data[i + 1] = Math.round(Math.min(1, (t ** 2.2) * 0.8) * 65535);
      data[i + 2] = Math.round(Math.min(1, ((1 - t) ** 2.2) * (y / RH)) * 65535);
    }
  }
  const exposureBias = 0.5;
  const raw = new EditRenderer({ width: RW, height: RH, data, exposureBias });
  const light = Float32Array.from(data, (v) => v / 65535);
  const rawCases = {
    look: { ...P, develop: true },
    edit: { ...P, develop: true, exposure: 0.6, highlights: -60, whites: -20, temperature: -20, vibrance: 30 },
  };
  const rawReference = (toned) => {
    const prep = m.prepare(toned, { linear: true, exposureBias });
    let lightHere = light;
    if (L.hasRetouch(toned)) {
      const healed = data.slice();
      L.retouchSource(healed, RW, RH, 3, toned, 65535);
      lightHere = Float32Array.from(healed, (v) => v / 65535);
    }
    const rawDetail = m.detailTexture(Float32Array.from(lightHere, (v) => v * prep.baseline), RW, RH);
    const lut = toned.filter ? luts[toned.filter.id] : null;
    const sliders = localSliders(toned, RW, RH, false);
    return (x, y) => {
      const d = bilinear(rawDetail, RW, RH, 4, x + 0.5, y + 0.5, 1);
      return m.referencePixel(bilinear(lightHere, RW, RH, 3, x + 0.5, y + 0.5, 1), toned,
        { dc: d[0] - d[1], ds: d[0] - d[2], linear: true, exposureBias, prep, lut, loc: sliders(x + 0.5, y + 0.5) });
    };
  };
  for (const name of Object.keys(luts)) raw.addLut(hashOf(name), luts[name]);
  rawCases.filter = withFilter(rawCases.edit, 'warm', 70);
  rawCases['masks heal'] = { ...rawCases.edit, masks, ...retouch };
  for (const [name, params] of Object.entries(rawCases)) out.cases[`raw ${name}`] = compare(raw, params, rawReference(params));
  out.cases['raw split'] = compareSplit(raw, rawCases.edit, rawReference(m.mergeParts(rawCases.edit, P, ['tone'])), rawReference(rawCases.edit));

  // Frame time: one draw per slider move onto a 2560 x 1440 stage, for the
  // base sizes the editor loads, synchronised by a one-pixel read.
  out.frames = {};
  const stage = { width: 2560, height: 1440 };
  for (const [label, width, height] of [['2048 base', 2048, 1365], ['4096 base', 4096, 2731]]) {
    if (width > out.maxTexture) { out.frames[label] = 'beyond MAX_TEXTURE_SIZE'; continue; }
    const started = performance.now();
    const big = new EditRenderer(await createImageBitmap(card, { resizeWidth: width, resizeHeight: height }));
    const setUp = performance.now() - started;
    const gl = big.canvas.getContext('webgl2') || big.canvas.getContext('webgl');
    const one = new Uint8Array(4);
    const scale = Math.min(stage.width / width, stage.height / height);
    const image = { x: (stage.width - width * scale) / 2, y: (stage.height - height * scale) / 2, width: width * scale, height: height * scale };
    const frame = (i) => {
      big.draw({
        ...stage, density: 1, mode: 'edit', clipping: { highlights: false, shadows: false }, panes: [{ before: false, image, clip: image }],
        params: { ...P, exposure: (i % 40) / 20 - 1, contrast: 20, shadows: 30, clarity: 25, vibrance: 20 },
      });
      gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, one);
    };
    for (let i = 0; i < 10; i++) frame(i);
    const times = [];
    for (let i = 0; i < 60; i++) { const t0 = performance.now(); frame(i); times.push(performance.now() - t0); }
    times.sort((a, b) => a - b);
    out.frames[label] = { median: times[30], p90: times[54], max: times[59], setUp };
    big.dispose();
  }
  return out;
}, luts);
await browser.close();

console.log(`GL: ${result.gl} (backend ${result.backend}, max texture ${result.maxTexture})`);
let failed = false;
for (const [name, r] of Object.entries(result.cases)) {
  const bad = r.mean > TOLERANCE.mean || r.p999 > TOLERANCE.p999 || r.max > TOLERANCE.max;
  failed ||= bad;
  console.log(`${bad ? 'FAIL' : 'ok  '} ${name.padEnd(20)} ${r.size.padEnd(9)} mean ${r.mean.toFixed(3)}  p99.9 ${r.p999.toFixed(2)}  max ${r.max.toFixed(2)}`);
}
for (const [label, t] of Object.entries(result.frames)) {
  console.log(typeof t === 'string' ? `frame, ${label}: ${t}` : `frame, ${label}: median ${t.median.toFixed(1)} ms, p90 ${t.p90.toFixed(1)}, max ${t.max.toFixed(1)}; set-up ${t.setUp.toFixed(0)} ms`);
}
if (result.backend !== 'webgl2') { console.error('The shader did not compile for WebGL 2.'); failed = true; }
process.exit(failed ? 1 : 0);
