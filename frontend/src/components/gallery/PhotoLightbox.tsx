import React, { useState, useEffect, useLayoutEffect, useMemo, useRef, useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'react-toastify';
import { useDevToolsProtection } from '../../hooks/useDevToolsProtection';
import { X, ChevronLeft, ChevronRight, Download, ZoomIn, ZoomOut, Minimize2, MessageSquare, Heart, Star, Lock, Loader2, Printer } from 'lucide-react';
import type { Photo, GalleryPerson } from '../../types';
import { useSavePhotoToDevice } from '../../hooks/useGallery';
import { isPhotoDownloadPending, usePhotoDownloadPending } from '../../hooks/usePhotoDownloadPending';
import { AuthenticatedImage } from '../common';
import { useFullResolutionZoom, FullResolutionImage } from './hooks/useFullResolutionZoom';
import { usePublicSettings } from '../../hooks/usePublicSettings';
import { PhotoFeedback } from './PhotoFeedback';
import { guestEditRevision, lightboxImageLongEdge, lightboxImageUrl } from './imageTiers';
import { feedbackService, type ColorLabel, type KeybindMode, type PhotoDecision as Decision } from '../../services/feedback.service';
import { FEEDBACK_SETTINGS_STALE_TIME, useGalleryFeedbackSettings } from '../../hooks/useGalleryFeedbackSettings';
import { PhotoColorLabels } from './PhotoColorLabels';
import { PhotoDecision } from './PhotoDecision';
import { resolveFeedbackKey, colorShortcutHints, isTypingTarget } from '../../utils/feedbackKeybinds';
import { galleryService } from '../../services/gallery.service';
import { analyticsService } from '../../services/analytics.service';
import { FeedbackIdentityModal } from './FeedbackIdentityModal';
import { VideoPlayer } from './VideoPlayer';
import { useGuestIdentityOptional } from '../../contexts/GuestIdentityContext';
import { useDownloadQuota } from '../../contexts/DownloadQuotaContext';
import { useDownloadChoice } from '../../contexts/DownloadChoiceContext';
import { notifyDownloadQuotaChanged, showDownloadLimitReached, videoUnavailableMessage } from '../../utils/downloadLimit';
import { useFeedbackLimitModal } from '../../hooks/useFeedbackLimitModal';
import { usePrintSales } from '../../features/print-sales/PrintSalesContext';
import { isPhotograph } from '../../features/print-sales/shopping';
import { isVideoItem } from '../../utils/mediaCounts';
import { usePhotoSales } from '../../features/photo-sales/PhotoSalesContext';
import { PhotoPurchaseButton } from '../../features/photo-sales/PhotoPurchaseButton';
import { lockBodyScroll } from '../../utils/scrollLock';
import { pushDialogLayer } from '../common/Modal';
import { LightboxFilmStrip, LightboxScrubStandIn } from './LightboxFilmStrip';
import { LightboxOpenGrow, OPEN_FADE_MS } from './LightboxOpenGrow';
import type { LightboxOrigin } from './hooks/useTileClickOrigin';
import { usePhotoLabels } from './PhotoLabels';
import { useLightboxScrub } from './hooks/useLightboxScrub';
import { usePendingAwareImageUrl } from './hooks/usePendingAwareImageUrl';
import { exifLine } from '../../utils/photoExif';
import { useLightboxAnnotation } from './annotation/useLightboxAnnotation';
import { CommentAnnotationContext } from './annotation/CommentAnnotationContext';
import { ImageAnnotationOverlay } from './annotation/ImageAnnotationOverlay';
import { AnnotationToolbar } from './annotation/AnnotationToolbar';
import { LightboxModeSwitch, type LightboxMode } from './annotation/LightboxModeSwitch';
import { PhotoFavorites } from './PhotoFavorites';
import { FavoriteListSwitcher } from './FavoriteListSwitcher';
import { inActiveList, useFavoriteListsOptional } from '../../contexts/FavoriteListsContext';

interface PhotoLightboxProps {
  photos: Photo[];
  initialIndex: number;
  onClose: () => void;
  slug: string;
  feedbackEnabled?: boolean;
  allowDownloads?: boolean;
  protectionLevel?: 'basic' | 'standard' | 'enhanced' | 'maximum';
  useCanvasRendering?: boolean;
  initialShowFeedback?: boolean;
  onFeedbackChange?: (toggledPhotoId?: number) => void;
  enableDevtoolsProtection?: boolean;
  // When true, surface each photo's original camera filename in the
  // bottom toolbar — useful for photographers matching guest selections
  // back to source files (#508). Tied to the admin-side toggle that
  // also drives original-filename downloads (#493).
  showOriginalFilename?: boolean;
  // People in this gallery (#1074). Passed only when the feature is on for
  // the event AND visible to this viewer — an empty list means "scanned,
  // nobody found", which the chips row handles by not rendering.
  people?: GalleryPerson[];
  // Applying a person filter closes the lightbox and filters the grid
  // behind it, so the guest lands on the result rather than paging through
  // the old set.
  onSelectPerson?: (personId: number) => void;
  // The photo on screen, on open and after every step — the host mirrors it
  // to `?photo=` (issue 1733, photoLink.ts).
  onCurrentPhotoChange?: (photoId: number) => void;
  // The grid tile the lightbox was opened from, when it was opened by a
  // click on one: the opening photo grows out of it (useTileClickOrigin).
  openOrigin?: LightboxOrigin | null;
}

// Finger travel before a single-finger touch starts moving the carousel.
const SWIPE_SLOP_PX = 8;

// How far above the media stage's midpoint a video's nav arrows end (issue
// 2263): VideoPlayer's control bar (~84px: p-4, progress bar, button row),
// the 40px arrow and an 8px gap.
const VIDEO_NAV_LIFT_PX = 132;

const touchSpan = (touches: React.TouchList) => Math.hypot(
  touches[1].clientX - touches[0].clientX,
  touches[1].clientY - touches[0].clientY
);

export const PhotoLightbox: React.FC<PhotoLightboxProps> = ({
  photos,
  initialIndex,
  onClose,
  slug,
  feedbackEnabled = false,
  allowDownloads = true,
  protectionLevel = 'standard',
  useCanvasRendering = false,
  initialShowFeedback = false,
  onFeedbackChange,
  enableDevtoolsProtection = false,
  showOriginalFilename = false,
  people,
  onSelectPerson,
  onCurrentPhotoChange,
  openOrigin = null,
}) => {
  const [currentIndex, setCurrentIndex] = useState(initialIndex);
  const [zoom, setZoom] = useState(1);
  const [isDragging, setIsDragging] = useState(false);
  const [dragStart, setDragStart] = useState({ x: 0, y: 0 });
  const [dragOffset, setDragOffset] = useState({ x: 0, y: 0 });
  const photoSales = usePhotoSales();
  const printSales = usePrintSales();
  // Pinch baseline lives in a ref so a burst of touchmoves within one
  // render frame chains off the previous step, not off stale state.
  // isPinching is state because it gates the image's transform transition.
  const pinchRef = useRef<{ distance: number; zoom: number } | null>(null);
  const [isPinching, setIsPinching] = useState(false);
  // Ref (not state) so handleTouchEnd reads the value set by handleTouchStart
  // even when both fire in the same render batch.
  const swipeStartRef = useRef<{ x: number; y: number; t: number } | null>(null);

  // Carousel swipe state. A 3-slide track (prev/current/next) is shifted
  // so the current slide is centered; the user's finger drags the track,
  // and the track snaps to the neighbour or springs back when released.
  // Percentage-based transforms avoid the need to measure the container
  // before the first paint.
  // - 'idle': showing the current slide, no transition
  // - 'dragging': finger is down, track follows the finger (no transition)
  // - 'committing': finger lifted past the threshold, animating to the
  //   neighbouring slot. On transitionend we advance currentIndex and reset.
  // - 'springing': finger lifted below threshold, animating back to center.
  const trackContainerRef = useRef<HTMLDivElement>(null);
  const [dragX, setDragX] = useState(0);
  const [phase, setPhase] = useState<'idle' | 'dragging' | 'committing' | 'springing'>('idle');
  const [commitDirection, setCommitDirection] = useState<-1 | 1>(1);
  const [showFeedback, setShowFeedback] = useState(initialShowFeedback);
  const [isSmallScreen, setIsSmallScreen] = useState<boolean>(typeof window !== 'undefined' ? window.innerWidth < 640 : false);
  const { data: feedbackSettings } = useGalleryFeedbackSettings(slug, {
    staleTime: FEEDBACK_SETTINGS_STALE_TIME,
  });
  // The photo whose slide shows its fallback thumbnail instead of itself.
  const [fallbackPhotoId, setFallbackPhotoId] = useState<Photo['id'] | null>(null);
  // Annotate mode (issue 1733): drawing on the photo for a comment. While it
  // is on, every navigation and zoom gesture below stands down.
  const annotation = useLightboxAnnotation({
    photoId: photos[currentIndex]?.id,
    // Not on a video, and not while the thumbnail stands in for a picture
    // that did not load: the overlay stays off it, so there is nothing to
    // draw on.
    canDraw: photos[currentIndex]?.media_type !== 'video' && fallbackPhotoId !== photos[currentIndex]?.id,
    panelOpen: showFeedback,
    onStart: () => resetZoom(),
    // On a phone the panel covers the photo: step aside to show the drawing.
    onShow: () => { if (isSmallScreen) setShowFeedback(false); },
    // The edit revision the picture on screen shows.
    editRevision: photos[currentIndex] ? guestEditRevision(photos[currentIndex]) : 0,
  });
  const annotating = annotation.drawing;
  const annotationRef = useRef(annotation);
  annotationRef.current = annotation;
  // The bar's two modes (issue 1733): Select (the proofing actions) and,
  // where the event takes drawings with comments, Annotate. A drawing goes
  // with a comment, so Annotate opens the panel that holds the form.
  const annotateOffered = !!feedbackEnabled && !!feedbackSettings?.feedback_enabled
    && !!feedbackSettings?.allow_comments && !!feedbackSettings?.allow_annotations;
  const mode: LightboxMode = annotating ? 'annotate' : 'select';
  const setMode = (next: LightboxMode) => {
    if (next === 'select') {
      if (annotating) annotation.cancel();
    } else if (!annotating) {
      setShowFeedback(true);
      annotation.startDrawing();
    }
  };
  // Done, Cancel and Escape unmount the drawing tools: a focus left on one
  // of them goes back to the mode switch instead of the page behind.
  const modeSelectRef = useRef<HTMLButtonElement>(null);
  const wasAnnotatingRef = useRef(false);
  useEffect(() => {
    if (wasAnnotatingRef.current && !annotating && (!document.activeElement || document.activeElement === document.body)) {
      modeSelectRef.current?.focus();
    }
    wasAnnotatingRef.current = annotating;
  }, [annotating]);
  const [myLiked, setMyLiked] = useState<boolean>(false);
  const [myFavorited, setMyFavorited] = useState<boolean>(false);
  // Named lists (issue 2303): which of the guest's lists hold this photo. The
  // bookmark shows the active list; without lists it shows myFavorited.
  const favoriteLists = useFavoriteListsOptional();
  const [myFavoriteListIds, setMyFavoriteListIds] = useState<Array<number | null> | null>(null);
  const bookmarkFilled = favoriteLists && myFavoriteListIds
    ? inActiveList(myFavoriteListIds, favoriteLists.activeListId)
    : myFavorited;
  const [favoriteCount, setFavoriteCount] = useState<number>(0);
  // Bumped by every favourite toggle in the bar: a feedback load that was
  // already out then carries the state from before it, and leaves the
  // favourite alone.
  const favoriteToggleSeqRef = useRef(0);
  const [myRating, setMyRating] = useState<number>(0);
  const [myColorLabel, setMyColorLabel] = useState<ColorLabel | null>(null);
  const [colorLabelCounts, setColorLabelCounts] = useState<Partial<Record<ColorLabel, number>>>({});
  // Approve / reject (issue 744): the viewer's own decision and reason.
  const [myDecision, setMyDecision] = useState<Decision | null>(null);
  const [myDecisionReason, setMyDecisionReason] = useState<string | null>(null);
  const [likeCount, setLikeCount] = useState<number>(0);
  const [avgRating, setAvgRating] = useState<number>(0);
  const [totalRatings, setTotalRatings] = useState<number>(0);
  const [savedIdentity, setSavedIdentity] = useState<{ name: string; email: string } | null>(null);
  const [showIdentityModal, setShowIdentityModal] = useState(false);
  const [pendingAction, setPendingAction] = useState<null | { type: 'like' | 'rating' | 'color_label'; rating?: number; color?: ColorLabel }>(null);
  const guestIdentity = useGuestIdentityOptional();
  const isGuestMode = guestIdentity?.identityMode === 'guest';
  // Which shortcut scheme this gallery uses (#1044).
  const keybindMode: KeybindMode = feedbackSettings?.keybind_mode || 'colors';
  // Per-guest cap modal (#655) — shared across every submitFeedback call site
  // in the lightbox (guest mode, simple mode, identity-modal-confirm path).
  const { modal: limitModal, handleError: handleLimitError } = useFeedbackLimitModal();

  useEffect(() => {
    const onResize = () => setIsSmallScreen(window.innerWidth < 640);
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  // The bottom toolbar is opaque and the image area stops above it (#888)
  // so the toolbar never masks part of the photo. Its height varies
  // (flex-wrap on small screens, optional filename line, safe-area
  // padding), so measure it and keep the measurement fresh.
  const toolbarRef = useRef<HTMLDivElement>(null);
  const [toolbarHeight, setToolbarHeight] = useState(0);
  useLayoutEffect(() => {
    const el = toolbarRef.current;
    if (!el) return;
    setToolbarHeight(el.offsetHeight);
    const observer = new ResizeObserver(() => setToolbarHeight(el.offsetHeight));
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  // Keep the index valid when the photo list shrinks while open (see
  // currentPhoto fallback below).
  useEffect(() => {
    if (photos.length === 0) {
      onClose();
    } else if (currentIndex > photos.length - 1) {
      setCurrentIndex(photos.length - 1);
    }
  }, [photos.length, currentIndex]);

  // View beacon (#895): count exactly the photo that became the visible
  // slide. The image fetches themselves can't be counted — preloaded
  // neighbours would inflate, and a neighbour promoted by a swipe is
  // never re-fetched (#505).
  const currentPhotoId = photos[currentIndex]?.id;
  // Hold-to-scrub (issue 1733): while an arrow key repeats, the photos passed
  // over are neither counted nor mirrored to the URL; the one landed on is,
  // once, when the key is let go.
  const scrub = useLightboxScrub(
    (direction) => (direction === 1 ? goToNext() : goToPrevious()),
    currentPhotoId,
  );
  const { scrubbing } = scrub;
  // Opened from a tile: until the photo's preview has loaded, the tile's
  // image (grown out of the tile) is on screen instead of a black stage. A
  // preview can take a while (a large original when there is no preview
  // tier), and the tile's image is in hand. The slide stays transparent over
  // it until it has loaded and the grow is over (`revealing`), then fades in.
  // 'thumbnail' when the tile's image would not show: the fetched thumbnail
  // stands in for it, under a slide shown as usual.
  const [opening, setOpening] = useState<{
    photoId: number;
    origin: LightboxOrigin | 'thumbnail';
    loaded?: boolean;
    revealing?: boolean;
  } | null>(() => {
    const photo = photos[initialIndex];
    return openOrigin && photo && photo.media_type !== 'video'
      ? { photoId: photo.id, origin: openOrigin }
      : null;
  });
  const openingShown = opening !== null && opening.photoId === currentPhotoId;
  // The slide is hidden under the grown tile image until it fades in.
  const openingCoversSlide = openingShown && opening.origin !== 'thumbnail';
  // Only for the photo opened on, as it was opened: stepping away ends it, as
  // stepping back finds its slide kept, with no new load to report. So do a
  // swipe once the track moves (not the touch that may be a tap) and a zoom,
  // which move or scale the slide but not the tile image under it; the slide
  // shows as usual from then on.
  useEffect(() => {
    if (opening && (opening.photoId !== currentPhotoId || dragX !== 0 || zoom !== 1)) setOpening(null);
  }, [currentPhotoId, opening, dragX, zoom]);
  // The slides are unmounted for the length of a scrub, so a swipe under way
  // has no track left to fire the `transitionend` that would end it: without
  // this the track came back parked on the neighbour, or in a phase that
  // takes no new touch.
  useEffect(() => {
    if (!scrubbing) return;
    swipeStartRef.current = null;
    setDragX(0);
    setPhase('idle');
  }, [scrubbing]);
  // The open feedback panel fetches per photo id, so it stays on the photo
  // the scrub started from and moves to the one landed on.
  const feedbackPhotoIdRef = useRef(currentPhotoId);
  if (!scrubbing) feedbackPhotoIdRef.current = currentPhotoId;
  // Mid-scrub every feedback control still shows another photo's state: the
  // toolbar's is not fetched for a photo passed over, and the panel is on
  // the one the scrub started from. A toggle worked out against that state
  // would be saved wrongly, so none of them takes a click or a key until the
  // scrub has landed. Spread, as React 18 does not know `inert` as a prop.
  const feedbackHold = scrubbing ? { inert: '' } : undefined;
  // A scrub that ends on the photo it started from is not a second view.
  const lastTrackedPhotoIdRef = useRef<number | undefined>(undefined);
  useEffect(() => {
    if (scrubbing || currentPhotoId === lastTrackedPhotoIdRef.current) return;
    lastTrackedPhotoIdRef.current = currentPhotoId;
    if (currentPhotoId !== undefined) {
      galleryService.trackPhotoView(slug, currentPhotoId);
    }
  }, [slug, currentPhotoId, scrubbing]);

  // Mirror the visible photo to the URL (issue 1733). Through a ref so an
  // inline callback from the host does not re-fire this — and rewrite the
  // address bar — on every render.
  const onCurrentPhotoChangeRef = useRef(onCurrentPhotoChange);
  onCurrentPhotoChangeRef.current = onCurrentPhotoChange;
  useEffect(() => {
    if (!scrubbing && currentPhotoId !== undefined) {
      onCurrentPhotoChangeRef.current?.(currentPhotoId);
    }
  }, [currentPhotoId, scrubbing]);


  // Save-aware download. On mobile (where Web Share + files is supported)
  // this opens the OS share sheet so "Save to Photos" actually lands in
  // the Photos/Gallery app — matters for non-technical clients who
  // otherwise have to chain Files → unzip → save (#531). Desktop and
  // unsupported browsers fall through to a regular <a download>.
  const downloadPhotoMutation = useSavePhotoToDevice();
  // Fall back to the last photo when the list shrinks under us: clearing
  // your rating under the "Rated" feedback filter (#884) — like unliking
  // under "Likes" — refetches the gallery and can drop the current photo,
  // leaving currentIndex past the end. The effect below re-syncs the
  // index (or closes the lightbox when nothing is left).
  const currentPhoto = photos[currentIndex] ?? photos[photos.length - 1];
  // The admin's maximum lightbox zoom (issue 2281), in percent of the original's pixels.
  const { data: publicSettings } = usePublicSettings();
  // Zoom to original pixels (issue 1733). Inert, with the old 3x ceiling,
  // unless the server offered this photo's original.
  const fullZoom = useFullResolutionZoom({
    photo: currentPhoto,
    slug,
    enabled: currentPhoto?.media_type !== 'video' && !(useCanvasRendering || protectionLevel === 'maximum'),
    zoom,
    dragOffset,
    setZoom,
    setDragOffset,
    gesturing: isDragging || isPinching,
    containerRef: trackContainerRef,
    maxZoomPercent: publicSettings?.gallery_lightbox_max_zoom_percent,
  });
  const fullZoomLive = fullZoom.live;
  // The player's poster follows one the server is still building (issue
  // 2275): a plain poster URL kept the placeholder until a reopen.
  const videoPoster = usePendingAwareImageUrl(
    currentPhoto?.media_type === 'video' ? currentPhoto.thumbnail_url : null,
    { slug },
  );
  // One stable onLoad for the slide on screen (AuthenticatedImage re-runs its
  // load effect when the callback changes): the zoom measures the preview,
  // and the scrub's stand-in leaves once it is in.
  const { onPreviewLoad } = fullZoom;
  const { handlePreviewLoaded } = scrub;
  const handleSlidePreviewLoad = useCallback(() => {
    onPreviewLoad();
    handlePreviewLoaded();
    // The grown tile image hands over to the slide in its own time; the
    // fetched thumbnail stand-in goes at once, like the scrub's.
    setOpening((prev) => (prev && prev.origin !== 'thumbnail' ? { ...prev, loaded: true } : null));
  }, [onPreviewLoad, handlePreviewLoaded]);
  // A preview that does not decode is replaced by the fallback, which reports
  // no load: the stand-ins leave here instead.
  const handleSlidePreviewError = useCallback(() => {
    handlePreviewLoaded();
    setOpening(null);
  }, [handlePreviewLoaded]);

  const { t } = useTranslation();
  // Neutral photo labels (issue 1733, E6): numbered against this lightbox's
  // own list, which is the list the counter counts.
  const photoLabels = usePhotoLabels();
  const slideAlt = (photo: Photo) => photoLabels.neutral
    ? photoLabels.at(photos.findIndex((p) => p.id === photo.id), photos.length)
    : photo.filename;

  const exifText = exifLine(currentPhoto?.exif);

  // People detected in the open photo (#1074). Resolved against the list the
  // server returned rather than the raw ids, so a person the photographer
  // hid or ignored has no entry to match and simply never appears.
  const peopleInPhoto = useMemo<GalleryPerson[]>(() => {
    const ids = currentPhoto?.person_ids;
    if (!ids?.length || !people?.length) return [];
    return people.filter((person) => ids.includes(person.id));
  }, [currentPhoto?.person_ids, people]);
  // Per-category download permission (#640). AND'd with the event-level
  // allowDownloads — disabling at either level hides the download button.
  // Defaults true for uncategorised photos and pre-migration-135 categories.
  const photoAllowsDownload =
    allowDownloads && currentPhoto?.category_allow_downloads !== false;
  // Photo sales: every photo of a priced gallery is
  // delivered through the checkout; the direct download button is hidden.
  const downloadLockedBySales = photoSales.checkoutReady && currentPhoto != null;
  const lightboxCartPhoto = photoSales.checkoutReady && currentPhoto?.sale_token ? currentPhoto : null;
  // Download limit (issue 1560): the button stays, disabled with the reason,
  // once nothing is left — except for photos already downloaded, which are free.
  const downloadQuota = useDownloadQuota();
  const downloadChoice = useDownloadChoice();
  const withinDownloadLimit = !currentPhoto || downloadQuota.canDownload(currentPhoto);
  // Issue 2043: shown while the photo on screen is being prepared.
  const downloadPending = usePhotoDownloadPending(currentPhoto?.id);
  // Playing a video streams its original, which on a limited gallery takes a
  // slot like a download; replays of it are free. A video not yet granted
  // cannot play once no slot is left, nor for a share-link guest, who never
  // draws on the quota: say why instead of showing a broken player.
  const videoNotGranted = currentPhoto?.media_type === 'video' && !currentPhoto.download_granted;
  const videoLocked = videoNotGranted
    && (downloadQuota.previewOnly || (downloadQuota.limited && (downloadQuota.remaining ?? 0) <= 0));
  // Only a press on Play may take the slot, not the metadata preload of
  // opening the lightbox. The quota is re-read once it did (or was refused).
  const videoTakesSlot = videoNotGranted && downloadQuota.limited;
  const refreshQuotaAfterVideo = videoTakesSlot ? () => notifyDownloadQuotaChanged(slug) : undefined;
  // The keyboard shortcut's listener is only rebuilt on navigation; it reads
  // the download handler through this, so a refreshed quota applies to D too.
  const downloadRef = useRef<() => void>(() => {});
  
  // DevTools protection - enabled by individual setting OR legacy protection level
  const devToolsEnabled = enableDevtoolsProtection || protectionLevel === 'enhanced' || protectionLevel === 'maximum';

  useDevToolsProtection({
    enabled: devToolsEnabled,
    detectionSensitivity: protectionLevel === 'maximum' ? 'high' : 'medium',
    onDevToolsDetected: () => {
      console.warn('DevTools detected in photo lightbox');

      // Track analytics
      analyticsService.track('lightbox_devtools_detected', { protectionLevel, zoom });

      // Close lightbox immediately for maximum protection
      if (protectionLevel === 'maximum') {
        onClose();
      }
    },
    redirectOnDetection: false, // Don't redirect, just close lightbox
  });

  // The keydown effect below is registered with [currentIndex] deps, so its
  // closure would still hold the settings from the moment the lightbox
  // opened — i.e. `null`, since they load asynchronously, leaving every
  // proofing shortcut dead until the user changed photo. A ref refreshed on
  // every render keeps the handler reading current state without
  // re-registering the listener on each keystroke's worth of state change.
  const proofingRef = useRef({
    feedbackEnabled: false,
    allowColorLabels: false,
    allowRatings: false,
    keybindMode: 'colors' as KeybindMode,
    myRating: 0,
    submitColorLabel: (async () => {}) as (color: ColorLabel | null) => Promise<void>,
    submitRating: (async () => {}) as (value: number) => Promise<void>,
  });
  // The lightbox is a layer of the shared dialog stack, like the admin
  // viewer: while a dialog is open on top (the name-and-e-mail prompt, the
  // feedback limit notice, ...) its keys belong to that dialog. Escape closes
  // the dialog, not the lightbox, and the arrows must not page the photo the
  // dialog is about away behind it. A dialog already open as the lightbox
  // mounts (browser Forward reopening a photo under the guest name prompt or
  // the Story layout's like prompt, which paint above it) stays on top too.
  const layerRef = useRef<ReturnType<typeof pushDialogLayer> | null>(null);
  useEffect(() => {
    const layer = pushDialogLayer({ beneathOpen: true });
    layerRef.current = layer;
    return () => { layer.release(); layerRef.current = null; };
  }, []);

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (layerRef.current && !layerRef.current.isTop()) return;
      // A key that is part of an IME composition belongs to the field it is
      // typed in, whatever mode the lightbox is in. Safari ends the
      // composition before the keydown, so only keyCode 229 tells it apart.
      if (e.isComposing || e.keyCode === 229) return;
      // Annotate mode (issue 1733): Escape leaves the mode, not the lightbox,
      // and no other key navigates, zooms, downloads or rates.
      if (annotationRef.current.drawing) {
        if (e.key === 'Escape') annotationRef.current.cancel();
        return;
      }
      // Not from a field: there the arrows move the caret, +, - and d are
      // text, and switching photos would drop the comment being written.
      // Escape leaves the field, so the next one closes the lightbox.
      if (isTypingTarget(e.target)) {
        if (e.key === 'Escape') (e.target as HTMLElement).blur();
        return;
      }
      // A held arrow key: the scrub steps at its own rate. Not in a gallery
      // of one, where it could only unmount the slide (a playing video with
      // it) for nothing.
      if (photos.length > 1 && scrub.handleKeyDown(e)) return;
      switch (e.key) {
        case 'Escape':
          // Not the auto-repeat of an Escape held down: its first press left
          // a field, and closing would drop the comment being written there.
          if (!e.repeat) onClose();
          break;
        case 'ArrowLeft':
          goToPrevious();
          break;
        case 'ArrowRight':
          goToNext();
          break;
        case '+':
        case '=':
          handleZoomIn();
          break;
        case '-':
        case '_':
          handleZoomOut();
          break;
        case 'd':
        case 'D':
          if (photoAllowsDownload) {
            downloadRef.current();
          }
          break;
        default: {
          // Proofing shortcuts (#1044). Resolved from the event's keybind
          // scheme so 1/2/3 mean colours in colour-only mode and stars in
          // Lightroom mode; the helper ignores modified keys and anything
          // typed into a field.
          const proofing = proofingRef.current;
          if (!proofing.feedbackEnabled) break;
          const action = resolveFeedbackKey(e, {
            mode: proofing.keybindMode,
            allowColorLabels: proofing.allowColorLabels,
            allowRatings: proofing.allowRatings,
          });
          if (!action) break;
          e.preventDefault();
          if (action.type === 'color') {
            void proofing.submitColorLabel(action.color);
          } else if (action.type === 'rating') {
            // Pressing the current rating again clears it (#884).
            void proofing.submitRating(action.value === proofing.myRating ? 0 : action.value);
          } else {
            void proofing.submitColorLabel(null);
          }
          break;
        }
      }
    };

    document.addEventListener('keydown', handleKeyDown);
    const unlockScroll = lockBodyScroll();
    
    // Add protection class to body for maximum security
    if (protectionLevel === 'maximum') {
      document.body.classList.add('protection-maximum');
    } else if (protectionLevel === 'enhanced') {
      document.body.classList.add('protection-enhanced');
    }

    return () => {
      document.removeEventListener('keydown', handleKeyDown);
      unlockScroll();
      
      // Remove protection classes from body
      document.body.classList.remove('protection-maximum', 'protection-enhanced');
    };
  }, [currentIndex]);

  // Seed from the list payload (issue 1733): a rating given on the tile is
  // already in the gallery-photos cache, so the stars are right before the
  // per-photo fetch below confirms them instead of flashing empty. Keyed on
  // the value too, not only the photo: a tile POST that settles after the
  // lightbox opened on the same photo still reaches the stars.
  useEffect(() => {
    setMyRating(currentPhoto?.my_rating ?? 0);
  }, [currentPhoto?.id, currentPhoto?.my_rating]);
  // Same seeding for the decision (issue 744).
  useEffect(() => {
    setMyDecision(currentPhoto?.my_decision ?? null);
    setMyDecisionReason(currentPhoto?.my_decision_reason ?? null);
  }, [currentPhoto?.id, currentPhoto?.my_decision, currentPhoto?.my_decision_reason]);

  // Load my feedback for the current photo. Keyed on the row's my_rating as
  // well: when a tile rating settles under an open lightbox, the request
  // that was already out is dropped whole by the cleanup below — its stars
  // AND its average / count are from before the rating — and a fresh one
  // fetches what the server holds now.
  useEffect(() => {
    let mounted = true;
    (async () => {
      try {
        // Not for the photos a scrub passes over, only the one it lands on.
        if (scrubbing || !feedbackSettings?.feedback_enabled || !currentPhoto) return;
        const favoriteSeq = favoriteToggleSeqRef.current;
        const data = await feedbackService.getPhotoFeedback(slug, String(currentPhoto.id));
        if (!mounted) return;
        setMyLiked(!!data.my_feedback.liked);
        if (favoriteSeq === favoriteToggleSeqRef.current) {
          setMyFavorited(!!data.my_feedback.favorited);
          setMyFavoriteListIds(data.my_feedback.favorite_list_ids ?? null);
          setFavoriteCount(Number(data.summary?.favorite_count) || 0);
        }
        setMyRating(data.my_feedback.rating || 0);
        setMyColorLabel((data.my_feedback.color_label as ColorLabel) || null);
        setColorLabelCounts(data.color_labels || {});
        setMyDecision(data.my_feedback.decision ?? null);
        setMyDecisionReason(data.my_feedback.decision_reason ?? null);
        setLikeCount(Number(data.summary?.like_count) || 0);
        setAvgRating(Number(data.summary?.average_rating) || 0);
        setTotalRatings(Number(data.summary?.total_ratings) || 0);
      } catch {
        // ignore
      }
    })();
    return () => { mounted = false; };
  }, [slug, currentPhoto?.id, currentPhoto?.my_rating, feedbackSettings?.feedback_enabled, scrubbing]);

  // The bar's favourite after a save, from the server: the click may have
  // come before this photo's feedback loaded, and then toggled a favourite
  // the bar did not know of. Dropped for another photo or a newer toggle.
  // A load already out for this photo may predate the save: it is dropped
  // (the sequence moves on), this one takes its place.
  const reloadFavorite = async (savedPhotoId: string) => {
    if (String(feedbackPhotoIdRef.current) !== savedPhotoId) return;
    const favoriteSeq = ++favoriteToggleSeqRef.current;
    try {
      const data = await feedbackService.getPhotoFeedback(slug, savedPhotoId);
      if (favoriteSeq !== favoriteToggleSeqRef.current || String(feedbackPhotoIdRef.current) !== savedPhotoId) return;
      setMyFavorited(!!data.my_feedback.favorited);
      setMyFavoriteListIds(data.my_feedback.favorite_list_ids ?? null);
      setFavoriteCount(Number(data.summary?.favorite_count) || 0);
    } catch {
      // The optimistic state stays.
    }
  };

  // Said out loud, as the grid's like button does (PhotoLikes): a 429 was
  // only logged, so to the guest the heart did nothing (issue 1891).
  const showLikeError = (err: unknown) => {
    const rateLimited = (err as { response?: { status?: number } })?.response?.status === 429;
    toast.error(rateLimited
      ? t('feedback.likeRateLimited', 'Too many requests. Wait a few minutes, then try again.')
      : t('feedback.likeError', 'Failed to update like'));
  };

  const submitLike = async () => {
    // Guest identity mode: ensure we have a per-person guest token. The
    // server reads name/email from the token — body values are ignored.
    if (isGuestMode && guestIdentity) {
      try {
        await guestIdentity.ensureIdentity();
      } catch {
        // User cancelled the prompt — abort silently.
        return;
      }
      try {
        await feedbackService.submitFeedback(slug, String(currentPhoto.id), {
          feedback_type: 'like',
        });
        setMyLiked(prev => {
          const next = !prev;
          setLikeCount(c => Math.max(0, c + (next ? 1 : -1)));
          return next;
        });
        if (onFeedbackChange) onFeedbackChange(currentPhoto.id);
      } catch (err) {
        // Per-guest cap reached (#655) surfaces the shared modal.
        if (handleLimitError(err)) return;
        showLikeError(err);
      }
      return;
    }

    // Simple mode: legacy inline identity modal flow.
    const needIdentity = feedbackSettings?.require_name_email && !savedIdentity;
    if (needIdentity) {
      setPendingAction({ type: 'like' });
      setShowIdentityModal(true);
      return;
    }
    try {
      await feedbackService.submitFeedback(slug, String(currentPhoto.id), {
        feedback_type: 'like',
        guest_name: savedIdentity?.name,
        guest_email: savedIdentity?.email,
      });
      setMyLiked(prev => {
        const next = !prev;
        setLikeCount(c => Math.max(0, c + (next ? 1 : -1)));
        return next;
      });
      // Keep the gallery's photo list (like_count drives the feedback
      // filter chips) in sync — the guest-mode path above already does
      // this; without it, likes made in the lightbox don't appear in
      // the Likes filter until a full page reload.
      if (onFeedbackChange) onFeedbackChange(currentPhoto.id);
    } catch (err) {
      if (handleLimitError(err)) return;
      showLikeError(err);
    }
  };

  // The bar's stars are the only rating control in the lightbox (issue 1733:
  // the panel's PhotoRating left), so they say a refused rating out loud as
  // it did, and send one rating at a time per photo (another photo's rating,
  // in a quick proofing pass, goes out alongside).
  const showRatingError = (err: unknown) => {
    if (!handleLimitError(err)) toast.error(t('feedback.ratingError', 'Failed to submit rating'));
  };
  const ratingPendingRef = useRef(new Set<number>());

  const submitRating = async (value: number) => {
    const photoId = currentPhoto.id;
    if (ratingPendingRef.current.has(photoId)) return;
    ratingPendingRef.current.add(photoId);
    try {
      await sendRating(value);
    } finally {
      ratingPendingRef.current.delete(photoId);
    }
  };

  const sendRating = async (value: number) => {
    // Guest identity mode.
    if (isGuestMode && guestIdentity) {
      try {
        await guestIdentity.ensureIdentity();
      } catch {
        return;
      }
      try {
        await feedbackService.submitFeedback(slug, String(currentPhoto.id), {
          feedback_type: 'rating',
          rating: value,
        });
        setMyRating(value);
        try {
          const fresh = await feedbackService.getPhotoFeedback(slug, String(currentPhoto.id));
          setAvgRating(Number(fresh.summary?.average_rating) || 0);
          setTotalRatings(Number(fresh.summary?.total_ratings) || 0);
        } catch {}
        if (onFeedbackChange) onFeedbackChange();
      } catch (err) {
        showRatingError(err);
      }
      return;
    }

    // Simple mode: legacy inline identity modal flow.
    const needIdentity = feedbackSettings?.require_name_email && !savedIdentity;
    if (needIdentity) {
      setPendingAction({ type: 'rating', rating: value });
      setShowIdentityModal(true);
      return;
    }
    try {
      await feedbackService.submitFeedback(slug, String(currentPhoto.id), {
        feedback_type: 'rating',
        rating: value,
        guest_name: savedIdentity?.name,
        guest_email: savedIdentity?.email,
      });
    } catch (err) {
      showRatingError(err);
      return;
    }
    setMyRating(value);
    // Refresh current summary to reflect average and totals
    try {
      const fresh = await feedbackService.getPhotoFeedback(slug, String(currentPhoto.id));
      setAvgRating(Number(fresh.summary?.average_rating) || 0);
      setTotalRatings(Number(fresh.summary?.total_ratings) || 0);
    } catch {}
    // Sync gallery photo list so the Rated filter reflects this rating
    // without a reload (parity with the guest-mode path above).
    if (onFeedbackChange) onFeedbackChange();
  };

  /**
   * Set / switch / clear the guest's colour label (#1044). Same identity
   * handling as submitLike above; `null` means "clear", which the backend
   * expresses as submitting the current colour again.
   */
  const submitColorLabel = async (color: ColorLabel | null) => {
    if (!feedbackSettings?.allow_color_labels) return;
    // Clearing means re-submitting the current colour — the backend toggles
    // a repeat submission off. With nothing set there is nothing to clear.
    const value = color ?? myColorLabel;
    if (!value) return;
    // What the server did, not what this client guessed. In shared mode the
    // tag belongs to the photo and another guest can move it between this
    // viewer's last read and this keypress (#1197), so a locally computed
    // toggle can blank a swatch the server has just set. The per-guest modes
    // always agree with the guess — only the guest can move their own label.
    const resolve = (result: any) => (result?.removed ? null : value);

    if (isGuestMode && guestIdentity) {
      try {
        await guestIdentity.ensureIdentity();
      } catch {
        return;
      }
      try {
        const result = await feedbackService.submitFeedback(slug, String(currentPhoto.id), {
          feedback_type: 'color_label',
          color_label: value,
        });
        setMyColorLabel(resolve(result));
        if (onFeedbackChange) onFeedbackChange();
      } catch (err) {
        if (handleLimitError(err)) return;
        console.warn('Color label submit failed', err);
      }
      return;
    }

    const needIdentity = feedbackSettings?.require_name_email && !savedIdentity;
    if (needIdentity) {
      setPendingAction({ type: 'color_label', color: value });
      setShowIdentityModal(true);
      return;
    }
    try {
      const result = await feedbackService.submitFeedback(slug, String(currentPhoto.id), {
        feedback_type: 'color_label',
        color_label: value,
        guest_name: savedIdentity?.name,
        guest_email: savedIdentity?.email,
      });
      setMyColorLabel(resolve(result));
      if (onFeedbackChange) onFeedbackChange();
    } catch (err) {
      if (handleLimitError(err)) return;
      console.warn('Color label submit failed', err);
    }
  };

  // Refreshed on every render (see the ref's declaration above): the keydown
  // listener reads current settings and handlers without being re-registered.
  proofingRef.current = {
    // Not mid-scrub: see `feedbackHold`.
    feedbackEnabled: !!feedbackEnabled && !!feedbackSettings?.feedback_enabled && !scrubbing,
    allowColorLabels: !!feedbackSettings?.allow_color_labels,
    allowRatings: !!feedbackSettings?.allow_ratings,
    keybindMode,
    myRating,
    submitColorLabel,
    submitRating,
  };

  const goToPrevious = () => {
    if (annotating) return;
    setCurrentIndex((prev) => (prev > 0 ? prev - 1 : photos.length - 1));
    resetZoom();
  };

  const goToNext = () => {
    if (annotating) return;
    setCurrentIndex((prev) => (prev < photos.length - 1 ? prev + 1 : 0));
    resetZoom();
  };

  const goToIndex = (index: number) => {
    setCurrentIndex(index);
    resetZoom();
  };

  const resetZoom = () => {
    setZoom(1);
    setDragOffset({ x: 0, y: 0 });
  };

  const handleZoomIn = () => {
    if (annotating) return;
    // Through the ref: the keydown listener holds a handler from an older render.
    setZoom((prev) => Math.min(prev + 0.5, fullZoomLive.current.maxZoom));
  };

  const handleZoomOut = () => {
    setZoom((prev) => Math.max(prev - 0.5, 1));
    if (zoom - 0.5 <= 1) {
      setDragOffset({ x: 0, y: 0 });
    }
  };

  const handleDownload = () => {
    if (!photoAllowsDownload) return;
    // Issue 2043: a repeated tap while this photo is still being prepared.
    if (isPhotoDownloadPending(currentPhoto.id)) return;
    if (!withinDownloadLimit) {
      showDownloadLimitReached({ remaining: 0 });
      return;
    }
    // The download menu (issue 1733, E2): a size first, where there is a choice.
    const photo = currentPhoto;
    downloadChoice.choose(photo, (resolution) => downloadPhotoMutation.mutate({
      slug,
      photoId: photo.id,
      filename: photo.filename,
      resolution,
      isVideo: photo.media_type === 'video',
    }));
  };
  downloadRef.current = handleDownload;

  const handleMouseDown = (e: React.MouseEvent) => {
    if (zoom > 1) {
      setIsDragging(true);
      setDragStart({ x: e.clientX - dragOffset.x, y: e.clientY - dragOffset.y });
    }
  };

  const handleMouseMove = (e: React.MouseEvent) => {
    if (isDragging && zoom > 1) {
      setDragOffset({
        x: e.clientX - dragStart.x,
        y: e.clientY - dragStart.y,
      });
    }
  };

  const handleMouseUp = () => {
    setIsDragging(false);
  };

  // Double-click returns a zoomed image to fit-to-screen (#886). At zoom 1
  // it does nothing, unless the original may be loaded: then it goes to
  // 100 % at the cursor (issue 1733).
  const handleDoubleClick = (e: React.MouseEvent) => {
    if (fullZoom.onDoubleClick(e)) return;
    if (zoom > 1) {
      resetZoom();
    }
  };

  // Mouse-wheel zoom centered on the cursor (#885). Multiplicative steps
  // feel uniform across the 1–3 range and are finer than the 0.5-step
  // toolbar buttons. Attached as a native non-passive listener because
  // the event must be preventDefault()ed to keep the page behind the
  // lightbox from scrolling, and React's onWheel can't guarantee that.
  const wheelStateRef = useRef({ zoom, dragOffset });
  wheelStateRef.current = { zoom, dragOffset };
  useEffect(() => {
    const el = trackContainerRef.current;
    if (!el || currentPhoto?.media_type === 'video') return;
    const handleWheel = (e: WheelEvent) => {
      e.preventDefault();
      if (annotationRef.current.drawing) return;
      const { zoom: prevZoom, dragOffset: prevOffset } = wheelStateRef.current;
      // Normalise deltaY to pixels: deltaMode 1 = lines (Firefox),
      // deltaMode 2 = pages (rare; deltaY is ±1 per notch there).
      const deltaPx = e.deltaMode === 1 ? e.deltaY * 33
        : e.deltaMode === 2 ? e.deltaY * 300
        : e.deltaY;
      const nextZoom = Math.min(fullZoomLive.current.maxZoom, Math.max(1, prevZoom * Math.exp(-deltaPx * 0.002)));
      if (nextZoom === prevZoom) return;
      if (nextZoom <= 1) {
        // Sync the ref before the async setState so a burst of wheel
        // events landing within one render frame chains each step off
        // the previous one instead of all reading the same stale zoom.
        wheelStateRef.current = { zoom: 1, dragOffset: { x: 0, y: 0 } };
        setZoom(1);
        setDragOffset({ x: 0, y: 0 });
        return;
      }
      // Keep the image point under the cursor fixed while the scale
      // changes: take the cursor's offset from the container centre (the
      // image's natural centre) and rescale its distance to the current
      // pan offset by the zoom ratio.
      const rect = el.getBoundingClientRect();
      const cx = e.clientX - (rect.left + rect.width / 2);
      const cy = e.clientY - (rect.top + rect.height / 2);
      const ratio = nextZoom / prevZoom;
      const nextOffset = {
        x: cx - (cx - prevOffset.x) * ratio,
        y: cy - (cy - prevOffset.y) * ratio,
      };
      wheelStateRef.current = { zoom: nextZoom, dragOffset: nextOffset };
      setZoom(nextZoom);
      setDragOffset(nextOffset);
    };
    el.addEventListener('wheel', handleWheel, { passive: false });
    return () => el.removeEventListener('wheel', handleWheel);
  }, [currentPhoto, fullZoomLive]);

  // iOS Safari ignores user-scalable=no, so a pinch with one finger on the
  // toolbar or a button zoomed the page while the handlers below zoomed the
  // image. touch-action on the root covers current Safari; gesturestart is
  // the WebKit-only event that starts the native zoom. Touch devices only —
  // a trackpad pinch in desktop Safari fires the same event.
  const rootRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = rootRef.current;
    if (!el || !navigator.maxTouchPoints) return;
    const preventNativeZoom = (e: Event) => e.preventDefault();
    el.addEventListener('gesturestart', preventNativeZoom);
    return () => el.removeEventListener('gesturestart', preventNativeZoom);
  }, []);

  // Touch event handlers: pinch-to-zoom (2 fingers) + single-finger
  // carousel-style swipe nav. Swipe is suppressed while zoomed in so the
  // user can pan instead. The carousel is also disabled mid-animation.
  const handleTouchStart = (e: React.TouchEvent) => {
    // Annotate mode (issue 1733): no pinch, pan or swipe starts, so the move
    // and end handlers below have nothing to continue.
    if (annotating) return;
    fullZoom.onTouchStart(e);
    if (e.touches.length === 2) {
      pinchRef.current = { distance: touchSpan(e.touches), zoom };
      setIsPinching(true);
      swipeStartRef.current = null;
      // Cancel any in-progress carousel motion when a pinch starts —
      // spring the track back so the image doesn't jerk under the user.
      if (phase === 'dragging') {
        if (dragX === 0) {
          setPhase('idle');
        } else {
          setPhase('springing');
          setDragX(0);
        }
      }
    } else if (e.touches.length === 1 && zoom > 1) {
      // Single-finger pan when zoomed in (#532). Mirrors the desktop
      // handleMouseDown path so mobile users can drag a zoomed image
      // around instead of being stuck looking at the centre crop.
      // Carousel swipe is disabled in this branch — when zoom > 1 the
      // gesture has to mean "pan", not "next photo", or zoomed nav
      // becomes unusable.
      const t = e.touches[0];
      setIsDragging(true);
      setDragStart({ x: t.clientX - dragOffset.x, y: t.clientY - dragOffset.y });
    } else if (e.touches.length === 1 && zoom <= 1 && !scrubbing && (phase === 'idle' || phase === 'dragging')) {
      const t = e.touches[0];
      swipeStartRef.current = { x: t.clientX, y: t.clientY, t: Date.now() };
      setPhase('dragging');
      setDragX(0);
    }
  };

  const handleTouchMove = (e: React.TouchEvent) => {
    const pinch = pinchRef.current;
    if (e.touches.length === 2 && pinch) {
      const newDistance = touchSpan(e.touches);
      const newZoom = Math.max(1, Math.min(fullZoom.maxZoom, pinch.zoom * (newDistance / pinch.distance)));
      pinchRef.current = { distance: newDistance, zoom: newZoom };
      setZoom(newZoom);
      // Pinch-out back down to 1.0 has to re-centre the image — without
      // this the previous pan offset persists and the photo sits off-
      // centre at the natural zoom level (#532 follow-on).
      if (newZoom <= 1 && (dragOffset.x !== 0 || dragOffset.y !== 0)) {
        setDragOffset({ x: 0, y: 0 });
      }
      return;
    }

    if (isDragging && zoom > 1 && e.touches.length === 1) {
      // Single-finger pan when zoomed (#532). Touch counterpart to
      // handleMouseMove. Same dragOffset state so the transform on the
      // <img> stays consistent across input modalities.
      const t = e.touches[0];
      setDragOffset({
        x: t.clientX - dragStart.x,
        y: t.clientY - dragStart.y,
      });
      return;
    }

    if (phase === 'dragging' && e.touches.length === 1 && swipeStartRef.current) {
      const t = e.touches[0];
      const dx = t.clientX - swipeStartRef.current.x;
      const dy = t.clientY - swipeStartRef.current.y;
      // Cancel the carousel drag if the gesture turns out to be vertical
      // (e.g. an accidental scroll attempt while not zoomed). If we
      // haven't moved horizontally yet, snap straight to idle — there's
      // no transition to wait on — otherwise let the spring carry it back.
      if (Math.abs(dy) > Math.abs(dx) && Math.abs(dy) > 24) {
        swipeStartRef.current = null;
        if (dragX === 0) {
          setPhase('idle');
        } else {
          setPhase('springing');
          setDragX(0);
        }
        return;
      }
      // The track stays put for the first few pixels. The first finger of
      // a pinch always lands alone; without the slop it dragged the track
      // and the second finger then sprang it back under the zooming image.
      setDragX(Math.abs(dx) <= SWIPE_SLOP_PX ? 0 : dx - Math.sign(dx) * SWIPE_SLOP_PX);
    }
  };

  const handleTouchEnd = (e: React.TouchEvent) => {
    fullZoom.onTouchEnd(e);
    if (e.touches.length === 2 && pinchRef.current) {
      // A third finger (palm) lifted: the remaining pair may be a different
      // two touches, so re-baseline or the zoom jumps on the next move.
      pinchRef.current = { ...pinchRef.current, distance: touchSpan(e.touches) };
    } else {
      pinchRef.current = null;
      setIsPinching(false);
    }
    // Release single-finger pan state (#532). The pan offset itself
    // persists so the image stays where the user left it — only the
    // "actively dragging" flag clears.
    if (isDragging) setIsDragging(false);
    const start = swipeStartRef.current;
    if (phase === 'dragging' && start && e.changedTouches.length > 0) {
      const t = e.changedTouches[0];
      const dx = t.clientX - start.x;
      const dy = t.clientY - start.y;
      const dt = Math.max(1, Date.now() - start.t);
      const velocity = Math.abs(dx) / dt; // px / ms
      const containerWidth = trackContainerRef.current?.offsetWidth ?? 0;
      const threshold = Math.max(60, containerWidth * 0.2);
      const isHorizontal = Math.abs(dx) > Math.abs(dy) * 1.2;
      const shouldCommit = isHorizontal && (Math.abs(dx) > threshold || (velocity > 0.5 && Math.abs(dx) > 40));

      if (shouldCommit) {
        setCommitDirection(dx < 0 ? 1 : -1);
        setDragX(dx);
        setPhase('committing');
      } else if (dragX === 0) {
        // Tap with no movement — no transition would fire, so skip the
        // springing phase to avoid getting stuck waiting for transitionend.
        setPhase('idle');
      } else {
        setPhase('springing');
        setDragX(0);
      }
    } else if (phase === 'dragging') {
      // Touch ended without changedTouches data (rare) — reset cleanly.
      setPhase('idle');
      setDragX(0);
    }
    swipeStartRef.current = null;
  };

  const handleTouchCancel = () => {
    // System took over the gesture (incoming call, edge swipe, etc.).
    // Spring back if the carousel was being dragged.
    if (phase === 'dragging') {
      if (dragX === 0) {
        setPhase('idle');
      } else {
        setPhase('springing');
        setDragX(0);
      }
    }
    swipeStartRef.current = null;
    pinchRef.current = null;
    setIsPinching(false);
    // A cancelled pan is over too; left set, it would hold off the zoom
    // clamp (issue 1733) until the next drag ended.
    setIsDragging(false);
  };

  // Track transform. Percentages on translateX are self-referential (a
  // 300%-wide track translated -33.333% moves left by exactly one container
  // width), so we never need to know the container width to position the
  // slides. The drag delta is added in pixels.
  // - idle / springing target: -33.333% (current centered)
  // - dragging: -33.333% + dragX px (finger follows)
  // - committing next: -66.666% (next centered)
  // - committing prev: 0% (previous centered)
  const trackTransform = (() => {
    if (phase === 'dragging') return `translate3d(calc(-33.3333% + ${dragX}px), 0, 0)`;
    if (phase === 'committing') {
      return commitDirection === 1
        ? 'translate3d(-66.6666%, 0, 0)'
        : 'translate3d(0%, 0, 0)';
    }
    return 'translate3d(-33.3333%, 0, 0)'; // idle | springing
  })();

  const trackTransition = phase === 'committing' || phase === 'springing'
    ? 'transform 280ms cubic-bezier(0.22, 0.61, 0.36, 1)'
    : 'none';

  const handleTrackTransitionEnd = (e: React.TransitionEvent) => {
    // The zoomed image's own transform transition bubbles up here; only the
    // track's transition may advance the carousel phase.
    if (e.target !== e.currentTarget || e.propertyName !== 'transform') return;
    if (phase === 'committing') {
      if (commitDirection === 1) {
        setCurrentIndex((prev) => (prev < photos.length - 1 ? prev + 1 : 0));
      } else {
        setCurrentIndex((prev) => (prev > 0 ? prev - 1 : photos.length - 1));
      }
      setDragX(0);
      setPhase('idle');
    } else if (phase === 'springing') {
      setPhase('idle');
    }
  };

  const prevPhoto = photos.length > 1
    ? photos[(currentIndex - 1 + photos.length) % photos.length]
    : null;
  const nextPhoto = photos.length > 1
    ? photos[(currentIndex + 1) % photos.length]
    : null;

  // Apply protection class to the lightbox container
  const lightboxClass = protectionLevel !== 'basic' ?
    `fixed inset-0 bg-black z-50 flex items-center justify-center protected-image protection-${protectionLevel}` :
    'fixed inset-0 bg-black z-50 flex items-center justify-center';

  // Empty list (last photo dropped out of the current filter): the effect
  // above is about to close the lightbox — render nothing meanwhile.
  if (!currentPhoto) {
    return null;
  }

  const desktopFeedbackWidth = 416; // 26rem; keep in sync with panel width
  const isDesktopFeedback = showFeedback && !isSmallScreen;

  // Issue 2263: centred on the screen, the arrows landed on a video's own
  // control bar (on a portrait iPhone the Next arrow covered the fullscreen
  // button). The video is centred in the media stage above the toolbar, so its
  // bar ends at or below the stage's midpoint whatever the aspect ratio; the
  // arrows sit VIDEO_NAV_LIFT_PX above that midpoint (bar + arrow + gap), and
  // never higher than just below the close button.
  const navArrowPlacement = currentPhoto.media_type === 'video'
    ? {
        className: '',
        style: {
          top: `max(calc(max(1rem, env(safe-area-inset-top)) + 3.5rem), calc((100% - ${toolbarHeight}px) / 2 - ${VIDEO_NAV_LIFT_PX}px))`,
        },
      }
    : { className: 'top-1/2 -translate-y-1/2', style: {} };

  return (
    // pan-x pan-y: the feedback panel still scrolls, native pinch-zoom and
    // double-tap zoom are off for the whole lightbox.
    <div ref={rootRef} className={lightboxClass} style={{ touchAction: 'pan-x pan-y' }}>
      {/* Close button. top respects iOS safe-area (notch) so it doesn't
         disappear under the camera/dynamic-island. */}
      <button
        onClick={onClose}
        // Not while drawing (issue 1733): it sits on the photo's corner, where
        // a stroke would close the lightbox. Cancel is the way out then.
        hidden={annotating}
        className="absolute p-2 bg-white/10 hover:bg-white/20 rounded-full transition-colors z-30"
        aria-label={t('common.close', 'Close')}
        style={{
          top: 'max(1rem, env(safe-area-inset-top))',
          right: isDesktopFeedback ? `${desktopFeedbackWidth + 16}px` : 'max(1rem, env(safe-area-inset-right))'
        }}
      >
        <X className="w-6 h-6 text-white" />
      </button>

      {/* Navigation buttons */}
      <button
        onClick={goToPrevious}
        hidden={annotating}
        className={`absolute left-4 ${navArrowPlacement.className} p-2 bg-white/10 hover:bg-white/20 rounded-full transition-colors z-20`}
        aria-label={t('gallery.viewer.previousPhoto', 'Previous photo')}
        style={navArrowPlacement.style}
      >
        <ChevronLeft className="w-6 h-6 text-white" />
      </button>

      {!showFeedback || !isSmallScreen ? (
        <button
          onClick={goToNext}
          hidden={annotating}
          className={`absolute ${navArrowPlacement.className} p-2 bg-white/10 hover:bg-white/20 rounded-full transition-colors z-30`}
          aria-label={t('gallery.viewer.nextPhoto', 'Next photo')}
          style={{ ...navArrowPlacement.style, right: isDesktopFeedback ? `${desktopFeedbackWidth + 16}px` : '1rem' }}
        >
          <ChevronRight className="w-6 h-6 text-white" />
        </button>
      ) : null}

      {/* Bottom toolbar. flex-wrap + reduced gap/padding on mobile prevent
         the action row from clipping when feedback (likes / 5-star ratings /
         comments) is enabled. pb-[env(safe-area-inset-bottom)] keeps the
         buttons above the iOS home indicator. Opaque, and the image area
         above is shortened by toolbarHeight so it never masks the photo
         (#888). */}
      <div
        ref={toolbarRef}
        className="absolute bottom-0 left-0 bg-black px-3 pt-3 pb-3 sm:p-4 z-20"
        style={{
          right: isDesktopFeedback ? `${desktopFeedbackWidth}px` : 0,
          paddingBottom: 'max(0.75rem, env(safe-area-inset-bottom))',
          // A phone held sideways puts the notch at one end of the bar.
          paddingLeft: `max(${isSmallScreen ? '0.75rem' : '1rem'}, env(safe-area-inset-left))`,
          paddingRight: `max(${isSmallScreen ? '0.75rem' : '1rem'}, env(safe-area-inset-right))`,
        }}
      >
        {/* Annotate mode (issue 1733) suspends navigation: the strip and the
            people chips leave the tab order, but keep their height, so the
            photo being drawn on does not move. */}
        <div style={annotating ? { visibility: 'hidden' } : undefined}>
          <LightboxFilmStrip
            photos={photos}
            currentIndex={currentIndex}
            onSelect={goToIndex}
            slug={slug}
            showFilenames={showOriginalFilename && !photoLabels.neutral}
          />
        </div>
        <div className="max-w-4xl mx-auto flex items-center justify-between gap-2 flex-wrap">
          <div className="text-white min-w-0" style={annotating ? { visibility: 'hidden' } : undefined}>
            <p className="text-sm opacity-75">
              {photoLabels.neutral
                ? photoLabels.at(currentIndex, photos.length)
                : `${currentIndex + 1} / ${photos.length}`}
            </p>
            {/* #508 — original camera filename next to the counter when
                the admin has flipped the matching toggle. Falls back to
                the storage filename only if `original_filename` is null
                (pre-migration-062 uploads). truncate + max-w keep long
                names from pushing the action row to another line. */}
            {showOriginalFilename && !photoLabels.neutral && (currentPhoto.original_filename || currentPhoto.filename) && (
              <p
                className="text-xs opacity-60 truncate max-w-[14rem] sm:max-w-md mt-0.5"
                title={currentPhoto.original_filename || currentPhoto.filename}
              >
                {currentPhoto.original_filename || currentPhoto.filename}
              </p>
            )}

            {/* Photo credit (#1561). The field is only in the payload when
                the gallery shows names to this viewer, so presence is the
                whole gate. "Uploaded by" for a guest upload, "Photo by" for
                the photographer's own photos carrying an EXIF or manual
                credit. */}
            {currentPhoto.credit_name && (
              <p
                className="text-xs opacity-75 truncate max-w-[14rem] sm:max-w-md mt-0.5"
                title={currentPhoto.credit_name}
                data-testid="lightbox-credit"
              >
                {currentPhoto.uploaded_by_guest
                  ? t('gallery.credits.uploadedBy', { name: currentPhoto.credit_name })
                  : t('gallery.credits.photoBy', { name: currentPhoto.credit_name })}
              </p>
            )}

            {/* Camera details (issue 1733, D1). In the payload only when the
                gallery shows them; the row is left out when nothing is known. */}
            {exifText && (
              <p
                className="text-xs opacity-60 truncate max-w-[14rem] sm:max-w-md mt-0.5"
                title={exifText}
                data-testid="lightbox-exif"
              >
                {exifText}
              </p>
            )}

            {/* People in this photo (#1074). The second way into the face
                filter: a guest looking at a photo of themselves can act on
                it without scrolling back to the strip.

                Only people the server already returned are shown, so hidden
                and ignored ones never appear here either. Unnamed people
                show their photo count, never an invented name. */}
            {peopleInPhoto.length > 0 && (
              <div className="flex items-center gap-1.5 flex-wrap mt-1.5">
                <span className="text-xs text-white opacity-60">
                  {t('gallery.people.inThisPhoto', { defaultValue: 'In this photo:' })}
                </span>
                {peopleInPhoto.map((person) => (
                  <button
                    key={person.id}
                    type="button"
                    onClick={() => {
                      onSelectPerson?.(person.id);
                      onClose();
                    }}
                    className="px-2 py-0.5 rounded-full bg-white/15 hover:bg-white/25 text-white text-xs transition-colors"
                  >
                    {person.label || t('gallery.people.unnamedCount', {
                      count: person.face_count,
                      defaultValue: `${person.face_count} photos`,
                    })}
                  </button>
                ))}
              </div>
            )}
          </div>

          {annotateOffered && (
            <LightboxModeSwitch
              ref={modeSelectRef}
              mode={mode}
              onChange={setMode}
              annotateDisabled={!annotation.canStart}
            />
          )}

          {/* Select mode. Out of the way, not unmounted, while drawing: the
              colour and decision controls keep their state. */}
          <div className="ml-auto flex items-center gap-1 sm:gap-2 flex-wrap justify-end" style={annotating ? { display: 'none' } : undefined}>
            <button
              onClick={handleZoomOut}
              disabled={zoom <= 1}
              className="p-2 bg-white/10 hover:bg-white/20 rounded-full transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
              aria-label={t('gallery.viewer.zoomOut', 'Zoom out')}
            >
              <ZoomOut className="w-5 h-5 text-white" />
            </button>
            <span
              className="text-white text-sm w-12 text-center"
              title={fullZoom.percent === null ? undefined : t('gallery.fullResolution.readout', '100% is the original size, pixel for pixel')}
            >
              {fullZoom.percent ?? Math.round(zoom * 100)}%
            </span>
            <button
              onClick={handleZoomIn}
              disabled={zoom >= fullZoom.maxZoom}
              className="p-2 bg-white/10 hover:bg-white/20 rounded-full transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
              aria-label={t('gallery.viewer.zoomIn', 'Zoom in')}
            >
              <ZoomIn className="w-5 h-5 text-white" />
            </button>
            {/* One-click return from zoomed to fit-to-screen (#886).
                Double-clicking the image does the same. */}
            <button
              onClick={resetZoom}
              disabled={zoom <= 1}
              className="p-2 bg-white/10 hover:bg-white/20 rounded-full transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
              aria-label={t('gallery.viewer.fitToScreen', 'Fit to screen')}
              title={t('gallery.viewer.fitToScreen', 'Fit to screen')}
            >
              <Minimize2 className="w-5 h-5 text-white" />
            </button>

            <div className="w-px h-6 bg-white/20 mx-2" />
            
            {photoAllowsDownload && !downloadLockedBySales && (
              <button
                onClick={handleDownload}
                // aria-disabled, not disabled: the click still reaches the
                // handler, which explains the refusal and re-reads the quota
                // an admin may have reset since.
                aria-disabled={!withinDownloadLimit || downloadPending || undefined}
                aria-busy={downloadPending || undefined}
                className={`p-2 bg-white/10 hover:bg-white/20 rounded-full transition-colors${withinDownloadLimit ? '' : ' opacity-50 cursor-not-allowed'}${downloadPending ? ' cursor-wait' : ''}`}
                aria-label={downloadPending
                  ? t('gallery.preparingDownload', 'Preparing your download…')
                  : currentPhoto && isVideoItem(currentPhoto)
                    ? t('gallery.tile.downloadVideo', 'Download video')
                    : t('gallery.tile.downloadPhoto', 'Download photo')}
                title={withinDownloadLimit
                  ? undefined
                  : t('gallery.downloadLimit.reached', 'Download limit reached. Please contact your photographer for more downloads.')}
              >
                {downloadPending
                  ? <Loader2 className="w-5 h-5 text-white animate-spin" aria-hidden="true" />
                  : <Download className="w-5 h-5 text-white" />}
              </button>
            )}

            {/* Photo sales: the photo's price as the lightbox's main action.
                A photo already in the cart opens the cart instead. */}
            {lightboxCartPhoto && <PhotoPurchaseButton photo={lightboxCartPhoto} onOpenCart={onClose} />}

            {printSales?.available && currentPhoto && isPhotograph(currentPhoto) && <button type="button"
              className="inline-flex items-center gap-2 rounded-full bg-white/10 hover:bg-white/20 px-3 py-2 text-white text-sm"
              onClick={() => { onClose(); printSales.openPhoto(currentPhoto.id); }} aria-label={t('printSales.printThisPhoto', 'Print this photograph')}>
              <Printer className="w-5 h-5" aria-hidden="true" /><span className="hidden sm:inline">{t('printSales.print', 'Print')}</span>
            </button>}

            {/* Inline Like */}
            {feedbackEnabled && feedbackSettings?.allow_likes && (
              <div className="flex items-center gap-1" {...feedbackHold}>
                <button
                  onClick={submitLike}
                  className={`p-2 rounded-full transition-colors ${myLiked ? 'bg-danger hover:opacity-90' : 'bg-white/10 hover:bg-white/20'}`}
                  aria-label={myLiked ? t('gallery.tile.unlikePhoto', 'Unlike photo') : t('gallery.tile.likePhoto', 'Like photo')}
                  title={myLiked ? t('gallery.tile.unlike', 'Unlike') : t('gallery.tile.like', 'Like')}
                >
                  {/* fill-current on the liked state so the heart is
                      actually visible against the red background — both
                      branches were `text-white` only (#538 follow-on
                      bug from @Tietge86). */}
                  <Heart className={`w-5 h-5 text-white ${myLiked ? 'fill-current' : ''}`} />
                </button>
                {/* Aggregate like count is admin-only when the admin
                    has hidden feedback from guests (#538 bug 3). Without
                    this gate, a guest could see how many other guests
                    liked a photo even with show_feedback_to_guests off. */}
                {feedbackSettings?.show_feedback_to_guests && (
                  <span className="text-white text-xs min-w-[1.5rem] text-center select-none">{likeCount}</span>
                )}
              </div>
            )}

            {/* Favourite (issue 1733): here with the other proofing actions,
                no longer in the feedback panel, which a gallery without
                comments or reactions never offered to open. */}
            {feedbackEnabled && feedbackSettings?.allow_favorites && (
              <div className="flex items-center" {...feedbackHold}>
                <PhotoFavorites
                  variant="toolbar"
                  photoId={String(currentPhoto.id)}
                  gallerySlug={slug}
                  isFavorited={bookmarkFilled}
                  favoriteCount={feedbackSettings?.show_feedback_to_guests ? favoriteCount : 0}
                  isEnabled
                  requireNameEmail={!!feedbackSettings?.require_name_email}
                  onFavoriteChange={(favorited) => {
                    favoriteToggleSeqRef.current += 1;
                    setMyFavorited(favorited);
                    if (favoriteLists) {
                      const active = favoriteLists.activeListId;
                      setMyFavoriteListIds((ids) => {
                        const rest = (ids ?? []).filter((id) => id !== active);
                        return favorited ? [...rest, active] : rest;
                      });
                    }
                    setFavoriteCount((c) => Math.max(0, c + (favorited ? 1 : -1)));
                  }}
                  onAccepted={reloadFavorite}
                  onSaved={onFeedbackChange ? (savedPhotoId) => onFeedbackChange(Number(savedPhotoId)) : undefined}
                />
                {/* Which list the bookmark saves to (issue 2303). */}
                <FavoriteListSwitcher variant="toolbar" className="ml-1" />
              </div>
            )}

            {/* Inline Rating */}
            {feedbackEnabled && feedbackSettings?.allow_ratings && (
              <div className="flex items-center gap-1 ml-1" aria-label={t('feedback.ratePhoto', 'Rate photo')} {...feedbackHold}>
                {[1,2,3,4,5].map((i) => (
                  <button
                    key={i}
                    // Clicking the current rating again clears it (#884) —
                    // 0 tells the backend to delete the guest's rating.
                    onClick={() => submitRating(i === myRating ? 0 : i)}
                    className="p-1"
                    aria-label={i === myRating
                      ? t('feedback.removeRating', 'Remove rating')
                      : t('feedback.rateStar', 'Rate {{count}} stars', { count: i })}
                    title={i === myRating
                      ? t('feedback.removeRating', 'Remove rating')
                      : t('feedback.rateStar', 'Rate {{count}} stars', { count: i })}
                  >
                    <Star className={`w-5 h-5 ${myRating >= i ? 'text-rating fill-rating' : 'text-white/70'}`} />
                  </button>
                ))}
                {/* The average is other guests' ratings: shown only when the
                    event shares feedback with guests, like the like count. */}
                {feedbackSettings?.show_feedback_to_guests && (
                  <span className="text-white/90 text-xs ml-2 select-none">{avgRating.toFixed(1)} ({totalRatings})</span>
                )}
              </div>
            )}
            
            {/* Inline color labels (#1044). In the toolbar rather than the
                feedback panel: the whole point is a fast keyboard/click
                proofing pass, which a panel toggle would interrupt. */}
            {feedbackEnabled && feedbackSettings?.allow_color_labels && (
              <div className="flex items-center gap-1 ml-1" {...feedbackHold}>
                <PhotoColorLabels
                  photoId={String(currentPhoto.id)}
                  gallerySlug={slug}
                  myColorLabel={myColorLabel}
                  colorLabelCounts={feedbackSettings?.show_feedback_to_guests ? colorLabelCounts : {}}
                  isEnabled
                  requireNameEmail={!!feedbackSettings?.require_name_email}
                  shortcutHints={colorShortcutHints(keybindMode)}
                  onColorLabelChange={(label) => {
                    setMyColorLabel(label);
                    if (onFeedbackChange) onFeedbackChange();
                  }}
                />
              </div>
            )}

            {/* Approve / reject (issue 744), beside the colour labels for the
                same reason: a proofing pass, not a panel detour. */}
            {feedbackEnabled && feedbackSettings?.allow_decisions && (
              <div className="flex items-center ml-1" {...feedbackHold}>
                <PhotoDecision
                  photoId={String(currentPhoto.id)}
                  gallerySlug={slug}
                  myDecision={myDecision}
                  myReason={myDecisionReason}
                  requireNameEmail={!!feedbackSettings?.require_name_email}
                  onDecisionChange={(decision, reason) => {
                    setMyDecision(decision);
                    setMyDecisionReason(reason);
                    if (onFeedbackChange) onFeedbackChange();
                  }}
                />
              </div>
            )}

            {/* Feedback button with indicator. Likes/ratings have their
                own dedicated toolbar buttons above, so this panel toggle
                only has work to do when comments (#518) or the emoji
                reaction bar (#839) live inside the panel. */}
            {feedbackEnabled && (feedbackSettings?.allow_comments || feedbackSettings?.allow_reactions) && (
              <button
                onClick={() => {
                  setShowFeedback(!showFeedback);
                }}
                className="relative p-2 bg-black/40 hover:bg-black/60 rounded-full border border-white/40 transition-colors"
                aria-label={t('feedback.togglePanel', 'Toggle feedback')}
                title={(currentPhoto.comment_count ?? 0) > 0
                  ? t('feedback.panelTitleWithCount', { count: currentPhoto.comment_count ?? 0, defaultValue: 'Photo feedback ({{count}} comments)' })
                  : t('feedback.panelTitle', 'Photo feedback')}
              >
                <MessageSquare className="w-5 h-5 text-white" />
                {((currentPhoto.comment_count ?? 0) > 0 || (currentPhoto.average_rating ?? 0) > 0) && (
                  <span className="absolute -top-1 -right-1 bg-accent-dark text-accent-fg text-xs rounded-full w-5 h-5 flex items-center justify-center">
                    {(currentPhoto.comment_count ?? 0) > 0 ? currentPhoto.comment_count ?? 0 : '★'}
                  </span>
                )}
              </button>
            )}
          </div>

          {/* Annotate mode: the drawing tools in place of the actions above. */}
          {annotating && <AnnotationToolbar annotation={annotation} />}
        </div>
      </div>

      {/* Image/Video container.
         For photos this hosts a 3-slide carousel (prev/current/next) so
         swipe gestures animate the track and the neighbour images preload
         while the user views the current one. Videos still render as a
         single player — sliding video elements during a drag is awkward
         and the carousel adds nothing for that case. */}
      {(() => {
        const isVideoCurrent = currentPhoto.media_type === 'video';

        // Stable per-slide keys so React's reconciler can MOVE existing
        // DOM nodes across slot positions on commit rather than
        // re-fetching the AuthenticatedImage at the new position (#505 —
        // that re-fetch is what caused the black blink during swipe).
        // Edge case: 2-photo galleries assign the same photo to both
        // `prev` and `next`; fall back to slot-prefixed keys to keep
        // siblings unique. >2-photo galleries (the common case) get
        // plain photo.id keys so a "next becomes current" commit
        // preserves the loaded image instance.
        const slideKey = (photo: Photo | null, slot: 'prev' | 'current' | 'next') => {
          if (!photo) return `empty-${slot}`;
          if (photos.length === 2) return `${slot}-${photo.id}`;
          return `photo-${photo.id}`;
        };

        const renderSlide = (photo: Photo | null, isCurrent: boolean, slot: 'prev' | 'current' | 'next') => {
          // Reserve the slot even when there's no neighbour (single-photo
          // gallery) so the flex layout keeps slides aligned.
          if (!photo) {
            return <div key={slideKey(photo, slot)} className="h-full" style={{ flex: '0 0 33.3333%' }} aria-hidden="true" />;
          }

          // Neighbouring slides are plain thumbnails — they're only on
          // screen during the swipe animation, so we save the work of a
          // protected canvas pipeline for them. The current slide keeps
          // the full protection chain. Wrapper className matches the
          // current slide so object-contain sizing renders the same
          // visible height (#505 — earlier `px-2` made wide images
          // shorter on neighbours than on current).
          if (!isCurrent) {
            return (
              <div key={slideKey(photo, slot)} className="h-full flex items-center justify-center" style={{ flex: '0 0 33.3333%' }}>
                {photo.media_type === 'video' && photo.thumbnail_url ? (
                  // Through AuthenticatedImage, so a poster the server is
                  // still building is asked for again (issue 2275).
                  <AuthenticatedImage
                    queuePriority="prefetch"
                    src={photo.thumbnail_url}
                    alt={slideAlt(photo)}
                    className="max-w-full max-h-full object-contain select-none pointer-events-none"
                    draggable={false}
                    isGallery={true}
                    slug={slug}
                  />
                ) : (
                  <AuthenticatedImage
                    // One arrow-key press from being on screen: ahead of the
                    // grid backlog, but never ahead of the slide being
                    // viewed (#1287).
                    queuePriority="prefetch"
                    // Prefer the lightbox preview tier when the admin
                    // opted in (#492). Falls back to `url` (the
                    // original) when preview_url is null — happens
                    // when the toggle is off, when the photo is a
                    // video, or briefly while lazy generation runs.
                    src={lightboxImageUrl(photo)}
                    alt={slideAlt(photo)}
                    fallbackSrc={photo.thumbnail_url || undefined}
                    className="max-w-full max-h-full object-contain select-none pointer-events-none"
                    draggable={false}
                    isGallery={true}
                    slug={slug}
                  />
                )}
              </div>
            );
          }

          const imageStyle: React.CSSProperties = {
            transform: `scale(${zoom}) translate(${dragOffset.x / zoom}px, ${dragOffset.y / zoom}px)`,
            // No transition while a finger drives the transform: a pinch
            // retargeting a 0.2s transition on every touchmove makes
            // Safari promote and demote the image layer per frame, which
            // flickers. The toolbar buttons and wheel keep the easing.
            transition: isDragging || isPinching ? 'none' : 'transform 0.2s',
            // Own compositor layer for the gesture only, so Safari scales
            // a texture instead of repainting the 300%-wide track layer —
            // and repaints sharp once the fingers lift.
            willChange: isDragging || isPinching ? 'transform' : undefined,
          };

          return (
            <div
              key={slideKey(photo, slot)}
              ref={fullZoom.slideRef}
              className="relative h-full flex items-center justify-center"
              style={{ flex: '0 0 33.3333%' }}
            >
              <AuthenticatedImage
                // The user is looking at this one right now: top tier, ahead of
                // both the grid backlog and the neighbour prefetches enqueued
                // around it (#1287).
                queuePriority="high"
                // Same preview-prefer-with-fallback logic as the
                // off-screen tile above (#492).
                src={lightboxImageUrl(photo)}
                alt={slideAlt(photo)}
                fallbackSrc={photo.thumbnail_url || undefined}
                className="max-w-full max-h-full object-contain select-none"
                // Invisible under the painted original, still laid out and
                // still the target of every click, drag and context menu.
                style={fullZoom.previewHidden
                  ? { ...imageStyle, opacity: 0 }
                  : openingCoversSlide
                    // Faded in over the grown tile image once both are ready.
                    ? { ...imageStyle, opacity: opening.revealing ? 1 : 0, transition: `opacity ${OPEN_FADE_MS}ms` }
                    : imageStyle}
                draggable={false}
                isGallery={true}
                slug={slug}
                // Stable callback: the zoom measures the preview and the scrub's
                // stand-in leaves once this is in.
                onLoad={handleSlidePreviewLoad}
                onError={handleSlidePreviewError}
                useCanvasRendering={useCanvasRendering || protectionLevel === 'maximum'}
                onFallbackChange={(shown) => setFallbackPhotoId((prev) => (shown ? photo.id : prev === photo.id ? null : prev))}
                onProtectionViolation={(violationType) => {
                  console.warn(`Protection violation in lightbox for photo ${photo.id}: ${violationType}`);

                  analyticsService.track('lightbox_protection_violation', { violationType, protectionLevel, zoom });

                  if (protectionLevel === 'maximum' &&
                      ['devtools_detected', 'print_screen_detected', 'canvas_access_blocked'].includes(violationType)) {
                    onClose();
                  }
                }}
              />
              <FullResolutionImage overlay={fullZoom.overlay} style={imageStyle} />
              {/* A drawing on this photo (issue 1733): the strokes being
                  drawn, or a stored one picked from the comments. It shares
                  the image's centre and transform, so it follows zoom and
                  pan, and rides the track with the slide. It comes after the
                  image on purpose: the image has to stay this slide's first
                  child, as it is on a neighbouring slide, or React remounts
                  it (and fetches it again) when a prefetched neighbour
                  becomes the slide on screen. */}
              {(annotating || annotation.visible) && (
                <ImageAnnotationOverlay
                  annotation={annotation.visible}
                  label={t('feedback.annotation.overlayLabel', 'Drawing on the photo')}
                  svgStyle={{
                    transform: `scale(${zoom}) translate(${dragOffset.x / zoom}px, ${dragOffset.y / zoom}px)`,
                    transition: isDragging || isPinching ? 'none' : 'transform 0.2s',
                  }}
                  draw={annotating && !annotation.atLimit
                    ? { tool: annotation.tool, color: annotation.color, onStroke: annotation.addStroke }
                    : undefined}
                />
              )}
            </div>
          );
        };

        // The stage's box, shared with the opening stand-in below.
        const stageStyle: React.CSSProperties = {
          right: isDesktopFeedback ? `${desktopFeedbackWidth}px` : 0,
          // Stop above the opaque toolbar so it never masks the
          // photo (#888).
          bottom: `${toolbarHeight}px`,
        };

        return (
          <>
          {/* The opening photo grown out of its tile, before the stage so a
              loaded slide covers it. Outside the stage, whose overflow would
              clip a tile under the toolbar. Mounted once the toolbar is
              measured (a layout effect, before the first paint), so the stage
              it grows into has its final size. */}
          {openingCoversSlide && opening.origin !== 'thumbnail' && toolbarHeight > 0 && !scrubbing && !isVideoCurrent && (
            <LightboxOpenGrow
              origin={opening.origin}
              aspect={currentPhoto.width && currentPhoto.height ? currentPhoto.width / currentPhoto.height : null}
              maxLongEdge={lightboxImageLongEdge(currentPhoto)}
              stageStyle={stageStyle}
              loaded={opening.loaded === true}
              onReveal={() => setOpening((prev) => prev && { ...prev, revealing: true })}
              onDone={() => setOpening(null)}
              // Its image is gone (a revoked tile URL): the fetched thumbnail
              // takes its place, unless the slide is already in: no load would
              // follow to take the thumbnail away again.
              onError={() => setOpening((prev) => prev && (prev.loaded ? null : { ...prev, origin: 'thumbnail' }))}
            />
          )}
          <div
            ref={trackContainerRef}
            className="absolute top-0 left-0 overflow-hidden z-0"
            onDoubleClick={isVideoCurrent ? undefined : handleDoubleClick}
            onMouseDown={isVideoCurrent ? undefined : handleMouseDown}
            onMouseMove={isVideoCurrent ? undefined : handleMouseMove}
            onMouseUp={isVideoCurrent ? undefined : handleMouseUp}
            onMouseLeave={isVideoCurrent ? undefined : handleMouseUp}
            onTouchStart={isVideoCurrent ? undefined : handleTouchStart}
            onTouchMove={isVideoCurrent ? undefined : handleTouchMove}
            onTouchEnd={isVideoCurrent ? undefined : handleTouchEnd}
            onTouchCancel={isVideoCurrent ? undefined : handleTouchCancel}
            style={{
              cursor: isVideoCurrent ? 'default' : (zoom > 1 ? (isDragging ? 'grabbing' : 'grab') : 'default'),
              ...stageStyle,
              // Tell the browser we handle horizontal gestures ourselves so
              // it doesn't fight us with edge-swipe back navigation, native
              // pinch-zoom, etc. Videos keep default touch behaviour.
              touchAction: isVideoCurrent ? 'auto' : 'none',
            }}
          >
            {/* Hold-to-scrub stand-in (issue 1733): the thumbnail, in place of
                the slides while a key is held — so no preview is requested for
                a photo passed over — and underneath the landed slide until its
                preview has loaded. Also underneath the opening photo when the
                tile's image it grew from will not show. */}
            {(scrubbing || ((scrub.standIn || (openingShown && opening.origin === 'thumbnail')) && !isVideoCurrent)) && (
              <LightboxScrubStandIn photos={photos} currentIndex={currentIndex} slug={slug} />
            )}
            {scrubbing ? null : isVideoCurrent && videoLocked ? (
              <div className="w-full h-full flex items-center justify-center p-6">
                {/* Theme-token panel, like the feedback panel: the lightbox
                    ground is black, so a black panel would leave bare text. */}
                <div
                  className="max-w-sm flex flex-col items-center gap-3 rounded-lg border bg-surface px-6 py-5 text-center text-sm shadow-xl"
                  style={{ color: 'var(--color-text)', borderColor: 'var(--color-surface-border)' }}
                  role="status"
                  data-testid="lightbox-video-locked"
                >
                  <Lock size={24} style={{ color: 'var(--color-muted-text)' }} aria-hidden="true" />
                  {videoUnavailableMessage(downloadQuota.previewOnly)}
                </div>
              </div>
            ) : isVideoCurrent ? (
              <div className="w-full h-full flex items-center justify-center">
                <VideoPlayer
                  src={currentPhoto.url}
                  hlsSrc={currentPhoto.hls_url}
                  poster={videoPoster}
                  // A definite height, so the <video>'s h-full object-contain
                  // fits the clip into the stage. With the default 'auto' it
                  // laid out at its natural aspect from the full width, and
                  // the player's overflow-hidden cut a portrait clip to its
                  // top (issue 2314).
                  height="100%"
                  className="max-w-full max-h-full"
                  controls={true}
                  autoPlay={false}
                  preload={videoTakesSlot ? 'none' : undefined}
                  onPlaybackStart={refreshQuotaAfterVideo}
                  onLoadError={refreshQuotaAfterVideo}
                />
              </div>
            ) : (
              <div
                className="absolute inset-0 flex items-stretch"
                style={{
                  width: '300%',
                  transform: trackTransform,
                  transition: trackTransition,
                  willChange: 'transform',
                }}
                onTransitionEnd={handleTrackTransitionEnd}
              >
                {renderSlide(prevPhoto, false, 'prev')}
                {renderSlide(currentPhoto, true, 'current')}
                {renderSlide(nextPhoto, false, 'next')}
              </div>
            )}
            {fullZoom.loading && (
              <div
                role="status"
                data-testid="lightbox-full-resolution-loading"
                className="absolute bottom-3 left-1/2 -translate-x-1/2 z-10 flex items-center gap-2 rounded-full bg-black/60 px-3 py-1 text-xs text-white pointer-events-none"
              >
                <Loader2 className="w-3 h-3 animate-spin" aria-hidden="true" />
                {t('gallery.fullResolution.loading', 'Loading full resolution…')}
              </div>
            )}
          </div>
          </>
        );
      })()}

      {/* Feedback Panel */}
      {showFeedback && (
        <div
          className="absolute right-0 top-0 bottom-0 w-full sm:w-[26rem] bg-surface text-theme shadow-xl z-20 overflow-y-auto flex flex-col border-l border-border-token"
          style={isSmallScreen ? {
            // On a phone the panel covers the photo but not the bar (issue
            // 1733), so the mode switch stays under the thumb. Out of the way
            // while drawing, but still mounted so the comment is kept.
            bottom: `${toolbarHeight}px`,
            display: annotating ? 'none' : undefined,
          } : undefined}
        >
          <div className="sticky top-0 bg-surface border-b border-border-token px-4 py-3 flex items-center justify-between">
            <h3 className="font-semibold text-theme">{t('feedback.panelTitle', 'Photo feedback')}</h3>
            <button
              type="button"
              onClick={() => setShowFeedback(false)}
              className="p-1 hover-surface rounded transition-colors"
              aria-label={t('feedback.closePanel', 'Close feedback')}
            >
              <X className="w-5 h-5" />
            </button>
          </div>
          <div className="p-4 flex-1 overflow-y-auto" {...feedbackHold}>
            <CommentAnnotationContext.Provider value={annotation.context}>
              <PhotoFeedback
                photoId={String(feedbackPhotoIdRef.current ?? currentPhoto.id)}
                editRevision={guestEditRevision(photos.find((p) => p.id === (feedbackPhotoIdRef.current ?? currentPhoto.id)) ?? currentPhoto)}
                gallerySlug={slug}
                className="space-y-4"
                // Only when someone above refreshes the row; otherwise the
                // panel's buttons invalidate the list themselves.
                onFeedbackUpdate={onFeedbackChange ? (toggledPhotoId) => onFeedbackChange(toggledPhotoId) : undefined}
              />
            </CommentAnnotationContext.Provider>
          </div>
        </div>
      )}

      {/* Identity Modal for required name/email */}
      <FeedbackIdentityModal
        isOpen={showIdentityModal}
        onClose={() => { setShowIdentityModal(false); setPendingAction(null); }}
        onSubmit={async (name, email) => {
          setSavedIdentity({ name, email });
          setShowIdentityModal(false);
          if (pendingAction?.type === 'like') {
            try {
              await feedbackService.submitFeedback(slug, String(currentPhoto.id), {
                feedback_type: 'like',
                guest_name: name,
                guest_email: email,
              });
              setMyLiked(true);
            } catch (err) {
              // Per-guest cap reached (#655) on the post-identity-modal submit.
              // Anything else is said out loud too: rethrown from here it was
              // a rejection nobody handled, so the heart again did nothing.
              if (!handleLimitError(err)) showLikeError(err);
            }
          } else if (pendingAction?.type === 'rating' && typeof pendingAction.rating === 'number') {
            // Explicit number check above: a pending rating of 0 (= clear
            // my rating, #884) must still be submitted.
            // Held like a direct rating: a star clicked meanwhile is ignored.
            const ratedPhotoId = currentPhoto.id;
            ratingPendingRef.current.add(ratedPhotoId);
            let saved = true;
            try {
              await feedbackService.submitFeedback(slug, String(ratedPhotoId), {
                feedback_type: 'rating',
                rating: pendingAction.rating,
                guest_name: name,
                guest_email: email,
              });
            } catch (err) {
              saved = false;
              showRatingError(err);
            } finally {
              ratingPendingRef.current.delete(ratedPhotoId);
            }
            if (saved) {
              setMyRating(pendingAction.rating);
              // Refresh the visible average/count — parity with the direct
              // submit paths, and required for a clear (#884) so the old
              // average doesn't linger until the photo is reopened.
              try {
                const fresh = await feedbackService.getPhotoFeedback(slug, String(currentPhoto.id));
                setAvgRating(Number(fresh.summary?.average_rating) || 0);
                setTotalRatings(Number(fresh.summary?.total_ratings) || 0);
              } catch {}
            }
          } else if (pendingAction?.type === 'color_label' && pendingAction.color) {
            try {
              await feedbackService.submitFeedback(slug, String(currentPhoto.id), {
                feedback_type: 'color_label',
                color_label: pendingAction.color,
                guest_name: name,
                guest_email: email,
              });
              setMyColorLabel(pendingAction.color === myColorLabel ? null : pendingAction.color);
            } catch (err) {
              if (!handleLimitError(err)) throw err;
            }
          }
          // Sync gallery photo list (feedback filter chips) — parity with
          // the direct submit paths.
          if (onFeedbackChange) onFeedbackChange(pendingAction?.type === 'like' ? currentPhoto.id : undefined);
          setPendingAction(null);
        }}
        // In the guest's language, as the panel's controls had it.
        feedbackType={
          pendingAction?.type === 'rating' ? t('feedback.rating', 'rating')
            : pendingAction?.type === 'color_label' ? t('feedback.colorLabel', 'color label')
              : t('feedback.like', 'like')
        }
      />
      {/* Per-guest cap modal (#655). Single instance fires for any of the
          lightbox's submitFeedback paths via the shared hook. */}
      {limitModal}
    </div>
  );
};
