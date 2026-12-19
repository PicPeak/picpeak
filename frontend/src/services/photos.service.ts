import { api } from '../config/api';
import type { PhotoExif } from '../types';
import { parseContentDispositionFilename } from '../utils/contentDisposition';
import { uploadMultipartBudget } from '../utils/uploadMultipartBudget';
import { formatBytes } from '../utils/formatBytes';
import { saveBlob } from '../utils/saveBlob';

// The photo copy never had 'TB'; keep its list so the output stays the same.
const PHOTO_BYTE_UNITS = ['Bytes', 'KB', 'MB', 'GB'] as const;

export type PhotoVisibility = 'visible' | 'hidden';

export interface AdminPhoto {
  id: number;
  filename: string;
  original_filename?: string;
  path: string;
  url: string;
  thumbnail_url: string | null;
  // Blurred tile placeholder (issue 1733): a base64 ThumbHash, or null.
  thumb_hash?: string | null;
  // Oriented dimensions; null when they were never read.
  width?: number | null;
  height?: number | null;
  type: string;
  category_id: number | string | null;
  category_name: string | null;
  // Every filter category, primary first (issue 2742); just the primary
  // while several categories per photo are off.
  category_ids?: number[];
  category_slug: string | null;
  size: number;
  uploaded_at: string;
  // The photographer's order (Arrange photos); null: not arranged.
  sort_order?: number | null;
  // The camera clock, 'YYYY-MM-DDTHH:MM:SS' with no zone (issue 1739); null
  // when the photo carries no capture date. Format with formatWallClock.
  captured_at_local?: string | null;
  // A video's capture time as an instant (ISO), shown in the viewer's zone;
  // null for photos, which send captured_at_local instead.
  captured_at?: string | null;
  visibility?: PhotoVisibility;
  media_type?: 'photo' | 'video';
  mime_type?: string | null;
  // Browser-playable copy of a video (issue 1430, item 8); null until the
  // setting has queued it.
  web_status?: 'pending' | 'processing' | 'complete' | 'skipped' | 'deferred' | 'failed' | null;
  web_error?: string | null;
  processing_status?: 'pending' | 'processing' | 'complete' | 'failed';
  // Set on a complete video that shows the placeholder tile because no
  // poster frame could be taken (issue 1430, item 6).
  processing_error?: string | null;
  view_count?: number;
  download_count?: number;
  // Feedback fields
  has_feedback?: boolean;
  average_rating?: number;
  comment_count?: number;
  like_count?: number;
  favorite_count?: number;
  // Colour labels (#1044). `color_labels` is the per-colour tally across all
  // guests; `dominant_color_label` is the one the grid badge and the XMP
  // export use when several guests disagreed.
  color_label_count?: number;
  color_labels?: Record<string, number>;
  dominant_color_label?: string | null;
  // Approve / reject tallies across guests (issue 744).
  approved_count?: number;
  rejected_count?: number;
  // The requesting admin's OWN triage mark (#1044 follow-up) — separate from
  // the client's selections above, and never shown in the gallery.
  my_rating?: number | null;
  my_color_label?: string | null;
  // Photo credit (#1561). The admin always sees it, whatever the event's
  // show-to-guests switch says.
  credit_name?: string | null;
  credit_source?: 'guest' | 'exif' | 'manual' | 'account' | null;
  uploaded_by?: 'admin' | 'guest';
  // Photo sales: per-photo price override (null = gallery
  // default) for priced galleries.
  photo_price?: number | null;
  // Camera details (issue 1733, D1); null when the photo carries none.
  exif?: PhotoExif | null;
  // Folders (issue 1786): the folder the photo lives in (null = gallery
  // root), and the open folder request it waits on, if any.
  folder_id?: number | null;
  pending_folder_request_id?: number | null;
  // Delivered as part of a first look (issue 1562).
  first_look?: boolean;
  // Highlight pin (issue 2549): true always, false never, null: the gallery's mode decides.
  highlight_pin?: boolean | null;
  // Review of team members' uploads (issue 743): null = published as usual.
  moderation_status?: PhotoModerationStatus | null;
  // Why no gallery viewer sees the photo (issue 2121): 'source_missing' when
  // its file is gone from the external folder; null otherwise.
  // 'selection_removed' (issue 2356): taken out of the selection folder.
  unavailable_reason?: 'source_missing' | 'selection_removed' | null;
  // Outside the curated selection (issue 2356): full link and client only.
  selection_hidden?: boolean;
  // The admin account that ran the upload; null for imports and older rows.
  uploaded_by_admin?: { id: number; username: string | null } | null;
  // A video's length in seconds, rounded down; null when unknown.
  duration?: number | null;
  // Seconds into a video its preview image is taken (issue 2263); null: the
  // default frame.
  poster_offset_seconds?: number | null;
  // Where crops keep the subject (issue 2377), 0..1 fractions of the photo;
  // null: the centre. 'auto' was detected, 'manual' set by an admin.
  focal_point?: { x: number; y: number } | null;
  // The photo editor: whether the photo has an edit, the
  // revision saved and the one whose renditions are in place.
  edited?: boolean;
  edit_rev?: number;
  edit_applied_rev?: number;
  /** Applying the latest save failed; tried again later or on a retry. */
  edit_failed?: boolean;
  /** A lost render of the applied edit being made again, no failure recorded: in progress though both revisions are the same. */
  edit_recovering?: boolean;
  /** A camera RAW (by its name), and whether the saved edit develops it from its sensor data. */
  is_raw?: boolean;
  edit_developed?: boolean;
  /** A copy made with "Save as duplicate": the photo it was made from. */
  duplicate_of_photo_id?: number | null;
  /** At which step applying the edit failed: rendering it, rebuilding its previews, or a RAW develop without LibRaw on the server. */
  edit_error?: 'render' | 'renditions' | 'develop' | 'retouch' | 'error' | null;
  focal_source?: 'auto' | 'manual' | null;
}

