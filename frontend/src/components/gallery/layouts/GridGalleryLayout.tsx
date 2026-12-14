import React from 'react';
import { MessageSquare, Star, Heart, Bookmark, Video } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { useTheme } from '../../../contexts/ThemeContext';
import { PhotoCard } from '../PhotoCard';
import { firstLookAboveChips } from '../GalleryTileBadges';
import { ClientVisibilityToggle, isHiddenFromGuests } from '../ClientVisibilityToggle';
import { FeedbackIdentityModal } from '../../gallery/FeedbackIdentityModal';
import { feedbackService } from '../../../services/feedback.service';
import type { BaseGalleryLayoutProps } from './BaseGalleryLayout';
import type { Photo } from '../../../types';
import type { GalleryLayoutSettings } from '../../../types/theme.types';
import { useLazyBands } from './lazyBands';
import { densityColumnDelta, useGridDensity, type GridDensity } from '../gridDensity';
import { WINDOW_MIN_PHOTOS } from './rowWindow';
import { GRID_TILE_ATTR, useGridWindow } from './gridWindow';
import { useViewerLikes } from './optimisticLikes';
import { feedbackLockKind } from '../../../utils/feedbackLock';
import { CollageChip } from './TileChips';

interface GridPhotoProps {
  photo: Photo;
  isSelected: boolean;
  isSelectionMode: boolean;
  onClick: () => void;
  onDownload: (e: React.MouseEvent) => void;
  onToggleSelect: () => void;
  animationType?: string;
  allowDownloads?: boolean;
  slug?: string;
  feedbackEnabled?: boolean;
  feedbackOptions?: {
    allowLikes?: boolean;
    allowFavorites?: boolean;
    allowRatings?: boolean;
    allowComments?: boolean;
    requireNameEmail?: boolean;
  };
  savedIdentity?: { name: string; email: string } | null;
  onRequireIdentity?: (action: 'like', photoId: number) => void;
  onIdentitySaved?: (identity: { name: string; email: string }) => void;
  onQuickComment?: () => void;
  onFeedbackChange?: (toggledPhotoId?: number) => void;
  // Immediate UI like state and callback
  liked?: boolean;
  onLikeSuccess?: () => void;
  onLikeRefused?: () => void;
  /** The client's hide/show button (#172), when the viewer is the client. */
  visibilityToggle?: React.ReactNode;
  /** Dim the photo: the client hid it from guests. */
  dimmed?: boolean;
}

