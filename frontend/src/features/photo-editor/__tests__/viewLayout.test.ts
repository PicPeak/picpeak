/**
 * The stage's layout (issue 2619): the picture keeps its shape in every
 * mode, both panes of a comparison show the same part, zoom keeps what is
 * under the pointer there.
 */
import { describe, expect, it } from 'vitest';
import { FIT, PANE_GAP, isMagnified, layoutStage, panBy, stepZoom, zoomAbout, zoomSteps, type CompareMode } from '../viewLayout';

const stage = { width: 968, height: 668 };
const options = { sourceScale: 3, split: 0.5 };
const shapeOf = (r: { width: number; height: number }) => r.width / r.height;

describe('fit', () => {
  const pictures: Array<[string, { width: number; height: number }]> = [
    ['a landscape photo', { width: 2048, height: 1365 }], ['a portrait photo', { width: 1365, height: 2048 }], ['a 4:5 crop', { width: 1092, height: 1365 }],
  ];
  for (const [name, out] of pictures) {
    it(`shows ${name} whole and in its own shape, in every mode`, () => {
      for (const compare of ['after', 'before', 'side-lr', 'split-lr', 'side-tb', 'split-tb'] as CompareMode[]) {
        const layout = layoutStage(stage, out, compare, FIT, options);
        for (const pane of layout.panes) {
          expect(shapeOf(pane.image)).toBeCloseTo(shapeOf(out), 6);
          expect(pane.image.x).toBeGreaterThanOrEqual(pane.box.x - 1e-9);
          expect(pane.image.y).toBeGreaterThanOrEqual(pane.box.y - 1e-9);
          expect(pane.image.x + pane.image.width).toBeLessThanOrEqual(pane.box.x + pane.box.width + 1e-9);
          expect(pane.image.y + pane.image.height).toBeLessThanOrEqual(pane.box.y + pane.box.height + 1e-9);
        }
        // It fills one side of its pane.
        const { image, box } = layout.panes[0];
        expect(Math.max(image.width / box.width, image.height / box.height)).toBeCloseTo(1, 6);
      }
    });
  }

  it('does not enlarge a small photo beyond its own pixels', () => {
    const layout = layoutStage(stage, { width: 300, height: 200 }, 'after', FIT, { sourceScale: 1, split: 0.5 });
    expect(layout.panes[0].image).toMatchObject({ width: 300, height: 200, x: 334, y: 234 });
  });
});

describe('comparing', () => {
  const out = { width: 2048, height: 1365 };

  it('puts before left and after right, or top and bottom, with the same part of the picture in each', () => {
    const zoomed = { scale: 0.5, x: 0.3, y: 0.6 };
    for (const [compare, axis] of [['side-lr', 'x'], ['side-tb', 'y']] as Array<[CompareMode, 'x' | 'y']>) {
      const { panes } = layoutStage(stage, out, compare, zoomed, options);
      expect(panes.map((p) => p.before)).toEqual([true, false]);
      expect(panes[1].box[axis]).toBeGreaterThan(panes[0].box[axis]);
      expect(panes[1].box[axis] - (panes[0].box[axis] + (axis === 'x' ? panes[0].box.width : panes[0].box.height))).toBeCloseTo(PANE_GAP, 6);
      // The picture lies in each pane the same way.
      expect(panes[1].image.x - panes[1].box.x).toBeCloseTo(panes[0].image.x - panes[0].box.x, 6);
      expect(panes[1].image.y - panes[1].box.y).toBeCloseTo(panes[0].image.y - panes[0].box.y, 6);
    }
  });

  it('splits one picture at the divider: before on its left or above it', () => {
    const lr = layoutStage(stage, out, 'split-lr', FIT, { ...options, split: 0.25 });
    expect(lr.panes[0].image).toEqual(lr.panes[1].image);
    expect(lr.panes[0]).toMatchObject({ before: true });
    expect(lr.panes[0].clip.width).toBeCloseTo(0.25 * lr.panes[0].image.width, 6);
    expect(lr.panes[1].clip.x).toBeCloseTo(lr.divider!.at, 6);
    expect(lr.panes[0].clip.width + lr.panes[1].clip.width).toBeCloseTo(lr.panes[0].image.width, 6);
    const tb = layoutStage(stage, out, 'split-tb', FIT, { ...options, split: 0.5 });
    expect(tb.divider).toMatchObject({ vertical: false });
    expect(tb.panes[0].clip.height).toBeCloseTo(tb.panes[1].clip.height, 6);
  });
});

