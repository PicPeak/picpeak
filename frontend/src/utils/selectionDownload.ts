import type { Photo } from '../types';
import { isGalleryLimited } from './downloadLimit';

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
export function isIOS(): boolean {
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
export const MAX_WEB_SHARE_FILES = 25;

export function canTrySavingSelectionToDevice(slug: string, count: number): boolean {
  return isIOS() && !isGalleryLimited(slug) && count > 0 && count <= MAX_WEB_SHARE_FILES;
}

export function mobileDownloadDevice() {
  if (isIOS()) return 'ios';
  return typeof navigator !== 'undefined' && /Android/i.test(navigator.userAgent) ? 'android' : null;
}

// Web Share size limit (issue 2787): every file is held in memory before the
// share sheet opens, and a phone's memory runs out well before 25 originals
// of a modern camera. Above this the selection goes to the zip.
export const MAX_WEB_SHARE_BYTES = 30 * 1024 * 1024;

export type DownloadAction = 'direct' | 'zip' | 'cancel' | 'done';
export interface MobileChoice {
  mode: 'ios' | 'android' | 'gallery' | 'iosLimit' | 'androidLimit' | 'size' | 'started' | 'blocked';
  total: number;
  bytes?: number;
  mixed?: boolean;
}

export type Media = Pick<Photo, 'id' | 'size' | 'media_type' | 'filename'>;

export function estimate(files: Media[]) {
  if (!files.length || files.some(f => !Number.isFinite(f.size) || f.size <= 0)) return undefined;
  return files.reduce((sum, f) => sum + f.size, 0);
}

// The list describes originals. The service still enforces the real byte
// ceiling as edited files arrive. Android sends individual files without
// holding the selection in memory, so only the count limit applies there.
export function selectionChoice(slug: string, files: Media[], device: 'ios' | 'android'): MobileChoice | null {
  // A limited selection needs one all-or-nothing grant. Check capability
  // before count so we never suggest reducing a selection that cannot share.
  if (isGalleryLimited(slug)) return null;
  if (device === 'ios' && (typeof navigator.share !== 'function' || typeof navigator.canShare !== 'function')) return null;
  const total = files.length;
  const bytes = estimate(files);
  const info = { total, bytes, mixed: files.some(file => file.media_type === 'video') };
  if (total > MAX_WEB_SHARE_FILES) return { ...info, mode: device === 'ios' ? 'iosLimit' : 'androidLimit' };
  if (device === 'ios') {
    if (!canTrySavingSelectionToDevice(slug, total)) return null;
    if (bytes && bytes > MAX_WEB_SHARE_BYTES) return { ...info, mode: 'size' };
  }
  return { ...info, mode: device };
}