/** Frames offered as a video's preview image, taken on request. */
export interface PosterCandidates {
  duration: number | null;
  poster_offset_seconds: number | null;
  default_offset_seconds: number;
  candidates: Array<{ offset_seconds: number; image: string }>;
}

/** A photo a team member uploaded, waiting for the owner or turned down (issue 743). */
export type PhotoModerationStatus = 'pending' | 'rejected';

export interface PhotoModerationCounts {
  pending: number;
  rejected: number;
}

// Filter value for "photos without a credit" — mirrors CREDIT_NONE in
// backend/src/services/photoCredit.js.
export const CREDIT_FILTER_NONE = '__none__';

/**
 * What a delete did (issue 1733): `trashed` photos can be restored for
 * `retention_days`, `deleted` ones are gone, `failed` ids are still in the
 * gallery.
 */
export interface PhotoDeleteResult {
  trashed?: number;
  deleted?: number;
  failed?: number[];
  retention_days?: number;
}

export interface TrashedPhoto {
  /** The photo's own id: trash and restore do not change it. */
  id: number;
  filename: string;
  media_type: string;
  size_bytes: number;
  deleted_at: string;
  deleted_by_name: string | null;
  purge_after: string;
  /** It was under review when deleted and comes back that way. */
  held: boolean;
  /** Admin-only; null when the photo has no thumbnail. */
  thumbnail_url: string | null;
}

export interface PhotoTrash {
  items: TrashedPhoto[];
  /** 0: deleting is final, nothing goes to the trash. */
  retention_days: number;
}

export interface TrashRestoreResult {
  restored: number;
  photo_ids: number[];
  failed: Array<{ id: number; filename: string; code: string; error: string }>;
}

/** One photo of a duplicates group (issue 2194). */
export interface DuplicatePhoto {
  id: number;
  /** The name it was uploaded under. */
  filename: string;
  uploaded_at: string | null;
  size: number | null;
  media_type: string;
  /** How it arrived: an admin upload or import, a guest upload, an external folder. */
  source: 'admin' | 'guest' | 'external';
  moderation_status: PhotoModerationStatus | null;
  thumbnail_url: string;
}

/** Photos of one gallery with the same bytes, oldest upload first. */
export interface DuplicateGroup {
  content_sha256: string;
  photos: DuplicatePhoto[];
}

export interface DuplicateGroupsPage {
  groups: DuplicateGroup[];
  total_groups: number;
  /** Photos across all groups, the kept ones included. */
  total_photos: number;
  limit: number;
  offset: number;
}

export interface DuplicateKeep {
  id: number;
  content_sha256: string;
}

export interface DuplicatesResolveResult {
  trashed: number;
  photo_ids: number[];
  failed: number[];
  retention_days: number;
}

