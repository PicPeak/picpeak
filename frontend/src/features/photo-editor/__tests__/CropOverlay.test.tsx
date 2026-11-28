/**
 * The crop frame (issue 2619): a drag starts from the frame as drawn, the
 * crop shrunk onto a straightened photo, so it can be moved and resized.
 */
import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (_k: string, fallback?: string) => fallback ?? _k }) }));

import { CropOverlay, dragCrop, limitedDrag } from '../CropOverlay';

const setup = (props: Partial<React.ComponentProps<typeof CropOverlay>> = {}) => {
  const onChange = vi.fn();
  const effective = { x: 0.1, y: 0.1, w: 0.8, h: 0.8 };
  render(<CropOverlay effective={effective} aspect={null} fineGrid={false} fits={() => true} onChange={onChange} onCommit={() => {}} {...props} />);
  const overlay = screen.getByTestId('crop-overlay');
  overlay.getBoundingClientRect = () => ({ x: 0, y: 0, left: 0, top: 0, width: 100, height: 100, right: 100, bottom: 100, toJSON: () => ({}) });
  return { onChange, overlay };
};

const drag = (target: Element, dx: number, dy: number) => {
  (target as any).setPointerCapture = () => {};
  // jsdom's PointerEvent carries no coordinates; the handlers read clientX/Y only.
  fireEvent(target, new MouseEvent('pointerdown', { bubbles: true, cancelable: true, clientX: 50, clientY: 50 }));
  target.dispatchEvent(new MouseEvent('pointermove', { clientX: 50 + dx, clientY: 50 + dy }));
  target.dispatchEvent(new MouseEvent('pointerup'));
};

describe('CropOverlay after a straighten without a crop', () => {
  it('moves the frame as drawn', () => {
    const { onChange } = setup();
    drag(screen.getByRole('group'), -5, 5);
    const moved = onChange.mock.calls.at(-1)?.[0];
    expect(moved.x).toBeCloseTo(0.05);
    expect(moved.y).toBeCloseTo(0.15);
    expect(moved.w).toBeCloseTo(0.8);
    expect(moved.h).toBeCloseTo(0.8);
  });

  it('resizes the frame as drawn', () => {
    const { onChange, overlay } = setup();
    drag(overlay.querySelector('[data-handle="se"]')!, -10, -10);
    const resized = onChange.mock.calls.at(-1)?.[0];
    expect(resized.x).toBeCloseTo(0.1);
    expect(resized.w).toBeCloseTo(0.7);
    expect(resized.h).toBeCloseTo(0.7);
  });
});

describe('dragCrop with an aspect, from a corner', () => {
  const start = { x: 0.4, y: 0.1, w: 0.4, h: 0.4 };
  const edges = (r: { x: number; y: number; w: number; h: number }) => ({ left: r.x, top: r.y, right: r.x + r.w, bottom: r.y + r.h });
  const cases: Array<[string, number, string[]]> = [
    // handle, dx, the edges that stay where they were
    ['nw', -0.3, ['right', 'bottom']],
    ['ne', 0.3, ['left', 'bottom']],
    ['sw', -0.3, ['right', 'top']],
    ['se', 0.3, ['left', 'top']],
  ];
  for (const [handle, dx, fixed] of cases) {
    it(`keeps the opposite corner and the frame from ${handle}`, () => {
      const out = dragCrop(start, handle as any, dx, 0, 1);
      const before = edges(start);
      const after = edges(out);
      for (const edge of fixed) expect((after as any)[edge]).toBeCloseTo((before as any)[edge]);
      expect(out.w / out.h).toBeCloseTo(1);
      expect(Math.min(out.x, out.y)).toBeGreaterThanOrEqual(0);
      expect(Math.max(after.right, after.bottom)).toBeLessThanOrEqual(1 + 1e-9);
    });
  }
});

describe('CropOverlay handles', () => {
  it('has grips large enough to hit, on the corners and along the edges', () => {
    const { overlay } = setup();
    const handles = [...overlay.querySelectorAll<HTMLElement>('[data-handle]')];
    expect(handles.map((h) => h.dataset.handle).sort()).toEqual(['e', 'n', 'ne', 'nw', 's', 'se', 'sw', 'w']);
    // Tailwind sizes: at least 6 (24 px) across for a corner, the whole side for an edge.
    for (const handle of handles) expect(handle.className).toMatch(/\b(w|h)-(6|7|8)\b|inset-[xy]-/);
  });

  it('drags an edge, which moves that side only', () => {
    const { onChange, overlay } = setup();
    drag(overlay.querySelector('[data-handle="e"]')!, -10, 30);
    const moved = onChange.mock.calls.at(-1)?.[0];
    expect(moved).toMatchObject({ x: 0.1, y: 0.1, h: 0.8 });
    expect(moved.w).toBeCloseTo(0.7);
  });

  it('moves and resizes with the arrow keys from the frame and from a handle', () => {
    const { onChange, overlay } = setup();
    const frame = screen.getByRole('group');
    expect(frame).toHaveAttribute('tabindex', '0');
    fireEvent.keyDown(frame, { key: 'ArrowLeft' });
    expect(onChange.mock.calls.at(-1)?.[0].x).toBeCloseTo(0.09);
    fireEvent.keyDown(frame, { key: 'ArrowDown', shiftKey: true });
    expect(onChange.mock.calls.at(-1)?.[0].y).toBeCloseTo(0.15);
    const corner = overlay.querySelector<HTMLElement>('[data-handle="se"]')!;
    expect(corner).toHaveAttribute('tabindex', '0');
    fireEvent.keyDown(corner, { key: 'ArrowLeft' });
    expect(onChange.mock.calls.at(-1)?.[0].w).toBeCloseTo(0.79);
  });

  it('shows a finer grid while the photo is being straightened', () => {
    setup({ fineGrid: true });
    expect(screen.getByTestId('crop-grid')).toHaveAttribute('data-fine', 'true');
  });
});

describe('a drag on a straightened photo', () => {
  // The straightened picture leaves room up to x + w = 0.9 here.
  const fits = (crop: { x: number; w: number }) => crop.x + crop.w <= 0.9 + 1e-9;
  const start = { x: 0.1, y: 0.1, w: 0.6, h: 0.6 };

  it('stops at the edge of the picture instead of asking for a crop that is shrunk about its centre', () => {
    const stopped = limitedDrag(start, 'se', 0.4, 0, null, fits);
    expect(stopped.x).toBeCloseTo(0.1, 6);
    expect(stopped.x + stopped.w).toBeCloseTo(0.9, 3);
    // Within the picture nothing is held back.
    expect(limitedDrag(start, 'se', 0.1, 0.1, null, fits)).toEqual(dragCrop(start, 'se', 0.1, 0.1, null));
  });

  it('keeps the handle under the pointer: the overlay asks only for crops that fit', () => {
    const { onChange, overlay } = setup({ fits });
    drag(overlay.querySelector('[data-handle="e"]')!, 30, 0);
    const asked = onChange.mock.calls.at(-1)?.[0];
    expect(asked.x).toBeCloseTo(0.1);
    expect(asked.x + asked.w).toBeLessThanOrEqual(0.9 + 1e-6);
  });
});
