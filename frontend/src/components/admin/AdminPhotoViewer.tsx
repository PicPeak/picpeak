import { usePhotoSelection } from '../../hooks/usePhotoSelection';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { X, ChevronLeft, ChevronRight, Download, Trash2, Tag, Calendar, Camera, HardDrive, Eye, MousePointer, MessageSquare, Star, Heart, CheckCircle, XCircle, AlertCircle, UserRound, Euro, ThumbsUp, ThumbsDown, Pencil, Image as ImageIcon, Crosshair, Sparkles, SlidersHorizontal } from 'lucide-react';
import { toast } from 'react-toastify';
import { useQuery, useQueryClient } from '@tanstack/react-query';

import { AdminPhoto } from '../../services/photos.service';
import { photosService } from '../../services/photos.service';
import { feedbackService, type PhotoFeedback, type FeedbackSummary } from '../../services/feedback.service';
import { Badge, Button, useConfirm } from '../common';
import { pushDialogLayer } from '../common/Modal';
import { AdminAuthenticatedImage } from './AdminAuthenticatedImage';
import { AdminAuthenticatedVideo } from './AdminAuthenticatedVideo';
import { VideoPosterPicker, formatPosterOffset } from './VideoPosterPicker';
import { PhotoFocalPointEditor } from './PhotoFocalPointEditor';
import { ImageAnnotationOverlay } from '../gallery/annotation/ImageAnnotationOverlay';
import { useDrawingsOnRevision } from '../gallery/annotation/useDrawingsOnRevision';
import { parseAnnotation } from '../../utils/photoAnnotation';
import { useLocalizedDate } from '../../hooks/useLocalizedDate';
import { COLOR_LABELS, COLOR_LABEL_SWATCHES, type ColorLabel, type KeybindMode } from '../../services/feedback.service';
import { resolveFeedbackKey, colorShortcutHints, isTypingTarget } from '../../utils/feedbackKeybinds';
import { radioGroupKeyDown } from '../../utils/ariaKeyboard';
import { useTranslation } from 'react-i18next';
import { defaultCategoryLabel } from '../../utils/mediaCounts';
import { exifLine } from '../../utils/photoExif';
import { useMutationWithToast, useModal } from '../../hooks';
import { deleteOneConfirm, deletedMessage } from './photoDeleteCopy';
import { isImeComposing } from '../../utils/imeComposition';
import { formatPhotoPrice } from '../../features/photo-sales/photoSales';
import { usePermission } from '../../hooks/usePermission';
import { useFeatureEnabled } from '../../contexts/FeatureFlagsContext';
import { useEditorFits } from '../../features/photo-editor/viewport';

// The photo editor is its own chunk, fetched when it is opened.
import type { PhotoEditorHandle } from '../../features/photo-editor/PhotoEditor';
import { useEditorPhotos } from '../../features/photo-editor/useEditorPhotos';

const PhotoEditor = React.lazy(() => import('../../features/photo-editor/PhotoEditor'));

type AdminFeedbackResponse = {
  feedback: PhotoFeedback[];
  summary?: FeedbackSummary;
};

/** A key pressed on a custom radio (`role="radio"`), such as the highlight pin. */
const isRadioTarget = (target: EventTarget | null): boolean => (
  target instanceof Element && target.closest('[role="radio"]') !== null
);

interface AdminPhotoViewerProps {
  photos: AdminPhoto[];
  initialIndex: number;
  eventId: number;
  onClose: () => void;
  onPhotoDeleted: () => void;
  categories: Array<{ id: number; name: string; slug: string }>;
  /** Days a deleted photo stays in the trash (issue 1733); 0 or unknown: deleting is final. */
  trashRetentionDays?: number;
  // Photo sales: per-photo price override editor, shown
  // only for priced galleries.
  photoPricing?: { isPriced: boolean; defaultPrice: number };
}

export const AdminPhotoViewer: React.FC<AdminPhotoViewerProps> = (props) => {
  const { photos, eventId } = props;
  const selection = usePhotoSelection(photos, props.initialIndex);
  const { setCurrentIndex } = selection;
  const queryClient = useQueryClient();
  // The photo the editor was opened on; null while it is closed. Held here,
  // above everything that decides whether the editor may be *opened*: an
  // open editor follows its own photo and may hold unsaved adjustments, so
  // it stays until it is closed, whatever the list does meanwhile (the
  // viewer's photo gone, a video in its place, the list empty for a moment)
  // and whatever the flag or the permission reads on a refetch.
  const [editorOn, setEditorOn] = useState<number | null>(null);
  // The photos it works over: the list as it was when it opened, with rows
  // from the gallery's whole listing, polled, and its duplicates (as for the
  // Photos tab's Edit photos), so a photo saved out of a filter such as
  // "Not edited" still shows its render's state in the footer.
  const [editorSet, setEditorSet] = useState<AdminPhoto[] | null>(null);
  const editorPhotos = useEditorPhotos(eventId, editorOn !== null ? editorSet : null, photos);
  const openEditor = (photoId: number) => { setEditorSet(photos); setEditorOn(photoId); };
  const editor = useRef<PhotoEditorHandle>(null);
  // The studio's editor settings are settings.edit (the RAW notice's "Don't show again").
  const canEditSettings = usePermission('settings.edit');
  // While the editor is open it is the window on top, and closing starts
  // with it: whatever asks the viewer to close (its X, a key, the last
  // photo deleted) asks the editor instead, which closes at once when
  // nothing is unsaved and through its own question otherwise. The viewer
  // stays; it never takes an unsaved edit with it.
  const closeViewer = () => {
    if (editorOn !== null) editor.current?.requestClose();
    else props.onClose();
  };
  return (
    <>
      {selection.currentPhoto && (
        <AdminPhotoViewerContent
          {...props}
          {...selection}
          currentPhoto={selection.currentPhoto}
          onClose={closeViewer}
          onOpenEditor={openEditor}
          editorOpen={editorOn !== null}
        />
      )}
      {editorOn !== null && (
        <React.Suspense fallback={<div className="fixed inset-0 z-50 bg-black/80" aria-busy="true" />}>
          <PhotoEditor
            ref={editor}
            eventId={eventId}
            photos={editorPhotos}
            initialPhotoId={editorOn}
            onClose={(photoId) => {
              setEditorOn(null);
              setEditorSet(null);
              // The viewer goes on with the photo the editor was closed on.
              const at = photos.findIndex((p) => p.id === photoId);
              if (at >= 0) setCurrentIndex(at);
            }}
            onChanged={() => { queryClient.invalidateQueries({ queryKey: ['admin-event-photos'] }); }}
            canEditSettings={canEditSettings}
          />
        </React.Suspense>
      )}
    </>
  );
};

type ViewerContentProps = AdminPhotoViewerProps & {
  currentPhoto: AdminPhoto;
  currentIndex: number;
  setCurrentIndex: React.Dispatch<React.SetStateAction<number>>;
  /** Opens the photo editor on a photo (the viewer above keeps it). */
  onOpenEditor: (photoId: number) => void;
  /** The editor is open, over this content. */
  editorOpen: boolean;
};