/** Admin filter on the guests' approve / reject (issue 744). */
export type DecisionFilter = 'approved' | 'rejected' | 'undecided';

export interface PhotoCreditSummary {
  credits: Array<{ name: string; count: number }>;
  none: number;
}

/**
 * Sort keys of the admin photo list. `date` is the upload date; `custom` the
 * photographer's order (one direction, like the gallery).
 */
export type PhotoSortKey = 'date' | 'name' | 'size' | 'rating' | 'capture_date' | 'likes' | 'favorites' | 'downloads' | 'custom';

/**
 * Folder filter of the admin photo list (issue 1786): `root` = photos in no
 * folder, a number = the photos directly in that folder, `pending` = photos
 * waiting for a folder request. Absent = every photo.
 */
export type PhotoFolderFilter = number | 'root' | 'pending';

export interface PhotoFilters {
  category_id?: number | string | null;
  folder_id?: PhotoFolderFilter;
  type?: string;
  media_type?: 'photo' | 'video';
  visibility?: PhotoVisibility;
  search?: string;
  sort?: PhotoSortKey;
  order?: 'asc' | 'desc';
  hasLikes?: boolean;
  hasFavorites?: boolean;
  hasComments?: boolean;
  /** One favourite list / one guest's favourites (issue 2303). */
  favoriteList?: number | 'default';
  favoriteGuest?: number;
  minRating?: number | null;
  /** Colour labels to keep, e.g. ['green'] (#1044). */
  colorLabels?: string[];
  /** Same, against the caller's own marks. */
  myColorLabels?: string[];
  /** Approve / reject (issue 744); several OR together. */
  decisions?: DecisionFilter[];
  /** Exact credit name, or CREDIT_FILTER_NONE (#1561). */
  credit?: string;
  /** Only the photos under review with this status (issue 743). */
  moderation?: PhotoModerationStatus;
  /** Only the photos whose file is gone from the external folder (issue 2121). */
  unavailable?: boolean;
  /** In the curated selection, or only in the full view (issue 2356). */
  selection?: 'in' | 'out';
  /** The photo editor's views (issue 2619): with a saved edit, without one, its duplicates. Only while it is on. */
  edit?: 'edited' | 'unedited' | 'duplicates';
  logic?: 'AND' | 'OR';
}

/**
 * Where one upload batch lands (issues 1786 + 1562). The folder fields come
 * from POST …/folders/resolve; one batch is one placement.
 */
export interface UploadPlacement {
  /** Filter category for every file of the batch. */
  categoryId?: number | null;
  /**
   * Several categories for every file (issue 2742): the first is the primary
   * (also sent as category_id), the rest extras. Sent only when more than one.
   */
  categoryIds?: number[];
  /** Target folder; null/absent = gallery root. */
  folderId?: number | null;
  /** Open folder request the batch waits on (the server parks it in the request's fallback folder). */
  folderRequestId?: number | null;
  /** The batch came from a first-look keyword folder. */
  firstLook?: boolean;
}

/** The folder half of a placement, as the chunked-upload helpers take it. */
export type FolderPlacement = Omit<UploadPlacement, 'categoryId'>;

/**
 * Placement fields of the chunked complete body. category_id is always sent
 * (as before); the folder fields only when set, so a plain upload's body is
 * unchanged.
 */
export function uploadPlacementBody(placement: UploadPlacement): Record<string, number | boolean | null | number[]> {
  const body: Record<string, number | boolean | null | number[]> = { category_id: placement.categoryId ?? null };
  if (placement.categoryIds && placement.categoryIds.length > 1) body.category_ids = placement.categoryIds;
  if (placement.folderId) body.folder_id = placement.folderId;
  if (placement.folderRequestId) body.folder_request_id = placement.folderRequestId;
  if (placement.firstLook) body.first_look = true;
  return body;
}

/** The same fields on a multipart upload; only the ones that are set. */
export function appendUploadPlacement(formData: FormData, placement: UploadPlacement): void {
  if (placement.categoryId) formData.append('category_id', placement.categoryId.toString());
  if (placement.categoryIds && placement.categoryIds.length > 1) formData.append('category_ids', JSON.stringify(placement.categoryIds));
  if (placement.folderId) formData.append('folder_id', placement.folderId.toString());
  if (placement.folderRequestId) formData.append('folder_request_id', placement.folderRequestId.toString());
  if (placement.firstLook) formData.append('first_look', 'true');
}

