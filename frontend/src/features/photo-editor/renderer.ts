/**
 * Draws the live preview of an edit (issue 2619) onto a canvas: WebGL2,
 * else WebGL1 (the same GLSL, without the detail texture), else a Canvas 2D
 * pass on the CPU at a lower resolution. The base is the unedited photo at
 * 2048 px or more: an 8-bit JPEG, or for a camera RAW the server's 16-bit
 * linear develop (WebGL2 only). Nothing goes to the server while a slider
 * moves.
 *
 * Local work (round 5): the retouch (spots, red eyes) is done here on the
 * base pixels with the server's code (editLocal.retouchSource) and the
 * healed picture uploaded beside the original, which "before" keeps
 * showing; the masks' weights are rastered (localTools.rasterMask) into two
 * RGBA textures, a painted stroke redrawing only what it reaches. All three
 * backends take both; the canvas fallback samples the rasters on the CPU.
 *
 * The canvas covers the editor's stage. A frame is one or two panes (before
 * and after, viewLayout.ts), each drawn with its own scissor into the one
 * canvas, so a comparison needs no second context.
 */
import {
  type EditParams, type Lut, type OutputSize, type Prepared, type ToneStats, DEFAULT_PARAMS, LUMA, applyLut, clamp01,
  detailTexture, frameSize, inverseAffine, linearPixels, linearToSrgb, mergeParts, outputPixel, outputSize, prepare,
  RAW_SIGMOID, localBoost, scenePixel, toneStats,
} from './editMath';
import { CLIP_HIGHLIGHT, CLIP_SHADOW, FRAGMENT_SHADER, MASK_OVERLAY, MASK_OVERLAY_SHARE, MAX_SHADER_MASKS, UNIFORMS, VERTEX_SHADER, lutLayout } from './shader';
import { LOCAL_KEYS, type Mask, hasRetouch, retouchSource } from './editLocal';
import { type RasterRect, rasterMask, rasterSize, searchImage, shapeKey, strokeChange } from './localTools';
import { type Rect, isMagnified } from './viewLayout';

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
  /** The mask (its index) laid over the "after" panes in red, or none. */
  overlay?: number | null;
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

