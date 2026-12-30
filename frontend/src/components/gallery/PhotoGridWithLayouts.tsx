import { mobileDownloadDevice } from '../../utils/selectionDownload';
import React, { useState, useEffect, useLayoutEffect, useMemo, useRef, useCallback } from 'react';
import { GallerySecondaryText, useGallerySecondaryText } from '../../hooks/useGalleryText';
import { WelcomeMessageContent } from '../common/WelcomeMessageContent';
import { GalleryEmptyMessage } from './GalleryEmptyMessage';
import { toast as toastify } from 'react-toastify';
import { useTranslation } from 'react-i18next';
import { useArchiveDownload } from '../../contexts/ArchiveDownloadContext';

import type { Photo, DownloadResolutionChoice, GalleryPerson, PhotoCategory, ChapterMarkerStyle } from '../../types';
import { useDownloadPhoto } from '../../hooks/useGallery';
import { isPhotoDownloadPending } from '../../hooks/usePhotoDownloadPending';
import { PhotoLightbox } from './PhotoLightbox';
import { useTileClickOrigin, type LightboxOrigin } from './hooks/useTileClickOrigin';
import { DownloadResolutionModal } from './DownloadResolutionModal';
import { analyticsService } from '../../services/analytics.service';
import { useTheme } from '../../contexts/ThemeContext';
import { useDownloadQuota } from '../../contexts/DownloadQuotaContext';
import { useDownloadChoice } from '../../contexts/DownloadChoiceContext';
import { isDownloadLimitError, showDownloadLimitReached, type QuotaPhoto } from '../../utils/downloadLimit';
import type { LightboxPhotoChangeHandler } from './photoLink';

// Import all layouts
import {
  GridGalleryLayout,
  MasonryGalleryLayout,
  CarouselGalleryLayout,
  TimelineGalleryLayout,
  MosaicGalleryLayout,
  GalleryPremiumLayout,
  GalleryStoryLayout,
  GalleryFolioLayout,
} from './layouts';
import { isFullPageLayout as isFullPage, layoutOwnsLightbox as ownsLightbox } from './layouts/fullPageLayouts';
import { HeroHeader } from './HeroHeader';
import type { HeaderStyleType, HeroDividerStyle } from '../../types/theme.types';

/**
 * A narrowed grid's least height (issue 2785): a screen, so a filter that
 * leaves a row or nothing cannot make the page shorter than the place the
 * guest scrolled to. svh, so the phone's collapsing toolbar does not change it.
 */
const NARROWED_MIN_HEIGHT: React.CSSProperties = { minHeight: '100svh' };

/** How far down the sticky gallery header and toolbar reach, in px from the viewport top. */
function stickyTopOffset(): number {
  let bottom = 0;
  document.querySelectorAll<HTMLElement>('.gallery-header, .gallery-toolbar').forEach((el) => {
    const style = getComputedStyle(el);
    if (style.position !== 'sticky' && style.position !== 'fixed') return;
    const rect = el.getBoundingClientRect();
    // Stuck where its own `top` puts it: the toolbar sticks below the header
    // (GalleryToolbar), not at 0 (codex review).
    const stuckAt = parseFloat(style.top);
    if (rect.top <= 1 || (Number.isFinite(stuckAt) && Math.abs(rect.top - stuckAt) <= 1)) {
      bottom = Math.max(bottom, rect.bottom);
    }
  });
  return bottom;
}

