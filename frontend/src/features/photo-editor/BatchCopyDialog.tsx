import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Check } from 'lucide-react';
import { Badge, Button, Modal, Notice } from '../../components/common';
import { AdminAuthenticatedImage } from '../../components/admin/AdminAuthenticatedImage';
import type { AdminPhoto } from '../../services/photos.service';
import { photoEditorService, type EditPart } from '../../services/photoEditor.service';
import type { EditParams } from './editMath';
import { BATCH_SIZE } from './limits';
import { notify } from './notify';

interface BatchCopyDialogProps {
  open: boolean;
  onClose: () => void;
  eventId: number;
  /** The gallery's photos; videos are left out. */
  photos: AdminPhoto[];
  /** The photo the settings come from, not offered as a target. */
  sourceId: number;
  params: EditParams;
  /** Called once the copy is queued; the editor shows the progress. */
  onQueued: (photoIds: number[]) => void;
}

const isVideo = (photo: AdminPhoto) => photo.media_type === 'video' || String(photo.mime_type || '').startsWith('video/');
// A tile's thumbnail is fetched once it is within this distance of the list's visible part.
const NEAR_VIEW = '200px';

/**
 * One photo of the list. Its thumbnail is loaded when the tile comes into
 * view: a large gallery would otherwise fetch every thumbnail at once.
 */
const Tile: React.FC<{ photo: AdminPhoto; chosen: boolean; editedLabel: string; onToggle: () => void }> = ({ photo, chosen, editedLabel, onToggle }) => {
  const ref = useRef<HTMLButtonElement>(null);
  const [inView, setInView] = useState(typeof IntersectionObserver === 'undefined');
  useEffect(() => {
    const tile = ref.current;
    if (inView || !tile) return undefined;
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) setInView(true);
    }, { rootMargin: NEAR_VIEW });
    observer.observe(tile);
    return () => observer.disconnect();
  }, [inView]);
  return (
    <button
      ref={ref}
      type="button"
      aria-pressed={chosen}
      aria-label={photo.edited ? `${photo.filename}, ${editedLabel}` : photo.filename}
      onClick={onToggle}
      className={`relative block w-full aspect-square overflow-hidden rounded-lg border-2 bg-inset ${chosen ? 'border-accent' : 'border-line'}`}
      title={photo.filename}
    >
      {inView && photo.thumbnail_url && (
        <AdminAuthenticatedImage src={photo.thumbnail_url} alt={photo.filename} className="w-full h-full object-cover" />
      )}
      {photo.edited && <span className="absolute bottom-1 left-1"><Badge tone="warning">{editedLabel}</Badge></span>}
      {chosen && (
        <span className="absolute top-1 right-1 rounded-full bg-accent-strong text-accent-fg p-0.5">
          <Check className="w-3.5 h-3.5" />
        </span>
      )}
    </button>
  );
};