// "Before": light and colour, the masks and the retouch at their defaults (the crop and turn stay).
const untoned = (params: EditParams) => mergeParts(params, DEFAULT_PARAMS, ['tone', 'masks', 'retouch']);
// Texture units: 0 the image (the original, or the healed one while "after"
// is drawn), 1 its detail, 2 the offscreen target, 3 the filter's LUT, 4 and
// 5 the masks' weights; the healed image is kept on 6 between draws.
const LUT_UNIT = 3;
const MASK_UNITS = [4, 5];
const HEALED_UNIT = 6;
// After a spot changed, the detail texture is made again once it rests this long.
const DETAIL_REBUILD_MS = 250;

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
  /** Called when something it made later (the detail of a healed picture) wants the frame drawn again. */
  onUpdated: (() => void) | null = null;
  /** The base as linear light, RGB, healed: textures, statistics and the CPU path read it. */
  private light: Float32Array;
  /** The unhealed base: its pixels as decoded and as linear light ("before"). */
  private readonly basePixels: Uint8ClampedArray | Uint16Array;
  private readonly originalLight: Float32Array;
  private retouchKey = '';
  private healed: WebGLTexture | null = null;
  private detailTimer: ReturnType<typeof setTimeout> | null = null;
  /** The masks' weights: two RGBA rasters (a mask a channel), what each slot shows, and their textures. */
  readonly maskRaster: { width: number; height: number };
  private readonly maskData: [Uint8Array, Uint8Array];
  private readonly maskSlots: Array<{ key: string; mask: Mask | null }> = Array.from({ length: MAX_SHADER_MASKS }, () => ({ key: '', mask: null }));
  private maskTextures: WebGLTexture[] = [];
  private search: ReturnType<typeof searchImage> | null = null;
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
      this.basePixels = raw.data;
      this.light = linearPixels({ rgb16: raw.data }, raw.width * raw.height);
    } else {
      const image = source as ImageSource;
      this.width = 'naturalWidth' in image ? image.naturalWidth : image.width;
      this.height = 'naturalHeight' in image ? image.naturalHeight : image.height;
      this.basePixels = readRgba(image, this.width, this.height);
      this.light = linearPixels({ rgba: this.basePixels as Uint8ClampedArray }, this.width * this.height);
    }
    this.originalLight = this.light;
    this.maskRaster = rasterSize(this.width, this.height);
    this.maskData = [0, 1].map(() => new Uint8Array(this.maskRaster.width * this.maskRaster.height * 4)) as [Uint8Array, Uint8Array];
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
    // The masks' weights, 8-bit (every WebGL takes it), empty until a mask comes.
    const masks = MASK_UNITS.map((unit, i) => texture(unit, () => gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, this.maskRaster.width, this.maskRaster.height, 0,
      gl.RGBA, gl.UNSIGNED_BYTE, this.maskData[i])));
    if (!image || masks.some((m) => !m) || gl.getError() !== gl.NO_ERROR) return false;
    this.textures = detail ? [image, detail] : [image];
    this.maskTextures = masks as WebGLTexture[];
    this.textures.push(...this.maskTextures);
    this.hasDetail = Boolean(detail);

    for (const name of UNIFORMS) this.uniforms[name] = gl.getUniformLocation(program, name);
    gl.uniform1i(this.uniforms.u_image, 0);
    gl.uniform1i(this.uniforms.u_detail, 1);
    gl.uniform1i(this.uniforms.u_lut, LUT_UNIT);
    gl.uniform1i(this.uniforms.u_mask0, MASK_UNITS[0]);
    gl.uniform1i(this.uniforms.u_mask1, MASK_UNITS[1]);
    gl.uniform1f(this.uniforms.u_masks, 0);
    gl.uniform1f(this.uniforms.u_overlay, -1);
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

  /**
   * Bring the healed picture and the masks' rasters to the edit drawn: the
   * retouch done again when the spots or the red eyes changed, a mask's
   * raster when its shape did (only what a stroke reaches when strokes changed).
   */
  private syncLocal(params: EditParams) {
    const retouchKey = hasRetouch(params) ? JSON.stringify([params.spots, params.redEye]) : '';
    if (retouchKey !== this.retouchKey) {
      this.retouchKey = retouchKey;
      this.applyRetouch(params);
    }
    const masks = params.masks || [];
    const dirty: Array<RasterRect | null | undefined> = [undefined, undefined];
    const { width: rw, height: rh } = this.maskRaster;
    for (let i = 0; i < MAX_SHADER_MASKS; i++) {
      const mask = masks[i] ?? null;
      const key = shapeKey(mask);
      const slot = this.maskSlots[i];
      if (key === slot.key) continue;
      const rect = strokeChange(slot.mask, mask, this.width, this.height, rw, rh) ?? { left: 0, top: 0, right: rw, bottom: rh };
      rasterMask(mask, this.width, this.height, rw, rh, this.maskData[i >> 2], i % 4, rect);
      slot.key = key;
      slot.mask = mask;
      const t = i >> 2;
      const was = dirty[t];
      dirty[t] = was ? { left: Math.min(was.left, rect.left), top: Math.min(was.top, rect.top), right: Math.max(was.right, rect.right), bottom: Math.max(was.bottom, rect.bottom) } : rect;
    }
    const gl = this.gl;
    if (!gl) return;
    dirty.forEach((rect, t) => {
      if (!rect || rect.bottom <= rect.top) return;
      // Whole rows: what a sub-image upload of one band takes without row strides.
      gl.activeTexture(gl.TEXTURE0 + MASK_UNITS[t]);
      gl.bindTexture(gl.TEXTURE_2D, this.maskTextures[t]);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, rect.top, rw, rect.bottom - rect.top, gl.RGBA, gl.UNSIGNED_BYTE,
        this.maskData[t].subarray(rect.top * rw * 4, rect.bottom * rw * 4));
    });
  }

  /** The retouch on a copy of the base: the light, the healed texture, then the detail once the spots rest. */
  private applyRetouch(params: EditParams) {
    const gl = this.gl;
    if (!this.retouchKey) {
      this.light = this.originalLight;
      if (gl && this.healed) gl.deleteTexture(this.healed);
      this.healed = null;
    } else {
      const pixels = this.basePixels.slice() as Uint8ClampedArray | Uint16Array;
      const raw = pixels instanceof Uint16Array;
      retouchSource(pixels, this.width, this.height, raw ? 3 : 4, params, raw ? 65535 : 255);
      this.light = raw ? linearPixels({ rgb16: pixels }, this.width * this.height) : linearPixels({ rgba: pixels as Uint8ClampedArray }, this.width * this.height);
      if (gl) {
        if (!this.healed) {
          this.healed = gl.createTexture();
          gl.activeTexture(gl.TEXTURE0 + HEALED_UNIT);
          gl.bindTexture(gl.TEXTURE_2D, this.healed);
          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        }
        gl.activeTexture(gl.TEXTURE0 + HEALED_UNIT);
        gl.bindTexture(gl.TEXTURE_2D, this.healed);
        if (raw) {
          const gl2 = gl as WebGL2RenderingContext;
          gl2.texImage2D(gl.TEXTURE_2D, 0, gl2.RGBA16F, this.width, this.height, 0, gl.RGBA, gl.FLOAT, toRgba(this.light, this.width * this.height));
        } else {
          gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, this.width, this.height, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(pixels.buffer));
        }
      }
    }
    // The detail of the picture as healed, once the spots rest (a drag moves them many times a second).
    if (!this.hasDetail) return;
    if (this.detailTimer) clearTimeout(this.detailTimer);
    this.detailTimer = setTimeout(() => {
      this.flushDetail();
      this.onUpdated?.();
    }, DETAIL_REBUILD_MS);
  }

  /** The detail texture made from the picture as it is healed now, if it waits (the shader check reads at once). */
  flushDetail() {
    if (!this.detailTimer) return;
    clearTimeout(this.detailTimer);
    this.detailTimer = null;
    const gl = this.gl;
    if (!gl || !this.textures[1]) return;
    const gl2 = gl as WebGL2RenderingContext;
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, this.textures[1]);
    gl2.texImage2D(gl.TEXTURE_2D, 0, gl2.RGBA16F, this.width, this.height, 0, gl.RGBA, gl.FLOAT, detailTexture(this.baselineLight(), this.width, this.height));
  }

  /** The masks' sliders for the shader: three vec4 a slot, times each mask's amount; 0 for a hidden one. */
  private maskUniforms(params: EditParams): Float32Array | null {
    const masks = params.masks || [];
    const out = new Float32Array(MAX_SHADER_MASKS * 12);
    let any = false;
    masks.slice(0, MAX_SHADER_MASKS).forEach((mask, i) => {
      if (mask.hidden || !mask.amount) return;
      LOCAL_KEYS.forEach((key, k) => {
        const value = mask.adjust[key] * mask.amount / 100;
        if (value) any = true;
        out[i * 12 + k] = value;
      });
    });
    return any ? out : null;
  }

  /** The base, small, for picking a spot's source (localTools.pickSource): the unhealed picture, worked out once. */
  searchImage(): ReturnType<typeof searchImage> {
    if (!this.search) {
      const raw = this.basePixels instanceof Uint16Array;
      this.search = searchImage(this.basePixels, this.width, this.height, raw ? 3 : 4, raw ? 65535 : 255);
    }
    return this.search;
  }

  /** The size of the picture a view draws, in base pixels. */
  outputSize(params: EditParams, mode: ViewMode): OutputSize {
    return viewGeometry(params, this.width, this.height, mode).out;
  }

  /** Draw a frame; the canvas takes the stage's size. One draw call a pane on the GPU. */
  draw(frame: Frame) {
    this.syncLocal(frame.params);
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
        before: pane.before,
        // Magnified past 1.5 device pixels a base pixel: drawn crisp, the pixels as they are.
        crisp: isMagnified(scale, density),
        clipping: pane.before ? { highlights: false, shadows: false } : frame.clipping,
        overlay: pane.before ? null : frame.overlay ?? null,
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
        this.drawGl(gl, pane.params, pane.map, width, height, pane.clipping, pane.before, pane.overlay, pane.crisp);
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
    for (const pane of panes) this.drawCpu(image.data, width, pane.params, pane.map, pane, pane.clipping, pane.before, pane.overlay);
    ctx.putImageData(image, 0, 0);
  }

  private drawGl(
    gl: GL, params: EditParams, map: number[], width: number, height: number, clipping: Frame['clipping'], before = false, overlay: number | null = null,
    crisp = false,
  ) {
    const u = this.uniforms;
    const p = this.prep(params);
    // "After" from the healed picture, "before" from the original.
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, !before && this.healed ? this.healed : this.textures[0]);
    // Magnified, nearest: every pixel of the base a sharp square. Otherwise bilinear, as the server samples.
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, crisp ? gl.NEAREST : gl.LINEAR);
    const masks = this.maskUniforms(params);
    gl.uniform1f(u.u_masks, masks ? 1 : 0);
    if (masks) gl.uniform4fv(u.u_maskAdj, masks);
    gl.uniform1f(u.u_overlay, overlay ?? -1);
    gl.uniform1f(u.u_contrast, p.contrast);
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
    rect: { left: number; top: number; right: number; bottom: number }, clipping: Frame['clipping'], before = false, overlay: number | null = null,
  ) {
    const prep = this.prep(params);
    const rgb = [0, 0, 0];
    const light = before ? this.originalLight : this.light;
    const masks = this.maskUniforms(params);
    const { width: rw, height: rh } = this.maskRaster;
    const loc = new Float64Array(LOCAL_KEYS.length);
    const lut = params.filter ? this.luts.get(params.filter.lut)?.lut : undefined;
    const amount = params.filter ? params.filter.amount / 100 : 0;
    for (let y = rect.top; y < rect.bottom; y++) {
      for (let x = rect.left; x < rect.right; x++) {
        const sx = map[0] * (x + 0.5) + map[1] * (y + 0.5) + map[2];
        const sy = map[3] * (x + 0.5) + map[4] * (y + 0.5) + map[5];
        if (sx < 0 || sy < 0 || sx >= this.width || sy >= this.height) continue;
        const s = ((sy | 0) * this.width + (sx | 0)) * 3;
        // The masks' weights at the nearest texel of their rasters.
        const texel = masks || overlay !== null ? ((Math.min(rh - 1, (sy * rh / this.height) | 0) * rw) + Math.min(rw - 1, (sx * rw / this.width) | 0)) * 4 : 0;
        let here: Float64Array | null = null;
        if (masks) {
          loc.fill(0);
          for (let i = 0; i < MAX_SHADER_MASKS; i++) {
            const w = this.maskData[i >> 2][texel + (i % 4)] / 255;
            if (w) for (let k = 0; k < LOCAL_KEYS.length; k++) loc[k] += w * masks[i * 12 + k];
          }
          here = loc;
        }
        outputPixel(prep, scenePixel(prep, light[s], light[s + 1], light[s + 2], 0, 0, rgb, here), localBoost(here));
        const most = Math.max(rgb[0], rgb[1], rgb[2]);
        const paint = clipping.highlights && most >= 1 ? CLIP_HIGHLIGHT : clipping.shadows && most <= 0 ? CLIP_SHADOW : null;
        const o = (y * stride + x) * 4;
        if (paint) {
          data[o] = paint[0] * 255; data[o + 1] = paint[1] * 255; data[o + 2] = paint[2] * 255;
        } else {
          rgb[0] = linearToSrgb(clamp01(rgb[0])); rgb[1] = linearToSrgb(clamp01(rgb[1])); rgb[2] = linearToSrgb(clamp01(rgb[2]));
          if (lut) applyLut(lut, amount, rgb);
          if (overlay !== null) {
            const shown = MASK_OVERLAY_SHARE * (this.maskData[overlay >> 2][texel + (overlay % 4)] / 255);
            for (let c = 0; c < 3; c++) rgb[c] += (MASK_OVERLAY[c] - rgb[c]) * shown;
          }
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
    this.syncLocal(params);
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
    this.onUpdated = null;
    if (this.detailTimer) clearTimeout(this.detailTimer);
    if (this.gl) this.release(this.gl);
  }

  /** Free a context's resources: a failed set-up's too, browsers cap live contexts. */
  private release(gl: GL) {
    for (const texture of this.textures) gl.deleteTexture(texture);
    if (this.healed) gl.deleteTexture(this.healed);
    this.healed = null;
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