const AdminPhotoViewerContent: React.FC<ViewerContentProps> = ({
  photos, eventId, onClose, onPhotoDeleted, categories, trashRetentionDays, currentPhoto, currentIndex, setCurrentIndex, onOpenEditor, editorOpen,
  photoPricing,
}) => {
  // Photo sales: per-photo price override state. Held
  // locally so the sidebar answers at once; the grid refreshes through the
  // same onPhotoDeleted callback the category edit uses.
  const [priceOverrides, setPriceOverrides] = useState<Record<number, number | null>>({});
  const [editingPrice, setEditingPrice] = useState(false);
  const [priceDraft, setPriceDraft] = useState('');
  const [savingPrice, setSavingPrice] = useState(false);
  const effectivePrice = Object.prototype.hasOwnProperty.call(priceOverrides, currentPhoto.id)
    ? priceOverrides[currentPhoto.id]
    : (currentPhoto.photo_price ?? null);
  useEffect(() => { setEditingPrice(false); }, [currentPhoto.id]);

  const savePrice = async (value: number | null) => {
    setSavingPrice(true);
    try {
      const result = await photosService.updatePhotoPrice(eventId, currentPhoto.id, value);
      setPriceOverrides((prev) => ({ ...prev, [currentPhoto.id]: result.photo_price ?? null }));
      setEditingPrice(false);
      toast.success(t('photoSales.photoPriceSaved', 'Photo price updated'));
      queryClient.invalidateQueries({ queryKey: ['admin-event-photos', String(eventId)] });
      onPhotoDeleted();
    } catch (error: any) {
      toast.error(error?.response?.data?.error || t('common.error'));
    } finally {
      setSavingPrice(false);
    }
  };
  const [isDeleting, setIsDeleting] = useState(false);
  const { t } = useTranslation();
  const confirm = useConfirm();
  // The photographer's own triage mark (#1044 follow-up). Held locally and
  // seeded from the row so the star/colour UI responds instantly; the grid
  // picks it up when its query is invalidated.
  const [myMarks, setMyMarks] = useState<Record<number, { rating: number | null; color_label: ColorLabel | null }>>({});
  const categoryMenuModal = useModal();
  const commentsModal = useModal();
  const posterModal = useModal();
  const focalModal = useModal();
  // Picking a frame is photos.edit; a reader still sees which frame it is.
  const canEditPhotos = usePermission('photos.edit');
  const photoEditorEnabled = useFeatureEnabled('photoEditor');
  // Several categories per photo (issue 2742): the menu ticks them instead
  // of picking one.
  const multiCategory = useFeatureEnabled('multiCategory');
  const queryClient = useQueryClient();
  const { formatDateTime: fmtDateTime } = useLocalizedDate();
  
  const isVideo = currentPhoto
    ? (currentPhoto.media_type === 'video' ||
      (currentPhoto.mime_type && String(currentPhoto.mime_type).startsWith('video/')) ||
      currentPhoto.type === 'video')
    : false;
  const averageRating = currentPhoto?.average_rating ?? 0;
  const likeCount = currentPhoto?.like_count ?? 0;
  const favoriteCount = currentPhoto?.favorite_count ?? 0;

  // Fetch feedback for current photo
  const { data: feedbackData } = useQuery<AdminFeedbackResponse>({
    // With the applied edit revision: the drawings are read
    // again, placed on the new picture, when an edit lands.
    queryKey: ['admin-photo-feedback', eventId, currentPhoto?.id, currentPhoto?.edit_applied_rev ?? 0],
    queryFn: () => feedbackService.getEventFeedback(eventId.toString(), {
      photoId: currentPhoto?.id.toString(),
      status: 'all' // Get all comments including unapproved
    }),
    enabled: !!currentPhoto
  });

  const listedComments = useMemo(
    () => (feedbackData?.feedback ?? []).filter((item): item is PhotoFeedback => item.feedback_type === 'comment'),
    [feedbackData],
  );
  // A drawing is laid over the picture of the revision it was placed for
  // only. The list this viewer shows may be older than the comments: then
  // it is read again, and the drawing waits for its picture.
  const comments = useDrawingsOnRevision(listedComments, currentPhoto.edit_applied_rev ?? 0, String(currentPhoto.id), () => {
    queryClient.invalidateQueries({ queryKey: ['admin-event-photos'] });
  });
  // Approve / reject (issue 744): who decided which way, and why. Hidden rows
  // are not counted anywhere else either.
  const decisions = (feedbackData?.feedback ?? []).filter((item) => item.feedback_type === 'decision' && !item.is_hidden);
  // The comment whose drawing lies on the photo (issue 1733). Looked up among
  // this photo's comments, so stepping to another photo clears it.
  const [shownAnnotationId, setShownAnnotationId] = useState<number | null>(null);
  const shownAnnotation = parseAnnotation(comments.find((comment) => comment.id === shownAnnotationId)?.annotation);

  const goToPrevious = () => {
    setCurrentIndex((prev) => (prev > 0 ? prev - 1 : photos.length - 1));
  };

  const goToNext = () => {
    setCurrentIndex((prev) => (prev < photos.length - 1 ? prev + 1 : 0));
  };

  const handleDelete = async () => {
    if (!(await confirm({
      message: deleteOneConfirm(t, currentPhoto.filename, trashRetentionDays),
      variant: 'danger',
      confirmLabel: t('admin.photos.deleteOneAction', 'Delete photo'),
    }))) {
      return;
    }

    setIsDeleting(true);
    try {
      const result = await photosService.deletePhoto(eventId, currentPhoto.id);
      toast.success(deletedMessage(t, 1, result));
      
      // Close viewer if this was the last photo
      if (photos.length === 1) {
        onClose();
      } else {
        // Move to next photo if available, otherwise previous
        if (currentIndex === photos.length - 1) {
          setCurrentIndex(currentIndex - 1);
        }
      }
      
      onPhotoDeleted();
    } catch (error) {
      toast.error(t('photos.deleteFailed', 'Failed to delete photo'));
    } finally {
      setIsDeleting(false);
    }
  };

  // An edited photo offers the edit as guests get it, and the original.
  const handleDownload = async (edited = false) => {
    try {
      if (edited) await photosService.downloadPhoto(eventId, currentPhoto.id, currentPhoto.filename, Boolean(isVideo), { edited });
      else await photosService.downloadPhoto(eventId, currentPhoto.id, currentPhoto.filename, Boolean(isVideo));
      toast.success(t('events.downloadStarted', 'Download started'));
    } catch (error) {
      toast.error(t('photos.downloadFailed', 'Failed to download photo'));
    }
  };

  // Photo credit (#1561). Held locally after a save so the sidebar answers at
  // once; the grid refreshes through onPhotoDeleted like the category does.
  const [creditOverrides, setCreditOverrides] = useState<Record<number, string | null>>({});
  const [editingCredit, setEditingCredit] = useState(false);
  const [creditDraft, setCreditDraft] = useState('');
  const [savingCredit, setSavingCredit] = useState(false);
  const creditName = Object.prototype.hasOwnProperty.call(creditOverrides, currentPhoto.id)
    ? creditOverrides[currentPhoto.id]
    : currentPhoto.credit_name ?? null;
  useEffect(() => { setEditingCredit(false); }, [currentPhoto.id]);
  const exifText = exifLine(currentPhoto.exif);

  const saveCredit = async (value: string | null) => {
    setSavingCredit(true);
    try {
      const result = await photosService.setPhotoCredit(eventId, currentPhoto.id, value);
      setCreditOverrides((prev) => ({ ...prev, [currentPhoto.id]: result.credit_name }));
      setEditingCredit(false);
      toast.success(value === null ? t('admin.photos.credit.cleared') : t('admin.photos.credit.saved'));
      queryClient.invalidateQueries({ queryKey: ['admin-photo-credits', eventId] });
      onPhotoDeleted();
    } catch (error: any) {
      // The server says why a name was refused (e.g. nothing left once sanitised).
      toast.error(error?.response?.data?.error || t('common.error'));
    } finally {
      setSavingCredit(false);
    }
  };

  // A new preview image (issue 2263): the rows carry a thumbnail URL that
  // names the picked frame, so refetching them shows the new poster, in the
  // grid behind the viewer too. The viewer stays open on the video.
  const handlePosterChanged = () => {
    toast.success(t('admin.photos.poster.saved'));
    queryClient.invalidateQueries({ queryKey: ['admin-event-photos'] });
  };

  // A moved focal point (issue 2377): the rows carry a thumbnail URL that
  // names the point, so refetching them shows the new crop in the grid.
  const handleFocalPointChanged = () => {
    toast.success(t('admin.photos.focalPoint.saved'));
    queryClient.invalidateQueries({ queryKey: ['admin-event-photos'] });
  };

  const handleCategoryChange = async (categoryId: number | null) => {
    try {
      await photosService.updatePhotoCategory(eventId, currentPhoto.id, categoryId);
      toast.success(t('photos.categoryUpdated', 'Category updated'));
      categoryMenuModal.close();
      // Invalidate photos query to refresh data
      await queryClient.invalidateQueries({ queryKey: ['admin-event-photos', eventId.toString()] });
      await queryClient.invalidateQueries({ queryKey: ['admin-event-photos', eventId] });
      // Also trigger the parent's refresh callback
      onPhotoDeleted();
    } catch (error) {
      toast.error(t('photos.categoryUpdateFailed', 'Failed to update category'));
    }
  };

  // Tick or untick one category (issue 2742). Unticking the first one makes
  // the next the primary; the server keeps that rule too. A local draft is
  // what the next tick builds on, and the boxes wait while one is saved, so
  // two quick ticks cannot each send a list without the other (codex
  // review). The viewer stays open: the admin may tick several.
  const savedCategoryIds = currentPhoto.category_ids
    ?? (typeof currentPhoto.category_id === 'number' ? [currentPhoto.category_id] : []);
  const [categoryDraft, setCategoryDraft] = useState<{ photoId: number; ids: number[] } | null>(null);
  const [savingCategories, setSavingCategories] = useState(false);
  const photoCategoryIds = categoryDraft?.photoId === currentPhoto.id ? categoryDraft.ids : savedCategoryIds;
  // Retired once the refreshed photo carries the saved list (codex review),
  // so a later change by someone else shows instead of a stale draft.
  const savedKey = savedCategoryIds.join(',');
  useEffect(() => {
    if (!savingCategories && categoryDraft && categoryDraft.photoId === currentPhoto.id && categoryDraft.ids.join(',') === savedKey) {
      setCategoryDraft(null);
    }
  }, [savingCategories, categoryDraft, currentPhoto.id, savedKey]);
  const handleCategoryToggle = async (categoryId: number) => {
    if (savingCategories) return;
    const before = photoCategoryIds;
    const next = before.includes(categoryId)
      ? before.filter((id) => id !== categoryId)
      : [...before, categoryId];
    setCategoryDraft({ photoId: currentPhoto.id, ids: next });
    setSavingCategories(true);
    try {
      await photosService.updatePhotoCategories(eventId, currentPhoto.id, next);
      toast.success(t('photos.categoryUpdated', 'Category updated'));
      await queryClient.invalidateQueries({ queryKey: ['admin-event-photos', eventId.toString()] });
      await queryClient.invalidateQueries({ queryKey: ['admin-event-photos', eventId] });
    } catch {
      setCategoryDraft({ photoId: currentPhoto.id, ids: before });
      toast.error(t('photos.categoryUpdateFailed', 'Failed to update category'));
    } finally {
      setSavingCategories(false);
    }
  };
  const categoryNames = photoCategoryIds
    .map((id) => categories.find((c) => c.id === id)?.name)
    .filter((name): name is string => Boolean(name));

  // Mutations for feedback moderation
  const moderateFeedbackMutation = useMutationWithToast({
    mutationFn: ({ feedbackId, action }: { feedbackId: string; action: 'approve' | 'hide' | 'reject' }) =>
      feedbackService.moderateFeedback(feedbackId, action),
    invalidateKeys: [['admin-photo-feedback', eventId, currentPhoto?.id]],
    successMessage: t('feedback.moderationSuccess', 'Feedback moderated successfully'),
    errorMessage: () => t('feedback.moderationError', 'Failed to moderate feedback')
  });

  const deleteFeedbackMutation = useMutationWithToast({
    mutationFn: (feedbackId: string) => feedbackService.deleteFeedback(feedbackId),
    invalidateKeys: [['admin-photo-feedback', eventId, currentPhoto?.id]],
    successMessage: t('feedback.deleted', 'Feedback deleted'),
    errorMessage: () => t('feedback.deleteError', 'Failed to delete feedback')
  });

  // The mark shown for a photo: the local edit if there is one, otherwise
  // whatever the list query loaded.
  const markFor = (photo: AdminPhoto) => myMarks[photo.id] ?? {
    rating: photo.my_rating ?? null,
    color_label: (photo.my_color_label as ColorLabel) ?? null,
  };
  const currentMark = markFor(currentPhoto);

  // Highlight pin (issue 2549): local edits over the loaded rows, like the marks.
  const [highlightPins, setHighlightPins] = useState<Record<number, boolean | null>>({});
  const currentPin = Object.prototype.hasOwnProperty.call(highlightPins, currentPhoto.id)
    ? highlightPins[currentPhoto.id]
    : (currentPhoto.highlight_pin ?? null);
  // Saves run one after another per photo, so the server ends on the last
  // choice; only the newest choice rolls back on failure, and to the last
  // value the server confirmed, not to an optimistic one still in flight.
  const pinSaves = React.useRef<Record<number, { seq: number; chain: Promise<void>; confirmed: boolean | null }>>({});
  const saveHighlightPin = (next: boolean | null) => {
    const photoId = currentPhoto.id;
    const entry = pinSaves.current[photoId]
      ?? (pinSaves.current[photoId] = { seq: 0, chain: Promise.resolve(), confirmed: currentPin });
    const seq = ++entry.seq;
    setHighlightPins((prev) => ({ ...prev, [photoId]: next }));
    entry.chain = entry.chain.then(async () => {
      try {
        await photosService.setPhotoHighlight(eventId, photoId, next);
        entry.confirmed = next;
        queryClient.invalidateQueries({ queryKey: ['admin-event-photos', String(eventId)] });
      } catch {
        if (seq === entry.seq) setHighlightPins((prev) => ({ ...prev, [photoId]: entry.confirmed }));
        toast.error(t('highlights.pinError', 'Failed to save the highlight'));
      }
    });
    return entry.chain;
  };

  const saveMark = async (patch: { rating?: number | null; color_label?: ColorLabel | null }) => {
    const photoId = currentPhoto.id;
    const previous = markFor(currentPhoto);
    const optimistic = {
      rating: patch.rating === undefined ? previous.rating : patch.rating,
      color_label: patch.color_label === undefined ? previous.color_label : patch.color_label,
    };
    setMyMarks((prev) => ({ ...prev, [photoId]: optimistic }));
    try {
      await photosService.setPhotoMark(eventId, photoId, patch);
      // The grid reads my_rating / my_color_label off the photo rows.
      queryClient.invalidateQueries({ queryKey: ['admin-event-photos', String(eventId)] });
    } catch {
      setMyMarks((prev) => ({ ...prev, [photoId]: previous }));
      toast.error(t('admin.photos.markError', 'Failed to save your mark'));
    }
  };

  // Pressing the same value again clears it, matching the gallery lightbox.
  //
  // 0 is the clear sentinel — Lightroom's own binding, and what
  // resolveFeedbackKey returns for the '0' key. It must become `null` here:
  // the mark service stores 1-5 only and rejects a literal 0, so passing it
  // straight through turned "clear my rating" into an error toast.
  const toggleMarkRating = (value: number) =>
    saveMark({ rating: value === 0 || currentMark.rating === value ? null : value });
  const toggleMarkColor = (color: ColorLabel) =>
    saveMark({ color_label: currentMark.color_label === color ? null : color });

  // The admin viewer always uses the Lightroom bindings — 1-5 stars, 6-9
  // colours — regardless of the scheme chosen for the gallery. That scheme is
  // a choice made FOR the client; this surface belongs to the photographer,
  // who came from Lightroom and needs both halves on the keyboard. Resolved
  // through the shared helper so the two viewers can't drift.
  const keybindMode: KeybindMode = 'lightroom';
  const markRef = React.useRef({ currentMark, toggleMarkRating, toggleMarkColor, saveMark });
  markRef.current = { currentMark, toggleMarkRating, toggleMarkColor, saveMark };

  // The viewer is a layer of the shared dialog stack: while a confirm (Delete
  // photo?) or another dialog is open on top, its keys belong to that dialog —
  // Escape must not close the viewer, the arrows must not page behind it, and
  // 1-9 must not mark a photo the dialog does not name.
  // Built anew under an editor that is already open (the list was empty for
  // a moment): the layer goes beneath what is open, not on top of the editor,
  // whose Escape and arrows this content would otherwise take.
  const layerRef = React.useRef<ReturnType<typeof pushDialogLayer> | null>(null);
  const mountedUnderEditor = React.useRef(editorOpen);
  React.useEffect(() => {
    const layer = pushDialogLayer({ beneathOpen: mountedUnderEditor.current });
    layerRef.current = layer;
    return () => { layer.release(); layerRef.current = null; };
  }, []);

  // Opening the editor from the key handler, which is bound once per photo.
  const canOpenEditor = canEditPhotos && photoEditorEnabled && !isVideo;
  const editorRef = React.useRef<(() => void) | null>(null);
  // Not on a phone: the editor needs a tablet's or a computer's screen.
  const editorFits = useEditorFits();
  editorRef.current = canOpenEditor && editorFits ? () => onOpenEditor(currentPhoto.id) : null;

  React.useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (layerRef.current && !layerRef.current.isTop()) return;
      // E opens the editor, as in Lightroom's Develop shortcut row.
      if (e.key === 'e' && !e.ctrlKey && !e.metaKey && !e.altKey && !isTypingTarget(e.target) && editorRef.current) {
        e.preventDefault();
        editorRef.current();
        return;
      }
      switch (e.key) {
        case 'Escape':
          // An Escape that cancels an IME composition belongs to the field.
          if (!isImeComposing(e)) onClose();
          break;
        // Not while typing: the arrows move the caret in the credit field,
        // and switching photos would drop the unsaved edit. Nor on the
        // highlight radios, whose next press would pin another photo.
        case 'ArrowLeft':
          if (!isTypingTarget(e.target) && !isRadioTarget(e.target)) goToPrevious();
          break;
        case 'ArrowRight':
          if (!isTypingTarget(e.target) && !isRadioTarget(e.target)) goToNext();
          break;
        default: {
          // Proofing shortcuts for the photographer's own marks (#1044
          // follow-up). Read through a ref: this effect is keyed on
          // currentIndex, so the closure would otherwise mark the photo that
          // was open when it was registered.
          const action = resolveFeedbackKey(e, {
            mode: keybindMode,
            allowColorLabels: true,
            allowRatings: true,
          });
          if (!action) break;
          e.preventDefault();
          if (action.type === 'color') void markRef.current.toggleMarkColor(action.color);
          else if (action.type === 'rating') void markRef.current.toggleMarkRating(action.value);
          else void markRef.current.saveMark({ color_label: null });
          break;
        }
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [currentIndex, setCurrentIndex, photos.length, onClose]);

  return (
    <div className="fixed inset-0 z-50 bg-black/95 flex items-center justify-center">
      {/* Close button */}
      <button
        onClick={onClose}
        className="absolute top-4 right-4 text-white/80 hover:text-white p-2 rounded-lg hover:bg-white/10 transition-colors"
      >
        <X className="w-6 h-6" />
      </button>

      {/* Navigation */}
      <button
        onClick={goToPrevious}
        className="absolute left-4 top-1/2 -translate-y-1/2 text-white/80 hover:text-white p-2 rounded-lg hover:bg-white/10 transition-colors"
      >
        <ChevronLeft className="w-8 h-8" />
      </button>

      <button
        onClick={goToNext}
        className="absolute right-4 top-1/2 -translate-y-1/2 text-white/80 hover:text-white p-2 rounded-lg hover:bg-white/10 transition-colors"
      >
        <ChevronRight className="w-8 h-8" />
      </button>

      {/* Main content */}
      <div className="flex flex-col lg:flex-row gap-6 max-w-7xl mx-auto p-4 w-full h-full">
        {/* Image */}
        <div className="relative flex-1 flex items-center justify-center min-h-0">
          {/* A guest's drawing picked from the comments (issue 1733). */}
          {!isVideo && shownAnnotation && (
            <ImageAnnotationOverlay
              annotation={shownAnnotation}
              label={t('feedback.annotation.overlayLabel', 'Drawing on the photo')}
            />
          )}
          {isVideo ? (
            <AdminAuthenticatedVideo
              src={currentPhoto.url}
              className="max-w-full max-h-full bg-black"
              poster={currentPhoto.thumbnail_url || undefined}
              fallback={
                <div className="flex items-center justify-center text-neutral-400">
                  <div className="text-center">
                    <Eye className="w-12 h-12 mx-auto mb-2" />
                    <p className="text-sm">{t('photos.mediaLoadFailed', 'Failed to load media')}</p>
                  </div>
                </div>
              }
            />
          ) : (
            <AdminAuthenticatedImage
              src={currentPhoto.url}
              alt={currentPhoto.filename}
              className="max-w-full max-h-full object-contain"
              fallback={
                <div className="flex items-center justify-center text-neutral-400">
                  <div className="text-center">
                    <Eye className="w-12 h-12 mx-auto mb-2" />
                    <p className="text-sm">{t('photos.imageLoadFailed', 'Failed to load image')}</p>
                  </div>
                </div>
              }
            />
          )}
        </div>

        {/* Sidebar */}
        <div className="lg:w-80 bg-neutral-900 rounded-lg p-6 overflow-y-auto">
          <h3 className="text-white font-medium text-lg">{currentPhoto.filename}</h3>
          {currentPhoto.original_filename && currentPhoto.original_filename !== currentPhoto.filename && (
            <p className="text-neutral-400 text-sm [overflow-wrap:anywhere]">
              {t('admin.photos.originalFilename', 'Original filename')} <bdi>{currentPhoto.original_filename}</bdi>
            </p>
          )}
          <div className="mb-4" />

          {/* Actions */}
          <div className="flex gap-2 mb-6">
            <Button
              variant="primary"
              size="sm"
              onClick={() => void handleDownload(false)}
              leftIcon={<Download className="w-4 h-4" />}
              className="flex-1"
            >
              {currentPhoto.edited ? t('photoEditor.viewer.downloadOriginal', 'Original') : 'Download'}
            </Button>
            {currentPhoto.edited && (
              <Button
                variant="secondary"
                size="sm"
                onClick={() => void handleDownload(true)}
                leftIcon={<Download className="w-4 h-4" />}
                className="flex-1"
              >
                {t('photoEditor.viewer.downloadEdited', 'Edited')}
              </Button>
            )}
            <button
              onClick={handleDelete}
              disabled={isDeleting}
              className="flex-1 px-3 py-1.5 text-sm font-medium text-white bg-danger hover:opacity-90 disabled:bg-danger rounded-lg flex items-center justify-center gap-2"
            >
              <Trash2 className="w-4 h-4" />
              Delete
            </button>
          </div>

          {/* Category */}
          <div className="mb-6">
            <div className="flex items-center justify-between mb-2">
              <span className="text-neutral-400 text-sm flex items-center gap-1">
                <Tag className="w-4 h-4" />
                Category
              </span>
              <button
                onClick={categoryMenuModal.toggle}
                className="text-xs text-accent hover:text-accent-dark"
              >
                Change
              </button>
            </div>
            <p className="text-white">
              {/* The list no longer names the default categories (issue 1430):
                  derive the label the way the grid badge does. */}
              {multiCategory && categoryNames.length > 1
                ? categoryNames.join(', ')
                : defaultCategoryLabel(t, currentPhoto) || 'Uncategorized'}
            </p>

            {categoryMenuModal.isOpen && multiCategory && (
              <div className="mt-2 bg-neutral-800 rounded-lg p-2" role="group" aria-label={t('photos.categoriesOfPhoto', 'Categories of this photo')}>
                {categories.map(cat => (
                  <label
                    key={cat.id}
                    className="w-full flex items-center gap-2 px-3 py-2 text-sm text-white hover:bg-neutral-700 rounded cursor-pointer"
                  >
                    <input
                      type="checkbox"
                      className="accent-accent"
                      checked={photoCategoryIds.includes(cat.id)}
                      disabled={savingCategories}
                      onChange={() => handleCategoryToggle(cat.id)}
                    />
                    {cat.name}
                  </label>
                ))}
              </div>
            )}

            {categoryMenuModal.isOpen && !multiCategory && (
              <div className="mt-2 bg-neutral-800 rounded-lg p-2">
                <button
                  onClick={() => handleCategoryChange(null)}
                  className="w-full text-left px-3 py-2 text-sm text-white hover:bg-neutral-700 rounded"
                >
                  Uncategorized
                </button>
                {categories.map(cat => (
                  <button
                    key={cat.id}
                    onClick={() => handleCategoryChange(cat.id)}
                    className="w-full text-left px-3 py-2 text-sm text-white hover:bg-neutral-700 rounded"
                  >
                    {cat.name}
                  </button>
                ))}
              </div>
            )}
          </div>

          {/* Photo sales: per-photo price override. Hidden
              unless the gallery is priced; null means "gallery default". */}
          {photoPricing?.isPriced && (
            <div className="mb-6" data-testid="admin-viewer-price">
              <div className="flex items-center justify-between mb-2">
                <span className="text-neutral-400 text-sm flex items-center gap-1">
                  <Euro className="w-4 h-4" />
                  {t('photoSales.photoPrice', 'Photo price')}
                </span>
                {!editingPrice && (
                  <div className="flex items-center gap-3">
                    {effectivePrice !== null && (
                      <button
                        onClick={() => savePrice(null)}
                        disabled={savingPrice}
                        className="text-xs text-neutral-400 hover:text-white"
                        title={t('photoSales.photoPriceReset', 'Reset to the gallery default price')}
                      >
                        {t('photoSales.photoPriceReset', 'Reset')}
                      </button>
                    )}
                    <button
                      onClick={() => {
                        setPriceDraft(effectivePrice !== null ? String(effectivePrice) : String(photoPricing.defaultPrice || 0));
                        setEditingPrice(true);
                      }}
                      className="text-xs text-accent hover:text-accent-dark"
                    >
                      {t('photoSales.changePrice', 'Change')}
                    </button>
                  </div>
                )}
              </div>
              {editingPrice ? (
                <form
                  className="space-y-2"
                  onSubmit={(e) => {
                    e.preventDefault();
                    const value = Number(priceDraft);
                    if (Number.isFinite(value) && value >= 0) savePrice(Math.round(value * 100) / 100);
                    else toast.error(t('photoSales.photoPriceInvalid', 'Enter a valid price'));
                  }}
                >
                  <input
                    value={priceDraft}
                    onChange={(e) => setPriceDraft(e.target.value)}
                    type="number"
                    min={0}
                    step="0.01"
                    autoFocus
                    aria-label={t('photoSales.photoPrice', 'Photo price')}
                    className="w-full px-3 py-2 text-sm rounded-lg bg-neutral-800 border border-neutral-700 text-white focus:ring-2 focus:ring-accent"
                  />
                  <div className="flex justify-end gap-2">
                    <Button variant="ghost" size="sm" type="button" onClick={() => setEditingPrice(false)} disabled={savingPrice}>
                      {t('common.cancel')}
                    </Button>
                    <Button variant="primary" size="sm" type="submit" disabled={savingPrice} isLoading={savingPrice}>
                      {t('common.save')}
                    </Button>
                  </div>
                </form>
              ) : (
                <p className="text-white">
                  {effectivePrice !== null
                    ? `${formatPhotoPrice(effectivePrice, 'EUR')}`
                    : (
                      <span className="text-neutral-500">
                        {t('photoSales.photoPriceDefault', 'Gallery default: {{price}}', {
                          price: formatPhotoPrice(photoPricing.defaultPrice || 0, 'EUR'),
                        })}
                      </span>
                    )}
                </p>
              )}
            </div>
          )}

          {/* Credit (#1561) */}
          <div className="mb-6" data-testid="admin-viewer-credit">
            <div className="flex items-center justify-between mb-2">
              <span className="text-neutral-400 text-sm flex items-center gap-1">
                <UserRound className="w-4 h-4" />
                {t('admin.photos.credit.label')}
              </span>
              {!editingCredit && (
                <div className="flex items-center gap-3">
                  {creditName && (
                    <button
                      onClick={() => saveCredit(null)}
                      disabled={savingCredit}
                      className="text-xs text-neutral-400 hover:text-white"
                    >
                      {t('admin.photos.credit.clear')}
                    </button>
                  )}
                  <button
                    onClick={() => { setCreditDraft(creditName || ''); setEditingCredit(true); }}
                    className="text-xs text-accent hover:text-accent-dark"
                  >
                    {t('admin.photos.credit.edit')}
                  </button>
                </div>
              )}
            </div>
            {editingCredit ? (
              <form
                className="space-y-2"
                onSubmit={(e) => { e.preventDefault(); if (creditDraft.trim()) saveCredit(creditDraft.trim()); }}
              >
                <input
                  value={creditDraft}
                  onChange={(e) => setCreditDraft(e.target.value)}
                  maxLength={100}
                  autoFocus
                  aria-label={t('admin.photos.credit.label')}
                  className="w-full px-3 py-2 text-sm rounded-lg bg-neutral-800 border border-neutral-700 text-white focus:ring-2 focus:ring-accent"
                />
                <div className="flex justify-end gap-2">
                  <Button variant="ghost" size="sm" type="button" onClick={() => setEditingCredit(false)} disabled={savingCredit}>
                    {t('common.cancel')}
                  </Button>
                  <Button variant="primary" size="sm" type="submit" disabled={savingCredit || !creditDraft.trim()} isLoading={savingCredit}>
                    {t('admin.photos.credit.save')}
                  </Button>
                </div>
              </form>
            ) : (
              <p className="text-white">
                {creditName || (
                  <span className="text-neutral-500">
                    {currentPhoto.uploaded_by === 'guest'
                      ? t('admin.photos.credit.unnamedGuest')
                      : t('admin.photos.credit.none')}
                  </span>
                )}
              </p>
            )}
          </div>

          {/* Preview image of a video (issue 2263) */}
          {isVideo && (
            <div className="mb-6" data-testid="admin-viewer-poster">
              <div className="flex items-center justify-between mb-2">
                <span className="text-neutral-400 text-sm flex items-center gap-1">
                  <ImageIcon className="w-4 h-4" />
                  {t('admin.photos.poster.label')}
                </span>
                {canEditPhotos && (
                  <button
                    onClick={posterModal.open}
                    className="text-xs text-accent hover:text-accent-dark"
                  >
                    {t('admin.photos.poster.choose')}
                  </button>
                )}
              </div>
              <p className="text-white">
                {currentPhoto.poster_offset_seconds == null
                  ? t('admin.photos.poster.isDefault')
                  : t('admin.photos.poster.isPicked', { time: formatPosterOffset(currentPhoto.poster_offset_seconds) })}
              </p>
              {canEditPhotos && (
                <VideoPosterPicker
                  open={posterModal.isOpen}
                  onClose={posterModal.close}
                  eventId={eventId}
                  photoId={currentPhoto.id}
                  onChanged={handlePosterChanged}
                />
              )}
            </div>
          )}

          {/* The photo editor's entry; the editor itself is the viewer's (AdminPhotoViewer). */}
          {canOpenEditor && (
            <div className="mb-6">
              <Button
                variant="secondary"
                size="sm"
                className="w-full"
                leftIcon={<SlidersHorizontal className="w-4 h-4" />}
                disabled={!editorFits}
                onClick={() => onOpenEditor(currentPhoto.id)}
                title={t('photoEditor.viewer.shortcut', 'Shortcut: E')}
              >
                {currentPhoto.edited ? t('photoEditor.viewer.editAgain', 'Edit photo (edited)') : t('photoEditor.viewer.edit', 'Edit photo')}
              </Button>
              {!editorFits && <p className="mt-2 text-xs text-neutral-400">{t('photoEditor.viewer.needsLargerScreen', 'The photo editor needs a tablet or computer screen.')}</p>}
            </div>
          )}

          {/* Where crops keep the subject (issue 2377) */}
          {!isVideo && (
            <div className="mb-6" data-testid="admin-viewer-focal-point">
              <div className="flex items-center justify-between mb-2">
                <span className="text-neutral-400 text-sm flex items-center gap-1">
                  <Crosshair className="w-4 h-4" />
                  {t('admin.photos.focalPoint.label')}
                </span>
                {canEditPhotos && (
                  <button
                    onClick={focalModal.open}
                    className="text-xs text-accent hover:text-accent-dark"
                  >
                    {t('admin.photos.focalPoint.choose')}
                  </button>
                )}
              </div>
              <p className="text-white">
                {currentPhoto.focal_source === 'manual'
                  ? t('admin.photos.focalPoint.isManual')
                  : currentPhoto.focal_point
                    ? t('admin.photos.focalPoint.isAuto')
                    : t('admin.photos.focalPoint.isCentre')}
              </p>
              {canEditPhotos && (
                <PhotoFocalPointEditor
                  open={focalModal.isOpen}
                  onClose={focalModal.close}
                  eventId={eventId}
                  photo={currentPhoto}
                  onChanged={handleFocalPointChanged}
                />
              )}
            </div>
          )}

          {/* Highlight pin (issue 2549): Automatic follows the gallery's
              highlights setting, Always and Never override it. */}
          <div className="mb-6" data-testid="admin-viewer-highlight">
            <span className="text-neutral-400 text-sm flex items-center gap-1 mb-2">
              <Sparkles className="w-4 h-4" />
              {t('highlights.pinLabel', 'Highlight')}
            </span>
            <div className="flex gap-1" role="radiogroup" aria-label={t('highlights.pinLabel', 'Highlight')} onKeyDown={radioGroupKeyDown}>
              {([
                [null, t('highlights.pinAuto', 'Automatic')],
                [true, t('highlights.pinOn', 'Always')],
                [false, t('highlights.pinOff', 'Never')],
              ] as const).map(([value, label]) => (
                <button
                  key={String(value)}
                  type="button"
                  role="radio"
                  aria-checked={currentPin === value}
                  tabIndex={currentPin === value ? 0 : -1}
                  disabled={!canEditPhotos}
                  onClick={() => { if (currentPin !== value) void saveHighlightPin(value); }}
                  className={`px-2.5 py-1 rounded text-xs transition-colors disabled:opacity-50 ${
                    currentPin === value ? 'bg-white/15 ring-1 ring-white/60 text-white' : 'bg-white/5 hover:bg-white/10 text-neutral-300'
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
            <p className="text-xs text-neutral-500 mt-2">
              {t('highlights.pinHelp', 'Always and Never override the gallery\'s highlights setting. Automatic follows it.')}
            </p>
          </div>

          {/* Metadata */}
          <div className="space-y-4 text-sm">
            <div>
              <span className="text-neutral-400 flex items-center gap-1 mb-1">
                <HardDrive className="w-4 h-4" />
                File Size
              </span>
              <p className="text-white">{photosService.formatBytes(currentPhoto.size)}</p>
            </div>

            <div>
              <span className="text-neutral-400 flex items-center gap-1 mb-1">
                <Calendar className="w-4 h-4" />
                Uploaded
              </span>
              <p className="text-white">
                {fmtDateTime(currentPhoto.uploaded_at)}
              </p>
            </div>

            {/* Camera details (issue 1733, D1); left out when none were read. */}
            {exifText && (
              <div data-testid="admin-viewer-exif">
                <span className="text-neutral-400 flex items-center gap-1 mb-1">
                  <Camera className="w-4 h-4" />
                  {t('admin.photos.cameraDetails')}
                </span>
                <p className="text-white">{exifText}</p>
              </div>
            )}

            {currentPhoto.view_count !== undefined && (
              <div>
                <span className="text-neutral-400 flex items-center gap-1 mb-1">
                  <Eye className="w-4 h-4" />
                  Views
                </span>
                <p className="text-white">{currentPhoto.view_count}</p>
              </div>
            )}

            {currentPhoto.download_count !== undefined && (
              <div>
                <span className="text-neutral-400 flex items-center gap-1 mb-1">
                  <MousePointer className="w-4 h-4" />
                  Downloads
                </span>
                <p className="text-white">{currentPhoto.download_count}</p>
              </div>
            )}
          </div>

          {/* The photographer's own marks (#1044 follow-up). Above the guest
              feedback block on purpose: this is the surface being used during
              a triage pass, and it is explicitly labelled as private so
              nobody mistakes it for what the client chose. */}
          <div className="mt-6 pt-6 border-t border-neutral-700">
            <h4 className="text-white font-medium mb-1 flex items-center gap-2">
              <Star className="w-4 h-4" />
              {t('admin.photos.myMarks', 'Your marks')}
            </h4>
            <p className="text-xs text-neutral-400 mb-3">
              {t('admin.photos.myMarksHelp', 'Only you see these. They never appear in the client gallery, and they export to Lightroom as XMP.')}
            </p>

            <div className="flex items-center gap-1 mb-3" aria-label={t('admin.photos.myRating', 'Your rating')}>
              {[1, 2, 3, 4, 5].map((value) => (
                <button
                  key={value}
                  type="button"
                  onClick={() => toggleMarkRating(value)}
                  className="p-0.5"
                  aria-pressed={currentMark.rating === value}
                  aria-label={currentMark.rating === value
                    ? t('admin.photos.clearRating', 'Clear your rating')
                    : t('admin.photos.rateStars', 'Rate {{count}} stars', { count: value })}
                  title={`${value}`}
                >
                  <Star
                    className={`w-5 h-5 ${(currentMark.rating || 0) >= value ? 'text-rating' : 'text-neutral-600'}`}
                    fill={(currentMark.rating || 0) >= value ? 'currentColor' : 'none'}
                  />
                </button>
              ))}
              <span className="ml-2 text-xs text-neutral-500">1–5</span>
            </div>

            <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label={t('feedback.colorLabelsTitle', 'Color labels')}>
              {COLOR_LABELS.map((color) => {
                const swatch = COLOR_LABEL_SWATCHES[color];
                const isMine = currentMark.color_label === color;
                const shortcut = colorShortcutHints(keybindMode)[color];
                const name = t(`feedback.colorLabels.${color}`, color);
                return (
                  <button
                    key={color}
                    type="button"
                    onClick={() => toggleMarkColor(color)}
                    aria-pressed={isMine}
                    // Colour alone can't carry which swatch this is.
                    aria-label={isMine
                      ? t('feedback.removeColorLabel', 'Remove {{color}} label', { color: name })
                      : t('feedback.setColorLabel', 'Mark as {{color}}', { color: name })}
                    title={shortcut ? `${name} (${shortcut})` : name}
                    className={`flex items-center gap-1 pl-1.5 pr-2 py-1 rounded-full text-xs transition-all ${
                      isMine ? 'bg-white/15 ring-1 ring-white/60' : 'bg-white/5 hover:bg-white/10'
                    }`}
                  >
                    <span
                      className="w-3.5 h-3.5 rounded-full border shrink-0"
                      style={{ backgroundColor: swatch.fill, borderColor: swatch.ring }}
                      aria-hidden="true"
                    />
                    {shortcut && <span className="text-neutral-400">{shortcut}</span>}
                  </button>
                );
              })}
            </div>
          </div>

          {/* Feedback Section */}
          {feedbackData && (
            <div className="mt-6 pt-6 border-t border-neutral-700">
              <h4 className="text-white font-medium mb-4 flex items-center gap-2">
                <MessageSquare className="w-4 h-4" />
                {t('feedback.sectionTitle', 'Feedback & Comments')}
              </h4>
              
              {/* Feedback Stats */}
              <div className="grid grid-cols-2 gap-3 mb-4">
                {averageRating > 0 && (
                  <div className="bg-neutral-800 rounded-lg p-3">
                    <div className="flex items-center gap-1 text-rating mb-1">
                      <Star className="w-4 h-4" fill="currentColor" />
                      <span className="text-white font-medium">{Number(averageRating).toFixed(1)}</span>
                    </div>
                    <p className="text-xs text-neutral-400">{t('feedback.avgRatingShort', 'Avg rating')}</p>
                  </div>
                )}
                
                {likeCount > 0 && (
                  <div className="bg-neutral-800 rounded-lg p-3">
                    <div className="flex items-center gap-1 text-danger mb-1">
                      <Heart className="w-4 h-4" fill="currentColor" />
                      <span className="text-white font-medium">{likeCount}</span>
                    </div>
                    <p className="text-xs text-neutral-400">{t('feedback.likes', 'Likes')}</p>
                  </div>
                )}
                
                {favoriteCount > 0 && (
                  <div className="bg-neutral-800 rounded-lg p-3">
                    <div className="flex items-center gap-1 text-info mb-1">
                      <Star className="w-4 h-4" />
                      <span className="text-white font-medium">{favoriteCount}</span>
                    </div>
                    <p className="text-xs text-neutral-400">{t('feedback.favorites', 'Favorites')}</p>
                  </div>
                )}
                
                {comments.length > 0 && (
                  <div className="bg-neutral-800 rounded-lg p-3">
                    <div className="flex items-center gap-1 text-success mb-1">
                      <MessageSquare className="w-4 h-4" />
                      <span className="text-white font-medium">{comments.length}</span>
                    </div>
                    <p className="text-xs text-neutral-400">{t('feedback.comments', 'Comments')}</p>
                  </div>
                )}
              </div>
              
              {/* Comments List */}
              {comments.length > 0 && (
                <div className="space-y-2">
                  <button
                    onClick={commentsModal.toggle}
                    className="text-xs text-accent hover:text-accent-dark mb-2"
                  >
                    {commentsModal.isOpen ? 'Hide' : 'Show'} Comments ({comments.length})
                  </button>

                  {commentsModal.isOpen && (
                    <div className="space-y-3 max-h-64 overflow-y-auto">
                      {comments.map((comment) => (
                          <div key={comment.id} className="bg-neutral-800 rounded-lg p-3">
                            <div className="flex items-start justify-between mb-2">
                              <div className="flex-1">
                                <p className="text-sm font-medium text-white">
                                  {comment.guest_name || 'Anonymous'}
                                </p>
                                <p className="text-xs text-neutral-400">
                                  {fmtDateTime(comment.created_at)}
                                </p>
                              </div>
                              
                              {/* Comment Status Badge — the viewer is always dark, so
                                  the status tints come from the dark palette. */}
                              <div className="ui-dark flex items-center gap-1">
                                {!comment.is_approved && !comment.is_hidden && (
                                  <Badge tone="warning" icon={<AlertCircle />}>
                                    Pending
                                  </Badge>
                                )}
                                {comment.is_approved && !comment.is_hidden && (
                                  <Badge tone="success" icon={<CheckCircle />}>
                                    Approved
                                  </Badge>
                                )}
                                {comment.is_hidden && (
                                  <Badge tone="danger" icon={<XCircle />}>
                                    Hidden
                                  </Badge>
                                )}
                              </div>
                            </div>
                            
                            <p className="text-sm text-neutral-300 mb-3">
                              {comment.comment_text}
                            </p>

                            {/* The guest drew on the photo (issue 1733). */}
                            {parseAnnotation(comment.annotation) && (
                              <button
                                type="button"
                                aria-pressed={shownAnnotationId === comment.id}
                                onClick={() => setShownAnnotationId(shownAnnotationId === comment.id ? null : comment.id)}
                                className="inline-flex items-center gap-1 text-xs text-accent hover:text-accent-dark mb-3"
                              >
                                <Pencil className="w-3 h-3" aria-hidden="true" />
                                {shownAnnotationId === comment.id
                                  ? t('feedback.annotation.hide', 'Hide drawing')
                                  : t('feedback.annotation.show', 'Show drawing')}
                              </button>
                            )}
                            {/* A later crop of the photo removed part of it. */}
                            {comment.annotation_clipped && (
                              <p className="text-xs text-neutral-400 mb-3">{t('feedback.annotation.outsideCrop', 'Part of the drawing is outside the current crop.')}</p>
                            )}
                            
                            {/* Moderation Actions */}
                            <div className="flex gap-2">
                              {!comment.is_approved && (
                                <button
                                  onClick={() => moderateFeedbackMutation.mutate({ 
                                    feedbackId: comment.id.toString(), 
                                    action: 'approve' 
                                  })}
                                  disabled={moderateFeedbackMutation.isPending}
                                  className="text-xs px-2 py-1 bg-success hover:opacity-90 text-white rounded"
                                >
                                  Approve
                                </button>
                              )}
                              
                              {!comment.is_hidden && (
                                <button
                                  onClick={() => moderateFeedbackMutation.mutate({ 
                                    feedbackId: comment.id.toString(), 
                                    action: 'hide' 
                                  })}
                                  disabled={moderateFeedbackMutation.isPending}
                                  className="text-xs px-2 py-1 bg-warning hover:opacity-90 text-white rounded"
                                >
                                  Hide
                                </button>
                              )}
                              
                              {comment.is_hidden && (
                                <button
                                  onClick={() => moderateFeedbackMutation.mutate({ 
                                    feedbackId: comment.id.toString(), 
                                    action: 'approve' 
                                  })}
                                  disabled={moderateFeedbackMutation.isPending}
                                  className="text-xs px-2 py-1 bg-success hover:opacity-90 text-white rounded"
                                >
                                  Unhide
                                </button>
                              )}
                              
                              <button
                                onClick={async () => {
                                  if (!(await confirm({
                                    message: t('feedback.confirmDelete', 'Delete this feedback? It is removed for good. This cannot be undone.'),
                                    variant: 'danger',
                                    confirmLabel: t('feedback.deleteAction', 'Delete feedback'),
                                  }))) return;
                                  deleteFeedbackMutation.mutate(comment.id.toString());
                                }}
                                disabled={deleteFeedbackMutation.isPending}
                                className="text-xs px-2 py-1 bg-danger hover:opacity-90 text-white rounded"
                              >
                                Delete
                              </button>
                            </div>
                          </div>
                        ))}
                    </div>
                  )}
                </div>
              )}
              
              {/* Approve / reject (issue 744), with the guest and the reason. */}
              {decisions.length > 0 && (
                <div className="mt-4 space-y-2" data-testid="admin-photo-decisions">
                  <h5 className="text-xs font-medium text-neutral-400 uppercase tracking-wide">
                    {t('feedback.decisionsTitle', 'Approve / reject')}
                  </h5>
                  {decisions.map((item) => (
                    <div key={item.id} className="bg-neutral-800 rounded-lg p-3">
                      <div className="flex items-center gap-2">
                        {item.decision === 'approved' ? (
                          <ThumbsUp className="w-4 h-4 text-success" aria-label={t('feedback.decisions.approved', 'Approved')} />
                        ) : (
                          <ThumbsDown className="w-4 h-4 text-danger" aria-label={t('feedback.decisions.rejected', 'Rejected')} />
                        )}
                        <span className="text-sm font-medium text-white">
                          {item.guest_name || t('feedback.anonymous', 'Anonymous')}
                        </span>
                        <span className="text-xs text-neutral-400 ml-auto">{fmtDateTime(item.created_at)}</span>
                      </div>
                      {item.comment_text && (
                        <p className="text-sm text-neutral-300 mt-2 break-words [overflow-wrap:anywhere]">{item.comment_text}</p>
                      )}
                    </div>
                  ))}
                </div>
              )}

              {/* No feedback message */}
              {comments.length === 0 && decisions.length === 0 && (
                <p className="text-neutral-400 text-sm">{t('photos.noFeedbackYet', 'No feedback for this photo yet.')}</p>
              )}
            </div>
          )}

          {/* Navigation info */}
          <div className="mt-6 pt-6 border-t border-neutral-700">
            <p className="text-neutral-400 text-sm text-center">
              {currentIndex + 1} of {photos.length}
            </p>
          </div>
        </div>
      </div>
    </div>
  );
};