/** Copy the open photo's settings to other photos of the gallery (issue 2619), like Lightroom's sync. */
export const BatchCopyDialog: React.FC<BatchCopyDialogProps> = ({ open, onClose, eventId, photos, sourceId, params, onQueued }) => {
  const { t } = useTranslation();
  const targets = useMemo(() => photos.filter((p) => !isVideo(p) && p.id !== sourceId), [photos, sourceId]);
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [parts, setParts] = useState<Record<EditPart, boolean>>({ tone: true, geometry: false });
  const [busy, setBusy] = useState(false);
  useEffect(() => { if (open) setSelected(new Set()); }, [open]);

  const toggle = (id: number) => setSelected((prev) => {
    const next = new Set(prev);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  });
  const chosenParts = (Object.keys(parts) as EditPart[]).filter((part) => parts[part]);

  // What the copy replaces: the chosen photos that have an edit of their own.
  const overwritten = targets.filter((p) => p.edited && selected.has(p.id)).length;
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const submit = async () => {
    setBusy(true);
    const ids = [...selected];
    let queued = 0;
    const skipped: number[] = [];
    const sent: number[] = [];
    try {
      // The server takes BATCH_SIZE photos a request; more go in parts.
      for (let start = 0; start < ids.length; start += BATCH_SIZE) {
        const part = ids.slice(start, start + BATCH_SIZE);
        setProgress({ done: start, total: ids.length });
        const result = await photoEditorService.copyTo(eventId, part, params, chosenParts);
        queued += result.queued;
        skipped.push(...result.skipped);
        sent.push(...part);
      }
      notify.success(t('photoEditor.batch.queued', { count: queued, defaultValue: 'Settings copied to {{count}} photos' }));
      onClose();
    } catch (error) {
      notify.failure(error, t('common.error'));
    } finally {
      // The parts that went out are queued, also when a later one failed.
      if (sent.length) onQueued(sent.filter((id) => !skipped.includes(id)));
      setProgress(null);
      setBusy(false);
    }
  };

  return (
    <Modal
      open={open}
      // A copy on its way is not left: its parts would go out behind a closed dialog.
      onClose={busy ? () => {} : onClose}
      closeOnBackdrop={!busy}
      size="xl"
      className="ui-dark"
      title={t('photoEditor.batch.title', 'Copy settings to photos')}
      description={t('photoEditor.batch.description', 'The chosen settings replace those parts of each photo’s edit. Previews update in the background.')}
      footer={(
        <>
          <Button variant="secondary" disabled={busy} onClick={onClose}>{t('common.cancel', 'Cancel')}</Button>
          <Button variant="primary" isLoading={busy} disabled={!selected.size || !chosenParts.length} onClick={submit}>
            {t('photoEditor.batch.submit', { count: selected.size, defaultValue: 'Copy to {{count}} photos' })}
          </Button>
        </>
      )}
    >
      <div className="space-y-4">
        <fieldset className="flex flex-wrap gap-4">
          <legend className="sr-only">{t('photoEditor.batch.parts', 'Settings to copy')}</legend>
          {(['tone', 'geometry'] as EditPart[]).map((part) => (
            <label key={part} className="flex items-center gap-2 text-sm text-body">
              <input
                type="checkbox"
                checked={parts[part]}
                onChange={(e) => setParts((prev) => ({ ...prev, [part]: e.target.checked }))}
                className="w-4 h-4 accent-[var(--ui-accent-strong)]"
              />
              {part === 'tone'
                ? t('photoEditor.batch.tone', 'Light, colour and detail')
                : t('photoEditor.batch.geometry', 'Crop and rotation')}
            </label>
          ))}
        </fieldset>
        {parts.geometry && (
          <Notice tone="info" size="sm">
            {t('photoEditor.batch.geometryNote', 'The crop is copied as a share of each photo, so photos of another shape are cropped differently.')}
          </Notice>
        )}
        <div className="flex flex-wrap items-center gap-2">
          <Button size="sm" variant="ghost" onClick={() => setSelected(new Set(targets.map((p) => p.id)))}>
            {t('photoEditor.batch.selectAll', 'Select all')}
          </Button>
          <Button size="sm" variant="ghost" onClick={() => setSelected(new Set())}>
            {t('photoEditor.batch.selectNone', 'Select none')}
          </Button>
          <span className="text-sm text-muted">
            {t('photoEditor.batch.selected', { count: selected.size, defaultValue: '{{count}} selected' })}
          </span>
          {progress && (
            <span className="text-sm text-muted" role="status">
              {t('photoEditor.batch.progress', { done: progress.done, total: progress.total, defaultValue: 'Copying… {{done}} of {{total}}' })}
            </span>
          )}
        </div>
        {overwritten > 0 && (
          <Notice tone="warning" size="sm">
            {t('photoEditor.batch.overwrites', { count: overwritten, defaultValue: '{{count}} of the chosen photos already have an edit. The copied settings replace those parts of it.' })}
          </Notice>
        )}
        <ul className="grid grid-cols-3 sm:grid-cols-5 lg:grid-cols-6 gap-2" aria-label={t('photoEditor.batch.photos', 'Photos')}>
          {targets.map((photo) => (
            <li key={photo.id}>
              <Tile photo={photo} chosen={selected.has(photo.id)} editedLabel={t('photoEditor.batch.edited', 'Edited')} onToggle={() => toggle(photo.id)} />
            </li>
          ))}
        </ul>
      </div>
    </Modal>
  );
};