class PhotosService {
  /**
   * Set / change / clear the admin's own mark on a photo (#1044 follow-up).
   * Omit a field to leave that half alone; pass null to clear it.
   */
  async setPhotoMark(
    eventId: number,
    photoId: number,
    mark: { rating?: number | null; color_label?: string | null }
  ): Promise<{ rating: number | null; color_label: string | null } | null> {
    const response = await api.put(`/admin/photos/${eventId}/photos/${photoId}/mark`, mark);
    return response.data.mark;
  }

  /** Pin a photo as a highlight (issue 2549): true, false, or null to clear the pin. */
  async setPhotoHighlight(eventId: number, photoId: number, highlight: boolean | null): Promise<boolean | null> {
    const response = await api.put(`/admin/photos/${eventId}/photos/${photoId}/highlight`, { highlight });
    return response.data.highlight_pin;
  }

  async getEventPhotos(eventId: number, filters?: PhotoFilters): Promise<AdminPhoto[]> {
    const params = new URLSearchParams();
    
    if (filters) {
      if (filters.category_id !== undefined) {
        params.append('category_id', filters.category_id?.toString() || '');
      }
      if (filters.folder_id !== undefined) params.append('folder_id', String(filters.folder_id));
      if (filters.type) params.append('type', filters.type);
      if (filters.media_type) params.append('media_type', filters.media_type);
      if (filters.visibility) params.append('visibility', filters.visibility);
      if (filters.search) params.append('search', filters.search);
      if (filters.sort) params.append('sort', filters.sort);
      if (filters.order) params.append('order', filters.order);
      if (filters.hasLikes) params.append('has_likes', 'true');
      if (filters.hasFavorites) params.append('has_favorites', 'true');
      if (filters.hasComments) params.append('has_comments', 'true');
      if (filters.favoriteList !== undefined) params.append('favorite_list', String(filters.favoriteList));
      if (filters.favoriteGuest !== undefined) params.append('favorite_guest', String(filters.favoriteGuest));
      if (filters.minRating !== undefined && filters.minRating !== null) {
        params.append('min_rating', filters.minRating.toString());
      }
      if (filters.colorLabels && filters.colorLabels.length > 0) {
        params.append('color_label', filters.colorLabels.join(','));
      }
      if (filters.myColorLabels && filters.myColorLabels.length > 0) {
        params.append('my_color_label', filters.myColorLabels.join(','));
      }
      if (filters.decisions && filters.decisions.length > 0) {
        params.append('decision', filters.decisions.join(','));
      }
      if (filters.credit) params.append('credit', filters.credit);
      if (filters.moderation) params.append('moderation', filters.moderation);
      if (filters.unavailable) params.append('unavailable', 'true');
      if (filters.selection) params.append('selection', filters.selection);
      if (filters.edit) params.append('edit', filters.edit);
      if (filters.logic) params.append('logic', filters.logic);
    }
    
    const queryString = params.toString();
    // Use admin photos router for listing to ensure URL alignment with media/thumbnail endpoints
    const url = `/admin/photos/${eventId}/photos${queryString ? `?${queryString}` : ''}`;
    
    const response = await api.get(url);
    
    // Return photos as-is, URLs are already relative API paths
    return response.data.photos;
  }

  /** How many photos of the event wait for review or were rejected (issue 743). */
  async getModerationCounts(eventId: number): Promise<PhotoModerationCounts> {
    const response = await api.get<{ moderation: PhotoModerationCounts }>(`/admin/photos/${eventId}/photos/moderation`);
    return response.data.moderation;
  }

  /** Publish (approve) or turn down (reject) photos under review; owner only. */
  async moderatePhotos(
    eventId: number,
    photoIds: number[],
    action: 'approve' | 'reject'
  ): Promise<{ updated: number; moderation: PhotoModerationCounts }> {
    const response = await api.post(`/admin/photos/${eventId}/photos/moderation`, { photoIds, action });
    return response.data;
  }

  /** The names on this event's photos with their counts (#1561). */
  async getPhotoCredits(eventId: number): Promise<PhotoCreditSummary> {
    const response = await api.get(`/admin/photos/${eventId}/photos/credits`);
    return response.data;
  }