interface PhotoGridWithLayoutsProps {
  photos: Photo[];
  slug: string;
  categoryId?: number | string | null;
  // When provided, the hero layout will use this photo
  // instead of deriving from the filtered photo list.
  heroPhotoOverride?: Photo | null;
  // Chapter markers (issue 2548); only the Story layout renders them.
  categories?: PhotoCategory[];
  chapterMarkerStyle?: ChapterMarkerStyle;
  chapterHeroPhotos?: Photo[];
  isSelectionMode?: boolean;
  selectedPhotos?: Set<number>;
  onSelectionChange?: (photos: Set<number>) => void;
  onToggleSelectionMode?: () => void;
  eventName?: string;
  eventLogo?: string | null;
  eventDate?: string | null;
  expiresAt?: string | null;
  feedbackEnabled?: boolean;
  allowDownloads?: boolean;
  // Resolution picker choices (#858). Empty/absent = no picker, download
  // straight at the gallery's standard size.
  downloadChoices?: DownloadResolutionChoice[];
  downloadStandard?: string;
  protectionLevel?: 'basic' | 'standard' | 'enhanced' | 'maximum';
  useCanvasRendering?: boolean;
  enableDevtoolsProtection?: boolean;
  feedbackOptions?: {
    allowLikes?: boolean;
    allowFavorites?: boolean;
    allowRatings?: boolean;
    allowComments?: boolean;
    allowReactions?: boolean;
    requireNameEmail?: boolean;
  };
  onFeedbackChange?: (toggledPhotoId?: number) => void;
  // Hero logo customization options
  heroLogoVisible?: boolean;
  heroLogoSize?: 'small' | 'medium' | 'large' | 'xlarge';
  heroLogoPosition?: 'top' | 'center' | 'bottom';
  // Header style (decoupled from layout)
  headerStyle?: HeaderStyleType;
  heroDividerStyle?: HeroDividerStyle;
  // Hero image anchor position (#162) – keyword or "X% Y%" focal point
  heroImageAnchor?: string;
  // Studio name + website for the hero logo link (branding settings).
  companyName?: string;
  websiteUrl?: string;
  // Welcome message (per-event) for layouts that display it
  welcomeMessage?: string;
  // Logout callback for full-page layouts
  onLogout?: () => void;
  // Customer-portal galleries: the way back to the account (full-page layouts)
  showBackToAccount?: boolean;
  onManageGallery?: () => void;
  clientModeBusy?: boolean;
  // Guest upload for full-page layouts (they have no gallery header)
  onUploadClick?: () => void;
  // Client visibility controls (#172)
  isClient?: boolean;
  onToggleVisibility?: (photoId: number, currentVisibility: string) => void;
  // Mirror of the admin original-filename toggle (#508). When true, the
  // lightbox bottom toolbar surfaces each photo's original camera name.
  showOriginalFilename?: boolean;
  // People in this gallery (#1074) — forwarded to the lightbox so it can
  // show "In this photo: …". Undefined when the feature is off.
  people?: GalleryPerson[];
  onSelectPerson?: (personId: number) => void;
  /**
   * Suppress the "no photos found" message (#1160). A gallery whose photos all
   * live in folders has an empty root grid while its folder tiles sit directly
   * above — printing "no photos" there contradicts the tiles. Only the message
   * is suppressed: the full-page layouts render their hero, title, logout and
   * download controls from inside this component, so unmounting it would strip
   * the whole gallery shell.
   */
  suppressEmptyState?: boolean;
  /** The scope has photos, but the search or filters leave none on screen. */
  emptyIsFiltered?: boolean;
  /**
   * The search or filters leave fewer photos than the scope holds (issue
   * 2785). The grid then keeps at least a screen of height, so the page does
   * not shrink under the guest and the browser does not pull the view back
   * up to the hero.
   */
  narrowed?: boolean;
  /** #1160: event-wide count + whole-gallery download for layout chrome. */
  eventPhotoCount?: number;
  onDownloadEverything?: () => void;
  // Copyable filename list (issue 1733, A3d): the selection, or the viewer's
  // favourites when nothing is selected. Hidden at zero. The full-page
  // layouts render the button; the others get it from the gallery toolbar.
  onCopyFilenames?: () => void;
  copyFilenamesCount?: number;
  /** Premium / Story nav heart — see BaseGalleryLayoutProps. */
  likedOnly?: boolean;
  onToggleLikedOnly?: () => void;
  /** Link to a single photo (issue 1733) — see BaseGalleryLayoutProps. */
  openPhotoId?: number | null;
  /** After the photos, before a full-page layout's footer (issue 1562). */
  afterGrid?: React.ReactNode;
  /** Above the photos of a full-page layout (feature toolbox, issues 2355 and 2543). */
  beforeGrid?: React.ReactNode | ((shownPhotos: Photo[]) => React.ReactNode);
  /**
   * Below the hero header and the welcome message, above the photos of the
   * other layouts: the folder navigation (issue 2504), which would otherwise
   * sit above the hero.
   */
  afterHero?: React.ReactNode;
  onLightboxPhotoChange?: LightboxPhotoChangeHandler;
  /**
   * The container's event-wide id lookup, so the download limit prices the
   * whole selection: a search or filter applied after selecting hides
   * photos, it does not unselect them, and they are still downloaded.
   */
  photosForIds?: (ids: number[]) => QuotaPhoto[];
  /** Videos first (issue 2263) — see BaseGalleryLayoutProps. */
  videosFirst?: boolean;
}

