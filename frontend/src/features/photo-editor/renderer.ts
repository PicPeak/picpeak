/**
 * Draws the live preview of an edit (issue 2619) onto a canvas: WebGL2,
 * else WebGL1 (the same GLSL, without the detail texture), else a Canvas 2D
 * pass on the CPU at a lower resolution. The base is the unedited photo at
 * 2048 px or more: an 8-bit JPEG, or for a camera RAW the server's 16-bit
 * linear develop (WebGL2 only). Nothing goes to the server while a slider
 * moves.
 *
 * The canvas covers the editor's stage. A frame is one or two panes (before
 * and after, viewLayout.ts), each drawn with its own scissor into the one
 * canvas, so a comparison needs no second context.
 */
import {
  type EditParams, type Lut, type OutputSize, type Prepared, type ToneStats, DEFAULT_PARAMS, LUMA, applyLut, clamp01,
  detailTexture, frameSize, inverseAffine, linearPixels, linearToSrgb, mergeParts, outputPixel, outputSize, prepare,
  RAW_SIGMOID, scenePixel, toneStats,
} from './editMath';
import { CLIP_HIGHLIGHT, CLIP_SHADOW, FRAGMENT_SHADER, UNIFORMS, VERTEX_SHADER, lutLayout } from './shader';
import type { Rect } from './viewLayout';

type RenderBackend = 'webgl2' | 'webgl' | 'canvas';
/** edit: the result as cropped; frame: the whole turned frame, for cropping. */
export type ViewMode = 'edit' | 'frame';

/** A RAW's develop preview: 16-bit linear RGB and what the server measured. */
interface RawBase { width: number; height: number; data: Uint16Array; exposureBias: number }
export type BaseSource = ImageBitmap | HTMLImageElement | HTMLCanvasElement | RawBase;

/** One picture of a frame: "before" has light and colour at their defaults, in the working crop. */
export interface PaneDraw { before: boolean; image: Rect; clip: Rect }

/** What to draw: the stage's size in CSS pixels, the canvas pixels per CSS pixel, and the panes. */
export interface Frame {
  width: number;
  height: number;
  density: number;
  params: EditParams;
  mode: ViewMode;
  panes: PaneDraw[];
  /** Paint clipped highlights and shadows of the "after" panes (never part of the saved photo). */
  clipping: { highlights: boolean; shadows: boolean };
}

type GL = WebGLRenderingContext | WebGL2RenderingContext;
type ImageSource = Exclude<BaseSource, RawBase>;

// The canvas 2D fallback draws at most this many pixels a frame.
const CPU_MAX_PIXELS = 640 * 480;
// Auto tone measures at most this many pixels of the base.
const STATS_SAMPLES = 250000;
const BACKGROUND = [0.09, 0.09, 0.09];

/** The output picture's size for a view, and the map from its pixels to the base image's. */
export function viewGeometry(params: EditParams, width: number, height: number, mode: ViewMode) {
  if (mode === 'frame') {
    // The whole frame after turning and straightening; the crop is drawn over it.
    const frame = frameSize(params, width, height);
    const out: OutputSize = { ...frame, crop: { left: 0, top: 0, width: frame.width, height: frame.height } };
    return { out, map: inverseAffine(params, width, height, out) };
  }
  const out = outputSize(params, width, height);
  return { out, map: inverseAffine(params, width, height, out) };
}

function readRgba(source: ImageSource, width: number, height: number): Uint8ClampedArray {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) throw new Error('Canvas 2D is not available');
  ctx.drawImage(source, 0, 0, width, height);
  return ctx.getImageData(0, 0, width, height).data;
}

/** RGB floats as RGBA, the layout every WebGL version uploads. */
function toRgba(rgb: Float32Array, count: number): Float32Array {
  const out = new Float32Array(count * 4);
  for (let i = 0; i < count; i++) {
    out[i * 4] = rgb[i * 3];
    out[i * 4 + 1] = rgb[i * 3 + 1];
    out[i * 4 + 2] = rgb[i * 3 + 2];
    out[i * 4 + 3] = 1;
  }
  return out;
}