  /**
   * Correct or clear one photo's credit (#1561). null clears it; either way it
   * becomes a manual credit that no later EXIF read overwrites.
   */
  async setPhotoCredit(
    eventId: number,
    photoId: number,
    creditName: string | null
  ): Promise<{ credit_name: string | null; credit_source: string }> {
    const response = await api.put(`/admin/photos/${eventId}/photos/${photoId}/credit`, { credit_name: creditName });
    return response.data;
  }

  async getPosterCandidates(eventId: number, photoId: number): Promise<PosterCandidates> {
    const response = await api.get(`/admin/photos/${eventId}/photos/${photoId}/poster-candidates`);
    return response.data;
  }

  /** Keeps the frame `offsetSeconds` in as the preview image; null: the default frame. */
  async setPosterOffset(
    eventId: number,
    photoId: number,
    offsetSeconds: number | null
  ): Promise<{ poster_offset_seconds: number | null; thumbnail_url: string }> {
    const response = await api.put(`/admin/photos/${eventId}/photos/${photoId}/poster`, { offset_seconds: offsetSeconds });
    return response.data;
  }

  /** Sets where a photo's crops keep its subject (issue 2377); null: back to the detected point. */
  async setFocalPoint(
    eventId: number,
    photoId: number,
    focalPoint: { x: number; y: number } | null
  ): Promise<{ focal_point: { x: number; y: number } | null; focal_source: 'auto' | 'manual' | null; thumbnail_url: string }> {
    const response = await api.put(`/admin/photos/${eventId}/photos/${photoId}/focal-point`, { focal_point: focalPoint });
    return response.data;
  }

  /** Detects the focal point of every photo in a gallery again, points set by hand excepted (issue 2377). */
  async redetectFocalPoints(eventId: number): Promise<{ queued: number }> {
    const response = await api.post(`/admin/photos/${eventId}/photos/focal-points/redetect`);
    return response.data;
  }

  async deletePhoto(eventId: number, photoId: number): Promise<PhotoDeleteResult> {
    const response = await api.delete(`/admin/events/${eventId}/photos/${photoId}`);
    return response.data;
  }

  async deletePhotos(eventId: number, photoIds: number[]): Promise<PhotoDeleteResult> {
    const response = await api.post(`/admin/events/${eventId}/photos/bulk-delete`, { photoIds });
    return response.data;
  }

  /**
   * Arrange photos: save the photographer's order for these photos (all of
   * the gallery or one category). They keep the slots they hold, refilled in
   * this order; the gallery then defaults to "Photographer's order".
   */
  /**
   * Save the photographer's order. `makeDefault` (needs events.edit) also
   * makes it the gallery's default sort; otherwise the default is left alone.
   */
  async savePhotoOrder(eventId: number, photoIds: number[], makeDefault = false): Promise<{
    updated: number; total: number; default_photo_sort?: string | null; defaultChanged?: boolean;
  }> {
    const response = await api.put(`/admin/photos/${eventId}/photos/order`, { photoIds, makeDefault });
    return response.data;
  }

  /** The gallery's trash (issue 1733): deleted photos that can still be restored. */
  async getTrash(eventId: number): Promise<PhotoTrash> {
    const response = await api.get(`/admin/events/${eventId}/photos/trash`);
    return response.data;
  }

  async restoreFromTrash(eventId: number, ids: number[]): Promise<TrashRestoreResult> {
    // 409 carries the same body: nothing could be restored, and why.
    const response = await api.post(`/admin/events/${eventId}/photos/trash/restore`, { ids }, {
      validateStatus: (status) => (status >= 200 && status < 300) || status === 409,
    });
    return response.data;
  }

  async purgeFromTrash(eventId: number, ids: number[]): Promise<{ purged: number; failed: number[] }> {
    const response = await api.post(`/admin/events/${eventId}/photos/trash/purge`, { ids });
    return response.data;
  }

  /** Groups of byte-identical photos in the gallery (issue 2194), a page at a time. */
  async getDuplicates(eventId: number, params: { limit?: number; offset?: number } = {}): Promise<DuplicateGroupsPage> {
    const response = await api.get(`/admin/events/${eventId}/photos/duplicates`, { params });
    return response.data;
  }

