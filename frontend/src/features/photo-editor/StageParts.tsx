/**
 * What lies over a stage's picture in the editor and on the second display
 * alike (issue 2619): each pane's label and markings, and what the stage
 * says while a photo loads or cannot be shown.
 */
import React from 'react';
import { useTranslation } from 'react-i18next';
import { Loader2 } from 'lucide-react';
import { Button } from '../../components/common';
import type { EditParams, Size } from './editMath';
import { MarkingsOverlay } from './MarkingsView';
import type { Marking } from './markings';
import type { ViewMode } from './renderer';
import type { PhotoEditSession } from './usePhotoEditSession';
import type { Pane, Rect } from './viewLayout';

export const px = (rect: Rect): React.CSSProperties => ({ left: rect.x, top: rect.y, width: rect.width, height: rect.height });

interface PaneOverlaysProps {
  pane: Pane;
  /** Two pictures are shown: each says which it is. */
  comparing: boolean;
  /** Guests' drawings to lay over the picture (none while they are switched off), and the one to stand out. */
  markings: Marking[];
  highlighted: number | null;
  params: EditParams;
  base: Size | null;
  mode: ViewMode;
}

export const PaneOverlays: React.FC<PaneOverlaysProps> = ({ pane, comparing, markings, highlighted, params, base, mode }) => {
  const { t } = useTranslation();
  return (
    <>
      {comparing && pane.clip.width > 0 && pane.clip.height > 0 && (
        <span className="pointer-events-none absolute m-2 rounded-md bg-shell px-2 py-1 text-xs text-heading" style={{ left: pane.clip.x, top: pane.clip.y }}>
          {pane.before ? t('photoEditor.compare.before', 'Before') : t('photoEditor.compare.after', 'After')}
        </span>
      )}
      {markings.length > 0 && base && (
        // Cut off with the picture: at the pane's edge and at a split's divider.
        <div className="pointer-events-none absolute overflow-hidden" style={px(pane.clip)}>
          <div className="absolute" style={{ left: pane.image.x - pane.clip.x, top: pane.image.y - pane.clip.y, width: pane.image.width, height: pane.image.height }}>
            <MarkingsOverlay markings={markings} highlighted={highlighted} params={params} base={base} mode={mode} aspect={pane.image.width / Math.max(1, pane.image.height)} />
          </div>
        </div>
      )}
    </>
  );
};

/** A photo on its way (a RAW's develop takes a few seconds), or one that could not be loaded. */
export const StageStatus: React.FC<{ session: PhotoEditSession }> = ({ session }) => {
  const { t } = useTranslation();
  if (session.loadState === 'loading') {
    return (
      <div role="status" aria-label={t('photoEditor.loading', 'Loading photo…')} className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-2 text-sm text-body">
        <Loader2 className="h-6 w-6 animate-spin" />
        <span>{session.developing ? t('photoEditor.loadingRaw', 'Developing the RAW preview. This takes a few seconds…') : t('photoEditor.loading', 'Loading photo…')}</span>
      </div>
    );
  }
  if (session.loadState === 'error') {
    return (
      <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 text-sm">
        <p className="text-danger-text">{session.stale
          ? t('photoEditor.staleError', 'This photo was changed and its new state could not be read. Load it again before editing it.')
          : t('photoEditor.loadError', 'The photo could not be loaded for editing.')}</p>
        <Button size="sm" variant="secondary" onClick={session.retry}>{t('photoEditor.retryLoad', 'Try again')}</Button>
      </div>
    );
  }
  return null;
};
