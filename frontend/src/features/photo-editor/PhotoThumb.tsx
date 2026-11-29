/**
 * A photo of the gallery as a small tile (issue 2619): the filmstrip, the
 * grid and the batch copy show it. Its thumbnail is fetched once the tile
 * comes near the visible part of its list (a large gallery would otherwise
 * fetch every one at once); its badges say where the photo's edit stands.
 */
import React, { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { AlertTriangle, Aperture, Loader2, PencilLine } from 'lucide-react';
import { Badge } from '../../components/common';
import { AdminAuthenticatedImage } from '../../components/admin/AdminAuthenticatedImage';
import type { AdminPhoto } from '../../services/photos.service';

// A tile's thumbnail is fetched once it is within this distance of the list's visible part.
const NEAR_VIEW = '200px';

export type EditStatus = 'failed' | 'applying' | 'developed' | 'edited';

/** Where a photo's edit stands, most pressing first: failed, being applied, RAW developed, edited. */
export function editStatuses(photo: AdminPhoto): EditStatus[] {
  const statuses: EditStatus[] = [];
  if (photo.edit_failed) statuses.push('failed');
  else if ((photo.edit_rev ?? 0) > (photo.edit_applied_rev ?? 0) || photo.edit_recovering) statuses.push('applying');
  if (photo.edit_developed) statuses.push('developed');
  if (photo.edited && !photo.edit_developed) statuses.push('edited');
  return statuses;
}

export function useStatusLabels(): Record<EditStatus, string> {
  const { t } = useTranslation();
  return {
    failed: t('photoEditor.status.failed', 'Render failed'),
    applying: t('photoEditor.status.applying', 'Being applied'),
    developed: t('photoEditor.status.developed', 'RAW developed'),
    edited: t('photoEditor.status.edited', 'Edited'),
  };
}

const ICONS: Record<EditStatus, React.ReactNode> = {
  failed: <AlertTriangle className="h-3 w-3" />,
  applying: <Loader2 className="h-3 w-3 animate-spin" />,
  developed: <Aperture className="h-3 w-3" />,
  edited: <PencilLine className="h-3 w-3" />,
};
const ICON_TONES: Record<EditStatus, string> = {
  failed: 'bg-danger-soft text-danger-text',
  applying: 'bg-info-soft text-info-text',
  developed: 'bg-accent-strong text-accent-fg',
  edited: 'bg-warning-soft text-warning-text',
};
const BADGE_TONES: Record<EditStatus, 'danger' | 'info' | 'accent' | 'warning'> = {
  failed: 'danger', applying: 'info', developed: 'accent', edited: 'warning',
};

/** The photo's name and statuses as one label, for a tile's button. */
export function tileLabel(photo: AdminPhoto, labels: Record<EditStatus, string>): string {
  return [photo.original_filename || photo.filename, ...editStatuses(photo).map((status) => labels[status])].join(', ');
}

interface PhotoThumbProps {
  photo: AdminPhoto;
  /** Icons only (the filmstrip), or badges with words (the grid). */
  compact?: boolean;
  className?: string;
}

/** The thumbnail and its status badges, to put in a button. */
export const PhotoThumb: React.FC<PhotoThumbProps> = ({ photo, compact = false, className = '' }) => {
  const labels = useStatusLabels();
  const ref = useRef<HTMLSpanElement>(null);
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
  const statuses = editStatuses(photo);
  const name = photo.original_filename || photo.filename;
  return (
    <span ref={ref} className={`relative block h-full w-full overflow-hidden bg-inset ${className}`}>
      {inView && photo.thumbnail_url && (
        <AdminAuthenticatedImage src={photo.thumbnail_url} alt={name} className="h-full w-full object-cover" />
      )}
      {statuses.length > 0 && (
        <span className={`absolute flex gap-0.5 ${compact ? 'bottom-0.5 left-0.5' : 'bottom-1 left-1 flex-wrap'}`}>
          {statuses.map((status) => (compact ? (
            <span key={status} title={labels[status]} className={`flex h-4 w-4 items-center justify-center rounded-full ${ICON_TONES[status]}`}>{ICONS[status]}</span>
          ) : (
            <Badge key={status} tone={BADGE_TONES[status]}>{labels[status]}</Badge>
          )))}
        </span>
      )}
    </span>
  );
};
