/**
 * One photo's editing session (issue 2619): loading its edit and the base
 * the preview is drawn from, the working and the saved parameters, and
 * saving. The editor component keeps what is only about the view.
 */
import { useCallback, useEffect, useReducer, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { AdminPhoto } from '../../services/photos.service';
import { photoEditorService } from '../../services/photoEditor.service';
import { type EditParams, type Lut, DEFAULT_PARAMS, PARTS, isIdentity, toParams } from './editMath';
import { CAPS, retouchOverBudget, validateLocal } from './editLocal';
import { type EditorAction, editorReducer, initialEditorState } from './editorState';
import { BASE_SIZES, LUT_WAIT_MS } from './limits';
import { notify } from './notify';
import { type BaseSource, EditRenderer } from './renderer';

export type LoadState = 'loading' | 'ready' | 'error';

const sameParams = (a: EditParams, b: EditParams) => JSON.stringify(a) === JSON.stringify(b);

// A save answers with what the server stored; saving again until that is
// what the editor shows takes at most this many rounds.
const SETTLE_ROUNDS = 3;

interface SessionOptions {
  eventId: number;
  /** The photo on the stage; none while there is nothing to show. */
  photo: Pick<AdminPhoto, 'id'> | undefined;
  /** An edit was saved: the photo rows (thumbnails, sizes) are stale. */
  onChanged: () => void;
}

export function usePhotoEditSession({ eventId, photo, onChanged }: SessionOptions) {
  const { t } = useTranslation();
  const [editor, dispatch] = useReducer(editorReducer, initialEditorState);
  const params = editor.params;
  const [saved, setSaved] = useState<EditParams>(DEFAULT_PARAMS);
  const [loadState, setLoadState] = useState<LoadState>('loading');
  // The photo whose edit `params` and `saved` hold: until the shown photo's
  // state is here they are the previous photo's, and nothing may change or
  // save them.
  const [loadedFor, setLoadedFor] = useState<number | null>(null);
  // The load error is a changed photo whose new state could not be read
  // (takeServerState): what the editor holds is older than what is saved.
  const [stale, setStale] = useState(false);
  const [saving, setSaving] = useState(false);
  const [backend, setBackend] = useState<string>('');
  const [raw, setRaw] = useState(false);
  // The picture the server retouches and a spot's budget there (its save refuses past it).
  const retouchFrame = useRef<{ width: number; height: number; budget_bytes: number } | null>(null);
  // While a RAW's develop preview is fetched: that takes a few seconds.
  const [developing, setDeveloping] = useState(false);
  // A RAW shown through its 8-bit base, the camera's own JPEG: this browser has no WebGL 2.
  const [rawFallback, setRawFallback] = useState(false);
  // Pixels of the original per pixel of the base the preview is drawn from.
  const [sourceScale, setSourceScale] = useState(Infinity);
  // Counts the renderers mounted: the stage draws again when one replaces another.
  const [epoch, setEpoch] = useState(0);
  const [attempt, setAttempt] = useState(0);
  // The photo the working edit (and its undo history) belongs to.
  const workingFor = useRef<number | null>(null);

  // Holds the renderer's canvas: the renderer picks it (a fallback needs a
  // fresh one), so React does not own it.
  const canvasHostRef = useRef<HTMLDivElement>(null);
  const rendererRef = useRef<EditRenderer | null>(null);
  // What the renderer was built from, kept to build it again.
  const sourceRef = useRef<BaseSource | null>(null);
  // The photo on the stage as loaded: what a larger base is fetched with.
  const loaded = useRef<{ photoId: number; version: string; long: number; raw: boolean; size: number; abort: AbortSignal } | null>(null);
  // Filters' LUTs fetched so far, by hash (they never change), and those on their way.
  const luts = useRef(new Map<string, Lut>());
  // The fetches on their way, by hash: true once the LUT is drawn, false when it failed.
  const lutFlights = useRef(new Map<string, Promise<boolean>>());
  // LUTs whose fetch failed: the stage says so, and no edit is saved with one
  // the preview does not show. Fetched again on a retry (or the next draw).
  const [failedLuts, setFailedLuts] = useState<ReadonlySet<string>>(() => new Set());
  const failedLutsRef = useRef(failedLuts);
  failedLutsRef.current = failedLuts;

  /** Builds the renderer for `source` and puts its canvas on the stage. Throws when nothing can draw it. */
  const mount = useCallback((source: BaseSource): EditRenderer => {
    const renderer = new EditRenderer(source);
    for (const [hash, lut] of luts.current) renderer.addLut(hash, lut);
    rendererRef.current?.dispose();
    renderer.canvas.className = 'block h-full w-full';
    canvasHostRef.current?.replaceChildren(renderer.canvas);
    rendererRef.current = renderer;
    sourceRef.current = source;
    // The browser took the GPU context away (a driver reset, too many
    // contexts): the preview is built again from the same base.
    renderer.onContextLost = () => {
      try {
        mount(source);
      } catch {
        setLoadState('error');
      }
    };
    setBackend(renderer.backend);
    setEpoch((n) => n + 1);
    return renderer;
  }, []);

  // ---- loading a photo: its edit and the unedited base image.
  useEffect(() => {
    if (!photo) return undefined;
    const abort = new AbortController();
    const gone = () => abort.signal.aborted || !canvasHostRef.current;
    setLoadState('loading');
    setLoadedFor(null);
    setStale(false);
    setDeveloping(false);
    (async () => {
      try {
        const state = await photoEditorService.get(eventId, photo.id);
        // An answer for a photo no longer shown changes nothing.
        if (gone()) return;
        let renderer: EditRenderer | null = null;
        // A RAW the server develops: its 16-bit linear develop, on WebGL2.
        // Without WebGL2 it falls back to the 8-bit base (the camera's preview).
        if (state.raw) {
          setDeveloping(true);
          const develop = await photoEditorService.developPreview(eventId, photo.id, state.source_version, abort.signal);
          if (gone()) return;
          try {
            renderer = mount(develop);
          } catch {
            renderer = null;
          }
        }
        if (!renderer) {
          const blob = await photoEditorService.baseImage(eventId, photo.id, { version: state.source_version, size: BASE_SIZES[0], signal: abort.signal });
          const bitmap = await createImageBitmap(blob);
          if (gone()) return;
          // Throws when this browser has no way to draw it: a load error.
          renderer = mount(bitmap);
        }
        const long = Math.max(state.width || 0, state.height || 0);
        loaded.current = { photoId: photo.id, version: state.source_version, long, raw: renderer.linear, size: BASE_SIZES[0], abort: abort.signal };
        setRaw(state.raw);
        retouchFrame.current = state.retouch ?? null;
        setRawFallback(state.raw && !renderer.linear);
        setSourceScale(long ? long / Math.max(renderer.width, renderer.height) : Infinity);
        const start = toParams(state.params);
        // Loading the same photo again (Try again after the preview was
        // lost) keeps the working edit and its undo when it has unsaved
        // changes: they are the admin's, now against what is saved now.
        // Without any, it takes what is saved now, as a fresh open does:
        // kept, the unchanged edit would stand as an unsaved change and be
        // saved over another admin's edit on moving on.
        const keepWorking = workingFor.current === photo.id && !sameParams(shown.current.params, shown.current.saved);
        if (!keepWorking) dispatch({ type: 'load', params: start });
        workingFor.current = photo.id;
        setSaved(start);
        setLoadedFor(photo.id);
        setLoadState('ready');
      } catch {
        if (!abort.signal.aborted) setLoadState('error');
      }
    })();
    return () => abort.abort();
  // The photo's id decides; a refetched row of the same photo is no reload.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [eventId, photo?.id, attempt]);

  useEffect(() => () => rendererRef.current?.dispose(), []);

  /**
   * An edit on the stage names a filter: its LUT is fetched once and given to
   * the renderer, which draws the filter from then on (the stage draws again).
   */
  const loadLut = useCallback((hash: string): Promise<boolean> => {
    const known = luts.current.get(hash);
    if (known) {
      if (rendererRef.current && !rendererRef.current.hasLut(hash)) {
        rendererRef.current.addLut(hash, known);
        setEpoch((n) => n + 1);
      }
      return Promise.resolve(true);
    }
    const flying = lutFlights.current.get(hash);
    if (flying) return flying;
    const flight = photoEditorService.lut(hash)
      .then((lut) => {
        luts.current.set(hash, lut);
        rendererRef.current?.addLut(hash, lut);
        setFailedLuts((prev) => {
          if (!prev.has(hash)) return prev;
          const next = new Set(prev);
          next.delete(hash);
          return next;
        });
        setEpoch((n) => n + 1);
        return true;
      })
      // Drawn without the filter until it loads: said on the stage.
      .catch(() => {
        setFailedLuts((prev) => (prev.has(hash) ? prev : new Set(prev).add(hash)));
        return false;
      })
      .finally(() => lutFlights.current.delete(hash));
    lutFlights.current.set(hash, flight);
    return flight;
  }, []);
  const needLut = useCallback((hash: string) => { void loadLut(hash); }, [loadLut]);
  /**
   * Whether the preview shows `edit`'s filter, waited for while its LUT is
   * on its way (at most LUT_WAIT_MS): a save never stores a look the admin
   * could not see. One that failed stays refused until it is loaded again
   * (the stage's button), so a save never fetches it behind the admin's back.
   */
  /** Whether the preview shows `edit`'s filter now (no filter, or its LUT is here): nothing to wait for. */
  const lutSeen = useCallback((edit: EditParams) => !edit.filter || luts.current.has(edit.filter.lut), []);
  const lutReady = useCallback(async (edit: EditParams): Promise<boolean> => {
    if (!edit.filter) return true;
    const hash = edit.filter.lut;
    if (luts.current.has(hash)) return true;
    if (failedLutsRef.current.has(hash)) return false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), LUT_WAIT_MS); });
    try {
      return await Promise.race([loadLut(hash), timeout]);
    } finally {
      clearTimeout(timer);
    }
  }, [loadLut]);

  /** Loads the photo again, after a load error. */
  const retry = useCallback(() => setAttempt((n) => n + 1), []);

  /**
   * The stage shows the preview larger than its base resolves (a large
   * screen, or zoomed in): the next size is fetched and takes its place.
   * Once a photo, and only where it helps: the photo has more pixels, the
   * GPU takes the texture, and it is not a RAW (whose develop preview comes
   * in the one size, 2048 px).
   */
  const wantLargerBase = useCallback(() => {
    const now = loaded.current;
    const renderer = rendererRef.current;
    const next = BASE_SIZES[1];
    if (!now || !renderer || now.raw || now.size >= next) return;
    now.size = next;
    if (now.long <= Math.max(renderer.width, renderer.height) || renderer.maxTextureSize() < next) return;
    (async () => {
      const smaller = sourceRef.current;
      try {
        const blob = await photoEditorService.baseImage(eventId, now.photoId, { version: now.version, size: next, signal: now.abort });
        const bitmap = await createImageBitmap(blob);
        if (now.abort.aborted || loaded.current !== now) return;
        const larger = mount(bitmap);
        setSourceScale(now.long / Math.max(larger.width, larger.height));
      } catch {
        // No memory for it, or the fetch failed: the smaller one stays (or comes back).
        if (!now.abort.aborted && loaded.current === now && smaller && sourceRef.current !== smaller) {
          try { mount(smaller); } catch { setLoadState('error'); }
        }
      }
    })();
  }, [eventId, mount]);

  const ready = loadState === 'ready' && loadedFor === photo?.id;
  const readyRef = useRef(ready);
  readyRef.current = ready;
  /** A change from the controls and keys: only to a photo whose own state is loaded. */
  const edit = useCallback((action: EditorAction) => {
    if (!readyRef.current) return;
    // Masks, spots and red eyes are checked as the server checks them before
    // they enter the history: a duplicate past the caps, a gradient dragged
    // to nothing never becomes an edit no save would take.
    if (action.type === 'masks' || action.type === 'spots' || action.type === 'redEye') {
      const now = shown.current.params;
      const checked = validateLocal({
        masks: action.type === 'masks' ? action.masks : now.masks,
        spots: action.type === 'spots' ? action.spots : now.spots,
        redEye: action.type === 'redEye' ? action.redEye : now.redEye,
      });
      if ('error' in checked) {
        notify.once('local-refused', /at most/.test(checked.error)
          ? t('photoEditor.local.full', { masks: CAPS.masks, strokes: CAPS.strokes, points: CAPS.points, defaultValue: 'One photo holds at most {{masks}} masks, {{strokes}} strokes a mask and {{points}} points of strokes and spots: the change is not made.' })
          : t('photoEditor.local.invalid', 'A mask or spot this small cannot be kept: the change is not made.'));
        return;
      }
      // A new or changed spot the server could not work out within its
      // budget is refused as its save would be, with the same numbers.
      const frame = retouchFrame.current;
      if (action.type === 'spots' && frame) {
        const over = retouchOverBudget({ spots: action.spots.filter((spot) => !now.spots.includes(spot)) }, frame.width, frame.height, frame.budget_bytes);
        if (over) {
          notify.once('local-refused', t('photoEditor.local.tooLarge', {
            need: Math.ceil(over.bytes / 2 ** 20), budget: Math.floor(frame.budget_bytes / 2 ** 20),
            defaultValue: 'This spot is too large for the server to work out ({{need}} MiB of at most {{budget}} MiB): make it smaller or split it into shorter strokes. The change is not made.',
          }));
          return;
        }
      }
    }
    dispatch(action);
  }, [t]);

  // A save on its way, and what the editor shows now: a save that lands
  // after the editor moved on only updates the photo it was for.
  const saveFlight = useRef<Promise<boolean> | null>(null);
  const shown = useRef({ photoId: photo?.id, params, saved, loadedFor });
  shown.current = { photoId: photo?.id, params, saved, loadedFor };

  /**
   * This photo is being loaded again (Try again, after the preview was
   * lost) and its working edit has unsaved changes the reload keeps: they
   * are the admin's, and cannot be saved until it is back. Until then
   * saving, moving on and closing as saved refuse, whether the reload is
   * on its way or failed.
   */
  const heldOverReload = useCallback(() => Boolean(photo) && shown.current.loadedFor !== photo!.id
    && workingFor.current === photo!.id && !sameParams(shown.current.params, shown.current.saved), [photo]);
  const refuseHeld = useCallback(() => {
    notify.error(t('photoEditor.toast.heldOverReload', 'This photo is being loaded again: its unsaved edit is kept, and can be saved once the photo is back.'));
    return false;
  }, [t]);

  const save = useCallback((): Promise<boolean> => {
    if (saveFlight.current) return saveFlight.current;
    if (heldOverReload()) return Promise.resolve(refuseHeld());
    // Nothing of this photo to save until its own state is loaded: the
    // working edit is still the previous photo's.
    if (!photo || shown.current.loadedFor !== photo.id) return Promise.resolve(true);
    if (sameParams(shown.current.params, shown.current.saved)) return Promise.resolve(true);
    const photoId = photo.id;
    const sent = shown.current.params;
    const flight = (async () => {
      setSaving(true);
      try {
        // Not a look the admin cannot see: a filter on its way is waited
        // for, one that failed or does not come refuses the save.
        if (!(await lutReady(sent))) {
          notify.error(t('photoEditor.filters.unloadedSave', 'The filter could not be loaded, so the edit is not saved: the preview does not show it. Load it again, or choose another.'));
          return false;
        }
        // A RAW with any change is developed from its sensor data.
        const toSave = isIdentity(sent) ? null : { ...sent, develop: raw ? true : sent.develop };
        const next = toParams((await photoEditorService.save(eventId, photoId, toSave)).params);
        onChanged();
        if (shown.current.photoId === photoId) {
          // What the server stored is the saved state (a RAW's develop flag
          // included); the working edit takes it too unless it moved on
          // while the save was out.
          shown.current.saved = next;
          setSaved(next);
          if (shown.current.params === sent) {
            shown.current.params = next;
            dispatch({ type: 'replace', params: next });
          }
          notify.success(isIdentity(next) ? t('photoEditor.toast.reset', 'Original restored') : t('photoEditor.toast.saved', 'Edit saved'));
        }
        return true;
      } catch (error) {
        notify.failure(error, t('photoEditor.toast.saveFailed', 'The edit could not be saved'));
        return false;
      } finally {
        saveFlight.current = null;
        setSaving(false);
      }
    })();
    saveFlight.current = flight;
    return flight;
  }, [photo, eventId, raw, t, onChanged, lutReady, heldOverReload, refuseHeld]);

  /** Save until nothing is left unsaved (a save on its way first). False when one failed. */
  const settle = useCallback(async () => {
    for (let round = 0; round < SETTLE_ROUNDS; round++) {
      if (heldOverReload()) return saveFlight.current ? saveFlight.current.then(() => refuseHeld()) : refuseHeld();
      // A photo loading for the first time has nothing of its own to save.
      if (!photo || shown.current.loadedFor !== photo.id) return saveFlight.current ? saveFlight.current : true;
      if (!(await save())) return false;
      if (sameParams(shown.current.params, shown.current.saved)) return true;
    }
    return false;
  }, [save, photo, heldOverReload, refuseHeld]);

  /**
   * Drops the unsaved changes: the edit is the saved one again, with nothing
   * to undo. A save on its way belongs to what is saved: once it has landed
   * the edit follows what it stored, or the edit from before that save would
   * stand as unsaved and be saved over it with the next photo.
   */
  const discard = useCallback((only?: number, unless?: EditParams) => {
    const photoId = shown.current.photoId;
    // For one photo only: the editor may have moved on meanwhile.
    if (only !== undefined && photoId !== only) return;
    // Only the edit it was asked for: what the admin changed since is theirs.
    if (unless !== undefined && !sameParams(shown.current.params, unless)) return;
    const back = shown.current.saved;
    // Known at once, before the render: a caller deciding on it next
    // (giveBack) must not read the edit from before.
    shown.current.params = back;
    dispatch({ type: 'load', params: back });
    void saveFlight.current?.then(() => {
      // Unless the photo or the edit moved on meanwhile.
      if (shown.current.photoId === photoId && sameParams(shown.current.params, back)) dispatch({ type: 'load', params: shown.current.saved });
    });
  }, []);

  /**
   * An edit taken off this photo (to a duplicate) that could not go there:
   * it is the working edit again, as an unsaved change, while the photo is
   * still the one it came from and nothing was changed since.
   */
  const giveBack = useCallback((photoId: number, back: EditParams) => {
    if (shown.current.photoId !== photoId || shown.current.loadedFor !== photoId) return;
    if (!sameParams(shown.current.params, shown.current.saved)) return;
    // Every part of it: light and colour, crop, filter, masks and the retouch.
    dispatch({ type: 'apply', params: back, parts: PARTS });
  }, []);

  /** Waits for a save on its way; false when it failed. */
  const landed = useCallback(async () => !saveFlight.current || saveFlight.current, []);
  /** Whether the edit shown right now differs from what is saved (read at call time, not at render). */
  const hasUnsaved = useCallback(() => !sameParams(shown.current.params, shown.current.saved), []);

  /**
   * The server changed these photos' saved edits (the grid, a develop of all
   * RAWs): the open one takes its new saved state, and the working edit too
   * unless it has unsaved changes (those stay, now against the new state).
   * When the new state cannot be read, the photo is not edited or saved on
   * the old one: it stands as not loaded, with a notice and Try again,
   * which loads it again (unsaved changes kept, as on any reload).
   */
  const takeServerState = useCallback(async (photoIds: number[]) => {
    const openId = shown.current.photoId;
    if (openId === undefined || shown.current.loadedFor !== openId || !photoIds.includes(openId)) return;
    let next: EditParams;
    try {
      next = toParams((await photoEditorService.get(eventId, openId)).params);
    } catch {
      if (shown.current.photoId !== openId) return;
      setLoadedFor(null);
      setStale(true);
      setLoadState('error');
      return;
    }
    if (shown.current.photoId !== openId) return;
    if (sameParams(shown.current.params, shown.current.saved)) dispatch({ type: 'replace', params: next });
    setSaved(next);
  }, [eventId]);

  /**
   * Develops a RAW with the edit as it is: until then guests see the
   * camera's own preview, whatever the editor shows.
   */
  const develop = useCallback(() => {
    const next = { ...shown.current.params, develop: true };
    shown.current.params = next;
    dispatch({ type: 'replace', params: next });
    return save();
  }, [save]);

  return {
    params, saved, dirty: !sameParams(params, saved), ready, loadState, stale, developing, raw, rawFallback, backend, sourceScale, saving, epoch,
    // A RAW nobody developed yet: the editor shows the develop, guests the camera's preview.
    undeveloped: ready && raw && isIdentity(saved),
    canUndo: editor.past.length > 0, canRedo: editor.future.length > 0,
    canvasHostRef, rendererRef, edit, save, settle, discard, giveBack, landed, hasUnsaved, takeServerState, retry, develop, wantLargerBase, needLut,
    failedLuts, lutSeen, lutReady,
  };
}

export type PhotoEditSession = ReturnType<typeof usePhotoEditSession>;
