/**
 * The photo editor (issue 2619): quick, non-destructive corrections in the
 * admin. Loaded on demand (AdminPhotoViewer imports it lazily), so neither
 * the admin nor the gallery bundle carries it.
 *
 * The preview runs on the GPU over the unedited photo at 1920 px
 * (renderer.ts); a slider move draws one frame and sends nothing. Saving
 * stores the parameters; the server renders the full-size photo and its
 * previews in the background, which the footer follows.
 */
import { forwardRef, useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { ToastContainer } from 'react-toastify';
import { ConfirmDialogProvider } from '../../components/common';
import { DialogHost, pushDialogLayer } from '../../components/common/Modal';
import { escapeIsBrowsers, setFullscreenDialogHost } from '../../utils/fullscreenHost';
import { useUnsavedChanges } from '../../contexts/UnsavedChangesContext';
import type { AdminPhoto } from '../../services/photos.service';
import { activeAspect, aspectRatio, swappedAspect } from './aspects';
import { type EditParams, type EditPart, frameSize, isIdentity, mergeParts, toParams } from './editMath';
import { type EditorCommand, resolveEditorKey } from './keymap';
import type { LocalTool } from './localTools';
import { useLocalTools } from './useLocalTools';
import { BatchCopyDialog } from './BatchCopyDialog';
import { CloseDialog } from './CloseDialog';
import { EditorFooter } from './EditorFooter';
import { EditorGrid } from './EditorGrid';
import { EditorPanel } from './EditorPanel';
import { EditorStage, type StageHandle } from './EditorStage';
import { EditorToolbar } from './EditorToolbar';
import { EditorIsTop } from './editorLayer';
import { Filmstrip } from './Filmstrip';
import type { Clipping } from './HistogramPanel';
import { MarkingsList } from './MarkingsView';
import type { Marking } from './markings';
import { EDITOR_TOASTS, notify } from './notify';
import { ShortcutsHelp } from './ShortcutsHelp';
import { presetParts } from './PresetsSection';
import { useFullscreen } from './useFullscreen';
import { useMarkings } from './useMarkings';
import { usePhotoEditSession } from './usePhotoEditSession';
import { useEditorSettings } from './useEditorSettings';
import { useSecondDisplay } from './useSecondDisplay';
import { type CompareMode, type Zoom, FIT } from './viewLayout';
import { photoEditorService } from '../../services/photoEditor.service';

/** What the editor's host may ask of it. */
export interface PhotoEditorHandle {
  /**
   * Close as the editor's own Close does: at once when nothing is unsaved,
   * else through its question (save and close, discard, keep editing).
   */
  requestClose: () => void;
}

interface PhotoEditorProps {
  eventId: number;
  photos: AdminPhoto[];
  initialPhotoId: number;
  /** With the photo the editor was on: the viewer goes there. */
  onClose: (photoId: number) => void;
  /** An edit was saved: the photo rows (thumbnails, sizes) are stale. */
  onChanged: () => void;
  /** The admin may change the studio's editor settings (the RAW notice's "Don't show again"). */
  canEditSettings?: boolean;
  /** Open in the grid (started from the event page) rather than on the photo. */
  initialView?: 'loupe' | 'grid';
  /** Chosen in the grid when it opens: the photos chosen on the event page. */
  initialSelection?: number[];
}

const CLIPBOARD_KEY = 'picpeak.photoEditor.clipboard';
// Each admin's own choice of the filmstrip, in this browser; until there is one, the studio's default.
const FILMSTRIP_KEY = 'picpeak.photoEditor.filmstrip';
// RAW photos whose notice was closed, for this browser session.
const RAW_NOTICE_KEY = 'picpeak.photoEditor.rawNoticeClosed';
// What works in the grid: moving between views, the window's own keys, the help.
const GRID_COMMANDS: EditorCommand[] = ['grid', 'loupe', 'fullscreen', 'escape', 'shortcuts'];
const NO_MARKINGS: Marking[] = [];
// What Tab stops at inside the editor.
const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/** What kind of control has the focus, for the keys it keeps to itself. */
function focusKind(target: EventTarget | null): { inText: boolean; inRange: boolean } {
  const element = target as HTMLElement | null;
  const tag = typeof element?.tagName === 'string' ? element.tagName.toLowerCase() : '';
  const type = tag === 'input' ? (element as HTMLInputElement).type : '';
  const inRange = type === 'range';
  const inText = tag === 'textarea' || tag === 'select' || element?.isContentEditable === true
    || (tag === 'input' && !['range', 'checkbox', 'radio', 'button', 'submit'].includes(type));
  return { inText, inRange };
}

const isVideo = (photo: AdminPhoto) => photo.media_type === 'video' || String(photo.mime_type || '').startsWith('video/');

function readFilmstrip(): boolean | null {
  try {
    const stored = localStorage.getItem(FILMSTRIP_KEY);
    return stored === null ? null : stored === '1';
  } catch {
    return null;
  }
}

function readClosedNotices(): number[] {
  try {
    const stored = JSON.parse(sessionStorage.getItem(RAW_NOTICE_KEY) || '[]');
    return Array.isArray(stored) ? stored.filter((id) => Number.isInteger(id)) : [];
  } catch {
    return [];
  }
}

function readClipboard(): EditParams | null {
  try {
    const stored = sessionStorage.getItem(CLIPBOARD_KEY);
    return stored ? toParams(JSON.parse(stored)) : null;
  } catch {
    return null;
  }
}

const PhotoEditor = forwardRef<PhotoEditorHandle, PhotoEditorProps>(({ eventId, photos, initialPhotoId, onClose, onChanged, canEditSettings = false, initialView = 'loupe', initialSelection }, ref) => {
  const { t } = useTranslation();
  const { settings, keymap, update: updateSettings } = useEditorSettings();
  const editable = useMemo(() => photos.filter((p) => !isVideo(p)), [photos]);
  // The photo is followed by id (as usePhotoSelection does): the list is
  // refetched while uploads process or edits apply, and a new, removed or
  // reordered row must not switch photos under unsaved work. A photo that
  // left the list (deleted, filtered out) stays open with its state, the
  // header says so; `index` is where it was, for moving on.
  const [selected, setSelected] = useState(() => {
    const at = Math.max(0, editable.findIndex((p) => p.id === initialPhotoId));
    return { photo: editable[at], index: at };
  });
  const found = selected.photo ? editable.findIndex((p) => p.id === selected.photo.id) : -1;
  const photo = found >= 0 ? editable[found] : selected.photo;
  const index = found >= 0 ? found : selected.index;
  const gone = found < 0 && !!photo;
  useEffect(() => {
    if (found >= 0 && (editable[found] !== selected.photo || found !== selected.index)) {
      setSelected({ photo: editable[found], index: found });
    }
  }, [editable, found, selected]);

  const session = usePhotoEditSession({ eventId, photo, onChanged });
  const { params, dirty, ready, raw, backend, saving, canUndo, canRedo, rendererRef, edit, save, settle: settleEdit, landed: landedEdit, hasUnsaved } = session;
  // A duplicate on its way: until it is made, its edit lives only in that
  // request. Leaving the photo waits for it, and stays when it failed (the
  // edit is back, unsaved, for the admin to decide on).
  const duplicateFlight = useRef<Promise<boolean> | null>(null);
  const duplicateLanded = useCallback(async () => !duplicateFlight.current || duplicateFlight.current, []);
  const settle = useCallback(async () => (await duplicateLanded()) && settleEdit(), [duplicateLanded, settleEdit]);
  const landed = useCallback(async () => (await duplicateLanded()) && landedEdit(), [duplicateLanded, landedEdit]);
  const [cropMode, setCropMode] = useState(false);
  // The local tools on the stage (spot removal, red eye, a mask's brush or gradient), the mask chosen, the overlay (O).
  const tools = useLocalTools(selected.photo?.id);
  const { tool, setTool, maskId } = tools;
  // A tool works on the result alone: crop mode and a comparison end.
  const chooseTool = useCallback((next: LocalTool) => {
    tools.choose(next);
    if (next) { setCropMode(false); setCompare('after'); }
  }, [tools]);
  const stageTools = { ...tools, choose: chooseTool };
  // The single photo or the grid of all of them.
  const [view, setView] = useState<'loupe' | 'grid'>(initialView);
  const [filmstripChoice, setFilmstripChoice] = useState<boolean | null>(readFilmstrip);
  const filmstripOn = filmstripChoice ?? settings.filmstrip;
  const toggleFilmstrip = useCallback(() => {
    const next = !filmstripOn;
    setFilmstripChoice(next);
    try { localStorage.setItem(FILMSTRIP_KEY, next ? '1' : '0'); } catch { /* kept for this editor only */ }
  }, [filmstripOn]);
  // How before and after are shown, the split's divider, and the zoom: kept while the editor is open.
  const [compare, setCompare] = useState<CompareMode>('after');
  // The studio's opening comparison, once it is read, unless one was chosen already.
  const compareChosen = useRef(false);
  useEffect(() => { if (!compareChosen.current) setCompare(settings.compare); }, [settings.compare]);
  // RAW notices closed for this session.
  const [closedNotices, setClosedNotices] = useState<number[]>(readClosedNotices);
  const [split, setSplit] = useState(0.5);
  const [zoom, setZoom] = useState<Zoom>(FIT);
  const [clipping, setClipping] = useState<Clipping>({ highlights: false, shadows: false });
  // Guests' drawings on the open photo. Whether they are shown is kept while
  // the editor is open; which one stands out is the photo's.
  const markings = useMarkings(eventId, photo?.id);
  const [markingsOn, setMarkingsOn] = useState(false);
  const [hoveredMarking, setHoveredMarking] = useState<number | null>(null);
  const [chosenMarking, setChosenMarking] = useState<number | null>(null);
  useEffect(() => {
    setHoveredMarking(null);
    setChosenMarking(null);
  }, [photo?.id]);
  const showMarkings = markingsOn && markings.length > 0;
  // The aspect chip last picked; shown only while the crop has its shape (activeAspect).
  const [aspectLock, setAspectLock] = useState('free');
  const [straightening, setStraightening] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [copyOpen, setCopyOpen] = useState(false);
  const [clipboard, setClipboard] = useState<EditParams | null>(readClipboard);
  // A preset or a filter under the pointer: the stage shows what it would do, nothing is changed.
  const [tried, setTried] = useState<{ params: EditParams; parts: EditPart[] } | null>(null);
  const shownParams = useMemo(() => (tried ? mergeParts(params, tried.params, tried.parts) : params), [params, tried]);
  const stageRef = useRef<StageHandle>(null);
  // What a second display is told: the photo once its own edit is here, as
  // the stage shows it. The crop frame is the editor's; the display shows
  // the result, whole.
  const display = useSecondDisplay(photo && ready ? {
    eventId,
    photoId: photo.id,
    params: shownParams,
    compare: cropMode ? 'after' : compare,
    split,
    zoom: cropMode ? FIT : zoom,
    markings: showMarkings,
    highlighted: hoveredMarking ?? chosenMarking,
  } : null);
  // Another photo starts fitted, out of crop mode, with no chip chosen (useLocalTools: no tool, no mask).
  useEffect(() => {
    setCropMode(false);
    setAspectLock('free');
    setZoom(FIT);
  }, [photo?.id]);
  // Cropping is done on the result alone; a comparison leaves crop mode.
  const enterCrop = useCallback((on: boolean) => {
    setCropMode(on);
    if (on) { setCompare('after'); setTool(null); }
  }, [setTool]);
  const chooseCompare = useCallback((mode: CompareMode) => {
    compareChosen.current = true;
    setCompare(mode);
    if (mode !== 'after') { setCropMode(false); setTool(null); }
  }, [setTool]);
  const toggleCompare = (mode: CompareMode) => chooseCompare(compare === mode ? 'after' : mode);

  // Moving on keeps the work, as Lightroom does.
  const go = useCallback(async (step: 1 | -1) => {
    if (editable.length < (gone ? 1 : 2)) return;
    if (!(await settle())) return;
    // From a photo that left the list, the next one is the row now at its place.
    const target = gone && step === 1 ? index : index + step;
    const at = ((target % editable.length) + editable.length) % editable.length;
    setSelected({ photo: editable[at], index: at });
  }, [settle, editable, gone, index]);
  // A photo picked in the filmstrip or the grid: opened as moving on opens one.
  const goTo = useCallback(async (photoId: number) => {
    const at = editable.findIndex((p) => p.id === photoId);
    if (at < 0) return false;
    if (photoId !== photo?.id && !(await settle())) return false;
    setSelected({ photo: editable[at], index: at });
    return true;
  }, [editable, photo, settle]);
  // What the grid has on its way, and the open photo's state read again
  // after it: a photo is shown again only once both are in, or a change
  // made to it meanwhile would be saved over what the grid did.
  const gridWork = useRef<Promise<unknown> | null>(null);
  const serverRefresh = useRef<Promise<unknown> | null>(null);
  const gridSettled = useCallback(async () => {
    while (gridWork.current || serverRefresh.current) {
      const pending = [gridWork.current, serverRefresh.current];
      await Promise.allSettled(pending);
      if (gridWork.current === pending[0]) gridWork.current = null;
      if (serverRefresh.current === pending[1]) serverRefresh.current = null;
    }
  }, []);
  // The grid works on what is saved: the open photo is saved first.
  const showView = useCallback(async (next: 'loupe' | 'grid') => {
    if (next === view) return;
    if (next === 'grid') {
      if (!(await settle())) return;
      setCropMode(false);
      setShortcutsOpen(false);
    } else {
      await gridSettled();
    }
    setView(next);
  }, [view, settle, gridSettled]);
  // The grid changed photos on the server: the list is stale, and so is the open photo's saved edit.
  const changedOnServer = useCallback((photoIds: number[]) => {
    onChanged();
    serverRefresh.current = session.takeServerState(photoIds);
  }, [onChanged, session]);

  // Save as duplicate: the edit goes onto a copy, placed after this photo;
  // this photo keeps what it had saved. The working edit goes back to that
  // at once, so what the admin does while the copy is made is theirs, and
  // moving on saves nothing of the copied edit onto this photo. When the
  // copy cannot be made, the edit comes back unless the photo was changed
  // or left meanwhile.
  const [duplicating, setDuplicating] = useState(false);
  const saveDuplicate = useCallback(async () => {
    if (!photo || !ready || duplicating || isIdentity(params)) return;
    const photoId = photo.id;
    const sent = params;
    setDuplicating(true);
    // The whole operation is the duplicate's flight, its wait for a filter
    // included: moving on or closing while it runs waits for it, and stops
    // when it fails (the edit back here, unsaved). One that never took the
    // edit off this photo (its filter refused) lets them go on: the edit is
    // still here, and their own save decides.
    let flight: Promise<boolean> | null = null;
    flight = (async () => {
      try {
        // Not a look the admin cannot see: a filter on its way is waited for,
        // one that failed or does not come refuses the copy.
        if (!session.lutSeen(sent) && !(await session.lutReady(sent))) {
          notify.error(t('photoEditor.filters.unloadedSave', 'The filter could not be loaded, so the edit is not saved: the preview does not show it. Load it again, or choose another.'));
          return true;
        }
        // After a wait, only if the admin changed nothing meanwhile: a change
        // made while the filter came stays here, unsaved, and is not in the copy.
        session.discard(photoId, sent);
        try {
          const copy = await photoEditorService.duplicate(eventId, photoId, sent);
          onChanged();
          notify.success(t('photoEditor.save.duplicated', { name: copy.original_filename || copy.filename, defaultValue: 'Saved as a new photo, {{name}}, after this one. This photo is as it was.' }));
          return true;
        } catch (error) {
          notify.failure(error, t('photoEditor.save.duplicateFailed', 'The duplicate could not be made'));
          session.giveBack(photoId, sent);
          return false;
        }
      } finally {
        if (duplicateFlight.current === flight) duplicateFlight.current = null;
        setDuplicating(false);
      }
    })();
    duplicateFlight.current = flight;
    await flight;
  }, [photo, ready, duplicating, params, eventId, session, onChanged, t]);
  // The newest one: a shortcut pressed in a number field commits that number
  // first (flushSync), and only the render after it holds the edit with it.
  const saveDuplicateLatest = useRef(saveDuplicate);
  saveDuplicateLatest.current = saveDuplicate;
  const offerDuplicate = settings.offer_duplicate;

  // Unsaved work is asked about (CloseDialog); dismissing the question keeps it.
  const [closeAsked, setCloseAsked] = useState(false);
  const leave = useCallback(() => { if (photo) onClose(photo.id); }, [onClose, photo]);
  const close = useCallback(async () => {
    // A save on its way lands before the editor goes.
    if (!(await landed())) return;
    if (hasUnsaved()) setCloseAsked(true);
    else leave();
  }, [landed, hasUnsaved, leave]);
  useImperativeHandle(ref, () => ({ requestClose: () => void close() }), [close]);
  const saveAndClose = useCallback(async () => {
    if (await settle()) leave();
    else setCloseAsked(false);
  }, [settle, leave]);

  // An unsaved edit is the admin's to keep: registered with the leave guard
  // every admin form uses, which asks before a navigation inside the app
  // takes the editor away (the browser's Back, a link) and arms the
  // browser's own question for a reload or a closed tab. A change of the
  // query string counts: the editor lies over one tab of the gallery's page.
  // The editor's own close asks its own question (CloseDialog) and never
  // navigates, so one action is asked about once.
  // A duplicate on its way counts: its edit was taken off this photo and
  // lives only in that request until it lands (or comes back).
  useUnsavedChanges(dirty || duplicating, session.discard, { anyLocation: true });

  // The editor is a window of its own: the focus starts in it, stays in it
  // (Tab goes round), and returns to where it was when it closes.
  const rootRef = useRef<HTMLDivElement | null>(null);
  // As state too: fullscreen and what the editor opens are given the element.
  const [root, setRoot] = useState<HTMLDivElement | null>(null);
  const attachRoot = useCallback((element: HTMLDivElement | null) => {
    rootRef.current = element;
    setRoot(element);
  }, []);
  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null;
    rootRef.current?.focus();
    return () => opener?.focus?.();
  }, []);
  const fullscreen = useFullscreen(root);
  // Dialogs opened from outside the editor (the leave guard's) show inside it while it fills the screen.
  useEffect(() => {
    setFullscreenDialogHost(root);
    return () => setFullscreenDialogHost(null);
  }, [root]);
  // The picture alone: toolbar, panel and footer away, the shortcuts stay.
  const [chromeHidden, setChromeHidden] = useState(false);
  const keepFocusInside = (event: KeyboardEvent) => {
    const root = rootRef.current;
    if (!root) return;
    // What shows: the single view stays mounted, hidden, behind the grid.
    const stops = [...root.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((el) => !el.closest('[hidden]'));
    if (!stops.length) return;
    const first = stops[0];
    const last = stops[stops.length - 1];
    const at = document.activeElement;
    if (event.shiftKey && (at === first || at === root)) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && (at === last || !root.contains(at))) {
      event.preventDefault();
      first.focus();
    }
  };

  const copySettings = useCallback(() => {
    setClipboard(params);
    try { sessionStorage.setItem(CLIPBOARD_KEY, JSON.stringify(params)); } catch { /* the copy still lives in this window */ }
    notify.info(t('photoEditor.toast.copied', 'Settings copied'));
  }, [params, t]);
  const pasteSettings = useCallback(() => {
    if (!clipboard) return;
    edit({ type: 'apply', params: clipboard, parts: ['tone'] });
    notify.info(t('photoEditor.toast.pasted', 'Light, colour and detail pasted'));
  }, [clipboard, edit, t]);
  const auto = useCallback(() => {
    const renderer = rendererRef.current;
    if (renderer) edit({ type: 'auto', stats: renderer.toneStats(), linear: renderer.linear });
  }, [edit, rendererRef]);

  const base = rendererRef.current;
  // A chip crops to its shape and opens crop mode, where the crop is placed.
  const chooseAspect = (id: string) => {
    setAspectLock(id);
    enterCrop(true);
    const ratio = base ? aspectRatio(id, params, base) : null;
    if (ratio && base) edit({ type: 'aspect', ratio, width: base.width, height: base.height });
  };
  const swapAspect = () => {
    if (!base) return;
    setAspectLock(swappedAspect(aspect));
    edit({ type: 'swapAspect', width: base.width, height: base.height });
  };

  // ---- keyboard, as a layer of the dialog stack: a confirm on top keeps its keys.
  const commands = useRef<Record<EditorCommand, () => void>>({} as Record<EditorCommand, () => void>);
  commands.current = {
    previous: () => { void go(-1); },
    next: () => { void go(1); },
    beforeAfter: () => toggleCompare('before'),
    compareSide: () => toggleCompare('side-lr'),
    compareStack: () => toggleCompare('side-tb'),
    // The split of the comparison shown: left and right unless it is top and bottom.
    compareSplit: () => chooseCompare(compare === 'side-tb' ? 'split-tb' : compare === 'split-tb' ? 'side-tb' : compare === 'split-lr' ? 'side-lr' : 'split-lr'),
    crop: () => enterCrop(!cropMode),
    spotTool: () => chooseTool('spot'),
    brushTool: () => chooseTool('brush'),
    linearTool: () => chooseTool('linear'),
    radialTool: () => chooseTool('radial'),
    maskOverlay: () => tools.setOverlay((on) => !on),
    rotateLeft: () => edit({ type: 'rotate', direction: -1 }),
    rotateRight: () => edit({ type: 'rotate', direction: 1 }),
    swapAspect,
    auto,
    reset: () => edit({ type: 'resetAll' }),
    undo: () => edit({ type: 'undo' }),
    redo: () => edit({ type: 'redo' }),
    copy: copySettings,
    paste: pasteSettings,
    save: () => {
      // A number still in its field is part of the edit: leaving the field
      // takes it over (EditSlider), applied before the save reads the edit.
      const active = document.activeElement;
      if (active instanceof HTMLElement && active.matches('[data-typed-value]')) flushSync(() => active.blur());
      void save();
    },
    saveDuplicate: () => {
      if (!offerDuplicate) return;
      const active = document.activeElement;
      if (active instanceof HTMLElement && active.matches('[data-typed-value]')) flushSync(() => active.blur());
      void saveDuplicateLatest.current();
    },
    filmstrip: toggleFilmstrip,
    grid: () => { void showView('grid'); },
    loupe: () => { void showView('loupe'); },
    zoomToggle: () => stageRef.current?.zoomToggle(),
    zoomIn: () => stageRef.current?.zoomStep(1),
    zoomOut: () => stageRef.current?.zoomStep(-1),
    zoomFit: () => setZoom(FIT),
    // Both off when either is on, else both on.
    markings: () => { if (markings.length) setMarkingsOn((on) => !on); },
    fullscreen: fullscreen.toggle,
    panels: () => setChromeHidden((hidden) => !hidden),
    clipping: () => setClipping((now) => (now.highlights || now.shadows ? { highlights: false, shadows: false } : { highlights: true, shadows: true })),
    // One thing at a time: the help, then crop mode, then the grid, then the editor.
    escape: () => {
      if (shortcutsOpen) setShortcutsOpen(false);
      else if (tools.picked) tools.setPicked(null);
      else if (tool) setTool(null);
      else if (cropMode) enterCrop(false);
      else if (view === 'grid') void showView('loupe');
      else void close();
    },
    shortcuts: () => setShortcutsOpen((s) => !s),
  };
  const readyNow = useRef(ready);
  readyNow.current = ready;
  const keys = useRef({ keymap, view });
  keys.current = { keymap, view };
  const trapFocus = useRef(keepFocusInside);
  trapFocus.current = keepFocusInside;
  const layerRef = useRef<{ isTop: () => boolean } | null>(null);
  const editorIsTop = useCallback(() => layerRef.current?.isTop() ?? false, []);
  useEffect(() => {
    const layer = pushDialogLayer();
    layerRef.current = layer;
    const onKey = (event: KeyboardEvent) => {
      if (!layer.isTop() || event.isComposing) return;
      if (event.key === 'Tab') { trapFocus.current(event); return; }
      const command = resolveEditorKey({
        key: event.key, code: event.code, ctrlKey: event.ctrlKey, metaKey: event.metaKey, shiftKey: event.shiftKey, altKey: event.altKey,
        ...focusKind(event.target),
      }, keys.current.keymap);
      if (!command) return;
      // The Escape that leaves fullscreen is the browser's: it closes nothing here.
      if (command === 'escape' && escapeIsBrowsers()) return;
      // The grid has its own keys (its tiles take Enter and Space); the single view's edits wait.
      if (keys.current.view === 'grid' && !GRID_COMMANDS.includes(command)) return;
      event.preventDefault();
      // While a photo loads only moving on, closing and the help work.
      if (!readyNow.current && !['previous', 'next', 'escape', 'shortcuts', 'grid', 'loupe', 'filmstrip'].includes(command)) return;
      commands.current[command]();
    };
    window.addEventListener('keydown', onKey);
    return () => { window.removeEventListener('keydown', onKey); layer.release(); layerRef.current = null; };
  }, []);

  if (!photo) return null;

  const closeNotice = () => {
    const next = [...closedNotices, photo.id];
    setClosedNotices(next);
    try { sessionStorage.setItem(RAW_NOTICE_KEY, JSON.stringify(next)); } catch { /* closed for this editor only */ }
  };
  const rawNotice = session.undeveloped && settings.raw_notice && !closedNotices.includes(photo.id) ? {
    onDevelop: () => { void session.develop(); },
    onDismiss: closeNotice,
    onNever: canEditSettings ? () => {
      updateSettings({ raw_notice: false }).catch((error) => notify.failure(error, t('common.error')));
    } : null,
  } : null;

  const frame = base ? frameSize(params, base.width, base.height) : null;
  // The overlay shows the mask chosen, or the only one there is.
  const overlayIndex = (() => {
    const at = params.masks.findIndex((mask) => mask.id === maskId);
    return at >= 0 ? at : params.masks.length === 1 ? 0 : null;
  })();
  const aspect = base ? activeAspect(aspectLock, params, base) : 'free';
  // The chosen shape as a ratio of frame fractions, which the crop frame drags in.
  const cropAspect = (() => {
    const ratio = base ? aspectRatio(aspect, params, base) : null;
    return ratio && frame ? ratio * (frame.height / frame.width) : null;
  })();

  return (
    <div ref={attachRoot} tabIndex={-1} className="ui-dark fixed inset-0 z-50 flex flex-col bg-canvas text-body focus:outline-none" role="dialog" aria-modal="true" aria-label={t('photoEditor.title', 'Edit photo')}>
      {/* What the editor opens (dialogs, questions, messages) is put inside it: in fullscreen nothing else shows. */}
      <DialogHost.Provider value={root}>
      <EditorIsTop.Provider value={editorIsTop}>
      <ConfirmDialogProvider>
      {!chromeHidden && (
      <EditorToolbar
        name={photo.original_filename || photo.filename}
        raw={raw}
        position={t('photoEditor.position', { current: index + 1, total: editable.length, defaultValue: '{{current}} of {{total}}' })}
        gone={gone}
        dirty={dirty}
        ready={ready}
        saving={saving || duplicating}
        canUndo={canUndo}
        canRedo={canRedo}
        canPaste={Boolean(clipboard)}
        compare={cropMode ? 'after' : compare}
        markings={{ count: markings.length, on: showMarkings }}
        shortcutsOpen={shortcutsOpen}
        onCompare={chooseCompare}
        onMarkings={() => setMarkingsOn((on) => !on)}
        onClose={() => void close()}
        onStep={(step) => void go(step)}
        onUndo={() => edit({ type: 'undo' })}
        onRedo={() => edit({ type: 'redo' })}
        onCopy={copySettings}
        onPaste={pasteSettings}
        onCopyTo={() => setCopyOpen(true)}
        onShortcuts={() => setShortcutsOpen((open) => !open)}
        onSave={() => void save()}
        onSaveDuplicate={offerDuplicate ? () => void saveDuplicate() : null}
        canDuplicate={!isIdentity(params) && !duplicating}
        view={view}
        onView={(next) => void showView(next)}
        filmstrip={filmstripOn}
        onFilmstrip={toggleFilmstrip}
        fullscreen={fullscreen.supported ? fullscreen.active : null}
        secondDisplay={display.attached}
        onSecondDisplay={display.toggle}
        onFullscreen={fullscreen.toggle}
        onHidePanels={() => setChromeHidden(true)}
      />
      )}

      {view === 'grid' && (
        <EditorGrid
          eventId={eventId}
          photos={editable}
          currentId={photo.id}
          initialSelection={initialSelection}
          clipboard={clipboard}
          onOpen={(photoId) => { void gridSettled().then(() => goTo(photoId)).then((moved) => { if (moved) setView('loupe'); }); }}
          onChanged={changedOnServer}
          onWork={(work) => { gridWork.current = work; }}
        />
      )}
      {/* Kept while the grid shows: the renderer and the photo's state stay for the way back. */}
      <div hidden={view === 'grid'} className={view === 'grid' ? 'hidden' : 'flex flex-1 min-h-0 flex-col lg:flex-row'}>
        <EditorStage
          ref={stageRef}
          session={session}
          params={shownParams}
          cropMode={cropMode}
          compare={compare}
          split={split}
          onSplit={setSplit}
          zoom={zoom}
          onZoom={setZoom}
          cropAspect={cropAspect}
          fineGrid={straightening}
          clipping={clipping}
          overlay={tools.overlay ? overlayIndex : null}
          tools={stageTools}
          markings={showMarkings ? markings : NO_MARKINGS}
          highlighted={hoveredMarking ?? chosenMarking}
          rawNotice={rawNotice}
          chromeHidden={chromeHidden}
          onShowChrome={() => setChromeHidden(false)}
        >
          {shortcutsOpen && <ShortcutsHelp keymap={keymap} />}
        </EditorStage>
        {!chromeHidden && (
        <EditorPanel
          eventId={eventId}
          session={session}
          cropMode={cropMode}
          onCropMode={enterCrop}
          aspect={aspect}
          onAspect={chooseAspect}
          onSwapAspect={swapAspect}
          onAuto={auto}
          onStraightening={setStraightening}
          onChanged={onChanged}
          shownParams={shownParams}
          onPreview={(tryParams) => setTried(tryParams ? { params: tryParams, parts: presetParts(tryParams) } : null)}
          onPreviewFilter={(filter) => setTried(filter === undefined ? null : { params: { ...params, filter }, parts: ['filter'] })}
          clipping={clipping}
          onClipping={setClipping}
          tools={stageTools}
          // Beside the picture, not over it: the list never hides what a drawing points at.
          markingsList={showMarkings ? <MarkingsList markings={markings} chosen={chosenMarking} onChoose={setChosenMarking} onHover={setHoveredMarking} /> : null}
        />
        )}
      </div>

      {view === 'loupe' && !chromeHidden && <Filmstrip photos={editable} currentId={photo.id} onPick={(photoId) => { void goTo(photoId); }} open={filmstripOn} onToggle={toggleFilmstrip} />}
      {view === 'grid' && shortcutsOpen && <div className="relative"><ShortcutsHelp keymap={keymap} /></div>}
      {!chromeHidden && <EditorFooter eventId={eventId} photos={photos} backend={backend} onChanged={onChanged} />}

      <CloseDialog
        open={closeAsked}
        saving={saving}
        onSave={() => void saveAndClose()}
        onDiscard={leave}
        onKeep={() => setCloseAsked(false)}
      />
      <BatchCopyDialog
        open={copyOpen}
        onClose={() => setCopyOpen(false)}
        eventId={eventId}
        photos={photos}
        sourceId={photo.id}
        params={params}
        onQueued={onChanged}
      />
      <ToastContainer containerId={EDITOR_TOASTS} position="bottom-right" autoClose={5000} newestOnTop closeOnClick pauseOnHover theme="dark" />
      </ConfirmDialogProvider>
      </EditorIsTop.Provider>
      </DialogHost.Provider>
    </div>
  );
});
PhotoEditor.displayName = 'PhotoEditor';

export default PhotoEditor;
