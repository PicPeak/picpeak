import type { AxiosResponse } from 'axios';
import { api } from '../config/api';
import type {
  GalleryInfo, GalleryData, ResolvedGalleryIdentifier,
  DownloadJobStatus, DownloadJobState, GalleryPeopleResponse,
} from '../types';
import { normalizeRequirePassword } from '../utils/accessControl';
import { parseContentDispositionFilename } from '../utils/contentDisposition';
import {
  isGalleryLimited, markGalleryLimited, notifyDownloadQuotaChanged,
  readDownloadLimitError, withDownloadLimit,
} from '../utils/downloadLimit';
import { SELECTED_DOWNLOAD_LIMIT } from '../components/gallery/folders';
import { ensureDownloadIdentity, withDownloadIdentity, withGuestTicket } from '../utils/downloadIdentity';
import { isExpiredGesture, isStaleShare, requestShareTap, shareGeneration } from './shareTapPrompt';

// Gallery pages beyond the first are fetched this many at a time (#1357).
const PAGE_FETCH_CONCURRENCY = 4;

// One archive request takes at most this many ids (download-selected and
// download-jobs on the server); a larger set goes as several archives.
export function splitIntoArchives(photoIds: number[]): number[][] {
  const parts: number[][] = [];
  for (let i = 0; i < photoIds.length; i += SELECTED_DOWNLOAD_LIMIT) {
    parts.push(photoIds.slice(i, i + SELECTED_DOWNLOAD_LIMIT));
  }
  return parts;
}

// How long a downloaded blob's object URL stays valid. Revoking it in the
// same task as the click can cancel the download before the browser has
// started reading it (Safari and Firefox), so it is released a little later,
// so successive single-photo saves do not retain all their image buffers.
const BLOB_URL_RELEASE_MS = 1_000;

// Takes the Blob axios returned as is: it keeps the server's Content-Type.
// Re-wrapping it would leave the type empty, which some mobile browsers
// use when choosing the file extension.
function saveBlob(blob: Blob, filename: string): void {
  const url = window.URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.setAttribute('download', filename);
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => window.URL.revokeObjectURL(url), BLOB_URL_RELEASE_MS);
}

// Admin preview (#868): the preview tab carries `?admin_preview=1`. Browser-native
// download navigations (a real `<a href>` / `api.getUri`) bypass the axios request
// interceptor that forwards the flag on API calls, so append it to those URLs
// directly. The httpOnly admin_token cookie authenticates server-side.
function withAdminPreview(url: string): string {
  if (typeof window === 'undefined') return url;
  if (new URLSearchParams(window.location.search).get('admin_preview') !== '1') return url;
  return `${url}${url.includes('?') ? '&' : '?'}admin_preview=1`;
}

// iOS is the only platform whose system share sheet exposes a
// first-party "Save Image" / "Save to Photos" action for files
// shared via navigator.share(). On Android the share sheet only
// lists installed apps that registered an image/* intent (WhatsApp,
// Telegram, etc.) — there is no built-in save-to-gallery action,
// so the share path produces a useless app-picker for users who
// just wanted to save the photo (#554). UA-sniff is the only signal
// available because feature detection (canShare) is true on both.
//
// The MacIntel + maxTouchPoints clause covers iPadOS 13+ which
// identifies as Mac in navigator.userAgent but supports the same
// share-to-Photos flow as iOS Safari.
function isIOS(): boolean {
  if (typeof navigator === 'undefined') return false;
  const ua = navigator.userAgent || '';
  if (/iPad|iPhone|iPod/.test(ua)) return true;
  return navigator.platform === 'MacIntel' && (navigator.maxTouchPoints || 0) > 1;
}

// Hard cap on the multi-file Web Share path (#557). iOS Safari's share
// sheet starts to choke and silently fail beyond ~25–30 files in
// practice; equally important, every File materialises as an in-memory
// Blob before share() is invoked, so a 500-photo @ 10 MB selection
// would buffer 5 GB on the device. Above this cap we fall through to
// the existing server-side zip flow.
const MAX_WEB_SHARE_FILES = 25;

