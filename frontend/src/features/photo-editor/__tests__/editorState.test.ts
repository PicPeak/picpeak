/**
 * The editor's state changes and keyboard map (issue 2619).
 */
import { describe, expect, it } from 'vitest';
import { DEFAULT_PARAMS, type EditParams } from '../editMath';
import { applyEdit, cropForAspect, editorReducer, initialEditorState, normalizeCrop, resolveEditorKey, type EditorAction, type EditorState } from '../editorState';
import { dragCrop } from '../CropOverlay';

const base: EditParams = { ...DEFAULT_PARAMS };

describe('applyEdit', () => {
  it('keeps sliders in range and rounded like the server', () => {
    expect(applyEdit(base, { type: 'slider', key: 'exposure', value: 7.777 }).exposure).toBe(5);
    expect(applyEdit(base, { type: 'slider', key: 'contrast', value: 12.6 }).contrast).toBe(13);
    expect(applyEdit(base, { type: 'slider', key: 'sharpen', value: -5 }).sharpen).toBe(0);
    expect(applyEdit(base, { type: 'straighten', value: 99 }).straighten).toBe(45);
  });

  it('turns the crop with the photo, four turns back to the start', () => {
    const cropped = applyEdit(base, { type: 'crop', crop: { x: 0.1, y: 0.2, w: 0.3, h: 0.4 } });
    const once = applyEdit(cropped, { type: 'rotate', direction: 1 });
    expect(once.rotate).toBe(90);
    expect(once.crop).toEqual({ x: 0.4, y: 0.1, w: 0.4, h: 0.3 });
    let p = cropped;
    for (let i = 0; i < 4; i++) p = applyEdit(p, { type: 'rotate', direction: 1 });
    expect(p).toEqual(cropped);
    expect(applyEdit(once, { type: 'rotate', direction: -1 })).toEqual(cropped);
  });

  it('a turn under a flip still turns the picture clockwise on screen', () => {
    const flipped = applyEdit(base, { type: 'flip', axis: 'h' });
    expect(applyEdit(flipped, { type: 'rotate', direction: 1 }).rotate).toBe(270);
  });

  it('a flip mirrors the crop and the straighten angle', () => {
    const p = { ...base, straighten: 3, crop: { x: 0.1, y: 0, w: 0.5, h: 1 } };
    expect(applyEdit(p, { type: 'flip', axis: 'h' })).toMatchObject({ flipH: true, straighten: -3, crop: { x: 0.4, y: 0, w: 0.5, h: 1 } });
  });

  it('an aspect makes the largest centred crop of that shape', () => {
    const square = applyEdit(base, { type: 'aspect', ratio: 1, width: 600, height: 400 });
    expect(square.crop).toEqual({ x: 0.1667, y: 0, w: 0.6667, h: 1 });
    expect(cropForAspect(3 / 2, { width: 600, height: 400 }, null)).toEqual({ x: 0, y: 0, w: 1, h: 1 });
    expect(normalizeCrop({ x: 0, y: 0, w: 1, h: 1 })).toBeNull();
  });

  it('auto sets tone from the histogram; paste and reset touch only what they say', () => {
    const dark = { p005: -12, p10: -10, p50: -7, p99: -4.5, p995: -4, clipped: 0 };
    expect(applyEdit(base, { type: 'auto', stats: dark }).exposure).toBeGreaterThan(0);
    const source = { ...base, exposure: 1, rotate: 90 as const, crop: { x: 0, y: 0, w: 0.5, h: 0.5 } };
    const pasted = applyEdit(base, { type: 'apply', params: source, parts: ['tone'] });
    expect(pasted).toMatchObject({ exposure: 1, rotate: 0, crop: null });
    expect(applyEdit(source, { type: 'resetAll' })).toEqual(DEFAULT_PARAMS);
  });

  it('resets one section: the named settings, nothing else', () => {
    const edited = { ...base, exposure: 1, contrast: 20, temperature: 30, rotate: 90 as const };
    expect(applyEdit(edited, { type: 'resetKeys', keys: ['exposure', 'contrast'] })).toEqual({ ...edited, exposure: 0, contrast: 0 });
    expect(applyEdit({ ...edited, crop: { x: 0, y: 0, w: 0.5, h: 0.5 } }, { type: 'resetKeys', keys: ['rotate', 'crop'] }))
      .toMatchObject({ rotate: 0, crop: null, exposure: 1 });
  });

  it('swaps the crop between portrait and landscape about its centre', () => {
    // 600 x 400 frame, a 300 x 200 crop in the middle becomes 200 x 300.
    const landscape = { ...base, crop: { x: 0.25, y: 0.25, w: 0.5, h: 0.5 } };
    const swapped = applyEdit(landscape, { type: 'swapAspect', width: 600, height: 400 });
    expect(swapped.crop).toEqual({ x: 0.3333, y: 0.125, w: 0.3333, h: 0.75 });
    // Without room for the turned shape it is scaled down to fit the frame.
    const wide = applyEdit({ ...base, crop: { x: 0, y: 0.25, w: 1, h: 0.5 } }, { type: 'swapAspect', width: 600, height: 400 });
    expect(wide.crop!.h).toBe(1);
    expect((wide.crop!.w * 600) / (wide.crop!.h * 400)).toBeCloseTo(200 / 600, 2);
  });
});

