'use strict';

/**
 * The photo editor's keyboard commands and their default keys (issue 2619),
 * the server's copy of frontend/src/features/photo-editor/keymap.ts. The
 * studio's changes are stored over these (photoEditorSettings.js); this
 * checks them before they are: the shape, and that no key gives two
 * commands. The shared fixtures pin both copies to the same map.
 */

const COMMANDS = Object.freeze([
  'previous', 'next', 'filmstrip', 'grid', 'loupe', 'beforeAfter', 'compareSide', 'compareStack', 'compareSplit', 'zoomToggle', 'zoomIn',
  'zoomOut', 'zoomFit', 'clipping', 'markings', 'fullscreen', 'panels', 'crop', 'swapAspect', 'rotateLeft', 'rotateRight', 'auto', 'undo',
  'redo', 'reset', 'copy', 'paste', 'save', 'saveDuplicate', 'escape', 'shortcuts',
]);
// The way out of everything the editor opens: not the studio's to move.
const FIXED = Object.freeze(['escape']);
const MAX_COMBOS = 4;

const DEFAULT_KEYMAP = Object.freeze({
  previous: [{ key: 'arrowleft' }, { key: 'arrowleft', mod: true, shift: false }],
  next: [{ key: 'arrowright' }, { key: 'arrowright', mod: true, shift: false }],
  filmstrip: [{ key: 't' }],
  grid: [{ key: 'g' }],
  loupe: [{ key: 'e' }],
  beforeAfter: [{ key: 'b' }, { key: '\\', code: 'Backslash' }],
  compareSide: [{ key: 'y', shift: false }],
  compareStack: [{ key: 'y', alt: true }, { key: '¥', alt: true }],
  compareSplit: [{ key: 'y', shift: true }],
  zoomToggle: [{ key: 'z' }],
  zoomIn: [{ key: '+', mod: true }, { key: '=', mod: true }],
  zoomOut: [{ key: '-', mod: true }],
  zoomFit: [{ key: '0', mod: true }],
  clipping: [{ key: 'j' }],
  markings: [{ key: 'm' }],
  fullscreen: [{ key: 'f' }],
  panels: [{ key: 'h' }],
  crop: [{ key: 'r', shift: false }],
  swapAspect: [{ key: 'x' }],
  rotateLeft: [{ key: ',' }, { key: '[', code: 'BracketLeft' }],
  rotateRight: [{ key: '.' }, { key: ']', code: 'BracketRight' }],
  auto: [{ key: 'a' }],
  undo: [{ key: 'z', mod: true, shift: false }],
  redo: [{ key: 'z', mod: true, shift: true }, { key: 'y', mod: true, shift: false }],
  reset: [{ key: 'r', shift: true }],
  copy: [{ key: 'c', mod: true, shift: true }],
  paste: [{ key: 'v', mod: true, shift: true }],
  save: [{ key: 's', mod: true, shift: false }],
  saveDuplicate: [{ key: 's', mod: true, shift: true }],
  escape: [{ key: 'escape' }],
  shortcuts: [{ key: '?' }],
});

const COMBO_KEYS = ['key', 'code', 'mod', 'shift', 'alt'];
// What a key may be named: one character, or a named key (arrowleft, f5).
const KEY_NAME = /^[a-z][a-z0-9]{1,15}$/;
const CODE_NAME = /^[A-Za-z][A-Za-z0-9]{1,23}$/;

/** One combo as stored, or null when it is not one. */
function cleanCombo(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (Object.keys(raw).some((name) => !COMBO_KEYS.includes(name))) return null;
  const { key, code, mod, shift, alt } = raw;
  if (typeof key !== 'string') return null;
  const single = [...key].length === 1;
  if (!single && !KEY_NAME.test(key)) return null;
  if (key !== key.toLowerCase() || key === 'escape' || key === 'tab') return null;
  if (code !== undefined && (typeof code !== 'string' || !CODE_NAME.test(code))) return null;
  for (const flag of [mod, shift, alt]) if (flag !== undefined && typeof flag !== 'boolean') return null;
  // ⌘ with Alt never reaches the page as one shortcut, nor does Ctrl+Alt (AltGr).
  if (mod && alt) return null;
  const combo = { key };
  if (code !== undefined) combo.code = code;
  if (mod) combo.mod = true;
  if (shift !== undefined) combo.shift = shift;
  if (alt) combo.alt = true;
  return combo;
}

const overlap = (a, b) => a.key === b.key && Boolean(a.mod) === Boolean(b.mod) && Boolean(a.alt) === Boolean(b.alt)
  && (a.shift === undefined || b.shift === undefined || a.shift === b.shift);

/**
 * The studio's keyboard changes as a client sends them ({ command: combos }):
 * `{ shortcuts }` normalised (a command set back to its defaults is left
 * out) or `{ error }` naming what is wrong, a key two commands share
 * included.
 */
function validateShortcuts(input) {
  if (input === null) return { shortcuts: {} };
  if (!input || typeof input !== 'object' || Array.isArray(input)) return { error: 'shortcuts must be an object of commands' };
  const shortcuts = {};
  for (const [command, combos] of Object.entries(input)) {
    if (!COMMANDS.includes(command)) return { error: `Unknown editor command: ${String(command).slice(0, 40)}` };
    if (FIXED.includes(command)) return { error: `${command} cannot be given other keys` };
    if (!Array.isArray(combos) || combos.length > MAX_COMBOS) return { error: `${command} takes at most ${MAX_COMBOS} keys` };
    const clean = combos.map(cleanCombo);
    if (clean.some((combo) => !combo)) return { error: `${command} has a key that is not one` };
    if (JSON.stringify(clean) !== JSON.stringify(DEFAULT_KEYMAP[command])) shortcuts[command] = clean;
  }
  const map = { ...DEFAULT_KEYMAP, ...shortcuts };
  for (let i = 0; i < COMMANDS.length; i++) {
    for (let j = i + 1; j < COMMANDS.length; j++) {
      const a = COMMANDS[i];
      const b = COMMANDS[j];
      if (map[a].some((x) => map[b].some((y) => overlap(x, y)))) {
        return { error: `${a} and ${b} have the same key`, conflict: [a, b] };
      }
    }
  }
  return { shortcuts };
}

module.exports = { COMMANDS, FIXED, MAX_COMBOS, DEFAULT_KEYMAP, validateShortcuts };
