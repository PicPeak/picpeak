/**
 * The photo editor's footer (issue 2619): what the server is still doing
 * with saved edits, read from the photo rows the event page polls, and the
 * edits it could not apply, with what failed and a retry.
 */
import React, { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '../../components/common';
import type { AdminPhoto } from '../../services/photos.service';
import { photoEditorService } from '../../services/photoEditor.service';
import { BATCH_SIZE } from './limits';
import { notify } from './notify';

// The footer names this many failed photos, then "…".
const NAMED = 3;

interface EditorFooterProps {
  eventId: number;
  photos: AdminPhoto[];
  /** How the preview is drawn ('webgl2', 'webgl', 'canvas'); '' before the first photo is shown. */
  backend: string;
  /** A retry was asked for: the photo rows are stale. */
  onChanged: () => void;
}

export const EditorFooter: React.FC<EditorFooterProps> = ({ eventId, photos, backend, onChanged }) => {
  const { t } = useTranslation();
  const { pending, failed } = useMemo(() => ({
    pending: photos.filter((row) => !row.edit_failed && ((row.edit_rev ?? 0) > (row.edit_applied_rev ?? 0) || !!row.edit_recovering)),
    failed: photos.filter((row) => row.edit_failed),
  }), [photos]);
  const [retrying, setRetrying] = useState(false);
  const retry = async () => {
    setRetrying(true);
    try {
      const ids = failed.map((row) => row.id);
      for (let start = 0; start < ids.length; start += BATCH_SIZE) {
        await photoEditorService.retry(eventId, ids.slice(start, start + BATCH_SIZE));
      }
      onChanged();
    } catch (error) {
      notify.failure(error, t('common.error'));
    } finally {
      setRetrying(false);
    }
  };

  // What failed, when it is the same for all of them.
  const step = failed.length && failed.every((row) => row.edit_error === failed[0].edit_error) ? failed[0].edit_error : null;
  const one = failed.length === 1;
  const reason = step === 'render'
    ? (one ? t('photoEditor.status.reason.renderOne', 'the edited photo could not be rendered.') : t('photoEditor.status.reason.renderMany', 'their edited photos could not be rendered.'))
    : step === 'renditions'
      ? (one ? t('photoEditor.status.reason.renditionsOne', 'its previews could not be rebuilt.') : t('photoEditor.status.reason.renditionsMany', 'their previews could not be rebuilt.'))
      : step === 'develop'
        ? (one
          ? t('photoEditor.status.reason.developOne', 'its RAW develop needs LibRaw (dcraw_emu), which is not installed on the server.')
          : t('photoEditor.status.reason.developMany', 'their RAW develop needs LibRaw (dcraw_emu), which is not installed on the server.'))
        : step === 'retouch'
          ? (one
            ? t('photoEditor.status.reason.retouchOne', 'a heal or clone spot covers too much of it to be worked out on the server; make the spot smaller or split it into shorter strokes.')
            : t('photoEditor.status.reason.retouchMany', 'a heal or clone spot covers too much of them to be worked out on the server; make the spots smaller or split them into shorter strokes.'))
          : null;
  const names = failed.slice(0, NAMED).map((row) => row.original_filename || row.filename).join(', ') + (failed.length > NAMED ? ', …' : '');
  const said = one
    ? t('photoEditor.status.failedOne', { name: names, defaultValue: '{{name}} could not be updated' })
    : t('photoEditor.status.failedMany', { count: failed.length, names, defaultValue: '{{count}} photos could not be updated ({{names}})' });

  return (
    <footer className="flex flex-wrap items-center gap-x-4 gap-y-1 border-t border-line bg-shell px-4 py-1.5 text-xs text-muted" aria-live="polite">
      <span>{pending.length
        ? t('photoEditor.status.pending', { count: pending.length, defaultValue: 'Updating previews and downloads for {{count}} photos…' })
        : t('photoEditor.status.idle', 'Guests see the saved edit; the original file stays untouched.')}</span>
      {failed.length > 0 && (
        <span className="flex items-center gap-2 text-danger-text">
          <span>{reason ? `${said}: ${reason}` : `${said}.`}</span>
          <Button size="sm" variant="ghost" isLoading={retrying} onClick={() => void retry()}>{t('photoEditor.status.retry', 'Retry')}</Button>
        </span>
      )}
      {backend && <span className="ml-auto">{t(`photoEditor.status.backend.${backend}`)}</span>}
    </footer>
  );
};