const untoned = (params: EditParams) => mergeParts(params, DEFAULT_PARAMS, ['tone']);
// Texture unit of the filter's LUT: 0 and 1 hold the image and its detail, 2 the offscreen target.
const LUT_UNIT = 3;

/** A LUT as the RGBA texture of its tiled slices (lutLayout), values 0..1. */
function lutTexels(lut: Lut): { width: number; height: number; texels: Float32Array } {
  const { size } = lut;
  const { columns, width, height } = lutLayout(size);
  const texels = new Float32Array(width * height * 4);
  for (let b = 0; b < size; b++) {
    const left = (b % columns) * size;
    const top = Math.floor(b / columns) * size;
    for (let g = 0; g < size; g++) {
      for (let r = 0; r < size; r++) {
        const from = ((b * size + g) * size + r) * 3;
        const to = ((top + g) * width + left + r) * 4;
        texels[to] = lut.data[from];
        texels[to + 1] = lut.data[from + 1];
        texels[to + 2] = lut.data[from + 2];
        texels[to + 3] = 1;
      }
    }
  }
  return { width, height, texels };
}

export class EditRenderer {
  readonly backend: RenderBackend;
  readonly width: number;
  readonly height: number;
  /** True when the base is a RAW develop (linear light, the RAW look). */
  readonly linear: boolean;
  readonly exposureBias: number;
  /**
   * The canvas it draws on, its own: the editor mounts it. A canvas keeps the
   * kind of context it first gave out, so each fallback below needs a fresh
   * one; a canvas the caller passed in could not be swapped.
   */
  readonly canvas: HTMLCanvasElement;
  /** Called when the browser took the GPU context away: the owner builds a new renderer. */
  onContextLost: (() => void) | null = null;
  /** The base as linear light, RGB: textures, statistics and the CPU path read it. */
  private readonly light: Float32Array;
  private gl: GL | null = null;
  private program: WebGLProgram | null = null;
  private textures: WebGLTexture[] = [];
  private uniforms: Record<string, WebGLUniformLocation | null> = {};
  private hasDetail = false;
  private ctx2d: CanvasRenderingContext2D | null = null;
  private prepared = new WeakMap<EditParams, Prepared>();
  private befores = new WeakMap<EditParams, EditParams>();
  private target: { framebuffer: WebGLFramebuffer; texture: WebGLTexture; width: number; height: number } | null = null;
  /** Filters' LUTs by their hash, and their textures on the GPU. */
  private luts = new Map<string, { lut: Lut; texture: WebGLTexture | null }>();

  constructor(source: BaseSource) {
    const raw = 'data' in source ? source : null;
    this.linear = Boolean(raw);
    this.exposureBias = raw ? raw.exposureBias : 0;
    if (raw) {
      this.width = raw.width;
      this.height = raw.height;
      this.light = linearPixels({ rgb16: raw.data }, raw.width * raw.height);
    } else {
      const image = source as ImageSource;
      this.width = 'naturalWidth' in image ? image.naturalWidth : image.width;
      this.height = 'naturalHeight' in image ? image.naturalHeight : image.height;
      this.light = linearPixels({ rgba: readRgba(image, this.width, this.height) }, this.width * this.height);
    }
    const options = { antialias: false, premultipliedAlpha: false, alpha: false };
    let canvas = document.createElement('canvas');
    const gl2 = canvas.getContext('webgl2', options) as WebGL2RenderingContext | null;
    if (gl2 && this.initGl(gl2, source, true)) this.backend = 'webgl2';
    else {
      if (raw) throw new Error('A RAW develop needs WebGL 2');
      if (gl2) {
        this.release(gl2);
        canvas = document.createElement('canvas');
      }
      const gl1 = canvas.getContext('webgl', options) as WebGLRenderingContext | null;
      if (gl1 && this.initGl(gl1, source, false)) this.backend = 'webgl';
      else {
        if (gl1) {
          this.release(gl1);
          canvas = document.createElement('canvas');
        }
        this.ctx2d = canvas.getContext('2d');
        if (!this.ctx2d) throw new Error('This browser cannot draw the preview');
        this.backend = 'canvas';
      }
    }
    this.canvas = canvas;
    canvas.addEventListener('webglcontextlost', (event) => {
      event.preventDefault();
      this.gl = null;
      this.onContextLost?.();
    });
  }

