import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import { galleryService, splitIntoArchives } from '../services/gallery.service';
import { MobileDownloadDialog } from '../components/gallery/MobileDownloadDialog';
import {
  mobileDownloadDevice, estimate, selectionChoice, type Media, type MobileChoice, type DownloadAction,
} from '../utils/selectionDownload';
import { isGalleryLimited, isDownloadLimitError } from '../utils/downloadLimit';
import { DownloadResolutionModal } from '../components/gallery/DownloadResolutionModal';
import { SaveToPhotosPrompt } from '../components/gallery/SaveToPhotosPrompt';
import { toast } from 'react-toastify';
import { preparingDownloadMessage, beginPhotoDownload, endPhotoDownload, touchPhotoDownload } from '../hooks/usePhotoDownloadPending';
import { cancelShareTap } from '../services/shareTapPrompt';

export type StartedArchive = Awaited<ReturnType<typeof galleryService.startDownloadJob>>;
type Part = { index: number; total: number };
interface SelectionOptions {
  // Only explicitly selected items should offer per-device actions.
  deviceChoices?: boolean;
  part?: Part;
  onProgress?: () => void;
}
interface ArchiveDownloads {
  downloadAllPhotos: (slug: string, zipReady?: boolean) => Promise<boolean>;
  downloadSelectedPhotos: (slug: string, photoIds: number[], options?: SelectionOptions) => Promise<boolean>;
  downloadPhotosInParts: (slug: string, photoIds: number[]) => Promise<boolean>;
}

const missingProvider = () => { throw new Error('Archive downloads require ArchiveDownloadProvider'); };
const ArchiveDownloadContext = createContext<ArchiveDownloads>({
  downloadAllPhotos: missingProvider,
  downloadSelectedPhotos: missingProvider,
  downloadPhotosInParts: missingProvider,
});

interface Request {
  slug: string;
  start: Promise<StartedArchive>;
  retry: () => void;
  part?: Part;
  onProgress?: () => void;
  photoIds?: number[];
  /** Came here because the selection was too large to save to Photos (issue 2787). */
  shareTooLarge?: boolean;
}

// A single iOS share is indivisible. If any file is already being prepared,
// keep the selection rather than sharing a subset. Android calls this per file.
async function withPhotoGuards<T>(
  ids: number[], onProgress: (() => void) | undefined, save: (progress: () => void) => Promise<T>,
): Promise<T | undefined> {
  const marks = new Map<number, number>();
  try {
    for (const id of ids) {
      const token = beginPhotoDownload(id);
      if (token === null) {
        toast.info(preparingDownloadMessage());
        return undefined;
      }
      marks.set(id, token);
    }
    return await save(() => {
      marks.forEach((token, id) => touchPhotoDownload(id, token));
      onProgress?.();
    });
  } finally {
    marks.forEach((token, id) => endPhotoDownload(id, token));
  }
}

const ArchiveDialogContext = createContext<{ media: React.MutableRefObject<Media[] | undefined>; dialog: React.ReactNode; cancel: () => void } | null>(null);
// The host stays below the live quota/rendition providers across layouts.
// Losing gallery access settles the action instead of hiding a pending promise.
export const ArchiveDownloadDialog: React.FC<{ available?: boolean; photos?: Media[] }> = ({ available = true, photos }) => {
  const controller = useContext(ArchiveDialogContext);
  const cancel = controller?.cancel;
  const media = controller?.media;
  useEffect(() => {
    if (!media) return;
    media.current = available ? photos : undefined;
    return () => { media.current = undefined; };
  }, [available, media, photos]);
  useEffect(() => { if (!available) cancel?.(); }, [available, cancel]);
  return available ? controller?.dialog ?? null : null;
};

