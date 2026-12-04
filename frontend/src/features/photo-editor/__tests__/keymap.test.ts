/**
 * The editor's keyboard map (issue 2619): the default keys after Lightroom,
 * on every layout; the studio's own keys over them; conflicts; what a key
 * press becomes when it is captured in the settings.
 */
import { describe, expect, it } from 'vitest';
import {
  type Keymap, DEFAULT_KEYMAP, comboFromEvent, comboTokens, conflictOf, keymapOf, reservedReason, resolveEditorKey,
} from '../keymap';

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
    [{ key: 'g' }, 'grid'],
    [{ key: 'E' }, 'loupe'],
    [{ key: 't' }, 'filmstrip'],
    [{ key: 'S', ctrlKey: true, shiftKey: true }, 'saveDuplicate'],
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
    // Saving works from anywhere, as a duplicate too.
    expect(resolveEditorKey({ key: 's', ctrlKey: true, inText: true })).toBe('save');
    expect(resolveEditorKey({ key: 's', metaKey: true, shiftKey: true, inText: true })).toBe('saveDuplicate');
  });

  it('does not take other modified keys', () => {
    expect(resolveEditorKey({ key: 'c', ctrlKey: true })).toBeNull();
    expect(resolveEditorKey({ key: 'r', altKey: true })).toBeNull();
    expect(resolveEditorKey({ key: 'ArrowLeft', ctrlKey: true })).toBe('previous');
  });
});


describe('the studio\'s keys', () => {
  it('replace a command\'s defaults; Escape stays; an unknown command is ignored', () => {
    const map = keymapOf({ grid: [{ key: 'l' }], escape: [{ key: 'u' }], nothing: [{ key: 'w' }] } as never);
    expect(map.grid).toEqual([{ key: 'l' }]);
    expect(map.escape).toEqual(DEFAULT_KEYMAP.escape);
    expect(resolveEditorKey({ key: 'l' }, map)).toBe('grid');
    expect(resolveEditorKey({ key: 'g' }, map)).toBeNull();
    expect(resolveEditorKey({ key: 'u' }, map)).toBeNull();
  });

  it('a command with no key is only on its button', () => {
    const map = keymapOf({ fullscreen: [] });
    expect(resolveEditorKey({ key: 'f' }, map)).toBeNull();
  });

  it('a plain letter given to save does not save while typing in a field', () => {
    const map = keymapOf({ save: [{ key: 'p', shift: false }], shortcuts: [] });
    expect(resolveEditorKey({ key: 'p' }, map)).toBe('save');
    expect(resolveEditorKey({ key: 'p', inText: true }, map)).toBeNull();
  });

  it('names the command that already has a key, Shift left open counting both ways', () => {
    const map: Keymap = DEFAULT_KEYMAP;
    expect(conflictOf(map, 'grid', { key: 'b' })).toBe('beforeAfter');
    expect(conflictOf(map, 'grid', { key: 'r' })).toBe('crop');
    expect(conflictOf(map, 'grid', { key: 'r', shift: true })).toBe('reset');
    expect(conflictOf(map, 'grid', { key: 'u' })).toBeNull();
    // Round 5: Lightroom's tool keys, M without Shift and with it two commands.
    expect(conflictOf(map, 'grid', { key: 'q' })).toBe('spotTool');
    expect(conflictOf(map, 'grid', { key: 'm' })).toBe('linearTool');
    expect(conflictOf(map, 'grid', { key: 'm', shift: true })).toBe('radialTool');
    // Its own key is no conflict.
    expect(conflictOf(map, 'grid', { key: 'g' })).toBeNull();
    expect(conflictOf(map, 'grid', { key: 's', mod: true, shift: false })).toBe('save');
  });
});

describe('a key press captured as a binding', () => {
  it('keeps Shift for a letter, leaves it to a symbol, takes Ctrl and ⌘ alike', () => {
    expect(comboFromEvent({ key: 'Q', shiftKey: true, ctrlKey: false, metaKey: false, altKey: false })).toEqual({ key: 'q', shift: true });
    expect(comboFromEvent({ key: 'q', shiftKey: false, ctrlKey: false, metaKey: false, altKey: false })).toEqual({ key: 'q', shift: false });
    expect(comboFromEvent({ key: '?', shiftKey: true, ctrlKey: false, metaKey: false, altKey: false })).toEqual({ key: '?' });
    expect(comboFromEvent({ key: 'k', shiftKey: false, ctrlKey: false, metaKey: true, altKey: false })).toEqual({ key: 'k', mod: true, shift: false });
    expect(comboFromEvent({ key: 'k', shiftKey: false, ctrlKey: false, metaKey: false, altKey: true })).toEqual({ key: 'k', alt: true, shift: false });
    // AltGr types a symbol: the symbol is the binding.
    expect(comboFromEvent({ key: '@', shiftKey: false, ctrlKey: true, metaKey: false, altKey: true })).toEqual({ key: '@' });
    expect(comboFromEvent({ key: 'F6', shiftKey: false, ctrlKey: false, metaKey: false, altKey: false })).toEqual({ key: 'f6', shift: false });
  });

  it('refuses modifiers alone, Tab and Escape', () => {
    for (const key of ['Shift', 'Control', 'Meta', 'Alt', 'Tab', 'Escape', 'CapsLock']) {
      expect(comboFromEvent({ key, shiftKey: false, ctrlKey: false, metaKey: false, altKey: false })).toBeNull();
    }
  });

  it('is shown with its modifiers and a layout-aware label for a physical key', () => {
    expect(comboTokens({ key: 's', mod: true, shift: true })).toEqual(['Ctrl/⌘', 'Shift', 'S']);
    expect(comboTokens({ key: 'arrowleft' })).toEqual(['←']);
    expect(comboTokens({ key: '\\', code: 'Backslash' })).toEqual([{ code: 'Backslash', label: '\\' }]);
  });
});

describe('keys the browser, the system or text editing keep', () => {
  it('are refused for every command, undo and redo keeping their own', () => {
    expect(reservedReason('save', { key: 'c', mod: true, shift: false })).toBe('copy');
    expect(reservedReason('grid', { key: 'w', mod: true, shift: true })).toBe('closeTab');
    expect(reservedReason('grid', { key: 'f5', shift: false })).toBe('reload');
    expect(reservedReason('grid', { key: 'f4', alt: true, shift: false })).toBe('closeWindow');
    expect(reservedReason('grid', { key: 'z', mod: true, shift: false })).toBe('undo');
    expect(reservedReason('undo', { key: 'z', mod: true, shift: false })).toBeNull();
    // The editor's own defaults are none of them.
    for (const [command, combos] of Object.entries(DEFAULT_KEYMAP)) {
      for (const combo of combos) expect([command, reservedReason(command as never, combo)]).toEqual([command, null]);
    }
  });

  it('never fire inside a text field, whatever a stored map says', () => {
    const map = keymapOf({ save: [{ key: 'c', mod: true, shift: false }] });
    expect(resolveEditorKey({ key: 'c', ctrlKey: true, inText: true }, map)).toBeNull();
    expect(resolveEditorKey({ key: 's', ctrlKey: true, inText: true }, map)).toBeNull();
  });
});
