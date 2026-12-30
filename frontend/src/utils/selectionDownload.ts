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
const MAX_WEB_SHARE_FILES = 25;

export function canTrySavingSelectionToDevice(slug: string, count: number): boolean {
  return isIOS() && !isGalleryLimited(slug) && count > 0 && count <= MAX_WEB_SHARE_FILES;
}