  /** Levels of the base for Auto tone (linear luminance, after the RAW baseline). */
  toneStats(): ToneStats {
    const baseline = this.prep(DEFAULT_PARAMS).baseline;
    const step = Math.max(1, Math.floor((this.width * this.height) / STATS_SAMPLES));
    const values: number[] = [];
    for (let i = 0; i < this.width * this.height; i += step) {
      values.push((LUMA[0] * this.light[i * 3] + LUMA[1] * this.light[i * 3 + 1] + LUMA[2] * this.light[i * 3 + 2]) * baseline);
    }
    return toneStats(values, baseline);
  }

  /** The largest texture side this renderer's GPU takes (0 without one): a larger base is not loaded. */
  maxTextureSize(): number {
    return this.gl ? this.gl.getParameter(this.gl.MAX_TEXTURE_SIZE) : 0;
  }

  /** Whether the LUT of `hash` is here: an edit's filter is drawn once it is. */
  hasLut(hash: string): boolean {
    return this.luts.has(hash);
  }

  /** Take a filter's LUT; edits that name `hash` are drawn with it from the next frame. */
  addLut(hash: string, lut: Lut) {
    if (this.luts.has(hash)) return;
    let texture: WebGLTexture | null = null;
    const gl = this.gl;
    if (gl) {
      const { width, height, texels } = lutTexels(lut);
      texture = gl.createTexture();
      gl.activeTexture(gl.TEXTURE0 + LUT_UNIT);
      gl.bindTexture(gl.TEXTURE_2D, texture);
      // Bilinear inside a slice: red and green interpolated by the GPU, blue in the shader.
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      if (this.backend === 'webgl2') {
        const gl2 = gl as WebGL2RenderingContext;
        // Half floats: well under a level of the server's 16-bit values.
        gl2.texImage2D(gl.TEXTURE_2D, 0, gl2.RGBA16F, width, height, 0, gl.RGBA, gl.FLOAT, texels);
      } else {
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, Uint8Array.from(texels, (v) => Math.round(v * 255)));
      }
      this.textures.push(texture as WebGLTexture);
    }
    this.luts.set(hash, { lut, texture });
  }

  private initGl(gl: GL, source: BaseSource, floats: boolean): boolean {
    const compile = (type: number, text: string) => {
      const shader = gl.createShader(type);
      if (!shader) return null;
      gl.shaderSource(shader, text);
      gl.compileShader(shader);
      return gl.getShaderParameter(shader, gl.COMPILE_STATUS) ? shader : null;
    };
    const vertex = compile(gl.VERTEX_SHADER, VERTEX_SHADER);
    const fragment = compile(gl.FRAGMENT_SHADER, FRAGMENT_SHADER);
    const program = gl.createProgram();
    if (!vertex || !fragment || !program) return false;
    gl.attachShader(program, vertex);
    gl.attachShader(program, fragment);
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) return false;
    gl.useProgram(program);

    // One triangle that covers the viewport.
    const buffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    const position = gl.getAttribLocation(program, 'a_position');
    gl.enableVertexAttribArray(position);
    gl.vertexAttribPointer(position, 2, gl.FLOAT, false, 0, 0);

    const texture = (unit: number, upload: () => void) => {
      const tex = gl.createTexture();
      if (!tex) return null;
      gl.activeTexture(gl.TEXTURE0 + unit);
      gl.bindTexture(gl.TEXTURE_2D, tex);
      // Bilinear, edges clamped: the server samples the same way.
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      upload();
      return tex;
    };
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE);
    const count = this.width * this.height;
    const gl2 = gl as WebGL2RenderingContext;
    const image = texture(0, () => {
      if ('data' in source) {
        // Linear light needs more than 8 bits: half floats keep the shadows.
        gl2.texImage2D(gl.TEXTURE_2D, 0, gl2.RGBA16F, this.width, this.height, 0, gl.RGBA, gl.FLOAT, toRgba(this.light, count));
      } else {
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source);
      }
    });
    let detail: WebGLTexture | null = null;
    if (floats) {
      detail = texture(1, () => gl2.texImage2D(gl.TEXTURE_2D, 0, gl2.RGBA16F, this.width, this.height, 0, gl.RGBA, gl.FLOAT,
        detailTexture(this.baselineLight(), this.width, this.height)));
    }
    if (!image || gl.getError() !== gl.NO_ERROR) return false;
    this.textures = detail ? [image, detail] : [image];
    this.hasDetail = Boolean(detail);

    for (const name of UNIFORMS) this.uniforms[name] = gl.getUniformLocation(program, name);
    gl.uniform1i(this.uniforms.u_image, 0);
    gl.uniform1i(this.uniforms.u_detail, 1);
    gl.uniform1i(this.uniforms.u_lut, LUT_UNIT);
    gl.uniform1f(this.uniforms.u_lutAmount, 0);
    gl.uniform2f(this.uniforms.u_srcSize, this.width, this.height);
    gl.uniform1f(this.uniforms.u_linear, this.linear ? 1 : 0);
    gl.uniform1f(this.uniforms.u_hasDetail, this.hasDetail ? 1 : 0);
    gl.uniform3f(this.uniforms.u_sigmoid, RAW_SIGMOID.n, RAW_SIGMOID.phi, RAW_SIGMOID.e);
    gl.uniform3f(this.uniforms.u_background, BACKGROUND[0], BACKGROUND[1], BACKGROUND[2]);
    this.gl = gl;
    this.program = program;
    return true;
  }

  /** The base's linear light as the pipeline decodes it (RAW: times the baseline). */
  private baselineLight(): Float32Array {
    if (!this.linear) return this.light;
    const baseline = prepare(DEFAULT_PARAMS, { linear: true, exposureBias: this.exposureBias }).baseline;
    return Float32Array.from(this.light, (v) => v * baseline);
  }

  private prep(params: EditParams): Prepared {
    let prep = this.prepared.get(params);
    if (!prep) {
      prep = prepare(params, { linear: this.linear, exposureBias: this.exposureBias });
      this.prepared.set(params, prep);
    }
    return prep;
  }

  /** The edit with light and colour at their defaults: what "before" shows, in the working crop. */
  private before(params: EditParams): EditParams {
    let before = this.befores.get(params);
    if (!before) {
      before = untoned(params);
      this.befores.set(params, before);
    }
    return before;
  }

  /** The size of the picture a view draws, in base pixels. */
  outputSize(params: EditParams, mode: ViewMode): OutputSize {
    return viewGeometry(params, this.width, this.height, mode).out;
  }

  /** Draw a frame; the canvas takes the stage's size. One draw call a pane on the GPU. */
  draw(frame: Frame) {
    const density = this.gl ? frame.density : Math.min(frame.density, Math.sqrt(CPU_MAX_PIXELS / Math.max(1, frame.width * frame.height)));
    const width = Math.max(1, Math.round(frame.width * density));
    const height = Math.max(1, Math.round(frame.height * density));
    if (this.canvas.width !== width) this.canvas.width = width;
    if (this.canvas.height !== height) this.canvas.height = height;
    const { out, map } = viewGeometry(frame.params, this.width, this.height, frame.mode);
    const panes = frame.panes.map((pane) => {
      // Canvas pixel -> output pixel (the pane's place and zoom) -> base pixel.
      const scale = pane.image.width / out.width;
      const k = 1 / (scale * density);
      return {
        params: pane.before ? this.before(frame.params) : frame.params,
        clipping: pane.before ? { highlights: false, shadows: false } : frame.clipping,
        map: [
          map[0] * k, map[1] * k, map[2] - (map[0] * pane.image.x + map[1] * pane.image.y) / scale,
          map[3] * k, map[4] * k, map[5] - (map[3] * pane.image.x + map[4] * pane.image.y) / scale,
        ],
        // Whole canvas pixels of what is seen of the picture.
        left: Math.max(0, Math.round(pane.clip.x * density)),
        top: Math.max(0, Math.round(pane.clip.y * density)),
        right: Math.min(width, Math.round((pane.clip.x + pane.clip.width) * density)),
        bottom: Math.min(height, Math.round((pane.clip.y + pane.clip.height) * density)),
      };
    });
    if (this.gl) {
      const gl = this.gl;
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.viewport(0, 0, width, height);
      gl.disable(gl.SCISSOR_TEST);
      gl.clearColor(BACKGROUND[0], BACKGROUND[1], BACKGROUND[2], 1);
      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.enable(gl.SCISSOR_TEST);
      for (const pane of panes) {
        if (pane.right <= pane.left || pane.bottom <= pane.top) continue;
        gl.scissor(pane.left, height - pane.bottom, pane.right - pane.left, pane.bottom - pane.top);
        this.drawGl(gl, pane.params, pane.map, width, height, pane.clipping);
      }
      return;
    }
    const ctx = this.ctx2d;
    if (!ctx) return;
    const image = ctx.createImageData(width, height);
    const grey = Math.round(linearToSrgb(BACKGROUND[0]) * 255);
    for (let i = 0; i < image.data.length; i += 4) {
      image.data[i] = image.data[i + 1] = image.data[i + 2] = grey;
      image.data[i + 3] = 255;
    }
    for (const pane of panes) this.drawCpu(image.data, width, pane.params, pane.map, pane, pane.clipping);
    ctx.putImageData(image, 0, 0);
  }

  private drawGl(gl: GL, params: EditParams, map: number[], width: number, height: number, clipping: Frame['clipping']) {
    const u = this.uniforms;
    const p = this.prep(params);
    const m = p.matrix;
    gl.uniform2f(u.u_outSize, width, height);
    gl.uniform3f(u.u_mapX, map[0], map[1], map[2]);
    gl.uniform3f(u.u_mapY, map[3], map[4], map[5]);
    gl.uniform1f(u.u_baseline, p.baseline);
    // GLSL matrices are column-major.
    gl.uniformMatrix3fv(u.u_matrix, false, [m[0], m[3], m[6], m[1], m[4], m[7], m[2], m[5], m[8]]);
    gl.uniform4f(u.u_local, p.clarity, p.sharpen, p.shadows, p.highlights);
    gl.uniform4f(u.u_tone, p.gamma, p.whites, p.blacks, p.saturation);
    gl.uniform4f(u.u_ends, p.vibrance, p.bw ? 1 : 0, p.whiteLevel, p.blackLevel);
    gl.uniform3f(u.u_white, p.whiteZone, p.lift, 1 / p.whiteLight);
    gl.uniform2f(u.u_shoulder, p.shoulder, p.shoulderColour);
    gl.uniform2f(u.u_clip, clipping.highlights ? 1 : 0, clipping.shadows ? 1 : 0);
    // A filter whose LUT is not here yet is drawn without it until it is.
    const filter = params.filter ? this.luts.get(params.filter.lut) : undefined;
    if (filter?.texture && params.filter) {
      const { columns, rows } = lutLayout(filter.lut.size);
      gl.activeTexture(gl.TEXTURE0 + LUT_UNIT);
      gl.bindTexture(gl.TEXTURE_2D, filter.texture);
      gl.uniform3f(u.u_lutShape, filter.lut.size, columns, rows);
      gl.uniform1f(u.u_lutAmount, params.filter.amount / 100);
    } else {
      gl.uniform1f(u.u_lutAmount, 0);
    }
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  /** The CPU pass over a rectangle of `data` (RGBA rows of `stride` pixels): nearest sample, no detail. */
  private drawCpu(
    data: Uint8ClampedArray | Uint8Array, stride: number, params: EditParams, map: number[],
    rect: { left: number; top: number; right: number; bottom: number }, clipping: Frame['clipping'],
  ) {
    const prep = this.prep(params);
    const rgb = [0, 0, 0];
    const lut = params.filter ? this.luts.get(params.filter.lut)?.lut : undefined;
    const amount = params.filter ? params.filter.amount / 100 : 0;
    for (let y = rect.top; y < rect.bottom; y++) {
      for (let x = rect.left; x < rect.right; x++) {
        const sx = map[0] * (x + 0.5) + map[1] * (y + 0.5) + map[2];
        const sy = map[3] * (x + 0.5) + map[4] * (y + 0.5) + map[5];
        if (sx < 0 || sy < 0 || sx >= this.width || sy >= this.height) continue;
        const s = ((sy | 0) * this.width + (sx | 0)) * 3;
        outputPixel(prep, scenePixel(prep, this.light[s], this.light[s + 1], this.light[s + 2], 0, 0, rgb));
        const most = Math.max(rgb[0], rgb[1], rgb[2]);
        const paint = clipping.highlights && most >= 1 ? CLIP_HIGHLIGHT : clipping.shadows && most <= 0 ? CLIP_SHADOW : null;
        const o = (y * stride + x) * 4;
        if (paint) {
          data[o] = paint[0] * 255; data[o + 1] = paint[1] * 255; data[o + 2] = paint[2] * 255;
        } else {
          rgb[0] = linearToSrgb(clamp01(rgb[0])); rgb[1] = linearToSrgb(clamp01(rgb[1])); rgb[2] = linearToSrgb(clamp01(rgb[2]));
          if (lut) applyLut(lut, amount, rgb);
          data[o] = rgb[0] * 255; data[o + 1] = rgb[1] * 255; data[o + 2] = rgb[2] * 255;
        }
        data[o + 3] = 255;
      }
    }
  }

  /**
   * The edited picture's pixels (RGBA, rows from the top), at most `longEdge`
   * long: drawn into a target of its own, off the screen, so reading them
   * costs the canvas nothing. The histogram and the shader check read these.
   */
  readOutput(params: EditParams, longEdge: number): { width: number; height: number; data: Uint8Array } {
    const { out, map } = viewGeometry(params, this.width, this.height, 'edit');
    const scale = Math.min(1, longEdge / Math.max(out.width, out.height));
    const width = Math.max(1, Math.round(out.width * scale));
    const height = Math.max(1, Math.round(out.height * scale));
    const sx = out.width / width;
    const sy = out.height / height;
    const scaled = [map[0] * sx, map[1] * sy, map[2], map[3] * sx, map[4] * sy, map[5]];
    const data = new Uint8Array(width * height * 4);
    const none = { highlights: false, shadows: false };
    const gl = this.gl;
    if (!gl) {
      this.drawCpu(data, width, params, scaled, { left: 0, top: 0, right: width, bottom: height }, none);
      return { width, height, data };
    }
    if (!this.target || this.target.width !== width || this.target.height !== height) {
      if (this.target) {
        gl.deleteFramebuffer(this.target.framebuffer);
        gl.deleteTexture(this.target.texture);
      }
      const texture = gl.createTexture() as WebGLTexture;
      const framebuffer = gl.createFramebuffer() as WebGLFramebuffer;
      // Unit 2: units 0 and 1 hold the image and its detail.
      gl.activeTexture(gl.TEXTURE2);
      gl.bindTexture(gl.TEXTURE_2D, texture);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
      this.target = { framebuffer, texture, width, height };
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.target.framebuffer);
    gl.viewport(0, 0, width, height);
    gl.disable(gl.SCISSOR_TEST);
    this.drawGl(gl, params, scaled, width, height, none);
    const upsideDown = new Uint8Array(width * height * 4);
    gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, upsideDown);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    for (let y = 0; y < height; y++) data.set(upsideDown.subarray((height - 1 - y) * width * 4, (height - y) * width * 4), y * width * 4);
    return { width, height, data };
  }

  dispose() {
    this.onContextLost = null;
    if (this.gl) this.release(this.gl);
  }

  /** Free a context's resources: a failed set-up's too, browsers cap live contexts. */
  private release(gl: GL) {
    for (const texture of this.textures) gl.deleteTexture(texture);
    this.luts.clear();
    if (this.target) {
      gl.deleteFramebuffer(this.target.framebuffer);
      gl.deleteTexture(this.target.texture);
      this.target = null;
    }
    if (this.program) gl.deleteProgram(this.program);
    gl.getExtension('WEBGL_lose_context')?.loseContext();
    this.textures = [];
    this.program = null;
    this.gl = null;
  }
}
