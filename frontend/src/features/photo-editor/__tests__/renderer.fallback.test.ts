/**
 * The preview's fallback (issue 2619): a canvas that handed out a WebGL
 * context gives no 2D one, so when the GPU set-up fails after the context
 * was created the 2D preview needs a canvas of its own; with no way to draw
 * at all the renderer says so instead of drawing nothing.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EditRenderer } from '../renderer';
import * as math from '../editMath';

const contexts = new WeakMap<HTMLCanvasElement, string>();
let allow2d = true;

beforeEach(() => {
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (this: HTMLCanvasElement, kind: string, options?: any) {
    const had = contexts.get(this);
    if (had && had !== kind) return null;
    contexts.set(this, kind);
    if (kind === '2d') {
      // The source is always read through a 2D canvas; the preview's own
      // 2D context is what `allow2d` switches off.
      if (!allow2d && !options?.willReadFrequently) return null;
      return {
        drawImage() {},
        getImageData: (_x: number, _y: number, w: number, h: number) => ({ data: new Uint8ClampedArray(w * h * 4) }),
      } as any;
    }
    return { getExtension: () => null } as any;
  } as any);
  vi.spyOn(EditRenderer.prototype as any, 'initGl').mockReturnValue(false);
});

afterEach(() => {
  vi.restoreAllMocks();
  allow2d = true;
});

const image = { width: 4, height: 2 } as unknown as ImageBitmap;

describe('EditRenderer fallback', () => {
  it('draws in 2D on a fresh canvas when WebGL set-up fails', () => {
    const renderer = new EditRenderer(image);
    expect(renderer.backend).toBe('canvas');
    expect(contexts.get(renderer.canvas)).toBe('2d');
  });

  it('throws when no way to draw works', () => {
    allow2d = false;
    expect(() => new EditRenderer(image)).toThrow(/cannot draw/);
  });
});

describe('local work on the canvas fallback (round 5)', () => {
  // An 8 x 4 base: mid grey on the left, a red pupil's colour on the right.
  const base = (w: number, h: number) => {
    const data = new Uint8ClampedArray(w * h * 4);
    for (let i = 0; i < w * h; i++) {
      const red = i % w >= w / 2;
      data.set(red ? [200, 40, 35, 255] : [120, 120, 120, 255], i * 4);
    }
    return data;
  };
  beforeEach(() => {
    (HTMLCanvasElement.prototype.getContext as any).mockImplementation(function (this: HTMLCanvasElement, kind: string) {
      if (kind !== '2d') return null;
      return {
        drawImage() {},
        getImageData: (_x: number, _y: number, w: number, h: number) => ({ data: base(w, h) }),
      } as any;
    });
  });
  const P = { ...math.DEFAULT_PARAMS };
  const pixel = (out: { width: number; data: Uint8Array }, x: number, y: number) => Array.from(out.data.slice((y * out.width + x) * 4, (y * out.width + x) * 4 + 3));

  it('adds a mask\'s sliders where it reaches and paints the chosen mask red', () => {
    const renderer = new EditRenderer({ width: 8, height: 4 } as unknown as ImageBitmap);
    const radial = { id: 'r', name: 'r', kind: 'radial' as const, hidden: false, invert: false, amount: 100, radial: { cx: 0.125, cy: 0.5, rx: 0.12, ry: 0.12, angle: 0, feather: 0 },
      adjust: { exposure: 1.5, contrast: 0, highlights: 0, shadows: 0, whites: 0, blacks: 0, temperature: 0, tint: 0, saturation: 0, clarity: 0 } };
    const plain = renderer.readOutput(P, 100);
    const masked = renderer.readOutput({ ...P, masks: [radial] }, 100);
    expect(pixel(masked, 1, 2)[0]).toBeGreaterThan(pixel(plain, 1, 2)[0] + 40);
    expect(pixel(masked, 3, 2)).toEqual(pixel(plain, 3, 2));
    // Hidden: nothing.
    expect(pixel(renderer.readOutput({ ...P, masks: [{ ...radial, hidden: true }] }, 100), 1, 2)).toEqual(pixel(plain, 1, 2));
  });

  it('draws the healed picture: a red eye is taken out before the light and colour', () => {
    const renderer = new EditRenderer({ width: 40, height: 20 } as unknown as ImageBitmap);
    const plain = renderer.readOutput(P, 100);
    const eye = renderer.readOutput({ ...P, redEye: [{ x: 0.75, y: 0.5, radius: 0.1, pupil: 100, darken: 50 }] }, 100);
    const [r, g] = pixel(eye, 30, 10);
    expect(r).toBeLessThan(pixel(plain, 30, 10)[0] - 100);
    expect(Math.abs(r - g)).toBeLessThanOrEqual(2);
    // The grey half stays.
    expect(pixel(eye, 5, 10)).toEqual(pixel(plain, 5, 10));
  });
});