const GridPhoto: React.FC<GridPhotoProps> = ({
  photo,
  isSelected,
  isSelectionMode,
  onClick,
  onDownload,
  onToggleSelect,
  animationType = 'fade',
  allowDownloads = true,
  slug,
  feedbackEnabled = false,
  feedbackOptions,
  savedIdentity,
  onRequireIdentity,
  onIdentitySaved,
  onQuickComment,
  onFeedbackChange,
  liked = false,
  onLikeSuccess,
  onLikeRefused,
  visibilityToggle,
  dimmed = false,
}) => {
  const bands = useLazyBands();
  const { t } = useTranslation();

  const animationClass = animationType === 'scale'
    ? 'transition-transform duration-300 hover:scale-105'
    : animationType === 'fade'
    ? 'transition-opacity duration-300'
    : '';
  // Each chip follows guest feedback and its own setting: likes, ratings,
  // favorites or comments left over from before a switch was turned off are
  // not shown (issue 2777).
  const likesOn = feedbackEnabled && Boolean(feedbackOptions?.allowLikes);
  const likeCount = likesOn ? (photo.like_count ?? 0) : 0;
  const likedShown = likesOn && liked;
  const averageRating = feedbackEnabled && feedbackOptions?.allowRatings ? (photo.average_rating ?? 0) : 0;
  const favoriteCount = feedbackEnabled && feedbackOptions?.allowFavorites ? (photo.favorite_count ?? 0) : 0;
  const commentCount = feedbackEnabled && feedbackOptions?.allowComments ? (photo.comment_count ?? 0) : 0;

  const isVideo = (photo.media_type === 'video') ||
    (photo.mime_type && photo.mime_type.startsWith('video/')) ||
    photo.type === 'video';

  // Feedback indicators own the bottom-left corner (one row higher on a
  // collage); the first-look pill sits above them (issue 1562).
  const hasIndicators = commentCount > 0 || averageRating > 0 || likeCount > 0 || likedShown || favoriteCount > 0;
  // One row up over a collage's chip, and over a video's label (codex review:
  // with the favorite badge the row reaches the label on a phone tile).
  const indicatorsLifted = photo.type === 'collage' || Boolean(isVideo);
  const firstLookRows = hasIndicators ? (indicatorsLifted ? 2 : 1) : 0;

  return (
    <PhotoCard
      photo={photo}
      firstLookClassName={firstLookAboveChips(firstLookRows)}
      isSelected={isSelected}
      isSelectionMode={isSelectionMode}
      onClick={onClick}
      onDownload={onDownload}
      onToggleSelect={onToggleSelect}
      className={`photo-card relative group cursor-pointer aspect-square ${animationClass}`}
      lazy
      /*
       * Pre-load band (#1287). Grid was the only lazy layout passing no
       * `inViewRootMargin`, so PhotoCard ran the observer at the
       * IntersectionObserver default of 0px with threshold 0.1 — a tile could
       * not begin loading until a tenth of it was already on screen. The
       * gallery owner's description of the symptom is that exact shape:
       * spinning the wheel outran loading by ~50 images, then it caught up.
       *
       * Viewport-relative rather than a fixed 100px like Justified: a phone
       * and a 4K desktop scroll past very different amounts of grid per
       * gesture, and a band tuned to one is wrong for the other.
       *
       * `%`, not `vh` — rootMargin only accepts px and percentages, and an
       * IntersectionObserver constructed with a vh value throws. A percentage
       * resolves against the root's own box, so 100% is one viewport height
       * of lead in each direction, which is what vh would have meant.
       */
      inViewRootMargin={bands.load}
      /*
       * Release band (#1287). The pre-load band above fixed tiles arriving
       * late; it did nothing about tiles never leaving. Every tile scrolled
       * past kept its object URL — and, where image protection is on, a
       * full-resolution canvas that the browser is not allowed to evict — for
       * the life of the page. On a several-hundred-photo gallery that grows
       * monotonically, which is the shape a memory-constrained browser
       * discards the tab over.
       *
       * Three viewport heights, against a one-viewport load band: a tile has
       * to travel two further viewport heights after it stops loading before
       * it is released, so ordinary scrolling never crosses both edges.
       * Thumbnails are served `private, max-age=1800`, so coming back costs a
       * cache hit rather than a round trip.
       *
       * Safe because the skeleton here is `aspect-square`, which holds the
       * tile's box exactly whether or not the image is mounted, so releasing
       * shifts nothing. Every other grid layout sizes its tile the same way,
       * from the stored dimensions, and releases with the same bands
       * (issue 1733).
       */
      releaseRootMargin={bands.keep}
      /*
       * Issue 1733: a released tile still costs style, layout and paint on
       * every scroll frame — 500 skeletons are still 500 boxes. With
       * `content-visibility: auto` the browser skips all three for tiles
       * outside its own (viewport-sized) proximity band and treats them as
       * empty. That is only safe when the box does not depend on the
       * contents, which `aspect-square` with the grid's column width
       * guarantees; no `contain-intrinsic-size` is needed because width and
       * aspect ratio already give a definite height. Not on Mosaic: inside
       * CSS columns Safari mis-balances the columns of skipped content.
       */
      style={{ contentVisibility: 'auto' }}
      fadeInWhenVisible={animationType === 'fade'}
      skeletonClassName="skeleton bg-border-token aspect-square w-full rounded-lg"
      imageProps={{
        src: photo.thumbnail_url || photo.url,
        alt: photo.filename,
        // The image only, not the tile, so the toggle and the chips stay at
        // full strength (issue 1992).
        className: `w-full h-full object-cover rounded-lg${dimmed ? ' opacity-40' : ''}`,
        loading: 'lazy',
        isGallery: true,
        slug,
        onProtectionViolation: (violationType: string) => {
          console.warn(`Protection violation on grid photo ${photo.id}: ${violationType}`);
        },
      }}
      overlayBaseClassName="absolute inset-0 bg-black/40 transition-opacity duration-200 rounded-lg flex items-center justify-center gap-2"
      allowDownloads={allowDownloads}
      feedbackEnabled={feedbackEnabled}
      feedbackOptions={feedbackOptions}
      slug={slug}
      onQuickComment={onQuickComment}
      onFeedbackChange={onFeedbackChange}
      liked={liked}
      onLikeSuccess={onLikeSuccess}
      onLikeRefused={onLikeRefused}
      savedIdentity={savedIdentity}
      onRequireIdentity={onRequireIdentity}
      onIdentitySaved={onIdentitySaved}
      checkboxTestId
      topLeftControl={visibilityToggle}
    >
      {/* Feedback Indicators (always visible, bottom-left). Show like immediately when user liked */}
      {hasIndicators && (
        // Decorative: lifted over a video's label the row can reach the
        // tile's rating stars, which keep their clicks (codex review).
        <div className={`absolute ${indicatorsLifted ? 'bottom-8' : 'bottom-2'} left-2 flex items-center gap-1 z-10 pointer-events-none`}>
          {(likeCount > 0 || likedShown) && (
            <span className="inline-flex items-center justify-center w-6 h-6 rounded-full bg-white/90 backdrop-blur-sm" title={t('gallery.tile.liked', 'Liked')}>
              <Heart className="w-3.5 h-3.5 text-danger" fill="currentColor" />
            </span>
          )}
          {favoriteCount > 0 && (
            <span className="inline-flex items-center justify-center w-6 h-6 rounded-full bg-white/90 backdrop-blur-sm" title={t('gallery.favorited', 'Favorited')}>
              <Bookmark className="w-3.5 h-3.5 text-accent" fill="currentColor" />
            </span>
          )}
          {averageRating > 0 && (
            <span className="inline-flex items-center justify-center w-6 h-6 rounded-full bg-white/90 backdrop-blur-sm" title={t('gallery.rated', 'Rated')}>
              <Star className="w-3.5 h-3.5 text-rating" fill="currentColor" />
            </span>
          )}
          {commentCount > 0 && (
            <span className="inline-flex items-center justify-center w-6 h-6 rounded-full bg-white/90 backdrop-blur-sm" title={t('gallery.commented', 'Commented')}>
              <MessageSquare className="w-3.5 h-3.5 text-accent" fill="currentColor" />
            </span>
          )}
        </div>
      )}

      {isVideo && (
        <div className="absolute bottom-2 right-2">
          <span className="px-2 py-1 bg-black/60 text-white text-xs rounded flex items-center gap-1">
            <Video className="w-3 h-3" />
            {t('common.video', 'Video')}
          </span>
        </div>
      )}

      {photo.type === 'collage' && <CollageChip corner="right" />}
    </PhotoCard>
  );
};

