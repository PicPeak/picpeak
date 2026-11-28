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
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '../../components/common';
import { pushDialogLayer } from '../../components/common/Modal';
import type { AdminPhoto } from '../../services/photos.service';
import { photoEditorService } from '../../services/photoEditor.service';
import { activeAspect, aspectRatio, swappedAspect } from './aspects';
import { type EditParams, frameSize, mergeParts, toParams } from './editMath';
import { resolveEditorKey, type EditorCommand } from './editorState';
import { BatchCopyDialog } from './BatchCopyDialog';
import { CloseDialog } from './CloseDialog';
import { EditorPanel } from './EditorPanel';
import { EditorStage, type StageHandle } from './EditorStage';
import { EditorToolbar } from './EditorToolbar';
import type { Clipping } from './HistogramPanel';
import { BATCH_SIZE } from './limits';
import { notify } from './notify';
import { ShortcutsHelp } from './ShortcutsHelp';
import { usePhotoEditSession } from './usePhotoEditSession';
import { type CompareMode, type Zoom, FIT } from './viewLayout';

export interface PhotoEditorProps {
  eventId: number;
  photos: AdminPhoto[];
  initialPhotoId: number;
  onClose: () => void;
  /** An edit was saved: the photo rows (thumbnails, sizes) are stale. */
  onChanged: () => void;
}

const CLIPBOARD_KEY = 'picpeak.photoEditor.clipboard';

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

function readClipboard(): EditParams | null {
  try {
    const stored = sessionStorage.getItem(CLIPBOARD_KEY);
    return stored ? toParams(JSON.parse(stored)) : null;
  } catch {
    return null;
  }
}