describe('zoom', () => {
  const out = { width: 2048, height: 1365 };
  const fit = layoutStage(stage, out, 'after', FIT, options);

  it('keeps the point under the pointer where it is', () => {
    const pointer = { x: 700, y: 200 };
    const under = (layout: typeof fit) => ({
      x: (pointer.x - layout.panes[0].image.x) / layout.panes[0].image.width,
      y: (pointer.y - layout.panes[0].image.y) / layout.panes[0].image.height,
    });
    const zoom = zoomAbout(fit, pointer, fit.scale * 2, options.sourceScale);
    const zoomed = layoutStage(stage, out, 'after', zoom, options);
    expect(zoomed.scale).toBeCloseTo(fit.scale * 2, 9);
    expect(under(zoomed).x).toBeCloseTo(under(fit).x, 6);
    expect(under(zoomed).y).toBeCloseTo(under(fit).y, 6);
    // And again from there.
    const further = layoutStage(stage, out, 'after', zoomAbout(zoomed, pointer, fit.scale * 3, options.sourceScale), options);
    expect(under(further).x).toBeCloseTo(under(fit).x, 6);
  });

  it('pans with the pointer and stops at the picture\'s edge', () => {
    const zoom = zoomAbout(fit, { x: 484, y: 334 }, fit.scale * 2, options.sourceScale);
    const before = layoutStage(stage, out, 'after', zoom, options);
    const after = layoutStage(stage, out, 'after', panBy(before, zoom, -100, 40), options);
    expect(after.panes[0].image.x - before.panes[0].image.x).toBeCloseTo(-100, 6);
    expect(after.panes[0].image.y - before.panes[0].image.y).toBeCloseTo(40, 6);
    const far = layoutStage(stage, out, 'after', panBy(before, zoom, 99999, 99999), options);
    expect(far.panes[0].image.x).toBeCloseTo(0, 6);
    expect(far.panes[0].image.y).toBeCloseTo(0, 6);
    expect(panBy(fit, FIT, 50, 50)).toEqual(FIT);
  });

  it('steps from fit up to one picture pixel per device pixel, then 200, 400 and 800 % (round 5b)', () => {
    const steps = zoomSteps(0.4, 1);
    expect(steps[0]).toBe(0.4);
    expect(steps.slice(-4)).toEqual([1, 2, 4, 8]);
    expect(stepZoom(steps, 0.4, 1)).toBe(0.5);
    expect(stepZoom(steps, 1, 1)).toBe(2);
    expect(stepZoom(steps, 8, 1)).toBe(8);
    expect(stepZoom(steps, 0.5, -1)).toBe(0.4);
    expect(stepZoom(steps, 0.4, -1)).toBe(0.4);
    // A picture smaller than the stage: fit, then the magnifications.
    expect(zoomSteps(1, 1)).toEqual([1, 2, 4, 8]);
  });

  it('draws the picture\'s pixels crisp once one covers more than one and a half device pixels', () => {
    expect(isMagnified(1, 1)).toBe(false);
    expect(isMagnified(1.4, 1)).toBe(false);
    expect(isMagnified(2, 1)).toBe(true);
    // A dense screen: a stage pixel is two device pixels.
    expect(isMagnified(1, 2)).toBe(true);
  });
});

describe('a zoom smaller than fit', () => {
  it('shows the picture at fit: a zoom taken from a smaller window never shrinks it', () => {
    const out = { width: 2048, height: 1365 };
    const fit = layoutStage(stage, out, 'after', FIT, options);
    // A quarter of "fit", as stage pixels per pixel of the original.
    const small = layoutStage(stage, out, 'after', { scale: fit.fitScale / options.sourceScale / 4, x: 0.5, y: 0.5 }, options);
    expect(small.scale).toBeCloseTo(fit.fitScale, 9);
    expect(small.panes[0].image).toEqual(fit.panes[0].image);
  });
});
