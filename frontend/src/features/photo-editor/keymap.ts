/**
 * The editor's keyboard map (issue 2619): which keys give which command.
 * The studio can change it (Settings, Editor); what it stores is only the
 * commands it changed, over DEFAULT_KEYMAP. The server keeps its own copy of
 * the commands and the defaults (backend utils/photoEditorKeys.js) to check
 * what is stored; the shared fixtures pin the two to each other.
 *
 * A key is matched by what it types (KeyboardEvent.key), so a letter is the
 * letter on every layout. Some defaults also name the physical key
 * (KeyboardEvent.code): Lightroom's \ [ ] need AltGr or Option on many
 * layouts, and the key in the same place does it without.
 */

export type EditorCommand =
  | 'previous' | 'next' | 'beforeAfter' | 'compareSide' | 'compareStack' | 'compareSplit' | 'crop' | 'rotateLeft' | 'rotateRight'
  | 'swapAspect' | 'auto' | 'reset' | 'undo' | 'redo' | 'copy' | 'paste' | 'save' | 'saveDuplicate' | 'zoomToggle' | 'zoomIn' | 'zoomOut'
  | 'zoomFit' | 'clipping' | 'markings' | 'fullscreen' | 'panels' | 'filmstrip' | 'grid' | 'loupe' | 'escape' | 'shortcuts';

/**
 * One way to give a command. `key` is KeyboardEvent.key in lower case;
 * `mod` is Ctrl, or ⌘ on a Mac. `shift` left out: either way (a character
 * such as ? already says it). `code`: the physical key, tried when no key
 * of the map matches what was typed.
 */
export interface KeyCombo { key: string; code?: string; mod?: boolean; shift?: boolean; alt?: boolean }
export type Keymap = Record<EditorCommand, KeyCombo[]>;

/** The commands in the order the help and the settings list them. */
export const EDITOR_COMMANDS: EditorCommand[] = [
  'previous', 'next', 'filmstrip', 'grid', 'loupe', 'beforeAfter', 'compareSide', 'compareStack', 'compareSplit', 'zoomToggle', 'zoomIn',
  'zoomOut', 'zoomFit', 'clipping', 'markings', 'fullscreen', 'panels', 'crop', 'swapAspect', 'rotateLeft', 'rotateRight', 'auto', 'undo',
  'redo', 'reset', 'copy', 'paste', 'save', 'saveDuplicate', 'escape', 'shortcuts',
];

/** Escape is the way out of everything the editor opens: not the studio's to move. */
export const FIXED_COMMANDS: EditorCommand[] = ['escape'];
/** The commands that work while a text field has the focus (with Ctrl or ⌘ only). */
const FROM_TEXT: EditorCommand[] = ['save', 'saveDuplicate'];
// A command takes at most this many keys (the server holds the same).
export const MAX_COMBOS = 4;

export const DEFAULT_KEYMAP: Keymap = {
  previous: [{ key: 'arrowleft' }, { key: 'arrowleft', mod: true, shift: false }],
  next: [{ key: 'arrowright' }, { key: 'arrowright', mod: true, shift: false }],
  filmstrip: [{ key: 't' }],
  grid: [{ key: 'g' }],
  loupe: [{ key: 'e' }],
  beforeAfter: [{ key: 'b' }, { key: '\\', code: 'Backslash' }],
  compareSide: [{ key: 'y', shift: false }],
  // Option+Y types a yen sign on a Mac.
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
};

/** The studio's changes over the defaults: the commands it gave other keys. */
export function keymapOf(overrides: Partial<Record<string, KeyCombo[]>> | null | undefined): Keymap {
  const map = { ...DEFAULT_KEYMAP };
  for (const command of EDITOR_COMMANDS) {
    const combos = overrides?.[command];
    if (Array.isArray(combos) && !FIXED_COMMANDS.includes(command)) map[command] = combos;
  }
  return map;
}

interface KeyInput {
  key: string;
  /** The physical key (KeyboardEvent.code), whatever the layout types there. */
  code?: string;
  ctrlKey?: boolean;
  metaKey?: boolean;
  shiftKey?: boolean;
  altKey?: boolean;
  /** Focus is in a text field: it keeps every key but the save shortcuts. */
  inText?: boolean;
  /** Focus is on a slider: it keeps the keys that move it. */
  inRange?: boolean;
}

const RANGE_KEYS = ['arrowleft', 'arrowright', 'arrowup', 'arrowdown', 'home', 'end', 'pageup', 'pagedown'];
// A character that is not a letter: on many layouts AltGr or Option types it.
const isSymbol = (key: string) => [...key].length === 1 && !/\p{L}/u.test(key);