  /**
   * Keep each named photo and move the other copies of it to the trash. Each
   * keep carries the hash of the group shown, so a photo replaced since the
   * page loaded is skipped instead of standing for its new content.
   */
  async resolveDuplicates(eventId: number, keep: DuplicateKeep[]): Promise<DuplicatesResolveResult> {
    const response = await api.post(`/admin/events/${eventId}/photos/duplicates/resolve`, { keep });
    return response.data;
  }

  async updatePhotoCategory(eventId: number, photoId: number, categoryId: number | string | null): Promise<AdminPhoto> {
    const response = await api.patch(`/admin/events/${eventId}/photos/${photoId}`, { category_id: categoryId });
    return response.data.photo;
  }

  // Photo sales: per-photo price override (null = gallery default).
  async updatePhotoPrice(eventId: number, photoId: number, photoPrice: number | null): Promise<AdminPhoto> {
    const response = await api.patch(`/admin/events/${eventId}/photos/${photoId}`, { photo_price: photoPrice });
    return response.data.photo;
  }

  /** Several categories at once (issue 2742): the first is the primary one. */
  async updatePhotoCategories(eventId: number, photoId: number, categoryIds: number[]): Promise<AdminPhoto> {
    const response = await api.patch(`/admin/events/${eventId}/photos/${photoId}`, { category_ids: categoryIds });
    return response.data.photo;
  }

  /** Add one category to the photos, or take it off, keeping their others (issue 2742). */
  async changePhotosCategory(eventId: number, photoIds: number[], op: 'add' | 'remove', categoryId: number): Promise<void> {
    await api.post(`/admin/events/${eventId}/photos/bulk-update`, {
      photoIds,
      updates: op === 'add' ? { add_category_id: categoryId } : { remove_category_id: categoryId },
    });
  }

  async updatePhotosCategory(eventId: number, photoIds: number[], categoryId: number | null): Promise<void> {
    await api.post(`/admin/events/${eventId}/photos/bulk-update`, {
      photoIds,
      updates: { category_id: categoryId }
    });
  }

  /**
   * `skipped_under_review`: photos a visibility change left alone because they
   * wait for review (issue 743); only approving them publishes them.
   */
  async bulkUpdatePhotos(eventId: number, photoIds: number[], updates: Record<string, unknown>): Promise<{ skipped_under_review?: number }> {
    const response = await api.post(`/admin/events/${eventId}/photos/bulk-update`, {
      photoIds,
      updates
    });
    return response.data;
  }

  // `isVideo` (issue 2277): a video navigates straight at the download URL,
  // so the browser streams it with its own progress UI and names it from the
  // server's Content-Disposition. Fetching it as a blob held the whole file in
  // memory before the save started. The httpOnly admin_token cookie
  // authenticates the navigation, as it does every admin request.
  //
  // The browser handles a navigated response itself, so a HEAD goes first
  // (issue 2304): an expired session (401, the interceptor's login redirect),
  // a missing permission or a deleted file rejects here, and the caller shows
  // its error toast instead of "Download started".
  // `edited`: the photo as guests receive it; without it the original.
  async downloadPhoto(eventId: number, photoId: number, filename: string, isVideo = false, { edited = false } = {}): Promise<void> {
    const path = `/admin/events/${eventId}/photos/${photoId}/download${edited ? '?edited=1' : ''}`;
    if (isVideo) {
      await api.head(path);
      const link = document.createElement('a');
      link.href = api.getUri({ url: path });
      link.setAttribute('download', filename);
      document.body.appendChild(link);
      link.click();
      link.remove();
      return;
    }

    const response = await api.get(path, {
      responseType: 'blob'
    });

    // Read the filename from the server's Content-Disposition so the
    // #493 original-filename toggle reaches disk for admin downloads
    // too (see contentDisposition.ts).
    const headerName =
      response.headers['content-disposition'] || response.headers['Content-Disposition'];
    const serverFilename = parseContentDispositionFilename(headerName);

    saveBlob(response.data, serverFilename || filename);
  }

  formatBytes(bytes: number): string {
    return formatBytes(bytes, PHOTO_BYTE_UNITS);
  }

  // Chunked upload methods for large files (videos up to 10GB).
  // 10MB chunks stay under Cloudflare Tunnel / free-proxy ~100MB body limits.
  private CHUNK_SIZE = 10 * 1024 * 1024; // 10MB chunks

