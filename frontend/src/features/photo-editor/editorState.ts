/**
 * The editor's state changes and keyboard map (issue 2619), kept pure so they
 * are tested without a canvas.
 */
import {
  type CropRect, type EditParams, type EditPart, type FilterRef, type SliderKey, type ToneStats, DEFAULT_PARAMS, MIN_CROP, STRAIGHTEN_MAX,
  autoTone, clampTo, frameSize, mergeParts, normalizeFilter, normalizeSlider,
} from './editMath';
import type { Mask, RedEye, Spot } from './editLocal';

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
  | { type: 'apply'; params: EditParams; parts?: EditPart[] }
  /** A filter chosen (null: none), and its strength moved. */
  | { type: 'filter'; filter: FilterRef | null }
  | { type: 'filterAmount'; amount: number }
  | { type: 'resetKeys'; keys: Array<keyof EditParams> }
  | { type: 'resetAll' }
  /**
   * The local work as a whole, as the tools on the stage and the panel make
   * it. `gesture` names a drag (a stroke, a handle, a slider): its changes
   * are one step until 'commit'.
   */
  | { type: 'masks'; masks: Mask[]; gesture?: string }
  | { type: 'spots'; spots: Spot[]; gesture?: string }
  | { type: 'redEye'; redEye: RedEye[]; gesture?: string };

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
    case 'filter':
      return { ...params, filter: normalizeFilter(action.filter) };
    case 'filterAmount':
      // At 0 % the filter stays chosen while the strength is moved; saved, it is none (the server's rule).
      return params.filter ? { ...params, filter: { ...params.filter, amount: Math.round(clampTo(action.amount, 0, 100)) } } : params;
    case 'resetKeys': {
      const next = { ...params } as Record<string, unknown>;
      for (const key of action.keys) next[key] = DEFAULT_PARAMS[key];
      return next as unknown as EditParams;
    }
    case 'resetAll':
      return { ...DEFAULT_PARAMS };
    case 'masks':
      return { ...params, masks: action.masks };
    case 'spots':
      return { ...params, spots: action.spots };
    case 'redEye':
      return { ...params, redEye: action.redEye };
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
  if (action.type === 'straighten' || action.type === 'crop' || action.type === 'filterAmount') return action.type;
  if (action.type === 'masks' || action.type === 'spots' || action.type === 'redEye') return action.gesture ? `${action.type}:${action.gesture}` : null;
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