function matches(combo: KeyCombo, input: KeyInput, by: 'key' | 'code'): boolean {
  if (by === 'key' ? combo.key !== input.key.toLowerCase() : !combo.code || combo.code !== input.code) return false;
  // AltGr arrives as Ctrl+Alt on Windows: not a Ctrl shortcut.
  const altGr = Boolean(input.ctrlKey && input.altKey);
  const mod = Boolean(input.ctrlKey || input.metaKey) && !altGr;
  if (combo.shift !== undefined && combo.shift !== Boolean(input.shiftKey)) return false;
  if (combo.mod) return mod && !input.altKey;
  if (mod || input.metaKey) return false;
  if (combo.alt) return Boolean(input.altKey) && !input.ctrlKey;
  // A symbol typed with AltGr or Option is that symbol.
  return !(input.altKey || input.ctrlKey) || (by === 'key' && isSymbol(combo.key));
}

/**
 * The command of a key press under `keymap`, after Lightroom where it can
 * be. Letters are taken whatever their case (Caps Lock), Shift decides. A
 * text field keeps its keys but the save shortcuts, a focused slider the
 * keys that move it.
 */
export function resolveEditorKey(input: KeyInput, keymap: Keymap = DEFAULT_KEYMAP): EditorCommand | null {
  const lower = input.key.toLowerCase();
  const modified = Boolean(input.ctrlKey || input.metaKey) && !(input.ctrlKey && input.altKey);
  if (input.inRange && !modified && RANGE_KEYS.includes(lower)) return null;
  for (const by of ['key', 'code'] as const) {
    for (const command of EDITOR_COMMANDS) {
      const hit = keymap[command].find((combo) => matches(combo, input, by));
      if (!hit) continue;
      if (input.inText && !(FROM_TEXT.includes(command) && hit.mod)) return null;
      return command;
    }
  }
  return null;
}

/** Whether two combos can be given by one key press. */
export function combosOverlap(a: KeyCombo, b: KeyCombo): boolean {
  if (a.key !== b.key || Boolean(a.mod) !== Boolean(b.mod) || Boolean(a.alt) !== Boolean(b.alt)) return false;
  return a.shift === undefined || b.shift === undefined || a.shift === b.shift;
}

/** The command other than `command` that already takes `combo` under `keymap`, or null. */
export function conflictOf(keymap: Keymap, command: EditorCommand, combo: KeyCombo): EditorCommand | null {
  return EDITOR_COMMANDS.find((other) => other !== command && keymap[other].some((taken) => combosOverlap(taken, combo))) ?? null;
}

// Keys whose KeyboardEvent.key names them rather than types them.
const NAMED_LABELS: Record<string, string> = {
  arrowleft: '←', arrowright: '→', arrowup: '↑', arrowdown: '↓', escape: 'Esc', enter: 'Enter', tab: 'Tab', ' ': 'Space',
  backspace: '⌫', delete: 'Del', home: 'Home', end: 'End', pageup: 'PgUp', pagedown: 'PgDn',
};

/** A key as the help shows it: a label, or a physical key whose label depends on the layout. */
export type KeyToken = string | { code: string; label: string };

/** The keys of a combo, held together, as the help and the settings show them. */
export function comboTokens(combo: KeyCombo): KeyToken[] {
  const tokens: KeyToken[] = [];
  if (combo.mod) tokens.push('Ctrl/⌘');
  if (combo.alt) tokens.push('Alt');
  if (combo.shift) tokens.push('Shift');
  const label = NAMED_LABELS[combo.key] ?? (/^f\d{1,2}$/.test(combo.key) ? combo.key.toUpperCase() : combo.key.toUpperCase());
  tokens.push(combo.code ? { code: combo.code, label } : label);
  return tokens;
}

/** Keys a browser or the system keeps to itself, or that only modify: never offered as a binding. */
const UNBINDABLE = ['shift', 'control', 'alt', 'meta', 'altgraph', 'capslock', 'tab', 'dead', 'unidentified', 'process', 'contextmenu', 'os'];

/**
 * The combo a key press stands for, as a binding is captured in the
 * settings; null for a key that cannot be one (a modifier alone, Tab).
 * A letter or a named key keeps Shift as pressed; a symbol says it already.
 */
export function comboFromEvent(event: Pick<KeyboardEvent, 'key' | 'ctrlKey' | 'metaKey' | 'shiftKey' | 'altKey'>): KeyCombo | null {
  const key = event.key.toLowerCase();
  if (!key || UNBINDABLE.includes(key) || key === 'escape') return null;
  const altGr = event.ctrlKey && event.altKey;
  const mod = (event.ctrlKey || event.metaKey) && !altGr;
  const combo: KeyCombo = { key };
  if (mod) combo.mod = true;
  else if (event.altKey && !isSymbol(key)) combo.alt = true;
  if (!isSymbol(key)) combo.shift = Boolean(event.shiftKey);
  return combo;
}