/** UI owns preparation; the browser owns the ZIP transfer and its progress. */
export const ArchiveDownloadProvider: React.FC<{ children: React.ReactNode; scopeKey?: string; renderDialog?: boolean }> = ({ children, scopeKey, renderDialog = true }) => {
  const [request, setRequest] = useState<Request | null>(null);
  const pending = useRef<((handedOff: boolean) => void) | null>(null);
  // GalleryView owns the current list below this provider. Read it at the
  // time of the tap, even when a filter hides some selected files.
  const media = useRef<Media[] | undefined>(undefined);
  const [choice, setChoice] = useState<MobileChoice | null>(null);
  const decision = useRef<((action: DownloadAction) => void) | null>(null);
  const choose = useCallback((action: DownloadAction) => {
    decision.current?.(action);
    decision.current = null;
    setChoice(null);
  }, []);
  const ask = useCallback((prompt: MobileChoice, progress?: () => void) => {
    const timer = progress && window.setInterval(progress, 10_000);
    return new Promise<DownloadAction>(resolve => {
      decision.current = resolve;
      setChoice(prompt);
    }).finally(() => window.clearInterval(timer));
  }, []);
  const sharing = useRef(false);
  const lifetime = useRef(0);
  const finish = useCallback((handedOff: boolean) => {
    pending.current?.(handedOff);
    pending.current = null;
    setRequest(null);
  }, []);
  // Leaving the gallery's scope or access also closes a "Save to Photos"
  // prompt still holding its files (issue 2787, codex review).
  const cancel = useCallback(() => { lifetime.current += 1; cancelShareTap(); choose('cancel'); finish(false); }, [choose, finish]);
  useEffect(() => {
    setRequest(null);
    setChoice(null);
    return () => {
      decision.current?.('cancel');
      decision.current = null;
      cancelShareTap();
      lifetime.current += 1;
      pending.current?.(false);
      pending.current = null;
    };
  }, [scopeKey]);
  useEffect(() => {
    if (!request?.onProgress) return;
    // Existing selection busy guards must stay alive during a long build.
    const timer = window.setInterval(request.onProgress, 10_000);
    return () => window.clearInterval(timer);
  }, [request]);

  const prepare = useCallback((slug: string, photoIds?: number[], part?: Part, onProgress?: () => void, shareTooLarge = false): Promise<boolean> => {
    if (pending.current) return Promise.resolve(false);
    return new Promise((resolve) => {
      pending.current = resolve;
      const start = () => {
        // Start in the action, not an effect: StrictMode must not POST twice.
        const promise = galleryService.startDownloadJob(slug, undefined, photoIds);
        // The modal consumes the rejection; attach immediately as it mounts.
        void promise.catch(() => {});
        setRequest({
          slug, start: promise, retry: start, onProgress,
          part, photoIds, shareTooLarge,
        });
      };
      start();
    });
  }, []);

  const downloadAllPhotos = useCallback(async (slug: string, zipReady?: boolean) => {
    if (pending.current || sharing.current) return false;
    const files = mobileDownloadDevice() ? media.current : undefined;
    const bytes = files && estimate(files);
    if (files && bytes) {
      const run = lifetime.current;
      sharing.current = true;
      try {
        const action = await ask({ mode: 'gallery', total: files.length, bytes });
        if (run !== lifetime.current || action !== 'zip') return false;
      } finally {
        sharing.current = false;
      }
    }
    if (zipReady && !isGalleryLimited(slug)) {
      await galleryService.downloadCachedArchive(slug);
      return true;
    }
    return prepare(slug);
  }, [prepare, ask]);
  const downloadSelectedPhotos = useCallback(async (slug: string, photoIds: number[], { part, deviceChoices, onProgress }: SelectionOptions = {}) => {
    if (pending.current || sharing.current) return false;
    if (deviceChoices && !part) {
      sharing.current = true;
      const run = lifetime.current;
      try {
        const device = mobileDownloadDevice();
        const total = photoIds.length;
        const current = () => run === lifetime.current;
        if (device && media.current && total) {
          const lookup = new Map(media.current.map(file => [file.id, file]));
          const files = photoIds.flatMap(id => lookup.get(id) ?? []);
          const zip = () => prepare(slug, [...photoIds], part, onProgress);
          if (files.length !== total) return zip();
          const save = (file: Media) => withPhotoGuards([file.id], onProgress, progress =>
            galleryService.savePhotoToDevice(slug, file.id, file.filename, progress, undefined, file.media_type === 'video'),
          );
          if (total === 1) return (await save(files[0])) === true && current();
          const prompt = selectionChoice(slug, files, device);
          if (!prompt) return zip();
          const action = await ask(prompt, onProgress);
          if (!current() || action === 'cancel') return false;
          if (action === 'zip') return zip();
          // Limits can change while the guest is choosing.
          if (isGalleryLimited(slug)) return zip();
          if (device === 'android') {
            // Browsers can silently suppress multiple downloads. Always leave
            // an explicit ZIP alternative, never charge a second time automatically.
            let status: MobileChoice['mode'] = 'started';
            let started = false;
            try {
              for (const [index, file] of files.entries()) {
                if (index) await new Promise(resolve => window.setTimeout(resolve, 450));
                if (!current()) return false;
                onProgress?.();
                if (await save(file)) started = true;
              }
              if (!started) return false;
            } catch (error) {
              // Includes DownloadIdentityCancelledError: closing the name
              // prompt is not a browser block and must not offer a ZIP.
              if (isDownloadLimitError(error)) throw error;
              status = 'blocked';
            }
            if (!current()) return false;
            const result = await ask({ ...prompt, mode: status }, onProgress);
            if (!current()) return false;
            return result === 'zip' ? zip() : result === 'done';
          }
        }
        const shareFiles = (progress?: () => void) =>
          galleryService.trySaveSelectedToDevice(slug, photoIds, { onProgress: progress, isCurrent: current });
        const share = device === 'ios' && media.current
          ? await withPhotoGuards(photoIds, onProgress, shareFiles)
          : await shareFiles(onProgress);
        if (!current() || share === undefined) return false;
        // Too much for the phone to hold at once (issue 2787): the zip, and
        // the dialog says why (a toast would sit under it).
        if (share === 'too_large') return prepare(slug, [...photoIds], part, onProgress, true);
        if (share !== 'fallback') return share === 'shared';
      } finally {
        sharing.current = false;
      }
    }
    return prepare(slug, [...photoIds], part, onProgress);
  }, [prepare, ask]);
  const downloadPhotosInParts = useCallback(async (slug: string, photoIds: number[]) => {
    const run = lifetime.current;
    const parts = splitIntoArchives(photoIds);
    if (parts.length <= 1) return downloadSelectedPhotos(slug, photoIds);
    for (let i = 0; i < parts.length; i += 1) {
      if (run !== lifetime.current) return false;
      if (!await downloadSelectedPhotos(slug, parts[i], { part: { index: i + 1, total: parts.length } })) return false;
    }
    return true;
  }, [downloadSelectedPhotos]);

  return <ArchiveDownloadContext.Provider value={{ downloadAllPhotos, downloadSelectedPhotos, downloadPhotosInParts }}>
    <ArchiveDialogContext.Provider value={{ media, cancel, dialog: choice ? <MobileDownloadDialog choice={choice} choose={choose} /> : request && <DownloadResolutionModal
      slug={request.slug} choices={[]} startedJob={request.start} onRetry={request.retry}
      photoIds={request.photoIds}
      part={request.part} shareTooLarge={request.shareTooLarge}
      onClose={() => finish(false)} onDownloaded={() => finish(true)}
    /> }}>
      {children}
      {renderDialog && <ArchiveDownloadDialog />}
      {/* "Save to Photos" under a fresh tap (issue 2787), for a selection
          and a single photo alike. */}
      <SaveToPhotosPrompt />
    </ArchiveDialogContext.Provider>
  </ArchiveDownloadContext.Provider>;
};

export const useArchiveDownload = () => useContext(ArchiveDownloadContext);
