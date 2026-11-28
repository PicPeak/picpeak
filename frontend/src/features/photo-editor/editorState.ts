/**
 * The editor's state changes and keyboard map (issue 2619), kept pure so they
 * are tested without a canvas.
 */
import {
  type CropRect, type EditParams, type SliderKey, type ToneStats, DEFAULT_PARAMS, MIN_CROP, STRAIGHTEN_MAX, autoTone, clampTo, frameSize,
  mergeParts, normalizeSlider,
} from './editMath';

/** A change to the parameters. */
export type EditAction =
  | { type: 'slider'; key: SliderKey; value: number }
  | { type: 'straighten'; value: number }
  | { type: 'rotate'; direction: 1 | -1 }
  | { type: 'flip'; axis: 'h' | 'v' }
  | { type: 'bw'; value: boolean }
  | { type: 'crop'; crop: CropRect | null }
  | { type: 'aspect'; ratio: number | null; width: number; height: number }
  | { type: 'swapAspect'; width: number; height: number }
  | { type: 'auto'; stats: ToneStats; linear?: boolean }
  | { type: 'apply'; params: EditParams; parts?: Array<'tone' | 'geometry'> }
  | { type: 'resetKeys'; keys: Array<keyof EditParams> }
  | { type: 'resetAll' };

/** What the editor's reducer takes: a change, or a move in its history. */
export type EditorAction =
  | EditAction
  /** A drag or a held key ended: the next change of the same control is a step of its own. */
  | { type: 'commit' }
  | { type: 'undo' }
  | { type: 'redo' }
  /** Another photo's edit: the history starts over. */
  | { type: 'load'; params: EditParams }
  /** The edit as the server stored it: no step, the history stays. */
  | { type: 'replace'; params: EditParams };

const ROTATIONS: EditParams['rotate'][] = [0, 90, 180, 270];

/** The largest crop of `ratio` (width / height, in pixels) centred in `within`. */
export function cropForAspect(ratio: number, frame: { width: number; height: number }, within: CropRect | null): CropRect {
  const box = within || { x: 0, y: 0, w: 1, h: 1 };
  const boxW = box.w * frame.width;
  const boxH = box.h * frame.height;
  let w = boxW;
  let h = w / ratio;
  if (h > boxH) {
    h = boxH;
    w = h * ratio;
  }
  const cw = w / frame.width;
  const ch = h / frame.height;
  return {
    x: clampTo(box.x + (box.w - cw) / 2, 0, 1 - cw),
    y: clampTo(box.y + (box.h - ch) / 2, 0, 1 - ch),
    w: cw,
    h: ch,
  };
}

/** A crop as the server accepts it: inside the frame, at least MIN_CROP a side, rounded; null for the whole frame. */
export function normalizeCrop(crop: CropRect | null): CropRect | null {
  if (!crop) return null;
  const round = (v: number) => Math.round(v * 10000) / 10000;
  const w = round(clampTo(crop.w, MIN_CROP, 1));
  const h = round(clampTo(crop.h, MIN_CROP, 1));
  const x = round(clampTo(crop.x, 0, 1 - w));
  const y = round(clampTo(crop.y, 0, 1 - h));
  return x === 0 && y === 0 && w === 1 && h === 1 ? null : { x, y, w, h };
}

/** The parameters after one change. */
export function applyEdit(params: EditParams, action: EditAction): EditParams {
  switch (action.type) {
    case 'slider':
      return { ...params, [action.key]: normalizeSlider(action.key, action.value) };
    case 'straighten':
      return { ...params, straighten: Math.round(clampTo(action.value, -STRAIGHTEN_MAX, STRAIGHTEN_MAX) * 100) / 100 + 0 };
    case 'rotate': {
      // The flips come after the turn: under one flip, turning the picture
      // clockwise on screen is a turn the other way before it.
      const mirrored = params.flipH !== params.flipV;
      const step = (action.direction === 1) !== mirrored ? 1 : 3;
      const next = ROTATIONS[(ROTATIONS.indexOf(params.rotate) + step) % 4];
      // The crop is a share of the turned frame: turning it with the photo
      // keeps the same part of the picture.
      const c = params.crop;
      const crop = c && (action.direction === 1
        ? { x: 1 - c.y - c.h, y: c.x, w: c.h, h: c.w }
        : { x: c.y, y: 1 - c.x - c.w, w: c.h, h: c.w });
      return { ...params, rotate: next, crop: normalizeCrop(crop) };
    }
    case 'flip': {
      const c = params.crop;
      if (action.axis === 'h') return { ...params, flipH: !params.flipH, crop: c && normalizeCrop({ ...c, x: 1 - c.x - c.w }), straighten: -params.straighten + 0 };
      return { ...params, flipV: !params.flipV, crop: c && normalizeCrop({ ...c, y: 1 - c.y - c.h }), straighten: -params.straighten + 0 };
    }
    case 'bw':
      return { ...params, bw: action.value };
    case 'crop':
      return { ...params, crop: normalizeCrop(action.crop) };
    case 'aspect': {
      if (action.ratio === null) return params;
      const frame = frameSize(params, action.width, action.height);
      return { ...params, crop: normalizeCrop(cropForAspect(action.ratio, frame, params.crop)) };
    }
    case 'swapAspect': {
      // The crop's shape turned a quarter about its centre, scaled down
      // where the frame has no room for it.
      const frame = frameSize(params, action.width, action.height);
      const c = params.crop || { x: 0, y: 0, w: 1, h: 1 };
      const width = c.h * frame.height;
      const height = c.w * frame.width;
      const scale = Math.min(1, frame.width / width, frame.height / height);
      const w = (width * scale) / frame.width;
      const h = (height * scale) / frame.height;
      return { ...params, crop: normalizeCrop({ x: clampTo(c.x + c.w / 2 - w / 2, 0, 1 - w), y: clampTo(c.y + c.h / 2 - h / 2, 0, 1 - h), w, h }) };
    }
    case 'auto':
      return { ...params, ...autoTone(action.stats, { linear: action.linear }) };
    case 'apply':
      return mergeParts(params, action.params, action.parts || ['tone', 'geometry']);
    case 'resetKeys': {
      const next = { ...params } as Record<string, unknown>;
      for (const key of action.keys) next[key] = DEFAULT_PARAMS[key];
      return next as unknown as EditParams;
    }
    case 'resetAll':
      return { ...DEFAULT_PARAMS };
    default:
      return params;
  }
}