// And on their size (issue 2787): every file is held in memory before the
// share sheet opens, and a phone's memory runs out well before 25 originals
// of a modern camera. Above this the selection goes to the zip.
export const MAX_WEB_SHARE_BYTES = 30 * 1024 * 1024;

/**
 * For the iOS share path of a selection: `onProgress` is called as photos
 * arrive, `isCurrent` says whether the page still wants the result.
 */
export interface DeviceSaveOptions {
  onProgress?: () => void;
  isCurrent?: () => boolean;
}

/** How the iOS share path for a selection ended (issue 2787 adds too_large). */
export type DeviceSaveResult = 'shared' | 'dismissed' | 'fallback' | 'too_large';

// Counts-only snapshot returned by GET /gallery/:slug/uploads/status.
export interface UploadProcessingStatus {
  total: number;
  pending: number;
  processing: number;
  complete: number;
  failed: number;
}

// The single-photo download route, as a browser-navigable URL (direct
// downloads). `resolution`: a size picked from the download menu.
const directDownloadUrl = (slug: string, photoId: number, resolution?: string): string =>
  withAdminPreview(api.getUri({
    url: `/gallery/${slug}/download/${photoId}`,
    ...(resolution ? { params: { resolution } } : {}),
  }));

// A direct download hands the response to the browser, so the page never
// sees a refusal (issue 2304). A HEAD first runs the same checks without the
// bytes: a 401, 403 or 404 rejects here and the caller shows its error toast.
// Sent through `api`, so the interceptors add the gallery token, the
// admin-preview flag and the 401 handling.
const preflightDirectDownload = async (slug: string, photoId: number, resolution?: string): Promise<void> => {
  await api.head(`/gallery/${slug}/download/${photoId}`, resolution ? { params: { resolution } } : undefined);
};

