/**
 * The editor's filmstrip (issue 2619), as in Lightroom: every photo of the
 * gallery in a strip under the picture, the open one marked, each with the
 * state of its edit. A photo picked there is opened the way previous and
 * next open one (the open photo is saved first). The strip keeps the open
 * photo in view.
 *
 * A chevron on its top edge collapses it to a thin handle that brings it
 * back. That is the same switch as the toolbar's button and T: one choice,
 * kept per browser.
 */
import React, { useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronDown, ChevronUp } from 'lucide-react';
import type { AdminPhoto } from '../../services/photos.service';
import { PhotoThumb, tileLabel, useStatusLabels } from './PhotoThumb';

interface FilmstripProps {
  photos: AdminPhoto[];
  currentId: number;
  onPick: (photoId: number) => void;
  /** Shown, or collapsed to its handle. */
  open: boolean;
  onToggle: () => void;
}

const EDGE_BUTTON = 'flex items-center gap-1 rounded-t-md border border-b-0 border-line bg-shell px-2 text-xs text-muted hover:text-heading focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--ui-accent-strong)]';

export const Filmstrip: React.FC<FilmstripProps> = ({ photos, currentId, onPick, open, onToggle }) => {
  const { t } = useTranslation();
  const labels = useStatusLabels();
  const listRef = useRef<HTMLOListElement>(null);
  useEffect(() => {
    const tile = listRef.current?.querySelector<HTMLElement>(`[data-photo-id="${currentId}"]`);
    // jsdom has no scrolling.
    tile?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  }, [currentId, photos.length, open]);
  if (!open) {
    return (
      <div className="relative h-2 shrink-0 border-t border-line bg-shell">
        <button
          type="button"
          aria-expanded="false"
          aria-label={t('photoEditor.filmstrip.show', 'Show filmstrip')}
          title={t('photoEditor.filmstrip.show', 'Show filmstrip')}
          onClick={onToggle}
          className={`absolute bottom-full left-1/2 h-4 -translate-x-1/2 ${EDGE_BUTTON}`}
        >
          <ChevronUp className="h-3.5 w-3.5" aria-hidden="true" />
        </button>
      </div>
    );
  }
  return (
    <nav aria-label={t('photoEditor.filmstrip.label', 'Filmstrip')} className="relative shrink-0 border-t border-line bg-shell">
      <button
        type="button"
        aria-expanded="true"
        aria-label={t('photoEditor.filmstrip.hide', 'Hide filmstrip')}
        title={t('photoEditor.filmstrip.hide', 'Hide filmstrip')}
        onClick={onToggle}
        className={`absolute bottom-full left-1/2 z-10 h-4 -translate-x-1/2 ${EDGE_BUTTON}`}
      >
        <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
      </button>
      <ol ref={listRef} className="flex gap-1.5 overflow-x-auto px-3 py-2">
        {photos.map((photo) => {
          const current = photo.id === currentId;
          return (
            <li key={photo.id} className="shrink-0">
              <button
                type="button"
                data-photo-id={photo.id}
                aria-current={current ? 'true' : undefined}
                aria-label={tileLabel(photo, labels)}
                title={photo.original_filename || photo.filename}
                onClick={() => { if (!current) onPick(photo.id); }}
                className={`block h-16 w-16 overflow-hidden rounded-md border-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--ui-accent-strong)] ${current ? 'border-accent-strong' : 'border-transparent opacity-80 hover:opacity-100'}`}
              >
                <PhotoThumb photo={photo} compact />
              </button>
            </li>
          );
        })}
      </ol>
    </nav>
  );
};
