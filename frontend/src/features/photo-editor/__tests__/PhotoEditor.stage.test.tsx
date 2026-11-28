/**
 * The stage of the photo editor (issue 2619): the preview keeps the photo's
 * shape. It is fitted into the stage's unpadded inner box and never shrunk
 * on one side only.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { screen, waitFor } from '@testing-library/react';
import { openEditor, rendererView, resetEditorMocks, service, state } from './editorTestKit';
import { fitView } from '../stageFit';

// jsdom lays nothing out: the stage reports 1000 x 700 with its padding, the
// box inside the padding 968 x 668.
const sizes = { clientWidth: 0, clientHeight: 0 };
const original = {
  width: Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientWidth'),
  height: Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientHeight'),
};
beforeAll(() => {
  const measured = (inner: number, padded: number) => function get(this: HTMLElement) {
    if (this.hasAttribute('data-fit-box')) return inner;
    return /(^|\s)p-4(\s|$)/.test(this.className) ? padded : sizes.clientWidth;
  };
  Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, get: measured(968, 1000) });
  Object.defineProperty(HTMLElement.prototype, 'clientHeight', { configurable: true, get: measured(668, 700) });
});
afterAll(() => {
  if (original.width) Object.defineProperty(HTMLElement.prototype, 'clientWidth', original.width);
  if (original.height) Object.defineProperty(HTMLElement.prototype, 'clientHeight', original.height);
});
beforeEach(resetEditorMocks);

const shown = async () => {
  const frame = screen.getByLabelText('Edited preview').parentElement as HTMLElement;
  await waitFor(() => expect(frame.style.width).not.toBe(''));
  return { frame, width: parseFloat(frame.style.width), height: parseFloat(frame.style.height) };
};

describe('fitView', () => {
  it('keeps the shape of what it fits', () => {
    for (const view of [{ width: 600, height: 400 }, { width: 400, height: 600 }, { width: 480, height: 600 }, { width: 1920, height: 300 }]) {
      const fitted = fitView({ width: 968, height: 668 }, view);
      expect(fitted.width).toBeLessThanOrEqual(968);
      expect(fitted.height).toBeLessThanOrEqual(668);
      expect(Math.max(fitted.width / 968, fitted.height / 668)).toBeGreaterThan(0.99);
      // Within the rounding of a pixel.
      expect(Math.abs(fitted.width / fitted.height - view.width / view.height)).toBeLessThan(view.width / view.height / Math.min(fitted.width, fitted.height));
    }
  });

  it('does not enlarge beyond the scale it is given', () => {
    expect(fitView({ width: 968, height: 668 }, { width: 300, height: 200 }, 1)).toEqual({ width: 300, height: 200 });
  });
});

describe('the preview in the stage', () => {
  const cases: Array<[string, number, number]> = [['a landscape photo', 600, 400], ['a portrait photo', 400, 600], ['a 4:5 crop', 480, 600]];
  for (const [name, width, height] of cases) {
    it(`shows ${name} in its own shape, inside the padding`, async () => {
      rendererView.width = width;
      rendererView.height = height;
      await openEditor();
      const view = await shown();
      expect(view.width).toBeLessThanOrEqual(968);
      expect(view.height).toBeLessThanOrEqual(668);
      expect(Math.abs(view.width / view.height - width / height)).toBeLessThan(0.005);
      // A flex item that may shrink loses width only: the shape went with it.
      expect(view.frame.className.split(/\s+/)).toContain('shrink-0');
    });
  }

  it('does not enlarge a small photo beyond its own pixels', async () => {
    service.get.mockImplementation(async (_e: number, id: number) => ({ ...state(id), width: 600, height: 400 }));
    await openEditor();
    expect(await shown()).toMatchObject({ width: 600, height: 400 });
  });
});
