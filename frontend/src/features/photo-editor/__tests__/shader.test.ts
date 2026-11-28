/**
 * The preview's shader source (issue 2619): written from editMath's numbers,
 * with exactly the uniforms the renderer sets. jsdom has no WebGL; the real
 * compile and the pixel comparison run in scripts/photo-editor-shader-check.mjs.
 */
import { describe, expect, it } from 'vitest';
import { DEFAULT_PARAMS, G0, TUNING } from '../editMath';
import { viewGeometry } from '../renderer';
import { FRAGMENT_SHADER, UNIFORMS, VERTEX_SHADER } from '../shader';

const glsl = (value: number) => (Number.isInteger(value) ? value.toFixed(1) : String(value));

describe('the fragment shader source', () => {
  it('is complete: nothing left of the template, brackets balanced', () => {
    for (const source of [FRAGMENT_SHADER, VERTEX_SHADER]) {
      expect(source).not.toMatch(/\$\{|NaN|undefined|Infinity|\[object/);
      for (const [open, close] of [['{', '}'], ['(', ')']]) {
        expect(source.split(open).length).toBe(source.split(close).length);
      }
    }
  });

  it('declares exactly the uniforms the renderer sets, and uses each', () => {
    const declared = [...FRAGMENT_SHADER.matchAll(/^uniform \w+ (\w+);$/gm)].map((match) => match[1]);
    expect(declared.sort()).toEqual([...UNIFORMS].sort());
    for (const name of UNIFORMS) expect(FRAGMENT_SHADER.split(name).length).toBeGreaterThan(2);
  });

  it('takes every number of the pipeline from editMath', () => {
    const numbers = (value: unknown): number[] => (
      typeof value === 'number' ? [value] : Object.values(value as object).flatMap(numbers)
    );
    // Each value of TUNING is in the source as written from it; the white
    // balance numbers are not: that matrix is worked out in JS.
    const { temperatureMired, tintDuv, miredRange, contrastGain, blackRange, ...inShader } = TUNING;
    for (const value of numbers(inShader)) expect(FRAGMENT_SHADER).toContain(glsl(value));
    expect(FRAGMENT_SHADER).toContain(`const float LOG_G0 = ${glsl(Math.log2(G0))};`);
    expect(FRAGMENT_SHADER).toContain(`limiter(dc, ${glsl(TUNING.localLimit)})`);
    expect(FRAGMENT_SHADER).toContain(`${glsl(TUNING.blacksLift)} * u_tone.z`);
    void [temperatureMired, tintDuv, miredRange, contrastGain, blackRange];
  });

  it('has one path: "before" is the same pass with other parameters', () => {
    expect(FRAGMENT_SHADER).not.toContain('u_plain');
  });
});

describe('"before"', () => {
  it('keeps the working crop, turn and straighten', () => {
    const params = { ...DEFAULT_PARAMS, rotate: 90 as const, straighten: 3, crop: { x: 0.1, y: 0.2, w: 0.5, h: 0.6 }, exposure: 1 };
    expect(viewGeometry(params, 600, 400, 'before')).toEqual(viewGeometry(params, 600, 400, 'edit'));
  });
});
