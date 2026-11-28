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
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  ChevronLeft, ChevronRight, Copy, ClipboardPaste, Crop, FlipHorizontal2, FlipVertical2, Keyboard, Layers,
  Redo2, RotateCcw, RotateCw, Save, SplitSquareHorizontal, Undo2, Wand2, X,
} from 'lucide-react';
import { Badge, Button, Switch } from '../../components/common';
import { pushDialogLayer } from '../../components/common/Modal';
import type { AdminPhoto } from '../../services/photos.service';
import { photoEditorService } from '../../services/photoEditor.service';
import { type CropRect, type EditParams, type SliderKey, SLIDERS, STRAIGHTEN_MAX, frameSize, isIdentity } from './editMath';
import { resolveEditorKey, type EditorCommand } from './editorState';
import { type ViewMode, type ViewSize } from './renderer';
import { CropOverlay } from './CropOverlay';
import { BatchCopyDialog } from './BatchCopyDialog';
import { CloseDialog } from './CloseDialog';
import { Section, SliderRow } from './controls';
import { BATCH_SIZE } from './limits';
import { notify } from './notify';
import { PresetsSection } from './PresetsSection';
import { RawSection } from './RawSection';
import { ShortcutsHelp } from './ShortcutsHelp';
import { fitView } from './stageFit';
import { toParams, usePhotoEditSession } from './usePhotoEditSession';

export interface PhotoEditorProps {
  eventId: number;
  photos: AdminPhoto[];
  initialPhotoId: number;
  onClose: () => void;
  /** An edit was saved: the photo rows (thumbnails, sizes) are stale. */
  onChanged: () => void;
}