/**
 * The grid's columns and gaps from the theme. Shared with the delivery
 * placeholders (issue 1562), which have to line up with the real tiles above
 * them. The grid-cols classes are safelisted in tailwind.config, up to 12 —
 * hence the cap once the viewer's density (issue 1733, E4) adds a column.
 */
export function gridGeometryClass(gallerySettings: GalleryLayoutSettings, density: GridDensity = 'default'): string {
  const columns = gallerySettings.gridColumns || { mobile: 2, tablet: 3, desktop: 4 };
  const spacing = gallerySettings.spacing || 'normal';
  const scale = gallerySettings.thumbnailScale || 'md';

  const scaleOffsets: Record<string, number> = { xs: 3, sm: 1, md: 0, lg: -1, xl: -2 };
  const delta = densityColumnDelta(density);
  const applyScale = (cols: number) => Math.min(12, Math.max(1, cols + (scaleOffsets[scale] ?? 0) + delta));
  const spacingClass = spacing === 'tight' ? 'gap-2' : spacing === 'relaxed' ? 'gap-6' : 'gap-4';

  return `grid ${spacingClass}
    grid-cols-${applyScale(columns.mobile)}
    sm:grid-cols-${applyScale(columns.tablet)}
    lg:grid-cols-${applyScale(columns.desktop)}
    xl:grid-cols-${applyScale(columns.desktop + 1)}`;
}