  // Default single-request threshold — aligns with Cloudflare-safe batch headroom.
  // Prefer general_max_upload_batch_size_mb from settings when calling from UI.
  private DEFAULT_CHUNKED_THRESHOLD = 95 * 1024 * 1024;

  async initChunkedUpload(
    eventId: number,
    filename: string,
    fileSize: number,
    mimeType: string
  ): Promise<{ uploadId: string; chunkSize: number; expectedChunks: number }> {
    const totalChunks = Math.ceil(fileSize / this.CHUNK_SIZE);
    const response = await api.post(`/admin/photos/${eventId}/chunked-upload/init`, {
      filename,
      fileSize,
      mimeType,
      totalChunks
    });
    return response.data;
  }

  async uploadChunk(
    eventId: number,
    uploadId: string,
    chunkIndex: number,
    chunkData: Blob
  ): Promise<{ progress: number; complete: boolean }> {
    const response = await api.post(
      `/admin/photos/${eventId}/chunked-upload/${uploadId}/chunk/${chunkIndex}`,
      chunkData,
      {
        headers: {
          'Content-Type': 'application/octet-stream'
        },
        // Large videos: many sequential 10MB parts; avoid client-side abort mid-transfer.
        timeout: 0,
      }
    );
    return response.data;
  }

  async completeChunkedUpload(
    eventId: number,
    uploadId: string,
    categoryId?: number | null,
    folder: FolderPlacement = {},
    detectDuplicates = false
  ): Promise<{ success: boolean; uploaded: number; photos: AdminPhoto[] }> {
    const response = await api.post(
      `/admin/photos/${eventId}/chunked-upload/${uploadId}/complete`,
      // detect_duplicates asks the server to refuse a file the gallery already
      // holds (issue 1733, C2); "upload anyway" leaves it out.
      { ...uploadPlacementBody({ ...folder, categoryId }), ...(detectDuplicates ? { detect_duplicates: true } : {}) },
      // Merge + ffmpeg thumbnail can take a while on large videos.
      { timeout: 0 }
    );
    return response.data;
  }

  async abortChunkedUpload(eventId: number, uploadId: string): Promise<void> {
    await api.delete(`/admin/photos/${eventId}/chunked-upload/${uploadId}`);
  }

  async uploadLargeFile(
    eventId: number,
    file: File,
    categoryId?: number | null,
    onProgress?: (progress: number) => void,
    folder: FolderPlacement = {},
    detectDuplicates = false
  ): Promise<AdminPhoto[]> {
    // Initialize upload
    const { uploadId, expectedChunks } = await this.initChunkedUpload(
      eventId,
      file.name,
      file.size,
      file.type
    );

    try {
      // Upload chunks
      for (let i = 0; i < expectedChunks; i++) {
        const start = i * this.CHUNK_SIZE;
        const end = Math.min(start + this.CHUNK_SIZE, file.size);
        const chunk = file.slice(start, end);

        const result = await this.uploadChunk(eventId, uploadId, i, chunk);

        if (onProgress) {
          onProgress(result.progress);
        }
      }

      // Complete upload
      const result = await this.completeChunkedUpload(eventId, uploadId, categoryId, folder, detectDuplicates);
      return result.photos;
    } catch (error) {
      // Abort on error
      try {
        await this.abortChunkedUpload(eventId, uploadId);
      } catch (abortError) {
        console.error('Failed to abort upload:', abortError);
      }
      throw error;
    }
  }

  // Check if file should use chunked upload (default > 95MB Cloudflare-safe batch).
  shouldUseChunkedUpload(fileSize: number, thresholdBytes?: number): boolean {
    const threshold = thresholdBytes ?? this.DEFAULT_CHUNKED_THRESHOLD;
    return fileSize > uploadMultipartBudget(threshold);
  }

  // ============================================
  // Photo Filtering & Export Methods
  // ============================================

  async getFilterSummary(eventId: number): Promise<FilterSummary> {
    const response = await api.get(`/admin/photo-export/${eventId}/filter-summary`);
    return response.data.data;
  }

