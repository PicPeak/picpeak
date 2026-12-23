/**
 * Public client-upload page for PicTransfer (#997, reshaped in #1544).
 *
 * Token-only, no auth: either a file request's 64-hex token or the short
 * read-aloud code that can be issued alongside it. Reached via
 * /transfer-upload/:token.
 *
 * The server tells us the upload policy, so unsupported files are named and
 * dropped here rather than being carried all the way up only to fail the whole
 * batch on arrival.
 *
 * Like the recipient download page, styling reads the branding theme tokens
 * rather than Tailwind `dark:` utilities: the instance branding drives colours
 * and light/dark here, and usePublicDarkMode puts it in charge of the shared
 * components too.
 */
import React, { useRef, useState } from 'react';
import { useParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { toast } from 'react-toastify';
import { UploadCloud, CheckCircle, AlertCircle, X, File as FileIcon, Images, Camera, FolderOpen } from 'lucide-react';

import { Button, Loading } from '../../components/common';
import { transfersService } from '../../services/transfers.service';
import { usePublicDarkMode } from '../../hooks/usePublicDarkMode';
import { useUploadInterrupted } from '../../hooks/useUploadInterrupted';
import { useScreenWakeLock } from '../../hooks/useScreenWakeLock';
import { publicUploadErrorKey } from '../../utils/publicUploadErrors';
import { planTransferFiles, pacedRetryDelay, MAX_PACED_RETRIES } from '../../utils/uploadBatches';

function formatBytes(bytes: number): string {
  if (!bytes) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  const i = Math.floor(Math.log(bytes) / Math.log(1024));
  return `${(bytes / Math.pow(1024, i)).toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
}

function extensionOf(name: string): string {
  const dot = name.lastIndexOf('.');
  return dot === -1 ? '' : name.slice(dot).toLowerCase();
}

/**
 * Would the server accept this file?
 *
 * Mirrors validateTransferFileType: accept-all short-circuits, then a listed
 * extension is a match on its own, and only then is the MIME consulted. The
 * order matters and is the server's — the browser's `file.type` is a guess
 * (Windows sends `application/x-zip-compressed` for a .zip, and .dng/.psd
 * routinely arrive as `application/octet-stream` or empty), so the extension
 * the admin typed into Settings is the more reliable signal.
 */
function isAccepted(
  file: File,
  info: { accept_all: boolean; allowed_mime: string[]; allowed_extensions: string[] },
): boolean {
  if (info.accept_all) return true;
  const ext = extensionOf(file.name);
  if (ext && info.allowed_extensions.includes(ext)) return true;
  const mime = (file.type || '').toLowerCase().split(';')[0].trim();
  return !!mime && info.allowed_mime.includes(mime);
}

const GALLERY_IMAGE_EXTENSIONS = new Set([
  '.jpg', '.jpeg', '.png', '.webp', '.gif', '.heic', '.heif', '.avif',
]);

const GALLERY_IMAGE_MIMES = new Set([
  'image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/heic', 'image/heif', 'image/avif',
]);

export function policyAllowsImages(
  info: { accept_all: boolean; allowed_mime: string[]; allowed_extensions: string[] },
): boolean {
  if (info.accept_all) return true;
  if (info.allowed_mime.some((m) => GALLERY_IMAGE_MIMES.has(m.toLowerCase()))) return true;
  return info.allowed_extensions.some((ext) => GALLERY_IMAGE_EXTENSIONS.has(ext.toLowerCase()));
}

export function policyAllowsCameraPhoto(
  info: { accept_all: boolean; allowed_mime: string[]; allowed_extensions: string[] },
): boolean {
  if (info.accept_all) return true;
  if (info.allowed_mime.some((m) => m.toLowerCase() === 'image/jpeg')) return true;
  return info.allowed_extensions.some((ext) => {
    const lower = ext.toLowerCase();
    return lower === '.jpg' || lower === '.jpeg';
  });
}

export const TransferUploadPage: React.FC = () => {
  const { t } = useTranslation();
  usePublicDarkMode();
  const { token } = useParams<{ token: string }>();
  const inputRef = useRef<HTMLInputElement>(null);
  const galleryInputRef = useRef<HTMLInputElement>(null);
  const cameraInputRef = useRef<HTMLInputElement>(null);
  const [coarsePointer] = useState(() => (
    typeof window === 'undefined' || typeof window.matchMedia !== 'function'
      ? true
      : window.matchMedia('(pointer: coarse)').matches
  ));
  const [files, setFiles] = useState<File[]>([]);
  const [isDragOver, setIsDragOver] = useState(false);
  const [progress, setProgress] = useState(0);
  const [uploading, setUploading] = useState(false);
  const [done, setDone] = useState(false);
  const interrupted = useUploadInterrupted();
  // Keep the phone from locking (and suspending the page) mid-upload.
  useScreenWakeLock(uploading);

  const { data, isLoading, isError } = useQuery({
    queryKey: ['transfer-upload-info', token],
    queryFn: () => transfersService.getUploadInfo(token as string),
    enabled: !!token,
    retry: false,
  });


  const wrap = (children: React.ReactNode) => (
    <div className="flex min-h-screen items-center justify-center p-4 bg-background text-theme">
      <div className="w-full max-w-lg rounded-lg border shadow-sm bg-surface border-border-token">
        {children}
      </div>
    </div>
  );

  if (isLoading) return wrap(<div className="p-6"><Loading /></div>);

  if (isError || !data) {
    return wrap(
      <div className="p-8 text-center">
        <AlertCircle className="mx-auto mb-3 h-12 w-12 text-muted-theme" />
        <h1 className="text-xl font-semibold">{t('transfers.upload.unavailableTitle', 'Upload link unavailable')}</h1>
        <p className="mt-2 text-muted-theme">{t('transfers.upload.unavailableBody', 'This upload link is invalid or has expired.')}</p>
      </div>,
    );
  }

  const addFiles = (list: FileList | null) => {
    if (!list) return;
    const incoming = Array.from(list);

    // Drop what the server would refuse, and say which — one unsupported file
    // used to fail the entire batch with a generic message.
    const accepted = incoming.filter((f) => isAccepted(f, data));
    const rejected = incoming.filter((f) => !isAccepted(f, data));
    if (rejected.length) {
      toast.error(t(
        'transfers.upload.typeRejected',
        'Not an accepted file type: {{names}}',
        { names: rejected.map((f) => f.name).join(', ') },
      ));
    }

    // Same for oversized files: named here, rather than after the upload.
    const maxBytes = data.max_size_mb * 1024 * 1024;
    const withinSize = accepted.filter((f) => f.size <= maxBytes);
    const tooBig = accepted.filter((f) => f.size > maxBytes);
    if (tooBig.length) {
      toast.error(t(
        'transfers.upload.tooBigNamed',
        'Too large (max {{mb}} MB): {{names}}',
        { mb: data.max_size_mb, names: tooBig.map((f) => f.name).join(', ') },
      ));
    }
    if (!withinSize.length) return;

    setFiles((prev) => {
      const merged = [...prev, ...withinSize];
      if (merged.length > data.max_files) {
        toast.warn(t(
          'transfers.upload.toomany',
          'Only the first {{count}} files can be uploaded at once.',
          { count: data.max_files },
        ));
      }
      return merged.slice(0, data.max_files);
    });
  };

  // A large selection is many requests, and the upload route allows a fixed
  // number per minute. Its refusal says how long to wait; waiting that out
  // and sending the same request again beats failing a valid upload halfway.
  const sendPaced = async <T,>(send: () => Promise<T>): Promise<T> => {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await send();
      } catch (err) {
        const wait = attempt < MAX_PACED_RETRIES ? pacedRetryDelay(err) : null;
        if (wait === null) throw err;
        toast.info(t('transfers.upload.pacing', 'The server asked for a short pause. Continuing in {{seconds}} seconds…', { seconds: wait }));
        await new Promise((resolve) => setTimeout(resolve, wait * 1000));
      }
    }
  };

  const handleUpload = async () => {
    if (!files.length) return;
    setUploading(true);
    setProgress(0);
    // One request may not carry more than the server's per-request byte
    // budget, nor more than a proxy in front of it lets through (Cloudflare:
    // 100 MB), so a large selection goes up as several requests in order, and
    // a file larger than one request on its own, in chunks.
    const plan = planTransferFiles(files, data.max_files, data.max_request_bytes);
    const batches = [...plan.batches, ...plan.chunked.map((file) => [file])];
    const chunked = new Set(plan.chunked);
    const totalBytes = files.reduce((sum, f) => sum + f.size, 0) || 1;
    let sentBytes = 0;
    // Files of the refused request and of every request after it.
    let unsent: File[] = [];
    const rejected: string[] = [];
    const failed: string[] = [];
    try {
      for (const [index, batch] of batches.entries()) {
        const batchBytes = batch.reduce((sum, f) => sum + f.size, 0);
        try {
          const onBatchProgress = (pct: number) => {
            // Floored, so 100 (and "saving") only once the last byte is out.
            setProgress(Math.floor(((sentBytes + (batchBytes * pct) / 100) / totalBytes) * 100));
          };
          const result = await sendPaced(() => (chunked.has(batch[0])
            ? transfersService.uploadChunked(token as string, batch[0], onBatchProgress)
            : transfersService.upload(token as string, batch, onBatchProgress)));
          rejected.push(...(result.rejected_files || []));
          failed.push(...(result.failed_files || []));
          sentBytes += batchBytes;
        } catch (err) {
          const details = (err as { response?: { data?: { error?: string; code?: string } } })?.response?.data;
          const capacityKey = publicUploadErrorKey(details?.code);
          const msg = capacityKey ? t(capacityKey) : details?.error || t('transfers.upload.failed', 'Upload failed. Please try again.');
          toast.error(msg);
          // Do not turn one refusal into a string of repeated requests.
          unsent = batches.slice(index).flat();
          break;
        }
      }

      // The server filters independently of us, so it can still drop a file the
      // page admitted (a type whose MIME the browser guessed differently).
      if (rejected.length) {
        toast.warn(t(
          'transfers.upload.someRejected',
          'These files were not accepted: {{names}}',
          { names: rejected.join(', ') },
        ));
      }

      // Files whose bytes or row did not land are NOT uploaded, whatever the
      // 201 says. Keep them on screen so retrying is one click, and do not
      // show the "thank you" screen over a partial failure.
      if (failed.length) {
        toast.error(t(
          'transfers.upload.someFailed',
          'These files could not be stored. Please try them again: {{names}}',
          { names: failed.join(', ') },
        ));
      }
      if (failed.length || unsent.length) {
        setFiles(files.filter((f) => unsent.includes(f) || failed.includes(f.name)));
        setProgress(0);
        return;
      }

      setDone(true);
    } finally {
      setUploading(false);
    }
  };

  if (done) {
    return wrap(
      <div className="p-8 text-center">
        <CheckCircle className="mx-auto mb-3 h-12 w-12 text-success" />
        <h1 className="text-xl font-semibold">{t('transfers.upload.doneTitle', 'Thank you!')}</h1>
        <p className="mt-2 text-muted-theme">{t('transfers.upload.doneBody', 'Your files were uploaded successfully.')}</p>
        <Button className="mt-5" variant="outline" onClick={() => { setDone(false); setFiles([]); setProgress(0); }}>
          {t('transfers.upload.uploadMore', 'Upload more')}
        </Button>
      </div>,
    );
  }

  const canChooseGallery = policyAllowsImages(data);
  const canTakePhoto = policyAllowsCameraPhoto(data);

  return wrap(
    <div className="p-6">
      <div className="mb-5 text-center">
        <UploadCloud className="mx-auto mb-2 h-10 w-10 text-accent" />
        <h1 className="text-2xl font-bold">{data.title}</h1>
        {data.message && <p className="mt-2 whitespace-pre-line text-muted-theme">{data.message}</p>}
        <p className="mt-2 text-sm text-muted-theme">
          {t('transfers.upload.limits', 'Up to {{files}} files, {{mb}} MB each', { files: data.max_files, mb: data.max_size_mb })}
        </p>
        <p className="mt-1 text-xs text-muted-theme">
          {data.accept_all
            ? t('transfers.upload.anyType', 'Any file type is accepted.')
            : t('transfers.upload.acceptedTypes', 'Accepted: {{types}}', {
              types: data.allowed_extensions.join(', ') || data.allowed_mime.join(', '),
            })}
        </p>
      </div>

      {coarsePointer ? (
        <div
          role="group"
          aria-label={t('transfers.upload.pickerGroup', 'Choose upload source')}
          className="flex flex-col gap-2.5"
        >
          {canChooseGallery && (
            <Button
              type="button"
              variant="secondary"
              size="lg"
              className="w-full min-h-[44px]"
              leftIcon={<Images className="h-5 w-5" aria-hidden="true" />}
              disabled={uploading}
              onClick={() => galleryInputRef.current?.click()}
            >
              {t('transfers.upload.chooseFromGallery', 'Choose from Gallery')}
            </Button>
          )}
          {canTakePhoto && (
            <Button
              type="button"
              variant="outline"
              size="lg"
              className="w-full min-h-[44px]"
              leftIcon={<Camera className="h-5 w-5" aria-hidden="true" />}
              disabled={uploading}
              onClick={() => cameraInputRef.current?.click()}
            >
              {t('transfers.upload.takePhoto', 'Take a Photo')}
            </Button>
          )}
          <Button
            type="button"
            variant="outline"
            size="lg"
            className="w-full min-h-[44px]"
            leftIcon={<FolderOpen className="h-5 w-5" aria-hidden="true" />}
            disabled={uploading}
            onClick={() => inputRef.current?.click()}
          >
            {t('transfers.upload.browseFiles', 'Browse Files')}
          </Button>
        </div>
      ) : (
        <div
          onDragOver={(e) => { e.preventDefault(); if (!uploading) setIsDragOver(true); }}
          onDragEnter={(e) => { e.preventDefault(); if (!uploading) setIsDragOver(true); }}
          onDragLeave={(e) => {
            if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setIsDragOver(false);
          }}
          onDrop={(e) => {
            e.preventDefault();
            setIsDragOver(false);
            if (!uploading) addFiles(e.dataTransfer.files);
          }}
        >
          <button
            type="button"
            disabled={uploading}
            onClick={() => inputRef.current?.click()}
            className={`flex w-full flex-col items-center justify-center rounded-lg border-2 border-dashed py-10 transition hover:opacity-80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50 text-muted-theme ${
              isDragOver ? 'border-accent bg-accent-soft/30' : 'border-border-token'
            }`}
          >
            <UploadCloud className="mb-2 h-8 w-8" aria-hidden="true" />
            <span className="text-sm">{t('transfers.upload.dropzone', 'Click to choose files or drag them here')}</span>
          </button>
        </div>
      )}
      <input
        ref={inputRef}
        type="file"
        multiple
        disabled={uploading}
        data-testid="files-input"
        className="hidden"
        onChange={(e) => { addFiles(e.target.files); e.currentTarget.value = ''; }}
      />
      {coarsePointer && canChooseGallery && (
        <input
          ref={galleryInputRef}
          type="file"
          accept="image/*"
          multiple
          disabled={uploading}
          data-testid="gallery-input"
          className="hidden"
          onChange={(e) => { addFiles(e.target.files); e.currentTarget.value = ''; }}
        />
      )}
      {coarsePointer && canTakePhoto && (
        <input
          ref={cameraInputRef}
          type="file"
          accept="image/*"
          capture="environment"
          disabled={uploading}
          data-testid="camera-input"
          className="hidden"
          onChange={(e) => { addFiles(e.target.files); e.currentTarget.value = ''; }}
        />
      )}

      {files.length > 0 && (
        <ul className="mt-4 border-t border-border-token">
          {files.map((f, idx) => (
            <li
              key={`${f.name}-${idx}`}
              className="flex items-center justify-between border-b py-2 text-sm border-border-token"
            >
              <span className="flex min-w-0 items-center gap-2">
                <FileIcon className="h-4 w-4 shrink-0 text-muted-theme" aria-hidden="true" />
                <span className="truncate">{f.name}</span>
              </span>
              <span className="flex shrink-0 items-center gap-2 text-muted-theme">
                <span className="tabular-nums text-xs">{formatBytes(f.size)}</span>
                {!uploading && (
                  <button
                    type="button"
                    onClick={() => setFiles((prev) => prev.filter((_, i) => i !== idx))}
                    className="inline-flex min-h-[36px] min-w-[36px] items-center justify-center rounded-md hover:opacity-70 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                    aria-label={t('transfers.upload.removeFile', 'Remove {{name}}', { name: f.name })}
                  >
                    <X className="h-4 w-4" aria-hidden="true" />
                  </button>
                )}
              </span>
            </li>
          ))}
        </ul>
      )}

      {uploading && (
        // The share of the bytes sent so far, then "saving" once the last byte
        // is out and the server stores (or merges) what arrived.
        <div className="mt-4 space-y-1">
          <p className="text-sm text-muted-theme" role="status" aria-live="polite">
            {progress >= 100
              ? t('transfers.uploadProcessing', 'Upload complete, saving the files…')
              : t('transfers.uploadPercent', { defaultValue: 'Uploading… {{percent}}%', percent: progress })}
          </p>
          <div
            role="progressbar"
            aria-label={t('transfers.uploadProgress', 'Upload progress')}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={progress}
            className="h-2 w-full overflow-hidden rounded-full bg-border-token"
          >
            <div
              className={`h-full transition-all bg-accent-strong${progress >= 100 ? ' animate-pulse' : ''}`}
              style={{ width: `${Math.min(100, Math.max(0, progress))}%` }}
            />
          </div>
        </div>
      )}

      <Button
        className="mt-5 w-full"
        size="lg"
        leftIcon={<UploadCloud className="h-5 w-5" />}
        onClick={handleUpload}
        disabled={files.length === 0}
        isLoading={uploading}
      >
        {t('transfers.upload.send', 'Upload {{count}} files', { count: files.length })}
      </Button>
      {uploading && interrupted && (
        <p className="mt-3 text-center text-sm text-warning-text" role="status" aria-live="polite">
          {t('transfers.uploadResuming', 'Connection interrupted – resuming…')}
        </p>
      )}
    </div>,
  );
};
