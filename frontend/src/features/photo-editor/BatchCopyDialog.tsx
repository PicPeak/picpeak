import React, { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Check } from 'lucide-react';
import { Button, Modal, Notice } from '../../components/common';
import type { AdminPhoto } from '../../services/photos.service';
import { photoEditorService } from '../../services/photoEditor.service';
import type { EditParams } from './editMath';
import { BATCH_SIZE } from './limits';
import { notify } from './notify';
import { PhotoThumb, tileLabel, useStatusLabels } from './PhotoThumb';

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

/** One photo of the list, with the state of its edit; its thumbnail loads as it comes into view. */
const Tile: React.FC<{ photo: AdminPhoto; chosen: boolean; onToggle: () => void }> = ({ photo, chosen, onToggle }) => {
  const labels = useStatusLabels();
  return (
    <button
      type="button"
      aria-pressed={chosen}
      aria-label={tileLabel(photo, labels)}
      onClick={onToggle}
      className={`relative block w-full aspect-square overflow-hidden rounded-lg border-2 ${chosen ? 'border-accent' : 'border-line'}`}
      title={photo.filename}
    >
      <PhotoThumb photo={photo} />
      {chosen && (
        <span className="absolute top-1 right-1 rounded-full bg-accent-strong text-accent-fg p-0.5">
          <Check className="w-3.5 h-3.5" />
        </span>
      )}
    </button>
  );
};

/**
 * What a copy can take, and what it takes unless asked: light, colour and
 * detail. Masks and the retouch are off by default, as in Lightroom: a mask
 * is placed in each photo's own frame, and spots and red eyes belong to one
 * photo (a copy suits a burst of the same scene only).
 */
export type CopyPart = 'tone' | 'geometry' | 'masks' | 'retouch';
export const COPY_PARTS: CopyPart[] = ['tone', 'geometry', 'masks', 'retouch'];
export const DEFAULT_COPY_PARTS: Record<CopyPart, boolean> = { tone: true, geometry: false, masks: false, retouch: false };

export function useCopyPartLabels(): Record<CopyPart, string> {
  const { t } = useTranslation();
  return {
    tone: t('photoEditor.batch.tone', 'Light, colour and detail'),
    geometry: t('photoEditor.batch.geometry', 'Crop and rotation'),
    masks: t('photoEditor.batch.masks', 'Masks'),
    retouch: t('photoEditor.batch.retouch', 'Spot removal and red eye'),
  };
}

/** What copying masks or the retouch means, said once they are ticked. */
export const CopyPartNotes: React.FC<{ parts: Record<CopyPart, boolean> }> = ({ parts }) => {
  const { t } = useTranslation();
  if (!parts.masks && !parts.retouch) return null;
  return (
    <Notice tone="info" size="sm">
      {t('photoEditor.batch.localNote', 'Masks, spots and red eyes are copied to the same place in each photo, not on the same subject: they suit a series of the same scene. They replace what the photos had of them.')}
    </Notice>
  );
};

/** Copy the open photo's settings to other photos of the gallery, like Lightroom's sync. */
export const BatchCopyDialog: React.FC<BatchCopyDialogProps> = ({ open, onClose, eventId, photos, sourceId, params, onQueued }) => {
  const { t } = useTranslation();
  const targets = useMemo(() => photos.filter((p) => !isVideo(p) && p.id !== sourceId), [photos, sourceId]);
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [parts, setParts] = useState<Record<CopyPart, boolean>>(DEFAULT_COPY_PARTS);
  const partLabels = useCopyPartLabels();
  const [busy, setBusy] = useState(false);
  useEffect(() => { if (open) setSelected(new Set()); }, [open]);

  const toggle = (id: number) => setSelected((prev) => {
    const next = new Set(prev);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  });
  const chosenParts = COPY_PARTS.filter((part) => parts[part]);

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
          {COPY_PARTS.map((part) => (
            <label key={part} className="flex items-center gap-2 text-sm text-body">
              <input
                type="checkbox"
                checked={parts[part]}
                onChange={(e) => setParts((prev) => ({ ...prev, [part]: e.target.checked }))}
                className="w-4 h-4 accent-[var(--ui-accent-strong)]"
              />
              {partLabels[part]}
            </label>
          ))}
        </fieldset>
        {parts.geometry && (
          <Notice tone="info" size="sm">
            {t('photoEditor.batch.geometryNote', 'The crop is copied as a share of each photo, so photos of another shape are cropped differently.')}
          </Notice>
        )}
        <CopyPartNotes parts={parts} />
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
        <ul className="grid grid-cols-5 lg:grid-cols-6 gap-2" aria-label={t('photoEditor.batch.photos', 'Photos')}>
          {targets.map((photo) => (
            <li key={photo.id}>
              <Tile photo={photo} chosen={selected.has(photo.id)} onToggle={() => toggle(photo.id)} />
            </li>
          ))}
        </ul>
      </div>
    </Modal>
  );
};