const PhotoEditor: React.FC<PhotoEditorProps> = ({ eventId, photos, initialPhotoId, onClose, onChanged }) => {
  const { t } = useTranslation();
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
  const { params, dirty, ready, raw, backend, saving, canUndo, canRedo, rendererRef, edit, save, settle, landed, hasUnsaved } = session;
  const [cropMode, setCropMode] = useState(false);
  // How before and after are shown, the split's divider, and the zoom: kept while the editor is open.
  const [compare, setCompare] = useState<CompareMode>('after');
  const [split, setSplit] = useState(0.5);
  const [zoom, setZoom] = useState<Zoom>(FIT);
  const [clipping, setClipping] = useState<Clipping>({ highlights: false, shadows: false });
  // The aspect chip last picked; shown only while the crop has its shape (activeAspect).
  const [aspectLock, setAspectLock] = useState('free');
  const [straightening, setStraightening] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [copyOpen, setCopyOpen] = useState(false);
  const [clipboard, setClipboard] = useState<EditParams | null>(readClipboard);
  // A preset under the pointer: the stage shows what it would do, nothing is changed.
  const [tried, setTried] = useState<EditParams | null>(null);
  const shownParams = useMemo(() => (tried ? mergeParts(params, tried, ['tone']) : params), [params, tried]);
  const stageRef = useRef<StageHandle>(null);
  // Another photo starts fitted, out of crop mode, with no chip chosen.
  useEffect(() => {
    setCropMode(false);
    setAspectLock('free');
    setZoom(FIT);
  }, [photo?.id]);
  // Cropping is done on the result alone; a comparison leaves crop mode.
  const enterCrop = useCallback((on: boolean) => {
    setCropMode(on);
    if (on) setCompare('after');
  }, []);
  const chooseCompare = useCallback((mode: CompareMode) => {
    setCompare(mode);
    if (mode !== 'after') setCropMode(false);
  }, []);
  const toggleCompare = (mode: CompareMode) => chooseCompare(compare === mode ? 'after' : mode);

  // ---- background progress of saved edits, read from the photo rows: the
  // event page polls them while an edit is being applied (onChanged starts
  // it), and keeps doing so after the editor closed.
  const progress = useMemo(() => {
    const pending: number[] = [];
    const failed: number[] = [];
    for (const row of photos) {
      if ((row.edit_rev ?? 0) <= (row.edit_applied_rev ?? 0)) continue;
      (row.edit_failed ? failed : pending).push(row.id);
    }
    return { pending, failed };
  }, [photos]);
  const [retrying, setRetrying] = useState(false);
  const retryFailed = async () => {
    setRetrying(true);
    try {
      for (let start = 0; start < progress.failed.length; start += BATCH_SIZE) {
        await photoEditorService.retry(eventId, progress.failed.slice(start, start + BATCH_SIZE));
      }
      onChanged();
    } catch (error) {
      notify.failure(error, t('common.error'));
    } finally {
      setRetrying(false);
    }
  };

  // Moving on keeps the work, as Lightroom does.
  const go = useCallback(async (step: 1 | -1) => {
    if (editable.length < (gone ? 1 : 2)) return;
    if (!(await settle())) return;
    // From a photo that left the list, the next one is the row now at its place.
    const target = gone && step === 1 ? index : index + step;
    const at = ((target % editable.length) + editable.length) % editable.length;
    setSelected({ photo: editable[at], index: at });
  }, [settle, editable, gone, index]);

  // Unsaved work is asked about (CloseDialog); dismissing the question keeps it.
  const [closeAsked, setCloseAsked] = useState(false);
  const close = useCallback(async () => {
    // A save on its way lands before the editor goes.
    if (!(await landed())) return;
    if (hasUnsaved()) setCloseAsked(true);
    else onClose();
  }, [landed, hasUnsaved, onClose]);
  const saveAndClose = useCallback(async () => {
    if (await settle()) onClose();
    else setCloseAsked(false);
  }, [settle, onClose]);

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
    rotateLeft: () => edit({ type: 'rotate', direction: -1 }),
    rotateRight: () => edit({ type: 'rotate', direction: 1 }),
    swapAspect,
    auto,
    reset: () => edit({ type: 'resetAll' }),
    undo: () => edit({ type: 'undo' }),
    redo: () => edit({ type: 'redo' }),
    copy: copySettings,
    paste: pasteSettings,
    save: () => { void save(); },
    zoomToggle: () => stageRef.current?.zoomToggle(),
    zoomIn: () => stageRef.current?.zoomStep(1),
    zoomOut: () => stageRef.current?.zoomStep(-1),
    zoomFit: () => setZoom(FIT),
    // Both off when either is on, else both on.
    clipping: () => setClipping((now) => (now.highlights || now.shadows ? { highlights: false, shadows: false } : { highlights: true, shadows: true })),
    // One thing at a time: the help, then crop mode, then the editor.
    escape: () => {
      if (shortcutsOpen) setShortcutsOpen(false);
      else if (cropMode) enterCrop(false);
      else void close();
    },
    shortcuts: () => setShortcutsOpen((s) => !s),
  };
  const readyNow = useRef(ready);
  readyNow.current = ready;
  useEffect(() => {
    const layer = pushDialogLayer();
    const onKey = (event: KeyboardEvent) => {
      if (!layer.isTop() || event.isComposing) return;
      const command = resolveEditorKey({
        key: event.key, code: event.code, ctrlKey: event.ctrlKey, metaKey: event.metaKey, shiftKey: event.shiftKey, altKey: event.altKey,
        ...focusKind(event.target),
      });
      if (!command) return;
      event.preventDefault();
      // While a photo loads only moving on, closing and the help work.
      if (!readyNow.current && !['previous', 'next', 'escape', 'shortcuts'].includes(command)) return;
      commands.current[command]();
    };
    window.addEventListener('keydown', onKey);
    return () => { window.removeEventListener('keydown', onKey); layer.release(); };
  }, []);

  if (!photo) return null;

  const frame = base ? frameSize(params, base.width, base.height) : null;
  const aspect = base ? activeAspect(aspectLock, params, base) : 'free';
  // The chosen shape as a ratio of frame fractions, which the crop frame drags in.
  const cropAspect = (() => {
    const ratio = base ? aspectRatio(aspect, params, base) : null;
    return ratio && frame ? ratio * (frame.height / frame.width) : null;
  })();

  return (
    <div className="ui-dark fixed inset-0 z-50 flex flex-col bg-canvas text-body" role="dialog" aria-modal="true" aria-label={t('photoEditor.title', 'Edit photo')}>
      <EditorToolbar
        name={photo.original_filename || photo.filename}
        raw={raw}
        position={t('photoEditor.position', { current: index + 1, total: editable.length, defaultValue: '{{current}} of {{total}}' })}
        gone={gone}
        dirty={dirty}
        ready={ready}
        saving={saving}
        canUndo={canUndo}
        canRedo={canRedo}
        canPaste={Boolean(clipboard)}
        compare={cropMode ? 'after' : compare}
        shortcutsOpen={shortcutsOpen}
        onCompare={chooseCompare}
        onClose={() => void close()}
        onStep={(step) => void go(step)}
        onUndo={() => edit({ type: 'undo' })}
        onRedo={() => edit({ type: 'redo' })}
        onCopy={copySettings}
        onPaste={pasteSettings}
        onCopyTo={() => setCopyOpen(true)}
        onShortcuts={() => setShortcutsOpen((open) => !open)}
        onSave={() => void save()}
      />

      <div className="flex flex-1 min-h-0 flex-col lg:flex-row">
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
        >
          {shortcutsOpen && <ShortcutsHelp />}
        </EditorStage>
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
          onPreview={setTried}
          clipping={clipping}
          onClipping={setClipping}
        />
      </div>

      <footer className="flex flex-wrap items-center gap-x-4 gap-y-1 border-t border-line bg-shell px-4 py-1.5 text-xs text-muted" aria-live="polite">
        <span>{progress.pending.length
          ? t('photoEditor.status.pending', { count: progress.pending.length, defaultValue: 'Updating previews and downloads for {{count}} photos…' })
          : t('photoEditor.status.idle', 'Guests see the saved edit; the original file stays untouched.')}</span>
        {progress.failed.length > 0 && (
          <span className="flex items-center gap-2 text-danger-text">
            {t('photoEditor.status.failed', { count: progress.failed.length, defaultValue: '{{count}} photos could not be updated.' })}
            <Button size="sm" variant="ghost" isLoading={retrying} onClick={retryFailed}>{t('photoEditor.status.retry', 'Retry')}</Button>
          </span>
        )}
        {backend && <span className="ml-auto">{t(`photoEditor.status.backend.${backend}`)}</span>}
      </footer>

      <CloseDialog
        open={closeAsked}
        saving={saving}
        onSave={() => void saveAndClose()}
        onDiscard={onClose}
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
    </div>
  );
};

export default PhotoEditor;