const CLIPBOARD_KEY = 'picpeak.photoEditor.clipboard';
const ASPECTS: Array<{ id: string; ratio: number | null | 'original' }> = [
  { id: 'free', ratio: null }, { id: 'original', ratio: 'original' }, { id: '1:1', ratio: 1 }, { id: '4:5', ratio: 4 / 5 },
  { id: '5:4', ratio: 5 / 4 }, { id: '3:2', ratio: 3 / 2 }, { id: '2:3', ratio: 2 / 3 }, { id: '16:9', ratio: 16 / 9 },
];
const LIGHT: SliderKey[] = ['exposure', 'contrast', 'highlights', 'shadows', 'whites', 'blacks'];
const COLOUR: SliderKey[] = ['temperature', 'tint', 'vibrance', 'saturation'];
const DETAIL: SliderKey[] = ['clarity', 'sharpen'];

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
  const {
    params, dirty, ready, loadState, raw, backend, sourceScale, saving, canUndo, canRedo, canvasHostRef, rendererRef, edit, save, settle,
    landed, hasUnsaved,
  } = session;
  const [cropMode, setCropMode] = useState(false);
  const [before, setBefore] = useState(false);
  const [aspect, setAspect] = useState('free');
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [copyOpen, setCopyOpen] = useState(false);
  const [clipboard, setClipboard] = useState<EditParams | null>(readClipboard);
  const [view, setView] = useState<ViewSize | null>(null);
  const [display, setDisplay] = useState({ width: 0, height: 0 });

  // The stage's box inside its padding: what the preview is fitted into.
  const fitBoxRef = useRef<HTMLDivElement>(null);
  const frameRef = useRef(0);
  const latest = useRef({ params, mode: 'edit' as ViewMode });
  // Another photo starts in the plain view.
  useEffect(() => {
    setCropMode(false);
    setBefore(false);
  }, [photo?.id]);

  // ---- drawing: at most one frame per animation frame, from the newest state.
  const mode: ViewMode = before ? 'before' : cropMode ? 'frame' : 'edit';
  latest.current = { params, mode };
  const draw = useCallback(() => {
    if (frameRef.current) return;
    frameRef.current = requestAnimationFrame(() => {
      frameRef.current = 0;
      const renderer = rendererRef.current;
      if (!renderer) return;
      setView(renderer.render(latest.current.params, latest.current.mode));
    });
  }, [rendererRef]);
  useEffect(() => { if (loadState === 'ready') draw(); }, [params, mode, loadState, draw]);
  useEffect(() => () => cancelAnimationFrame(frameRef.current), []);

  // ---- the canvas is fitted into the stage by CSS size.
  useLayoutEffect(() => {
    const box = fitBoxRef.current;
    if (!box || !view) return undefined;
    const fit = () => setDisplay(fitView({ width: box.clientWidth, height: box.clientHeight }, view, Math.max(1, sourceScale)));
    fit();
    const observer = new ResizeObserver(fit);
    observer.observe(box);
    return () => observer.disconnect();
  }, [view, sourceScale]);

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

  const commit = useCallback(() => edit({ type: 'commit' }), [edit]);
  const base = rendererRef.current;

  // ---- keyboard, as a layer of the dialog stack: a confirm on top keeps its keys.
  const commands = useRef<Record<EditorCommand, () => void>>({} as Record<EditorCommand, () => void>);
  commands.current = {
    previous: () => { void go(-1); },
    next: () => { void go(1); },
    beforeAfter: () => setBefore((b) => !b),
    crop: () => setCropMode((c) => !c),
    rotateLeft: () => edit({ type: 'rotate', direction: -1 }),
    rotateRight: () => edit({ type: 'rotate', direction: 1 }),
    swapAspect: () => { if (base) edit({ type: 'swapAspect', width: base.width, height: base.height }); },
    auto,
    reset: () => edit({ type: 'resetAll' }),
    undo: () => edit({ type: 'undo' }),
    redo: () => edit({ type: 'redo' }),
    copy: copySettings,
    paste: pasteSettings,
    save: () => { void save(); },
    // One thing at a time: the help, then crop mode, then the editor.
    escape: () => {
      if (shortcutsOpen) setShortcutsOpen(false);
      else if (cropMode) setCropMode(false);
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
  const aspectRatio = (id: string): number | null => {
    const entry = ASPECTS.find((a) => a.id === id);
    if (!entry || entry.ratio === null || !base) return null;
    if (entry.ratio === 'original') return frame ? frame.width / frame.height : null;
    return entry.ratio;
  };
  const chooseAspect = (id: string) => {
    setAspect(id);
    const ratio = aspectRatio(id);
    if (ratio && base) edit({ type: 'aspect', ratio, width: base.width, height: base.height });
  };
  const effective: CropRect | null = cropMode && view && frame
    ? { x: view.crop.left / frame.width, y: view.crop.top / frame.height, w: view.crop.width / frame.width, h: view.crop.height / frame.height }
    : null;
  const overlayAspect = (() => {
    const ratio = aspectRatio(aspect);
    return ratio && frame ? ratio * (frame.height / frame.width) : null;
  })();
  const slider = (key: SliderKey) => {
    const [min, max, decimals] = SLIDERS[key];
    return (
      <SliderRow
        key={key}
        id={`photo-edit-${key}`}
        label={t(`photoEditor.sliders.${key}`)}
        value={params[key]}
        min={min}
        max={max}
        step={decimals ? 1 / 10 ** decimals : 1}
        format={key === 'exposure' ? (v) => `${v > 0 ? '+' : ''}${v.toFixed(2)} EV` : undefined}
        onChange={(value) => edit({ type: 'slider', key, value })}
        onCommit={commit}
      />
    );
  };
  return (
    <div className="ui-dark fixed inset-0 z-50 flex flex-col bg-canvas text-body" role="dialog" aria-modal="true" aria-label={t('photoEditor.title', 'Edit photo')}>
      {/* Header */}
      <header className="flex flex-wrap items-center gap-2 border-b border-line bg-shell px-4 py-2">
        <Button variant="ghost" size="icon-sm" aria-label={t('photoEditor.actions.close', 'Close')} onClick={() => void close()}>
          <X className="w-4 h-4" />
        </Button>
        <div className="min-w-0 flex-1">
          <h2 className="flex items-center gap-2 truncate text-sm font-medium text-heading">
            <span className="truncate">{photo.original_filename || photo.filename}</span>
            {raw && <Badge tone="info" appearance="outline">RAW</Badge>}
          </h2>
          <p className="text-xs text-muted">
            {t('photoEditor.position', { current: index + 1, total: editable.length, defaultValue: '{{current}} of {{total}}' })}
            {gone && <span role="status" className="ml-2 text-warning-text">{t('photoEditor.gone', 'This photo is no longer in the list; save or close to discard your changes.')}</span>}
            {dirty && <span className="ml-2 inline-flex items-center gap-1 text-warning-text"><span className="w-1.5 h-1.5 rounded-full bg-warning" />{t('photoEditor.unsaved', 'Not saved')}</span>}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-1">
          <Button variant="ghost" size="icon-sm" aria-label={t('photoEditor.actions.previous', 'Previous photo')} onClick={() => void go(-1)}><ChevronLeft className="w-4 h-4" /></Button>
          <Button variant="ghost" size="icon-sm" aria-label={t('photoEditor.actions.next', 'Next photo')} onClick={() => void go(1)}><ChevronRight className="w-4 h-4" /></Button>
          <Button variant={before ? 'secondary' : 'ghost'} size="sm" aria-pressed={before} leftIcon={<SplitSquareHorizontal className="w-4 h-4" />} onClick={() => setBefore((b) => !b)}>
            {t('photoEditor.actions.beforeAfter', 'Before / after')}
          </Button>
          <Button variant="ghost" size="icon-sm" aria-label={t('photoEditor.actions.undo', 'Undo')} title={t('photoEditor.actions.undo', 'Undo')} disabled={!canUndo || !ready} onClick={() => edit({ type: 'undo' })}><Undo2 className="w-4 h-4" /></Button>
          <Button variant="ghost" size="icon-sm" aria-label={t('photoEditor.actions.redo', 'Redo')} title={t('photoEditor.actions.redo', 'Redo')} disabled={!canRedo || !ready} onClick={() => edit({ type: 'redo' })}><Redo2 className="w-4 h-4" /></Button>
          <Button variant="ghost" size="icon-sm" aria-label={t('photoEditor.actions.copy', 'Copy settings')} title={t('photoEditor.actions.copy', 'Copy settings')} disabled={!ready} onClick={copySettings}><Copy className="w-4 h-4" /></Button>
          <Button variant="ghost" size="icon-sm" aria-label={t('photoEditor.actions.paste', 'Paste settings')} title={t('photoEditor.actions.paste', 'Paste settings')} disabled={!clipboard || !ready} onClick={pasteSettings}><ClipboardPaste className="w-4 h-4" /></Button>
          <Button variant="ghost" size="sm" leftIcon={<Layers className="w-4 h-4" />} disabled={!ready} onClick={() => setCopyOpen(true)}>
            {t('photoEditor.actions.copyTo', 'Copy to photos…')}
          </Button>
          <Button variant="ghost" size="icon-sm" aria-label={t('photoEditor.actions.shortcuts', 'Keyboard shortcuts')} aria-expanded={shortcutsOpen} onClick={() => setShortcutsOpen((s) => !s)}><Keyboard className="w-4 h-4" /></Button>
          <Button variant="primary" size="sm" isLoading={saving} disabled={!dirty || !ready} leftIcon={<Save className="w-4 h-4" />} onClick={() => void save()}>
            {t('photoEditor.actions.save', 'Save')}
          </Button>
        </div>
      </header>

      <div className="flex flex-1 min-h-0 flex-col lg:flex-row">
        {/* Stage */}
        <div className="relative flex flex-1 min-h-[40vh] min-w-0 p-4">
          {/* Measured without the padding; the frame keeps its size in it
              (a flex item that shrinks would lose width only). */}
          <div ref={fitBoxRef} data-fit-box className="flex h-full w-full min-h-0 min-w-0 items-center justify-center overflow-hidden">
          <div className="relative shrink-0" style={{ width: display.width || undefined, height: display.height || undefined }}>
            <div
              ref={canvasHostRef}
              role="img"
              className="h-full w-full"
              aria-label={before ? t('photoEditor.canvas.before', 'Original') : t('photoEditor.canvas.after', 'Edited preview')}
              data-backend={backend}
            />
            {cropMode && effective && !before && ready && (
              <CropOverlay
                effective={effective}
                aspect={overlayAspect}
                onChange={(crop) => edit({ type: 'crop', crop })}
                onCommit={commit}
              />
            )}
          </div>
          </div>
          {before && (
            <span className="absolute left-6 top-6 rounded-md bg-shell px-2 py-1 text-xs text-heading">{t('photoEditor.canvas.before', 'Original')}</span>
          )}
          {loadState === 'loading' && <p className="absolute inset-0 m-auto h-fit w-fit text-sm text-muted">{t('photoEditor.loading', 'Loading photo…')}</p>}
          {loadState === 'error' && <p className="absolute inset-0 m-auto h-fit w-fit text-sm text-danger-text">{t('photoEditor.loadError', 'The photo could not be loaded for editing.')}</p>}
          {shortcutsOpen && <ShortcutsHelp />}
        </div>

        {/* Panel */}
        {/* Stacked under the photo (below lg) it gets at most 45% of the
            height and scrolls; side by side it takes the full height. */}
        <aside className="w-full lg:w-80 shrink-0 min-h-0 max-h-[45%] lg:max-h-none overflow-y-auto border-t border-line bg-shell p-4 lg:border-l lg:border-t-0" aria-label={t('photoEditor.panel', 'Adjustments')}>
          <fieldset disabled={!ready} className="space-y-4 min-w-0 disabled:opacity-60">
          <Section
            title={t('photoEditor.sections.crop', 'Crop and rotate')}
            action={<Button size="sm" variant={cropMode ? 'secondary' : 'ghost'} aria-pressed={cropMode} leftIcon={<Crop className="w-4 h-4" />} onClick={() => setCropMode((c) => !c)}>{cropMode ? t('photoEditor.crop.done', 'Done') : t('photoEditor.crop.start', 'Crop')}</Button>}
          >
            <div className="flex flex-wrap gap-1" role="radiogroup" aria-label={t('photoEditor.crop.aspect', 'Aspect ratio')}>
              {ASPECTS.map((a) => (
                <button
                  key={a.id}
                  type="button"
                  role="radio"
                  aria-checked={aspect === a.id}
                  onClick={() => chooseAspect(a.id)}
                  className={`rounded-lg px-2 py-1 text-xs ${aspect === a.id ? 'tile-selected' : 'border border-line text-body hover:bg-hover'}`}
                >
                  {a.id === 'free' ? t('photoEditor.crop.free', 'Free') : a.id === 'original' ? t('photoEditor.crop.original', 'Original') : a.id}
                </button>
              ))}
            </div>
            <SliderRow
              id="photo-edit-straighten"
              label={t('photoEditor.sliders.straighten', 'Straighten')}
              value={params.straighten}
              min={-STRAIGHTEN_MAX}
              max={STRAIGHTEN_MAX}
              step={0.1}
              format={(v) => `${v.toFixed(1)}°`}
              onChange={(value) => edit({ type: 'straighten', value })}
              onCommit={commit}
            />
            <div className="flex flex-wrap gap-1">
              <Button size="icon-sm" variant="ghost" aria-label={t('photoEditor.crop.rotateLeft', 'Rotate left')} title={t('photoEditor.crop.rotateLeft', 'Rotate left')} onClick={() => edit({ type: 'rotate', direction: -1 })}><RotateCcw className="w-4 h-4" /></Button>
              <Button size="icon-sm" variant="ghost" aria-label={t('photoEditor.crop.rotateRight', 'Rotate right')} title={t('photoEditor.crop.rotateRight', 'Rotate right')} onClick={() => edit({ type: 'rotate', direction: 1 })}><RotateCw className="w-4 h-4" /></Button>
              <Button size="icon-sm" variant="ghost" aria-label={t('photoEditor.crop.flipH', 'Flip horizontally')} title={t('photoEditor.crop.flipH', 'Flip horizontally')} onClick={() => edit({ type: 'flip', axis: 'h' })}><FlipHorizontal2 className="w-4 h-4" /></Button>
              <Button size="icon-sm" variant="ghost" aria-label={t('photoEditor.crop.flipV', 'Flip vertically')} title={t('photoEditor.crop.flipV', 'Flip vertically')} onClick={() => edit({ type: 'flip', axis: 'v' })}><FlipVertical2 className="w-4 h-4" /></Button>
              {params.crop && <Button size="sm" variant="ghost" onClick={() => edit({ type: 'crop', crop: null })}>{t('photoEditor.crop.clear', 'Clear crop')}</Button>}
            </div>
          </Section>

          <Section
            title={t('photoEditor.sections.light', 'Light')}
            action={<Button size="sm" variant="ghost" leftIcon={<Wand2 className="w-4 h-4" />} onClick={auto}>{t('photoEditor.actions.auto', 'Auto')}</Button>}
          >
            {LIGHT.map(slider)}
          </Section>

          <Section title={t('photoEditor.sections.colour', 'Colour')}>
            {COLOUR.map(slider)}
            <Switch checked={params.bw} onChange={(value) => edit({ type: 'bw', value })} label={t('photoEditor.sliders.bw', 'Black & white')} size="sm" />
          </Section>

          <Section title={t('photoEditor.sections.detail', 'Detail')}>
            {DETAIL.map(slider)}
            {(backend === 'canvas' || backend === 'webgl') && <p className="text-xs text-muted">{t('photoEditor.detailNoPreview', 'This browser shows clarity and sharpening only in the saved photo.')}</p>}
          </Section>

          {raw && (
            <RawSection eventId={eventId} onChanged={onChanged} onDeveloped={session.takeServerState}>
              {slider('nr')}
            </RawSection>
          )}

          <PresetsSection params={params} onApply={(preset) => edit({ type: 'apply', params: preset, parts: ['tone'] })} />

          <div className="border-t border-line pt-4">
            <Button size="sm" variant="ghost" leftIcon={<RotateCcw className="w-4 h-4" />} onClick={() => edit({ type: 'resetAll' })} disabled={isIdentity(params)}>
              {t('photoEditor.actions.reset', 'Reset to original')}
            </Button>
          </div>
          </fieldset>
        </aside>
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