  // POST the export and read the filename from Content-Disposition. Keeps
  // its own plain `filename=` match rather than parseContentDispositionFilename.
  private async requestExport(
    eventId: number,
    options: ExportOptions
  ): Promise<{ blob: Blob; filename: string }> {
    const response = await api.post(
      `/admin/photo-export/${eventId}/export`,
      options,
      { responseType: 'blob' }
    );

    const contentDisposition = response.headers['content-disposition'];
    let filename = `export_${Date.now()}`;
    if (contentDisposition) {
      const filenameMatch = contentDisposition.match(/filename="?([^";\n]+)"?/);
      if (filenameMatch) {
        filename = filenameMatch[1];
      }
    }
    return { blob: response.data as Blob, filename };
  }

  async exportPhotos(
    eventId: number,
    options: ExportOptions
  ): Promise<void> {
    const { blob, filename } = await this.requestExport(eventId, options);
    saveBlob(blob, filename);
  }

  // Same endpoint as `exportPhotos` but returns the text content + filename
  // instead of triggering a download. Used by the ExportPreviewModal (#631)
  // for TXT / CSV formats where the admin wants to paste rather than save.
  // XMP (ZIP archive) and JSON keep using exportPhotos — a textarea is the
  // wrong UI for binary archives and structured tool input.
  async exportPhotosAsText(
    eventId: number,
    options: ExportOptions
  ): Promise<{ content: string; filename: string }> {
    const { blob, filename } = await this.requestExport(eventId, options);
    const content = await blob.text();
    return { content, filename };
  }
}

// Types for filtering and export
export interface FeedbackFilters {
  minRating?: number | null;
  maxRating?: number | null;
  hasLikes?: boolean;
  minLikes?: number;
  hasFavorites?: boolean;
  minFavorites?: number;
  hasComments?: boolean;
  /**
   * One favourite list (issue 2303): a list id, or 'default' for a guest's
   * default list (with favoriteGuest). From the guest detail's "Show in photos".
   */
  favoriteList?: number | 'default';
  /** A registered guest's favourites, in any list or the one above. */
  favoriteGuest?: number;
  /** Colour labels to keep, e.g. ['green'] (#1044). Empty = no filtering. */
  colorLabels?: string[];
  /** Same, against the caller's own marks. */
  myColorLabels?: string[];
  /** Approve / reject (issue 744). Empty = no filtering. */
  decisions?: DecisionFilter[];
  categoryId?: number;
  logic?: 'AND' | 'OR';
  sort?: 'rating' | 'likes' | 'favorites' | 'date' | 'filename';
  order?: 'asc' | 'desc';
  page?: number;
  limit?: number;
}

export interface FilterSummary {
  total: number;
  withRatings: number;
  withLikes: number;
  withFavorites: number;
  withComments: number;
  withColorLabels?: number;
  /** Photos per colour (#1044), e.g. { green: 42 }. */
  colorLabelCounts?: Record<string, number>;
  /** Same, for the caller's own marks. */
  myColorLabelCounts?: Record<string, number>;
  /** Photos some guest approved / rejected / either (issue 744). */
  withApproved?: number;
  withRejected?: number;
  withDecisions?: number;
}

/**
 * Wire shape of the export `filter` block. The export endpoint feeds it
 * straight into the backend's PhotoFilterBuilder, which reads snake_case
 * keys — so this is deliberately NOT FeedbackFilters (camelCase, used by
 * the in-app filter UI). Callers convert between the two.
 */
export interface ExportFilter {
  min_rating?: number | null;
  max_rating?: number | null;
  has_likes?: boolean;
  min_likes?: number;
  has_favorites?: boolean;
  min_favorites?: number;
  has_comments?: boolean;
  favorite_list?: number | 'default';
  favorite_guest?: number;
  color_labels?: string[];
  my_color_labels?: string[];
  decisions?: DecisionFilter[];
  category_id?: number;
  logic?: 'AND' | 'OR';
  sort?: 'rating' | 'likes' | 'favorites' | 'date' | 'filename';
  order?: 'asc' | 'desc';
}

export interface ExportOptions {
  photo_ids?: number[];
  filter?: ExportFilter;
  format: 'txt' | 'csv' | 'xmp' | 'json';
  options?: {
    filename_format?: 'original' | 'picpeak';
    separator?: 'newline' | 'comma' | 'semicolon';
    include_extension?: boolean;
    include_rating?: boolean;
    include_label?: boolean;
    include_description?: boolean;
    include_keywords?: boolean;
    /** Whose marks the export reads: the guests' ('client') or the admin's own ('mine'). */
    mark_source?: 'client' | 'mine';
  };
}

export const photosService = new PhotosService();