describe('editorReducer: undo and redo', () => {
  const run = (actions: EditorAction[], from: EditorState = initialEditorState) => actions.reduce(editorReducer, from);
  const slide = (value: number, key: 'exposure' | 'contrast' = 'exposure'): EditorAction => ({ type: 'slider', key, value });

  it('undoes and redoes a change', () => {
    const edited = run([{ type: 'rotate', direction: 1 }, { type: 'bw', value: true }]);
    expect(edited.params).toMatchObject({ rotate: 90, bw: true });
    const undone = run([{ type: 'undo' }], edited);
    expect(undone.params).toMatchObject({ rotate: 90, bw: false });
    expect(run([{ type: 'undo' }, { type: 'undo' }], undone).params).toEqual(DEFAULT_PARAMS);
    expect(run([{ type: 'redo' }], undone).params).toMatchObject({ rotate: 90, bw: true });
  });

  it('takes one drag of a slider as one step, and the next drag as another', () => {
    const dragged = run([slide(0.1), slide(0.4), slide(0.9), { type: 'commit' }, slide(1.2), slide(1.5), { type: 'commit' }]);
    expect(dragged.params.exposure).toBe(1.5);
    const once = run([{ type: 'undo' }], dragged);
    expect(once.params.exposure).toBe(0.9);
    expect(run([{ type: 'undo' }], once).params.exposure).toBe(0);
  });

  it('keeps two sliders moved without a pause apart', () => {
    const moved = run([slide(1), slide(20, 'contrast')]);
    expect(run([{ type: 'undo' }], moved).params).toMatchObject({ exposure: 1, contrast: 0 });
  });

  it('covers the one-key overwrites: auto, reset, a preset, paste', () => {
    const start = run([slide(1), { type: 'commit' }]);
    const stats = { p005: -12, p10: -10, p50: -7, p99: -4.5, p995: -4, clipped: 0 };
    const preset = { ...DEFAULT_PARAMS, contrast: 40 };
    for (const action of [{ type: 'auto', stats }, { type: 'resetAll' }, { type: 'apply', params: preset, parts: ['tone'] }] as EditorAction[]) {
      const after = run([action], start);
      expect(after.params).not.toEqual(start.params);
      expect(run([{ type: 'undo' }], after).params).toEqual(start.params);
    }
  });

  it('a new change drops what was undone; a change that changes nothing is no step', () => {
    const state = run([slide(1), { type: 'commit' }, { type: 'undo' }, { type: 'bw', value: true }]);
    expect(run([{ type: 'redo' }], state)).toBe(state);
    expect(run([{ type: 'bw', value: true }], state).past).toHaveLength(state.past.length);
  });

  it('starts over with another photo, and keeps the history across a save', () => {
    const edited = run([slide(1), { type: 'commit' }]);
    const loaded = run([{ type: 'load', params: { ...DEFAULT_PARAMS, contrast: 10 } }], edited);
    expect(loaded).toMatchObject({ past: [], future: [] });
    expect(run([{ type: 'undo' }], loaded)).toBe(loaded);
    // What the server stored replaces the working edit without a step.
    const savedState = run([{ type: 'replace', params: { ...edited.params, develop: true } }], edited);
    expect(savedState.past).toHaveLength(1);
    expect(run([{ type: 'undo' }], savedState).params.exposure).toBe(0);
  });
});

describe('dragCrop', () => {
  it('moves inside the frame and keeps the aspect on a corner', () => {
    const start = { x: 0.2, y: 0.2, w: 0.4, h: 0.4 };
    expect(dragCrop(start, 'move', 0.9, 0, null)).toMatchObject({ x: 0.6, y: 0.2 });
    const corner = dragCrop(start, 'se', 0.1, 0.3, 1);
    expect(corner.w).toBeCloseTo(0.5);
    expect(corner.h).toBeCloseTo(0.5);
    expect(dragCrop(start, 'w', 0.5, 0, null).w).toBeGreaterThanOrEqual(0.02);
  });
});

