/**
 * Guests' drawings in the photo editor (issue 2619): placed on the edit
 * being worked on, from the original photo's frame.
 */
import { describe, expect, it } from 'vitest';
import { DEFAULT_PARAMS } from '../editMath';
import { placeStrokes, toMarkings } from '../markings';

const base = { width: 600, height: 400 };
const arrow = (from: [number, number], to: [number, number]) => [{ t: 'arrow' as const, c: 0, p: [from, to] }];
const points = (strokes: ReturnType<typeof placeStrokes>) => strokes[0].p.map(([x, y]) => [Math.round(x * 1e4) / 1e4, Math.round(y * 1e4) / 1e4]);

describe('placeStrokes', () => {
  it('leaves a drawing where it is on an unedited photo', () => {
    expect(points(placeStrokes(arrow([0.1, 0.2], [0.5, 0.5]), DEFAULT_PARAMS, base, 'edit'))).toEqual([[0.1, 0.2], [0.5, 0.5]]);
  });

  it('turns and flips with the edit being worked on', () => {
    // A quarter turn clockwise: x' = 1 - y, y' = x.
    expect(points(placeStrokes(arrow([0.1, 0.2], [0.5, 0.5]), { ...DEFAULT_PARAMS, rotate: 90 }, base, 'edit'))).toEqual([[0.8, 0.1], [0.5, 0.5]]);
    expect(points(placeStrokes(arrow([0.1, 0.2], [0.3, 0.4]), { ...DEFAULT_PARAMS, flipH: true }, base, 'edit'))).toEqual([[0.9, 0.2], [0.7, 0.4]]);
  });

  it('lies within the crop in the result, and on the whole frame in crop mode', () => {
    const cropped = { ...DEFAULT_PARAMS, crop: { x: 0.5, y: 0, w: 0.5, h: 1 } };
    // The right half is shown: the point at three quarters is in its middle,
    // one in the left half lies outside the picture (and is cut off there).
    expect(points(placeStrokes(arrow([0.75, 0.5], [0.25, 0.5]), cropped, base, 'edit'))).toEqual([[0.5, 0.5], [-0.5, 0.5]]);
    expect(points(placeStrokes(arrow([0.75, 0.5], [0.25, 0.5]), cropped, base, 'frame'))).toEqual([[0.75, 0.5], [0.25, 0.5]]);
  });
});

describe('toMarkings', () => {
  it('keeps the comments that have a drawing, oldest first, with who, when and whether guests see them', () => {
    const rows = [
      { id: 3, feedback_type: 'comment', comment_text: 'no drawing', guest_name: 'Cy', created_at: '2026-11-03T10:00:00Z', annotation: null, is_hidden: false, is_approved: true },
      { id: 2, feedback_type: 'comment', comment_text: 'crop tighter', guest_name: 'Bea', created_at: '2026-11-02T10:00:00Z', is_hidden: true, is_approved: false, annotation: { v: 1, strokes: arrow([0.1, 0.1], [0.2, 0.2]) } },
      { id: 1, feedback_type: 'comment', comment_text: 'look here', guest_name: null, created_at: '2026-11-01T10:00:00Z', is_hidden: false, is_approved: false, annotation: { v: 1, strokes: arrow([0.5, 0.5], [0.6, 0.6]) } },
      { id: 4, feedback_type: 'comment', comment_text: 'broken', guest_name: 'Dee', created_at: '2026-11-04T10:00:00Z', is_hidden: false, is_approved: true, annotation: { v: 2, strokes: 'nope' } },
    ];
    expect(toMarkings(rows)).toEqual([
      { id: 1, author: null, createdAt: '2026-11-01T10:00:00Z', text: 'look here', state: 'pending', strokes: arrow([0.5, 0.5], [0.6, 0.6]) },
      { id: 2, author: 'Bea', createdAt: '2026-11-02T10:00:00Z', text: 'crop tighter', state: 'hidden', strokes: arrow([0.1, 0.1], [0.2, 0.2]) },
    ]);
  });
});