export const PhotoGridWithLayouts: React.FC<PhotoGridWithLayoutsProps> = ({
  photos,
  videosFirst = false,
  suppressEmptyState = false,
  emptyIsFiltered = false,
  narrowed = false,
  eventPhotoCount,
  onDownloadEverything,
  onCopyFilenames,
  copyFilenamesCount = 0,
  likedOnly = false,
  onToggleLikedOnly,
  openPhotoId,
  onLightboxPhotoChange,
  photosForIds,
  afterGrid,
  beforeGrid,
  afterHero,
  slug,
  categoryId,
  heroPhotoOverride,
  categories,
  chapterMarkerStyle,
  chapterHeroPhotos,
  isSelectionMode: parentSelectionMode,
  selectedPhotos: parentSelectedPhotos,
  feedbackEnabled,
  feedbackOptions,
  onFeedbackChange,
  allowDownloads = true,
  downloadChoices,
  downloadStandard,
  protectionLevel = 'standard',
  useCanvasRendering = false,
  enableDevtoolsProtection = false,
  onSelectionChange,
  onToggleSelectionMode: parentToggleSelectionMode,
  eventName,
  eventLogo,
  eventDate,
  expiresAt,
  heroLogoVisible = true,
  heroLogoSize = 'medium',
  heroLogoPosition = 'top',
  headerStyle,
  heroDividerStyle = 'wave',
  heroImageAnchor = 'center',
  companyName,
  websiteUrl,
  welcomeMessage,
  onLogout,
  showBackToAccount,
  onManageGallery,
  clientModeBusy,
  onUploadClick,
  isClient = false,
  onToggleVisibility,
  showOriginalFilename = false,
  people,
  onSelectPerson,
}) => {
  // Bilingual mode (issue 2550): a welcome written only in the second language still shows.
  const secondaryWelcome = useGallerySecondaryText().welcome;
  const archives = useArchiveDownload();
  const { t } = useTranslation();
  const { theme } = useTheme();
  const [selectedPhotoIndex, setSelectedPhotoIndex] = useState<number | null>(null);
  const [openFeedbackInitially, setOpenFeedbackInitially] = useState<boolean>(false);
  const [localSelectedPhotos, setLocalSelectedPhotos] = useState<Set<number>>(new Set());
  const [localSelectionMode, setLocalSelectionMode] = useState(false);
  // Non-null while the resolution picker is open (#858); holds the ids it applies to.
  const [resolutionPickerIds, setResolutionPickerIds] = useState<number[] | null>(null);
  const downloadPhotoMutation = useDownloadPhoto();
  
  // Use parent state if provided, otherwise use local state
  const selectedPhotos = parentSelectedPhotos ?? localSelectedPhotos;
  const isSelectionMode = parentSelectionMode ?? localSelectionMode;
  const setSelectedPhotos = onSelectionChange ?? setLocalSelectedPhotos;
  // Leaving selection mode drops the selection, as the gallery's own toggle does.
  const toggleSelectionMode = parentToggleSelectionMode ?? (() => {
    if (localSelectionMode) setSelectedPhotos(new Set());
    setLocalSelectionMode(!localSelectionMode);
  });

  // Clear selection when category changes
  useEffect(() => {
    setSelectedPhotos(new Set());
  }, [categoryId, setSelectedPhotos]);

  // The photo a layout-owned lightbox (Gallery Premium / Story) is on, as it
  // reports it; null while that lightbox is closed.
  const lightboxPhotoIdRef = useRef<number | null>(null);

  // The tile a click opened the lightbox from, for it to grow out of; null
  // when it opened any other way.
  const takeTileOrigin = useTileClickOrigin();
  const [lightboxOrigin, setLightboxOrigin] = useState<LightboxOrigin | null>(null);

  const handlePhotoClick = (index: number) => {
    setOpenFeedbackInitially(false);
    setLightboxOrigin(takeTileOrigin());
    setSelectedPhotoIndex(index);
    if (photos[index]) onLightboxPhotoChange?.(photos[index].id, 'open');
  };

  const handleOpenWithFeedback = (index: number) => {
    setOpenFeedbackInitially(true);
    setLightboxOrigin(takeTileOrigin());
    setSelectedPhotoIndex(index);
    if (photos[index]) onLightboxPhotoChange?.(photos[index].id, 'open');
  };

  const handleLightboxClose = () => {
    setSelectedPhotoIndex(null);
    onLightboxPhotoChange?.(null, 'close');
  };

  // Gallery Premium and Gallery Story mount their own lightbox and report
  // its moves through this wrapper, so the id it is on is known here too.
  const layoutOwnsLightbox = ownsLightbox(theme.galleryLayout);
  // The full-page layouts draw their own page, their empty state included.
  const fullPage = isFullPage(theme.galleryLayout);
  // They render that empty state themselves; the key remounts them when the
  // list empties or fills, so their own lightbox state goes with it as it
  // did when this component returned its empty message instead.
  // Not for a search or filter that left nothing (issue 2543): those layouts
  // keep their shell then, with the feature toolbox in it, so its open filter
  // panel and its focus stay put while the guest changes the filter back.
  const layoutKey = fullPage && photos.length === 0 && !emptyIsFiltered ? 'empty' : 'photos';
  // The remount drops whatever had focus in the old layout: the empty
  // state's upload button once the first upload's refetch fills the gallery.
  // A control marked `data-gallery-focus="<role>"` hands focus to the new
  // layout's control with the same role rather than to <body>. Read during
  // render, while the old layout (and the focused control) is still in the
  // document.
  const renderedLayoutKeyRef = useRef(layoutKey);
  const refocusRoleRef = useRef<string | null>(null);
  if (renderedLayoutKeyRef.current !== layoutKey) {
    renderedLayoutKeyRef.current = layoutKey;
    refocusRoleRef.current = (document.activeElement as HTMLElement | null)
      ?.closest?.('[data-gallery-focus]')?.getAttribute('data-gallery-focus') ?? null;
  }
  useEffect(() => {
    const role = refocusRoleRef.current;
    if (!role) return;
    refocusRoleRef.current = null;
    document.querySelector<HTMLElement>(`[data-gallery-focus="${role}"]`)?.focus();
  }, [layoutKey]);
  const reportLayoutLightbox: LightboxPhotoChangeHandler = (photoId, reason) => {
    lightboxPhotoIdRef.current = reason === 'close' ? null : photoId;
    onLightboxPhotoChange?.(photoId, reason);
  };

  // The list emptied under an open lightbox (unliking the last Liked photo,
  // a filter change): this component returns its empty state, or remounts
  // a full-page layout into its own, and the lightbox unmounts without a close, leaving
  // `?photo=` and the pushed history entry behind. Report the close here.
  // Only the EMPTY list: while photos remain, the lightbox clamps onto a
  // neighbour in an effect of its own and reports that step a render later;
  // closing from here first would shut it on a list that still has photos.
  useEffect(() => {
    if (photos.length > 0) return;
    if (layoutOwnsLightbox) {
      if (lightboxPhotoIdRef.current === null) return;
      lightboxPhotoIdRef.current = null;
      onLightboxPhotoChange?.(null, 'close');
      return;
    }
    if (selectedPhotoIndex === null) return;
    handleLightboxClose();
    // handleLightboxClose is recreated every render; the inputs that matter
    // are the list and whether a lightbox is open.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [photos, selectedPhotoIndex, layoutOwnsLightbox]);

  // Link to a single photo (issue 1733): the URL asks for a photo — open on
  // it, or close on null. Only against `photos`, the list this viewer sees;
  // an id not in it opens nothing. Re-runs when the list changes so a deep
  // link resolves once the container has switched folder or cleared filters.
  useEffect(() => {
    if (openPhotoId === undefined) return;
    if (openPhotoId === null) {
      setSelectedPhotoIndex(null);
      return;
    }
    const index = photos.findIndex((photo) => photo.id === openPhotoId);
    if (index >= 0) {
      setOpenFeedbackInitially(false);
      // No tile to grow from. A lightbox a click already opened (and this
      // link only mirrors) read its origin on open and keeps it.
      setLightboxOrigin(null);
      setSelectedPhotoIndex(index);
    }
  }, [openPhotoId, photos]);

  const handlePhotoSelect = (photoId: number) => {
    // Auto-enable selection mode when selecting via checkbox
    if (!isSelectionMode) {
      if (parentToggleSelectionMode) {
        parentToggleSelectionMode();
      } else {
        setLocalSelectionMode(true);
      }
    }
    const newSelected = new Set(selectedPhotos);
    if (newSelected.has(photoId)) {
      newSelected.delete(photoId);
    } else {
      newSelected.add(photoId);
    }
    setSelectedPhotos(newSelected);
  };

  // Download limit (issue 1560).
  const downloadQuota = useDownloadQuota();
  const downloadChoice = useDownloadChoice();
  // Priced by id, not by what is on screen: the selection can hold photos a
  // search hides, and the download sends them all. Without the container's
  // lookup, an id this list lacks counts as a new download.
  const quotaPhotosFor = useCallback((ids: number[]): QuotaPhoto[] => {
    if (photosForIds) return photosForIds(ids);
    const byId = new Map(photos.map((photo) => [photo.id, photo]));
    return ids.map((id) => byId.get(id) ?? { id });
  }, [photos, photosForIds]);
  const selectedPhotoList = useMemo(
    () => quotaPhotosFor(Array.from(selectedPhotos)),
    [quotaPhotosFor, selectedPhotos]
  );

  const handleDownload = (photo: Photo, e: React.MouseEvent) => {
    e.stopPropagation();
    // Issue 2043: a repeated tap while this photo is still being prepared.
    if (isPhotoDownloadPending(photo.id)) return;
    // Download limit (issue 1560): say why instead of sending a request the
    // server is bound to refuse.
    if (!downloadQuota.canDownload(photo)) {
      showDownloadLimitReached({ remaining: 0 });
      return;
    }

    // The download menu (issue 1733, E2) asks for a size first where the
    // gallery offers one.
    downloadChoice.choose(photo, (resolution) => {
      // Track individual photo download
      analyticsService.trackDownload(photo.id, slug, false);

      downloadPhotoMutation.mutate({
        slug,
        photoId: photo.id,
        filename: photo.filename,
        resolution,
        isVideo: photo.media_type === 'video',
      });
    });
  };


  const selectAll = () => {
    setSelectedPhotos(new Set(photos.map(p => p.id)));
  };

  // Issue 1716: a layout's own "select all" over the photos it currently
  // shows (a search may hide some), in one write.
  const selectMany = (photoIds: number[]) => {
    if (!isSelectionMode) {
      if (parentToggleSelectionMode) parentToggleSelectionMode();
      else setLocalSelectionMode(true);
    }
    setSelectedPhotos(new Set([...selectedPhotos, ...photoIds]));
  };

  const deselectAll = () => {
    setSelectedPhotos(new Set());
  };

  const handleDownloadSelected = async () => {
    if (selectedPhotos.size === 0) return;
    const ids = Array.from(selectedPhotos);
    // Download limit (issue 1560): the selection stays, so the guest can
    // trim it to what is left.
    if (!downloadQuota.allows(selectedPhotoList)) {
      showDownloadLimitReached({ remaining: downloadQuota.remaining ?? 0 });
      return;
    }

    // Resolution picker (#858): when the gallery offers a choice, hand off to
    // the modal — it drives the job build and does the download itself.
    if (downloadChoices && downloadChoices.length > 1) {
      setResolutionPickerIds(ids);
      return;
    }

    if (!mobileDownloadDevice()) toastify.info(t('gallery.downloading', { count: ids.length }));

    // Over the server's per-download cap the selection stays too, to trim.
    let keepSelection = true;
    try {
      if (!await archives.downloadSelectedPhotos(slug, ids, { deviceChoices: true })) return;
      keepSelection = false;
      analyticsService.trackGalleryEvent('bulk_download', { gallery: slug, photo_count: ids.length });
    } catch (error) {
      // A download-limit refusal keeps the selection, as the pre-check
      // above does, so the guest can trim it to what is left; so does a
      // selection over the server's per-download cap.
      keepSelection = true;
      if (!isDownloadLimitError(error)) toastify.error(t('gallery.downloadError'));
    } finally {
      if (!keepSelection) {
        setSelectedPhotos(new Set());
        if (parentToggleSelectionMode) {
          parentToggleSelectionMode();
        } else {
          setLocalSelectionMode(false);
        }
      }
    }
  };

  // Determine if we should show hero header (decoupled from layout)
  const effectiveHeaderStyle = headerStyle || theme.headerStyle;
  const showHeroHeader = effectiveHeaderStyle === 'hero';

  // A filter that narrows the grid while the guest is deep in it (issue
  // 2785, codex review): the minimum height keeps the page from collapsing,
  // but the few photos left, or the empty message, start a screen above the
  // place the browser clamps to. When none of them is in view any more, the
  // results' top goes just under the sticky header and toolbar. Only then: a
  // grid that still shows its photos (a live refresh, a filter near the top)
  // is not moved.
  const narrowedRef = useRef<HTMLDivElement>(null);
  // Once narrowed, the grid keeps its screen of height while it stays
  // mounted (codex review): clearing a filter in a small gallery otherwise
  // made the page shorter at once, as more results came back into a short
  // grid, and the browser clamped the view up to the hero. A gallery never
  // filtered gets no extra height; a new scope remounts the grid.
  const [heldHeight, setHeldHeight] = useState(false);
  useEffect(() => { if (narrowed) setHeldHeight(true); }, [narrowed]);
  const keepsHeight = narrowed || heldHeight;
  // The results last seen: only a change of them moves the view, not a new
  // array with the same photos (a refresh after an unrelated upload).
  const lastResultKey = useRef<string | null>(null);
  useLayoutEffect(() => {
    const resultKey = photos.map((p) => p.id).join(',');
    // The first results of a mount are no change: a folder switch remounts
    // the grid and scrolls to the top itself (codex review).
    const changed = lastResultKey.current !== null && resultKey !== lastResultKey.current;
    lastResultKey.current = resultKey;
    const box = narrowedRef.current;
    if (!changed || !narrowed || !box) return;
    const boxRect = box.getBoundingClientRect();
    if (boxRect.height === 0) return; // not laid out (hidden, or a test DOM)
    const offset = stickyTopOffset();
    const content = box.lastElementChild ?? box;
    if (content.getBoundingClientRect().bottom > offset) return;
    window.scrollTo({ top: window.scrollY + boxRect.top - offset });
  }, [narrowed, photos]);

  // Hero and welcome message, above the grid and above the empty message
  // alike: leaving them out of the empty one made the page lose the hero's
  // height whenever a filter found nothing, which threw the guest's view
  // around (issue 2785).
  const heroAndWelcome = (
    <>
        {/* Hero Header - shown when headerStyle is 'hero' (skip for full-page layouts with integrated hero) */}
        {showHeroHeader && !fullPage && (
          <HeroHeader
            photos={photos}
            slug={slug}
            eventName={eventName}
            eventLogo={eventLogo}
            eventDate={eventDate}
            expiresAt={expiresAt}
            heroPhotoOverride={heroPhotoOverride}
            heroLogoVisible={heroLogoVisible}
            heroLogoSize={heroLogoSize}
            heroLogoPosition={heroLogoPosition}
            dividerStyle={heroDividerStyle}
            heroImageAnchor={heroImageAnchor}
            companyName={companyName}
            websiteUrl={websiteUrl}
          />
        )}

        {/* Welcome Message - shown for non-fullpage layouts when set */}
        {!fullPage && (welcomeMessage || secondaryWelcome) && (
          <div className="mb-6 px-4 py-3 rounded-lg bg-card-theme/50 border border-border-theme text-center">
            <div className="text-sm text-muted-theme" data-welcome-message="">
              <WelcomeMessageContent source={welcomeMessage} />
              <GallerySecondaryText kind="welcome" />
            </div>
          </div>
        )}
    </>
  );

  // The full-page layouts render their own empty state (with the upload
  // button and their way back from a filter), so only the others stop here.
  if (photos.length === 0 && !fullPage) {
    // Suppressed (#1160): a folder-only root has folder tiles above proving the
    // gallery isn't empty, so the message would contradict them.
    if (!suppressEmptyState) {
      // The folder navigation stays (issue 2504): a search that matches no
      // photo here must not take away the way into the other folders.
      return (
        <>
          {/* Above an empty filter result only: a gallery with nothing left
              in it at all has no current hero to show (codex review). */}
          {emptyIsFiltered && heroAndWelcome}
          {afterHero}
          <div ref={narrowedRef} className="text-center py-12" style={emptyIsFiltered ? NARROWED_MIN_HEIGHT : undefined}>
            <GalleryEmptyMessage filtered={emptyIsFiltered} />
          </div>
        </>
      );
    }
  }

  // Get the current layout from theme
  const galleryLayout = theme.galleryLayout || 'grid';
  
  // Select the appropriate layout component
  const layoutProps = {
    photos,
    videosFirst,
    // Forwarded so the full-bleed layouts, which render their OWN
    // noPhotosFound return, don't contradict the folder tiles above them on a
    // folder-only root (#1160).
    suppressEmptyState,
    emptyIsFiltered,
    eventPhotoCount,
    onDownloadEverything,
    onCopyFilenames,
    copyFilenamesCount,
    likedOnly,
    onToggleLikedOnly,
    afterGrid,
    beforeGrid,
    slug,
    // Face data (#1074) must reach the full-page layouts too — they render
    // their OWN lightbox rather than the one below, so without this the
    // "In this photo" chips silently vanish on gallery-premium and
    // gallery-story even when the feature is fully enabled.
    people,
    onSelectPerson,
    // Full-page layouts own their bulk-download control, so the resolution
    // picker has to reach them too (#858) — otherwise premium/story galleries
    // silently skip the choice the admin enabled.
    downloadChoices,
    onPickResolution: (ids: number[]) => setResolutionPickerIds(ids),
    onPhotoClick: handlePhotoClick,
    onOpenPhotoWithFeedback: handleOpenWithFeedback,
    // Link to a single photo (issue 1733): the full-page layouts mount their
    // own lightbox, so the URL contract has to reach them as well.
    openPhotoId,
    onLightboxPhotoChange: reportLayoutLightbox,
    onFeedbackChange: onFeedbackChange,
    onDownload: handleDownload,
    heroPhotoOverride,
    // Issue 1709: the Story layout reads its grid mode from the theme's
    // gallerySettings, defaulting to the original fixed tiles.
    storyGridMode: theme.gallerySettings?.storyGridMode,
    storyShowFilenames: theme.gallerySettings?.storyShowFilenames === true,
    storyFooterTitle: theme.gallerySettings?.storyFooterTitle,
    storyFooterText: theme.gallerySettings?.storyFooterText,
    // Gallery Folio's cover crops around the event's hero focal point.
    heroImageAnchor,
    categories,
    chapterMarkerStyle,
    chapterHeroPhotos,
    selectedPhotos,
    allowDownloads,
    protectionLevel,
    useCanvasRendering,
    isSelectionMode,
    onPhotoSelect: handlePhotoSelect,
    onSelectAll: selectAll,
    onDeselectAll: deselectAll,
    // Issue 1716: the Story layout renders its own selection controls and
    // must drive the same mode, selection and download path as this toolbar.
    onToggleSelectionMode: toggleSelectionMode,
    onSelectMany: selectMany,
    onDownloadSelected: handleDownloadSelected,
    selectionQuotaPhotos: selectedPhotoList,
    eventName,
    eventLogo,
    eventDate,
    expiresAt,
    feedbackEnabled,
    feedbackOptions,
    heroLogoVisible,
    heroLogoSize,
    heroLogoPosition,
    welcomeMessage,
    onLogout,
    showBackToAccount,
    onManageGallery,
    clientModeBusy,
    onUploadClick,
    isClient,
    onToggleVisibility,
    showOriginalFilename,
  };

  let LayoutComponent;
  switch (galleryLayout) {
    case 'masonry':
      LayoutComponent = MasonryGalleryLayout;
      break;
    case 'carousel':
      LayoutComponent = CarouselGalleryLayout;
      break;
    case 'timeline':
      LayoutComponent = TimelineGalleryLayout;
      break;
    case 'mosaic':
      LayoutComponent = MosaicGalleryLayout;
      break;
    case 'gallery-premium':
      LayoutComponent = GalleryPremiumLayout;
      break;
    case 'gallery-story':
      LayoutComponent = GalleryStoryLayout;
      break;
    case 'gallery-folio':
      LayoutComponent = GalleryFolioLayout;
      break;
    default:
      LayoutComponent = GridGalleryLayout;
  }

  return (
    <>
      {heroAndWelcome}

      {!fullPage && afterHero}

      {/* Render the selected layout, keyed by `layoutKey` (see above). The
          wrapper is always there, so narrowing never remounts the layout; the
          full-page layouts place their own grid and keep their own height. */}
      {fullPage ? (
        <LayoutComponent key={layoutKey} {...layoutProps} />
      ) : (
        <div ref={narrowedRef} style={keepsHeight ? NARROWED_MIN_HEIGHT : undefined}>
          <LayoutComponent key={layoutKey} {...layoutProps} />
        </div>
      )}
      {/* Full-page layouts place it themselves, ahead of their footer. */}
      {!fullPage && afterGrid}

      {/* Lightbox - skip for the layouts that have their own */}
      {selectedPhotoIndex !== null && !layoutOwnsLightbox && (
        <PhotoLightbox
          photos={photos}
          initialIndex={selectedPhotoIndex}
          onClose={handleLightboxClose}
          slug={slug}
          feedbackEnabled={feedbackEnabled || false}
          allowDownloads={allowDownloads}
          protectionLevel={protectionLevel}
          useCanvasRendering={useCanvasRendering}
          enableDevtoolsProtection={enableDevtoolsProtection}
          initialShowFeedback={openFeedbackInitially}
          onFeedbackChange={onFeedbackChange}
          showOriginalFilename={showOriginalFilename}
          people={people}
          onSelectPerson={onSelectPerson}
          onCurrentPhotoChange={(photoId) => onLightboxPhotoChange?.(photoId, 'step')}
          openOrigin={lightboxOrigin}
        />
      )}

      {/* Download size picker (#858) — drives the job build and the download. */}
      {resolutionPickerIds && downloadChoices && (
        <DownloadResolutionModal
          slug={slug}
          choices={downloadChoices}
          standardResolution={downloadStandard}
          photoIds={resolutionPickerIds}
          quotaPhotos={quotaPhotosFor(resolutionPickerIds)}
          onClose={() => setResolutionPickerIds(null)}
          // Only a download handed over ends the selection. Cancelling, a
          // failed build or a download-limit refusal keeps it to retry or
          // trim, as the direct download path does.
          onDownloaded={() => {
            setSelectedPhotos(new Set());
            // A layout's Download All opens the picker outside selection
            // mode too; the parent's toggle would switch it on.
            if (!isSelectionMode) return;
            if (parentToggleSelectionMode) {
              parentToggleSelectionMode();
            } else {
              setLocalSelectionMode(false);
            }
          }}
        />
      )}
    </>
  );
};
