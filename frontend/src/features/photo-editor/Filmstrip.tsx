/**
 * The editor's filmstrip (issue 2619), as in Lightroom: every photo of the
 * gallery in a strip under the picture, the open one marked, each with the
 * state of its edit. A photo picked there is opened the way previous and
 * next open one (the open photo is saved first). The strip keeps the open
 * photo in view.
 */
import React, { useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import type { AdminPhoto } from '../../services/photos.service';
import { PhotoThumb, tileLabel, useStatusLabels } from './PhotoThumb';

interface FilmstripProps {
  photos: AdminPhoto[];
  currentId: number;
  onPick: (photoId: number) => void;
}

export const Filmstrip: React.FC<FilmstripProps> = ({ photos, currentId, onPick }) => {
  const { t } = useTranslation();
  const labels = useStatusLabels();
  const listRef = useRef<HTMLOListElement>(null);
  useEffect(() => {
    const tile = listRef.current?.querySelector<HTMLElement>(`[data-photo-id="${currentId}"]`);
    // jsdom has no scrolling.
    tile?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  }, [currentId, photos.length]);
  return (
    <nav aria-label={t('photoEditor.filmstrip.label', 'Filmstrip')} className="shrink-0 border-t border-line bg-shell">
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