export const galleryService = {
  // Verify share token
  async verifyToken(slug: string, token: string): Promise<{ valid: boolean }> {
    const response = await api.get<{ valid: boolean }>(`/gallery/${slug}/verify-token/${token}`);
    return response.data;
  },

  // Get basic gallery info (no auth required)
  async getGalleryInfo(slug: string, token?: string): Promise<GalleryInfo> {
    const params = token ? { token } : {};
    const response = await api.get<GalleryInfo>(`/gallery/${slug}/info`, { params });
    const data = response.data;
    return {
      ...data,
      requires_password: normalizeRequirePassword((data as any)?.requires_password, true),
    };
  },

  // Get gallery photos (requires auth)
  async getGalleryPhotos(slug: string, signal?: AbortSignal): Promise<GalleryData> {
    const params: Record<string, string | number> = { limit: 250, page: 1 };
    const response = await api.get<GalleryData>(`/gallery/${slug}/photos`, { params: { ...params }, signal });
    const data = response.data;
    // Existing filter/folder/lightbox consumers require the complete set.
    // Fetch bounded pages so the API only hydrates feedback and faces for 250
    // photos at once. A cancelled gallery query also cancels later pages.
    const photos = new Map(data.photos.map(photo => [photo.id, photo]));
    let pagination = data.pagination;
    if (pagination?.has_more) {
      const fetchPage = async (page: number) =>
        (await api.get<GalleryData>(`/gallery/${slug}/photos`, { params: { ...params, page }, signal })).data;
      // Page 1 reports the total, so the remaining pages are known up front
      // and fetched a few at a time instead of one round-trip after another.
      const pageSize = pagination.limit || Number(params.limit);
      const lastKnownPage = pagination.total ? Math.ceil(pagination.total / pageSize) : pagination.page + 1;
      const firstPage = pagination.page;
      const pending = Array.from({ length: Math.max(0, lastKnownPage - firstPage) }, (_, i) => firstPage + 1 + i);
      const fetched = new Map<number, GalleryData>();
      await Promise.all(Array.from({ length: Math.min(PAGE_FETCH_CONCURRENCY, pending.length) }, async () => {
        for (let page = pending.shift(); page !== undefined; page = pending.shift()) {
          fetched.set(page, await fetchPage(page));
        }
      }));
      // Insert in page order: the Map keeps the server's sort.
      for (const page of [...fetched.keys()].sort((a, b) => a - b)) {
        const result = fetched.get(page) as GalleryData;
        result.photos.forEach(photo => photos.set(photo.id, photo));
        pagination = result.pagination;
      }
      // Photos added while paging push the total past what page 1 reported.
      while (pagination?.has_more) {
        const next = await fetchPage(pagination.page + 1);
        next.photos.forEach(photo => photos.set(photo.id, photo));
        pagination = next.pagination;
      }
    }
    // Download limit (issue 1560): the download transports below pick a
    // path whose refusal they can see while this gallery has one.
    // A preview-only guest counts too: a video download is refused for them.
    markGalleryLimited(slug, !!data?.event?.download_limit || !!data?.event?.download_preview_only);
    const normalizedEvent = data?.event
      ? {
          ...data.event,
          require_password: normalizeRequirePassword((data.event as any)?.require_password, true),
        }
      : data.event;
    return {
      ...data,
      photos: [...photos.values()],
      event: normalizedEvent,
    };
  },

  // Processing status for the guest's own uploads (B7). A guest upload is
  // queued — the route answers 202 and getGalleryPhotos only returns rows that
  // finished processing — so this is what tells the gallery whether a photo
  // that has not appeared yet is still in the worker's queue or failed
  // outright. Scoped server-side to the gallery this token unlocked.
  async getUploadStatus(slug: string, uploadIds: string[]): Promise<UploadProcessingStatus> {
    const response = await api.get<UploadProcessingStatus>(`/gallery/${slug}/uploads/status`, {
      params: { ids: uploadIds.join(',') },
    });
    return response.data;
  },

  // Save single photo. iOS routes through the Web Share API so the
  // share sheet's "Save Image" action lands the file in Photos.
  // Everywhere else (Android, desktop) navigates a hidden anchor
  // straight at the download URL — the browser's native download UI
  // shows up immediately and its progress lives in the notification
  // shade. Buffering the blob through fetch first (the original
  // path) added ~5s of dead air on cellular before any visible
  // feedback, prompting users to re-click and produce duplicate
  // downloads (#554 follow-up). Direct navigation eliminates the
  // latency outright rather than masking it with a spinner.
  //
  // A gallery with a download limit (issue 1560) fetches instead of
  // navigating: a refused navigation lands as a broken file in the browser's
  // download list, and the page never learns it should say why.
  //
  // `onProgress` (issue 2043) is called as the bytes of a fetched photo
  // arrive, so the caller can tell a slow download from a hung one.
  //
  // `resolution` is a size the guest picked from the download menu (issue
  // 1733, E2); omitted, the server hands out the gallery's standard size.
  //
  // `isVideo` (issue 2263): a video navigates straight at the download URL on
  // iOS too. Buffering a whole video through fetch kept the spinner up for
  // the full transfer, and by the time it arrived the share sheet's
  // user-gesture window had usually expired, so Safari fell back to its
  // "Download / View" sheet anyway. The direct download lands it in Files.
  // A limited gallery still fetches, for the reason above.
  //
  // A gallery that asks for the guest's name before downloading (issue 2503)
  // opens the guest prompt first.
  async savePhotoToDevice(slug: string, photoId: number, filename: string, onProgress?: () => void, resolution?: string, isVideo = false): Promise<void> {
    return withDownloadIdentity(slug, () => withDownloadLimit(slug, () => this.savePhotoToDeviceUnchecked(slug, photoId, filename, onProgress, resolution, isVideo)));
  },

  async savePhotoToDeviceUnchecked(slug: string, photoId: number, filename: string, onProgress?: () => void, resolution?: string, isVideo = false): Promise<void> {
    if ((!isIOS() || isVideo) && !isGalleryLimited(slug)) {
      await preflightDirectDownload(slug, photoId, resolution);
      this.triggerDirectDownload(await withGuestTicket(slug, directDownloadUrl(slug, photoId, resolution)), filename);
      return;
    }
    if (!isIOS()) {
      const direct = await this.fetchPhotoBlob(slug, photoId, onProgress, resolution);
      this.triggerBrowserDownload(direct.blob, direct.serverFilename || filename);
      return;
    }

    // The gallery this download started in (issue 2787, codex review): if
    // the page leaves it while the photo arrives, nothing is shared, asked
    // or saved.
    const startedIn = shareGeneration();
    const fetched = await this.fetchPhotoBlob(slug, photoId, onProgress, resolution);
    if (isStaleShare(startedIn)) return;
    const resolvedFilename = fetched.serverFilename || filename;

    // canShare() returns false on browsers without Web Share file
    // support. Probe with a representative File so the negotiation
    // is accurate — `canShare({ files: [] })` returns true on some
    // browsers that don't actually accept files at share() time.
    const file = new File([fetched.blob], resolvedFilename, {
      type: fetched.blob.type || 'image/jpeg',
    });
    const canShareFile =
      typeof navigator !== 'undefined' &&
      typeof navigator.canShare === 'function' &&
      navigator.canShare({ files: [file] });

    if (canShareFile) {
      try {
        await navigator.share({ files: [file], title: resolvedFilename });
        return;
      } catch (err) {
        // AbortError = user dismissed the share sheet. Don't fall back —
        // they made a choice. Any other failure (NotAllowedError,
        // DataError, etc.) is unexpected; surface a download instead so
        // the user still gets the file.
        if ((err as DOMException)?.name === 'AbortError') return;
        // The tap that started the download has expired by now (issue
        // 2787): ask for another one rather than handing over a file the
        // guest cannot save to Photos.
        if (isExpiredGesture(err)) {
          const choice = await requestShareTap([file], 'file', resolvedFilename, startedIn);
          if (choice !== 'fallback') return;
        }
      }
    }

    this.triggerBrowserDownload(fetched.blob, resolvedFilename);
  },

  // Fetch the photo as a Blob + the server-suggested filename, falling
  // back to the view endpoint when the original isn't available. Shared
  // between the regular download flow and the Web Share path (#531).
  // The server's Content-Disposition is the source of truth for the
  // filename (#493 — "use original camera filename" toggle reaches disk
  // through this header).
  async fetchPhotoBlob(
    slug: string,
    photoId: number,
    onProgress?: () => void,
    resolution?: string,
  ): Promise<{ blob: Blob; serverFilename: string | null }> {
    const progress = onProgress ? { onDownloadProgress: () => onProgress() } : {};
    const readResponse = (response: AxiosResponse<Blob>) => {
      const headerName =
        response.headers['content-disposition'] || response.headers['Content-Disposition'];
      return {
        blob: response.data,
        serverFilename: parseContentDispositionFilename(headerName),
      };
    };

    try {
      const response = await api.get<Blob>(`/gallery/${slug}/download/${photoId}`, {
        responseType: 'blob',
        ...(resolution ? { params: { resolution } } : {}),
        ...progress,
      });
      return readResponse(response);
    } catch (error) {
      // A download limit refusal (issue 1560) is final: the view endpoint
      // would hand over the preview as if it were the download.
      if (await readDownloadLimitError(error)) throw error;
      // Fallback only when the original is missing (404). A 403 (downloads
      // disabled / category blocked), 429 or 5xx must surface to the caller —
      // silently substituting the view copy made refusals look like success
      // (fork survey A4 / #1563).
      const status = (error as { response?: { status?: number } })?.response?.status;
      if (status !== 404) throw error;

      const response = await api.get<Blob>(`/gallery/${slug}/photo/${photoId}`, {
        responseType: 'blob',
        ...progress,
      });
      return readResponse(response);
    }
  },

  // Trigger a regular browser download via a transient <a download>
  // anchor. Extracted from downloadPhoto so the share-fallback path
  // can reuse it without re-fetching the blob.
  triggerBrowserDownload(blob: Blob, filename: string): void {
    saveBlob(blob, filename);
  },

  // Trigger a browser-native download by navigating a hidden anchor at
  // the URL directly. The browser fetches the response itself (showing
  // its own progress UI), so unlike triggerBrowserDownload the JS layer
  // never materialises the bytes. `filename` is a hint; the server's
  // Content-Disposition wins per spec, which is what carries the #493
  // original-camera-filename setting through to disk.
  triggerDirectDownload(href: string, filename: string): void {
    const link = document.createElement('a');
    link.href = href;
    link.setAttribute('download', filename);
    document.body.appendChild(link);
    link.click();
    link.remove();
  },

  // Download a single photo as a plain browser download, through
  // useDownloadPhoto: the tiles' download button and Gallery Premium's
  // lightbox. The gallery lightbox saves through the share-aware
  // savePhotoToDevice instead.
  //
  // `isVideo` (issue 2263): a video in a gallery without a limit navigates
  // straight at the download URL, so the bytes stream and the tile's spinner
  // clears at once instead of after the whole file is in memory.
  async downloadPhoto(slug: string, photoId: number, filename: string, onProgress?: () => void, resolution?: string, isVideo = false): Promise<void> {
    return withDownloadIdentity(slug, () => withDownloadLimit(slug, async () => {
      if (isVideo && !isGalleryLimited(slug)) {
        await preflightDirectDownload(slug, photoId, resolution);
        this.triggerDirectDownload(await withGuestTicket(slug, directDownloadUrl(slug, photoId, resolution)), filename);
        return;
      }
      const fetched = await this.fetchPhotoBlob(slug, photoId, onProgress, resolution);
      this.triggerBrowserDownload(fetched.blob, fetched.serverFilename || filename);
    }));
  },

  // Per-photo view beacon (#895). Fired by the lightbox when a photo
  // becomes the visible slide — request-level counting on the image
  // endpoints can't tell the current slide from its preloaded
  // neighbours. Fire-and-forget: view counting must never surface an
  // error to the guest.
  trackPhotoView(slug: string, photoId: number): void {
    api.post(`/gallery/${slug}/photo/${photoId}/view`).catch(() => {});
  },

  // Only use after the gallery payload confirms an eligible ready cache.
  async downloadCachedArchive(slug: string): Promise<void> {
    await withDownloadIdentity(slug, async () => {
      const link = document.createElement('a');
      link.href = await withGuestTicket(slug, withAdminPreview(`/api/gallery/${slug}/download-all`));
      link.setAttribute('download', `${slug}.zip`);
      document.body.appendChild(link);
      link.click();
      link.remove();
    });
  },

  async trySaveSelectedToDevice(slug: string, photoIds: number[], options: DeviceSaveOptions = {}): Promise<DeviceSaveResult> {
    if (!isIOS() || isGalleryLimited(slug) || photoIds.length === 0 || photoIds.length > MAX_WEB_SHARE_FILES) return 'fallback';
    // Asked here, not by the fetches below: a refused fetch only falls back.
    await ensureDownloadIdentity(slug);
    return this.trySaveMultipleToDevice(slug, photoIds, options);
  },

  // ── Custom-resolution downloads (#858) ──────────────────────────────────
  // A non-standard resolution has nothing cached behind it and can take
  // minutes to build, so the server does it as a job we poll rather than
  // holding a request open past the proxy timeout.

  // Kick off a build. `photoIds` omitted = the whole gallery.
  async startDownloadJob(
    slug: string,
    resolution?: string,
    photoIds?: number[]
  ): Promise<{ token: string; status: DownloadJobStatus; resolution: string }> {
    const body: Record<string, unknown> = resolution ? { resolution } : {};
    if (photoIds !== undefined) body.photo_ids = photoIds;
    const response = await withDownloadIdentity(slug, () => withDownloadLimit(slug, () => api.post(`/gallery/${slug}/download-jobs`, body)));
    return response.data;
  },

  async getDownloadJob(slug: string, token: string): Promise<DownloadJobState> {
    const response = await api.get(`/gallery/${slug}/download-jobs/${token}`);
    return response.data;
  },

  // "Email me when it is ready" (issue 1733). No address is sent: the server
  // uses the one it already holds for this visitor, or refuses.
  async requestDownloadJobMail(slug: string, token: string): Promise<void> {
    await api.post(`/gallery/${slug}/download-jobs/${token}/notify`);
  },

  // Native browser download so the archive streams with Content-Length
  // (real progress bar, no in-memory blob for a multi-GB gallery).
  // A gallery that asks for the guest's name (issue 2503) gets a ticket on
  // the link: the job was started by an identified guest. Through the prompt
  // and retry the other downloads use, for an identity the ticket route no
  // longer accepts (another device, the guest removed meanwhile).
  async downloadJobFile(slug: string, token: string, part?: { index: number; total: number }, selected = false): Promise<void> {
    const query = part ? `?part=${part.index}&parts=${part.total}` : selected ? '?selected=1' : '';
    await withDownloadIdentity(slug, async () => {
      const link = document.createElement('a');
      link.href = await withGuestTicket(slug, withAdminPreview(`/api/gallery/${slug}/download-jobs/${token}/file${query}`));
      link.setAttribute('download', '');
      document.body.appendChild(link);
      link.click();
      link.remove();
    });
    // The server grants the photos once it starts sending; re-read the quota
    // after that rather than racing it.
    if (isGalleryLimited(slug)) window.setTimeout(() => notifyDownloadQuotaChanged(slug), 2000);
  },

  // iOS-only Web Share path for a selection of photos.
  //
  // Returns:
  //   'shared'    — navigator.share resolved; files are now in the OS share sheet
  //   'dismissed' — user cancelled the share sheet (AbortError); do NOT fall back
  //   'fallback'  — capability missing or unexpected failure; caller should
  //                 use the server-side zip path instead
  //   'too_large' — over MAX_WEB_SHARE_BYTES (issue 2787); the caller uses
  //                 the zip and says why
  //
  // When iOS refuses the share because the tap has expired (the downloads
  // took longer than the gesture lasts), the guest is asked to tap once more
  // (requestShareTap); their choice decides between the sheet and the zip.
  //
  // Callers must gate by isIOS() + count <= MAX_WEB_SHARE_FILES before
  // invoking this; the method does not re-check those conditions.
  async trySaveMultipleToDevice(
    slug: string,
    photoIds: number[],
    { onProgress, isCurrent }: DeviceSaveOptions = {},
  ): Promise<DeviceSaveResult> {
    // The gallery and run this started in (codex review): once the page has
    // left either, nothing more is fetched, shared or asked.
    const startedIn = shareGeneration();
    const stale = () => isStaleShare(startedIn) || (isCurrent ? !isCurrent() : false);
    // No Web Share in this browser or web view: the zip at once, without
    // fetching every original first (codex review).
    if (typeof navigator === 'undefined' || typeof navigator.share !== 'function' || typeof navigator.canShare !== 'function') {
      return 'fallback';
    }
    const fetched: Array<{ blob: Blob; serverFilename: string | null }> = [];
    try {
      // One after another, counting the bytes (issue 2787): a selection
      // over MAX_WEB_SHARE_BYTES stops at the photo that crosses it instead
      // of buffering every original first. A single failed fetch collapses
      // the whole selection back to the zip path; partial shares would
      // leave the user wondering which photos were saved.
      let total = 0;
      for (const id of photoIds) {
        if (stale()) return 'dismissed';
        // The bytes arriving keep the caller's busy guard alive (codex
        // review): 25 originals one after another can outlast it. Real
        // progress only: a stalled request still runs into its timeout.
        const entry = await this.fetchPhotoBlob(slug, id, onProgress);
        total += entry.blob.size;
        if (total > MAX_WEB_SHARE_BYTES) return 'too_large';
        fetched.push(entry);
      }
    } catch {
      return 'fallback';
    }

    const files = fetched.map((entry, idx) => {
      const name = entry.serverFilename || `photo-${photoIds[idx]}.jpg`;
      return new File([entry.blob], name, { type: entry.blob.type || 'image/jpeg' });
    });

    const canShareFiles =
      typeof navigator !== 'undefined' &&
      typeof navigator.canShare === 'function' &&
      navigator.canShare({ files });

    if (!canShareFiles) return 'fallback';
    if (stale()) return 'dismissed';

    try {
      await navigator.share({ files });
      return 'shared';
    } catch (err) {
      if ((err as DOMException)?.name === 'AbortError') return 'dismissed';
      // Asked only while the page still shows the gallery these files came
      // from (codex review): its access or scope may have changed meanwhile.
      if (isExpiredGesture(err)) {
        if (stale()) return 'dismissed';
        // The guest is choosing, not stalled: keep the caller's busy guard
        // alive while the prompt waits, and only then.
        const keepAlive = onProgress ? setInterval(onProgress, 10_000) : undefined;
        try {
          return await requestShareTap(files, 'zip', undefined, startedIn);
        } finally {
          if (keepAlive !== undefined) clearInterval(keepAlive);
        }
      }
      return 'fallback';
    }
  },

  // Toggle photo visibility (client-only)
  async togglePhotoVisibility(slug: string, photoId: number, visibility: 'visible' | 'hidden'): Promise<void> {
    await api.patch(`/gallery/${slug}/photos/${photoId}/visibility`, { visibility });
  },

  // Bulk toggle photo visibility (client-only)
  async bulkToggleVisibility(slug: string, photoIds: number[], visibility: 'visible' | 'hidden'): Promise<void> {
    await api.patch(`/gallery/${slug}/photos/visibility/bulk`, { photoIds, visibility });
  },

  // Live refresh (issue 1733, C5): what the photo list would hold right now,
  // and whether media is still processing for it (issue 2263).
  async getPhotoState(slug: string, signal?: AbortSignal): Promise<{ count: number; max_id: number | null; processing?: boolean }> {
    const response = await api.get<{ count: number; max_id: number | null; processing?: boolean }>(`/gallery/${slug}/photos/state`, { signal });
    return response.data;
  },

  async resolveIdentifier(identifier: string): Promise<ResolvedGalleryIdentifier> {
    const response = await api.get<ResolvedGalleryIdentifier>(`/gallery/resolve/${identifier}`);
    return response.data;
  },

  /**
   * People detected in this gallery (#1074).
   *
   * Returns an empty list rather than an error when the feature is off, so a
   * guest can't tell "no people here" from "feature disabled". Counts and
   * cover faces are scoped server-side to the photos this viewer may see.
   */
  async getPeople(slug: string): Promise<GalleryPeopleResponse> {
    const response = await api.get<GalleryPeopleResponse>(`/gallery/${slug}/people`);
    return response.data;
  },

  /**
   * Find my photos with a selfie (issue 2355). The server keeps nothing of
   * the selfie; the answer is the ids of the photos it matched, best first.
   */
  async searchBySelfie(slug: string, selfie: File, consent: boolean): Promise<number[]> {
    const form = new FormData();
    form.append('consent', consent ? 'true' : 'false');
    form.append('selfie', selfie);
    const response = await api.post<{ photo_ids: number[] }>(`/gallery/${slug}/face-search`, form);
    return response.data.photo_ids || [];
  },
};