// ------------------------------------------------------------------ history

export interface EditorState {
  params: EditParams;
  /** Earlier edits, oldest first, and those undone, next first. */
  past: EditParams[];
  future: EditParams[];
  /** The control being dragged: its changes stay one step until 'commit'. */
  open: string | null;
}

export const initialEditorState: EditorState = { params: DEFAULT_PARAMS, past: [], future: [], open: null };

const HISTORY_STEPS = 100;
const sameEdit = (a: EditParams, b: EditParams) => JSON.stringify(a) === JSON.stringify(b);

/** The control a change belongs to, for those that arrive many a drag. */
function gestureOf(action: EditAction): string | null {
  if (action.type === 'slider') return `slider:${action.key}`;
  if (action.type === 'straighten' || action.type === 'crop') return action.type;
  return null;
}

/**
 * The editor's state: the working edit with its undo history. The history is
 * one photo's ('load' starts it over); a drag of a slider or of the crop is
 * one step.
 */
export function editorReducer(state: EditorState, action: EditorAction): EditorState {
  switch (action.type) {
    case 'load':
      return { params: action.params, past: [], future: [], open: null };
    case 'replace':
      return { ...state, params: action.params };
    case 'commit':
      return state.open ? { ...state, open: null } : state;
    case 'undo': {
      if (!state.past.length) return state;
      return { params: state.past[state.past.length - 1], past: state.past.slice(0, -1), future: [state.params, ...state.future], open: null };
    }
    case 'redo': {
      if (!state.future.length) return state;
      return { params: state.future[0], past: [...state.past, state.params], future: state.future.slice(1), open: null };
    }
    default: {
      const params = applyEdit(state.params, action);
      if (sameEdit(params, state.params)) return state;
      const gesture = gestureOf(action);
      if (gesture && gesture === state.open) return { ...state, params };
      return { params, past: [...state.past, state.params].slice(-HISTORY_STEPS), future: [], open: gesture };
    }
  }
}

// ----------------------------------------------------------------- keyboard

export type EditorCommand =
  | 'previous' | 'next' | 'beforeAfter' | 'compareSide' | 'compareStack' | 'compareSplit' | 'crop' | 'rotateLeft' | 'rotateRight'
  | 'swapAspect' | 'auto' | 'reset' | 'undo' | 'redo' | 'copy' | 'paste' | 'save' | 'zoomToggle' | 'zoomIn' | 'zoomOut' | 'zoomFit'
  | 'clipping' | 'markings' | 'fullscreen' | 'panels' | 'escape' | 'shortcuts';

interface KeyInput {
  key: string;
  /** The physical key (KeyboardEvent.code), whatever the layout types there. */
  code?: string;
  ctrlKey?: boolean;
  metaKey?: boolean;
  shiftKey?: boolean;
  altKey?: boolean;
  /** Focus is in a text field: it keeps every key but the save shortcut. */
  inText?: boolean;
  /** Focus is on a slider: it keeps the keys that move it. */
  inRange?: boolean;
}