export const GridGalleryLayout: React.FC<BaseGalleryLayoutProps> = ({
  photos,
  slug,
  onPhotoClick,
  onOpenPhotoWithFeedback,
  onFeedbackChange,
  onDownload,
  selectedPhotos = new Set(),
  isSelectionMode = false,
  onPhotoSelect,
  allowDownloads = true,
  feedbackEnabled = false,
  feedbackOptions,
  isClient = false,
  onToggleVisibility
}) => {
  const { theme } = useTheme();
  const gallerySettings = theme.gallerySettings || {};
  const animation = gallerySettings.photoAnimation || 'fade';
  const density = useGridDensity();

  const [showIdentityModal, setShowIdentityModal] = React.useState(false);
  const [pendingAction, setPendingAction] = React.useState<null | { type: 'like'; photoId: number }>(null);
  // The server's is_liked from every payload, with the viewer's own toggles
  // held until a payload confirms them (issue 2561).
  const [likedPhotoIds, toggleLiked, likeSettled, likeFailed] = useViewerLikes(photos, onFeedbackChange, slug);
  const [savedIdentity, setSavedIdentity] = React.useState<{ name: string; email: string } | null>(null);

  const gridClass = `photo-grid ${gridGeometryClass(gallerySettings, density)}`;

  // A large gallery mounts only the rows near the viewport (issue 2193).
  const gridRef = React.useRef<HTMLDivElement>(null);
  const { tiles, before, after } = useGridWindow(gridRef, photos, photos.length >= WINDOW_MIN_PHOTOS);

  return (
    <div ref={gridRef} className={gridClass}>
      {before > 0 && <div aria-hidden="true" style={{ gridColumn: '1 / -1', height: before }} />}
      {tiles.map(({ photo, index }) => {
        return (
          <div key={photo.id} className="relative" {...{ [GRID_TILE_ATTR]: '' }}>
            <GridPhoto
              photo={photo}
              isSelected={selectedPhotos.has(photo.id)}
              isSelectionMode={isSelectionMode}
              onClick={() => onPhotoClick(index)}
              onToggleSelect={() => onPhotoSelect && onPhotoSelect(photo.id)}
              onDownload={(e) => onDownload(photo, e)}
              animationType={animation}
              allowDownloads={allowDownloads}
              slug={slug}
              feedbackEnabled={feedbackEnabled}
              feedbackOptions={feedbackOptions}
              savedIdentity={savedIdentity}
              onIdentitySaved={setSavedIdentity}
              onRequireIdentity={(action, photoId) => {
                setPendingAction({ type: action, photoId });
                setShowIdentityModal(true);
              }}
              onQuickComment={() => onOpenPhotoWithFeedback && onOpenPhotoWithFeedback(index)}
              onFeedbackChange={likeSettled}
              liked={likedPhotoIds.has(photo.id)}
              // Toggle, not add — like endpoint toggles server-side,
              // so the optimistic UI has to follow suit on click 2 (#590).
              onLikeSuccess={() => toggleLiked(photo.id)}
              onLikeRefused={() => likeFailed(photo.id)}
              // Client visibility toggle (#172) and the dimmed hidden photo.
              visibilityToggle={isClient && onToggleVisibility
                ? <ClientVisibilityToggle photo={photo} onToggle={onToggleVisibility} />
                : undefined}
              dimmed={isClient && Boolean(onToggleVisibility) && isHiddenFromGuests(photo)}
            />
          </div>
        );
      })}
      {after > 0 && <div aria-hidden="true" style={{ gridColumn: '1 / -1', height: after }} />}
      <FeedbackIdentityModal
        isOpen={showIdentityModal}
        onClose={() => { setShowIdentityModal(false); setPendingAction(null); }}
        onSubmit={async (name, email) => {
          setSavedIdentity({ name, email });
          setShowIdentityModal(false);
          if (pendingAction) {
            const isLike = pendingAction.type === 'like';
            // Toggle before the submit, as the tile does: toggling after it
            // would flip a heart a refresh had already confirmed (issue 2561).
            if (isLike) toggleLiked(pendingAction.photoId);
            try {
              await feedbackService.submitFeedback(slug, String(pendingAction.photoId), {
                feedback_type: pendingAction.type,
                guest_name: name,
                guest_email: email,
              });
            } catch (err) {
              if (!isLike || !feedbackLockKind(err)) {
                if (isLike) likeSettled(pendingAction.photoId);
                throw err;
              }
              // Refused by a finished selection: the heart shows the server's state.
              likeFailed(pendingAction.photoId);
              setPendingAction(null);
              return;
            }
            // The row refresh confirms it, as after a tile like.
            if (isLike) likeSettled(pendingAction.photoId);
            setPendingAction(null);
          }
        }}
        feedbackType="like"
      />
    </div>
  );
};