describe('resolveEditorKey', () => {
  it.each([
    [{ key: '\\' }, 'beforeAfter'],
    [{ key: 'b' }, 'beforeAfter'],
    [{ key: 'r' }, 'crop'],
    [{ key: 'R', shiftKey: true }, 'reset'],
    [{ key: '[' }, 'rotateLeft'],
    [{ key: ']' }, 'rotateRight'],
    [{ key: ',' }, 'rotateLeft'],
    [{ key: '.' }, 'rotateRight'],
    [{ key: 'a' }, 'auto'],
    [{ key: 'x' }, 'swapAspect'],
    [{ key: 'ArrowRight' }, 'next'],
    [{ key: 'ArrowLeft' }, 'previous'],
    [{ key: 'C', ctrlKey: true, shiftKey: true }, 'copy'],
    [{ key: 'v', metaKey: true, shiftKey: true }, 'paste'],
    [{ key: 's', metaKey: true }, 'save'],
    [{ key: 'z', ctrlKey: true }, 'undo'],
    [{ key: 'Z', metaKey: true, shiftKey: true }, 'redo'],
    [{ key: 'y', ctrlKey: true }, 'redo'],
    [{ key: 'y' }, 'compareSide'],
    [{ key: 'Y', shiftKey: true }, 'compareSplit'],
    [{ key: 'y', altKey: true }, 'compareStack'],
    [{ key: '¥', altKey: true }, 'compareStack'],
    [{ key: 'z' }, 'zoomToggle'],
    [{ key: '+', ctrlKey: true, shiftKey: true }, 'zoomIn'],
    [{ key: '=', metaKey: true }, 'zoomIn'],
    [{ key: '-', ctrlKey: true }, 'zoomOut'],
    [{ key: '0', metaKey: true }, 'zoomFit'],
    [{ key: 'Escape' }, 'escape'],
    [{ key: '?' }, 'shortcuts'],
  ])('%j -> %s', (input, command) => {
    expect(resolveEditorKey(input)).toBe(command);
  });

  it('keeps the plain shortcuts after a slider was touched: a slider only owns its own keys', () => {
    for (const key of ['a', 'r', 'b', '\\', '[', ']', '?']) expect(resolveEditorKey({ key, inRange: true })).not.toBeNull();
    for (const key of ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown']) {
      expect(resolveEditorKey({ key, inRange: true })).toBeNull();
    }
  });

  it('reaches before/after and the turns on a German layout', () => {
    // AltGr (Ctrl+Alt on Windows) or Option types the characters themselves.
    expect(resolveEditorKey({ key: '\\', ctrlKey: true, altKey: true })).toBe('beforeAfter');
    expect(resolveEditorKey({ key: '[', altKey: true })).toBe('rotateLeft');
    expect(resolveEditorKey({ key: ']', ctrlKey: true, altKey: true })).toBe('rotateRight');
    // The keys in the same place, whatever they type there.
    expect(resolveEditorKey({ key: '#', code: 'Backslash' })).toBe('beforeAfter');
    expect(resolveEditorKey({ key: 'ü', code: 'BracketLeft' })).toBe('rotateLeft');
    expect(resolveEditorKey({ key: '+', code: 'BracketRight' })).toBe('rotateRight');
  });

  it('takes letters with Caps Lock on: Shift decides, not the case', () => {
    expect(resolveEditorKey({ key: 'R' })).toBe('crop');
    expect(resolveEditorKey({ key: 'A' })).toBe('auto');
    expect(resolveEditorKey({ key: 'r', shiftKey: true })).toBe('reset');
  });

  it('leaves a text field its keys: typing, its own undo, moving by word, Escape', () => {
    for (const key of ['a', 'r', 'b', 'ArrowLeft', '?', 'Escape']) expect(resolveEditorKey({ key, inText: true })).toBeNull();
    expect(resolveEditorKey({ key: 'ArrowLeft', ctrlKey: true, inText: true })).toBeNull();
    expect(resolveEditorKey({ key: 'ArrowRight', metaKey: true, inText: true })).toBeNull();
    expect(resolveEditorKey({ key: 'z', ctrlKey: true, inText: true })).toBeNull();
    expect(resolveEditorKey({ key: 'v', ctrlKey: true, shiftKey: true, inText: true })).toBeNull();
    // Saving works from anywhere.
    expect(resolveEditorKey({ key: 's', ctrlKey: true, inText: true })).toBe('save');
  });

  it('does not take other modified keys', () => {
    expect(resolveEditorKey({ key: 'c', ctrlKey: true })).toBeNull();
    expect(resolveEditorKey({ key: 'r', altKey: true })).toBeNull();
    expect(resolveEditorKey({ key: 'ArrowLeft', ctrlKey: true })).toBe('previous');
  });
});