// The characters Lightroom uses that need AltGr or Option on many layouts
// (German: AltGr+ß, AltGr+8, AltGr+9), and the keys in the same place on the
// keyboard, which need neither.
const LAYOUT_KEYS: Record<string, EditorCommand> = { '\\': 'beforeAfter', '[': 'rotateLeft', ']': 'rotateRight' };
const LAYOUT_CODES: Record<string, EditorCommand> = { Backslash: 'beforeAfter', BracketLeft: 'rotateLeft', BracketRight: 'rotateRight' };
const RANGE_KEYS = ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown'];
const PLAIN_KEYS: Record<string, EditorCommand> = {
  arrowleft: 'previous', arrowright: 'next', b: 'beforeAfter', r: 'crop', ',': 'rotateLeft', '.': 'rotateRight', x: 'swapAspect',
  a: 'auto', '?': 'shortcuts', z: 'zoomToggle', j: 'clipping', m: 'markings', f: 'fullscreen', h: 'panels',
};
const ZOOM_KEYS: Record<string, EditorCommand> = { '+': 'zoomIn', '=': 'zoomIn', '-': 'zoomOut', 0: 'zoomFit' };

/**
 * The editor's keyboard map, after Lightroom where it can be. Letters are
 * taken whatever their case (Caps Lock), Shift decides. A text field keeps
 * its keys, a focused slider only those that move it.
 */
export function resolveEditorKey(input: KeyInput): EditorCommand | null {
  const key = input.key;
  const lower = key.toLowerCase();
  // AltGr arrives as Ctrl+Alt on Windows: not a Ctrl shortcut.
  const altGr = Boolean(input.ctrlKey && input.altKey);
  const mod = Boolean(input.ctrlKey || input.metaKey) && !altGr;
  if (mod && !input.altKey) {
    if (lower === 's' && !input.shiftKey) return 'save';
    // The rest would take a text field's own editing keys.
    if (input.inText) return null;
    if (ZOOM_KEYS[key]) return ZOOM_KEYS[key];
    if (input.shiftKey) return ({ c: 'copy', v: 'paste', z: 'redo' } as Record<string, EditorCommand>)[lower] ?? null;
    return ({ z: 'undo', y: 'redo', arrowleft: 'previous', arrowright: 'next' } as Record<string, EditorCommand>)[lower] ?? null;
  }
  if (input.inText || input.metaKey) return null;
  if (LAYOUT_KEYS[key]) return LAYOUT_KEYS[key];
  // Alt+Y (Option+Y types a yen sign on a Mac).
  if (input.altKey && !input.ctrlKey && (lower === 'y' || key === '¥')) return 'compareStack';
  if (input.altKey || input.ctrlKey) return null;
  if (key === 'Escape') return 'escape';
  if (input.inRange && RANGE_KEYS.includes(key)) return null;
  if (lower === 'r' && input.shiftKey) return 'reset';
  if (lower === 'y') return input.shiftKey ? 'compareSplit' : 'compareSide';
  return PLAIN_KEYS[lower] ?? (input.code ? LAYOUT_CODES[input.code] : undefined) ?? null;
}

/** A key as the shortcuts panel shows it: a label, or a physical key whose label depends on the layout. */
export type KeyToken = string | { code: string; label: string };

/**
 * What the shortcuts panel lists: the command (its i18n key) and the ways to
 * give it, each a sequence of keys held together.
 */
export const SHORTCUTS: Array<{ command: EditorCommand; keys: KeyToken[][] }> = [
  { command: 'previous', keys: [['←'], ['→']] },
  { command: 'beforeAfter', keys: [['B'], [{ code: 'Backslash', label: '\\' }]] },
  { command: 'compareSide', keys: [['Y']] },
  { command: 'compareStack', keys: [['Alt', 'Y']] },
  { command: 'compareSplit', keys: [['Shift', 'Y']] },
  { command: 'zoomToggle', keys: [['Z']] },
  { command: 'zoomIn', keys: [['Ctrl/⌘', '+'], ['Ctrl/⌘', '−'], ['Ctrl/⌘', '0']] },
  { command: 'clipping', keys: [['J']] },
  { command: 'markings', keys: [['M']] },
  { command: 'fullscreen', keys: [['F']] },
  { command: 'panels', keys: [['H']] },
  { command: 'crop', keys: [['R']] },
  { command: 'swapAspect', keys: [['X']] },
  { command: 'rotateLeft', keys: [[','], ['.'], [{ code: 'BracketLeft', label: '[' }], [{ code: 'BracketRight', label: ']' }]] },
  { command: 'auto', keys: [['A']] },
  { command: 'undo', keys: [['Ctrl/⌘', 'Z']] },
  { command: 'redo', keys: [['Ctrl/⌘', 'Shift', 'Z']] },
  { command: 'reset', keys: [['Shift', 'R']] },
  { command: 'copy', keys: [['Ctrl/⌘', 'Shift', 'C']] },
  { command: 'paste', keys: [['Ctrl/⌘', 'Shift', 'V']] },
  { command: 'save', keys: [['Ctrl/⌘', 'S']] },
  { command: 'escape', keys: [['Esc']] },
  { command: 'shortcuts', keys: [['?']] },
];
